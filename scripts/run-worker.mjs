#!/usr/bin/env node
// ============================================================================
// TRS WORKER — claims one director job and runs it
// ============================================================================
// Run by GitHub Actions on a schedule. Exits immediately when the queue is
// empty, so an idle system costs nothing.
//
//   node scripts/run-worker.mjs            claim one job and run it
//   node scripts/run-worker.mjs --loop 3   up to 3 jobs in one invocation
//   node scripts/run-worker.mjs --dry      show the queue, run nothing
//
// Requires: SUPABASE_ACCESS_TOKEN, GLOBALGPT_API_KEY
// ============================================================================

import { LiveDb } from '../runtime/live-db.mjs';
import { GlobalGPTModel } from '../runtime/gateway.mjs';
import { AgentRuntime, buildAdapters, creditsFor } from '../runtime/runtime.mjs';

import {limits,privateJob,reason,probe} from '../runtime/private-draft.mjs';
const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const loopIdx = args.indexOf('--loop');
const MAX_JOBS = loopIdx >= 0 ? Math.max(1, parseInt(args[loopIdx + 1] || '1', 10)) : 1;

const SUPABASE_TOKEN = process.env.SUPABASE_ACCESS_TOKEN?.trim();
const MODEL_KEY = process.env.GLOBALGPT_API_KEY;
const PROJECT_REF = process.env.SUPABASE_PROJECT_REF || 'bcdrcbtfjafygypegrwy';
const {model:MODEL,cap:MAX_CREDITS,steps,tokens}=limits(process.env.TRS_MAX_CREDITS,process.env.TRS_MODEL);
const WORKER_ID = `gh-${crypto.randomUUID()}`;

if (!SUPABASE_TOKEN && !args.includes('--check-private')) { console.error('MISSING SUPABASE_ACCESS_TOKEN'); process.exit(2); }
// --dry only reads the queue, so it does not need the model key. Requiring it
// here made the "Show the queue" step fail before it could report anything.
if (!MODEL_KEY && !DRY && !args.includes('--check-private')) { console.error('MISSING GLOBALGPT_API_KEY'); process.exit(2); }

const db = args.includes('--check-private') ? null : new LiveDb({ token: SUPABASE_TOKEN, projectRef: PROJECT_REF });

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function queueDepth() {
  const [r] = await db.q(
    `select count(*)::int n from public.agent_jobs where status = 'queued'`);
  return r.n;
}

async function runOne(job) {
  if(job.subject_table==='owner_turn') {
    try { await privateJob(job.job_id,WORKER_ID,MODEL_KEY); return 'done'; }
    catch (e) { console.error(reason(e)); await db.q(`select app.finish_agent_job($1,'failed',null,'DRAFT_UNAVAILABLE') where exists(select from public.agent_jobs where id=$1 and status='running' and claimed_by=$2)`,[job.job_id,WORKER_ID]); return 'failed'; }
  }
  // load the director
  const [inst] = await db.q(
    `select i.*, b.slug, d.key as definition_key, d.name as definition_name,
            d.instructions, d.role_summary
       from public.agent_instances i
       join public.businesses b on b.id=i.business_id
       join public.agent_definitions d on d.id = i.agent_definition_id
      where i.id = $1 and i.business_id=$2 and i.status='active' and i.paused_at is null`, [job.agent_instance_id,job.business_id]);

  if (!inst) {
    await db.q(`select app.finish_agent_job($1,$2,null,$3)`,
      [job.job_id, 'failed', 'INSTANCE_NOT_FOUND']);
    log('  FAILED: instance not found');
    return 'failed';
  }
  log(`  director: ${inst.display_name} (${inst.autonomy_level})`);

  // AgentRuntime.loadInstance() reads the grants and builds the tool
  // catalogue itself, so the worker only supplies the model.
  const model = new GlobalGPTModel({
    apiKey: MODEL_KEY,
    modelId: MODEL,
    maxTokens: tokens,
    sendTemperature: false,   // gpt-6-luna rejects temperature
  });

  const runtime = new AgentRuntime({
    db,
    model,
    adapters: buildAdapters(db),
    maxSteps: Math.min(steps,Math.floor(MAX_CREDITS*1000/tokens)),   // a lead triage needs read + draft + task + wrap-up
    creditBudget: MAX_CREDITS,
    log: () => {},
  });

  const started = Date.now();
  let result;
  try {
    result = await runtime.runTask({
      instanceId: job.agent_instance_id,
      task: inst.slug==='trs-advanced' && job.trigger==='new_lead' ? job.task.replace('End the message with the single word Aloha on its own line, and nothing after it.', 'Identify TRS Strategy Partners, not another business. Draft only.') : job.task,
      trigger: job.trigger,
      context: {
        jobId: job.job_id,
        businessId: job.business_id,
        subjectTable: job.subject_table,
        subjectId: job.subject_id,
      },
    });
  } catch (e) {
    await db.q(`select app.finish_agent_job($1,$2,null,$3)`,
      [job.job_id, 'failed', 'RUN_FAILED']);
    log('run failed');
    log(`  usage: ${model.usage.calls} calls, ${model.usage.in} in / ${model.usage.out} out tokens`);
    return 'failed';
  }

  const ms = Date.now() - started;
  const status = result.status === 'succeeded' ? 'done' : 'failed';

  const output=JSON.stringify({
      answer: result.answer,
      steps: result.steps,
      ms,
      transcript: (result.transcript || []).map((t) => ({
        step: t.step,
        type: t.type,
        tool: t.tool,
        args: t.args,
        text: t.text ? String(t.text).slice(0, 1200) : undefined,
      })),
    });
  if(status==='done' && inst.slug==='trs-advanced' && inst.definition_key==='d1_sales_customer_relations' && job.trigger==='new_lead') {
    await db.q('select trs_private.finish_revenue($1,$2,$3::jsonb)',[job.job_id,WORKER_ID,output]);
  } else await db.q('select app.finish_agent_job($1,$2,$3,$4)',[job.job_id,status,output,status==='done'?null:'RUN_FAILED']);

  const u = model.usage;
  const cost = creditsFor(MODEL, u.in, u.out);
  log(`  ${status.toUpperCase()} in ${ms}ms, ${result.steps} steps`);
  log(`  usage: ${u.calls} calls, ${u.in} in / ${u.out} out tokens` +
      (cost != null ? `  = ${cost.toFixed(1)} credits (limit ${MAX_CREDITS})` : ''));
  return status;
}

(async () => {
  if(args.includes('--check-private')) {
    try {await probe();log('Private login and function access verified');return;}
    catch(e){console.error(reason(e));process.exitCode=1;return;}
  }
  const depth = await queueDepth();
  log(`queue depth: ${depth}`);

  if (DRY) return;
  if (depth === 0) {
    log('nothing to do — exiting without spending anything');
    process.exit(0);
  }

  let ran = 0, failed=false;
  for (let i = 0; i < MAX_JOBS; i++) {
    const [job] = await db.q(`select * from app.claim_agent_job($1)`, [WORKER_ID]);
    if (!job?.job_id) { log('no claimable job (budget or pause)'); break; }
    const full = await db.q(
      `select j.*, j.id as job_id from public.agent_jobs j where j.id = $1`, [job.job_id]);
    if(await runOne({ ...full[0], ...job, task: full[0].task })==='failed') failed=true;
    ran++;
  }
  log(`finished: ${ran} job(s) run`);
  process.exit(failed?1:0);
})().catch((e) => {
  console.error('Worker unavailable'); process.exit(1);
});
