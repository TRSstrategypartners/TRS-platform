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

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const loopIdx = args.indexOf('--loop');
const MAX_JOBS = loopIdx >= 0 ? Math.max(1, parseInt(args[loopIdx + 1] || '1', 10)) : 1;

const SUPABASE_TOKEN = process.env.SUPABASE_ACCESS_TOKEN;
const MODEL_KEY = process.env.GLOBALGPT_API_KEY;
const PROJECT_REF = process.env.SUPABASE_PROJECT_REF || 'bcdrcbtfjafygypegrwy';
const MODEL = process.env.TRS_MODEL || 'gpt-6-luna';
// Hard ceiling on any single run. 150 credits is roughly a third of a full
// astra triage, so astra will do fewer steps and stop rather than overspend.
const MAX_CREDITS = Number(process.env.TRS_MAX_CREDITS || 150);
const WORKER_ID = `gh-${process.env.GITHUB_RUN_ID || Date.now()}`;

// Print what the environment actually contains, without revealing values.
// Lengths and prefix checks are enough to tell a missing secret from a wrong one.
console.log(
  `env check: SUPABASE_ACCESS_TOKEN ${SUPABASE_TOKEN ? `${SUPABASE_TOKEN.length} chars, scoped=${SUPABASE_TOKEN.startsWith('sbp_fc')}` : 'MISSING'}` +
  ` | GLOBALGPT_API_KEY ${MODEL_KEY ? `${MODEL_KEY.length} chars, sk-glb=${MODEL_KEY.startsWith('sk-glb-')}` : 'MISSING'}` +
  ` | model=${MODEL} | maxCredits=${MAX_CREDITS} | ref=${PROJECT_REF}`
);

if (!SUPABASE_TOKEN) { console.error('MISSING SUPABASE_ACCESS_TOKEN'); process.exit(2); }
// --dry only reads the queue, so it does not need the model key. Requiring it
// here made the "Show the queue" step fail before it could report anything.
if (!MODEL_KEY && !DRY) { console.error('MISSING GLOBALGPT_API_KEY'); process.exit(2); }

const db = new LiveDb({ token: SUPABASE_TOKEN, projectRef: PROJECT_REF });

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function queueDepth() {
  const [r] = await db.q(
    `select count(*)::int n from public.agent_jobs where status = 'queued'`);
  return r.n;
}

async function runOne(job) {
  log(`job ${job.job_id}  attempt ${job.attempts}  trigger=${job.trigger}`);
  log(`  task: ${String(job.task).slice(0, 110)}...`);

  // load the director
  const [inst] = await db.q(
    `select i.*, d.key as definition_key, d.name as definition_name,
            d.instructions, d.role_summary
       from public.agent_instances i
       join public.agent_definitions d on d.id = i.agent_definition_id
      where i.id = $1`, [job.agent_instance_id]);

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
    maxTokens: 2000,
    sendTemperature: false,   // gpt-6-luna rejects temperature
  });

  const runtime = new AgentRuntime({
    db,
    model,
    adapters: buildAdapters(db),
    maxSteps: 12,   // a lead triage needs read + draft + task + wrap-up
    creditBudget: MAX_CREDITS,
    log: (m) => log('    ' + m),
  });

  const started = Date.now();
  let result;
  try {
    result = await runtime.runTask({
      instanceId: job.agent_instance_id,
      task: job.task,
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
      [job.job_id, 'failed', String(e.message).slice(0, 900)]);
    log(`  FAILED: ${e.message}`);
    log(`  usage: ${model.usage.calls} calls, ${model.usage.in} in / ${model.usage.out} out tokens`);
    return 'failed';
  }

  const ms = Date.now() - started;
  const status = result.status === 'succeeded' ? 'done' : 'failed';

  await db.q(`select app.finish_agent_job($1,$2,$3,$4)`, [
    job.job_id,
    status,
    JSON.stringify({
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
    }),
    status === 'done' ? null : (result.error || 'run did not succeed'),
  ]);

  const u = model.usage;
  const cost = creditsFor(MODEL, u.in, u.out);
  log(`  ${status.toUpperCase()} in ${ms}ms, ${result.steps} steps`);
  log(`  usage: ${u.calls} calls, ${u.in} in / ${u.out} out tokens` +
      (cost != null ? `  = ${cost.toFixed(1)} credits (limit ${MAX_CREDITS})` : ''));
  if (result.answer) log(`  answer: ${String(result.answer).slice(0, 300)}`);
  return status;
}

(async () => {
  const depth = await queueDepth();
  log(`queue depth: ${depth}`);

  if (DRY) {
    const rows = await db.q(
      `select j.id, j.priority, j.trigger, left(j.task, 90) task, i.display_name
         from public.agent_jobs j join public.agent_instances i on i.id = j.agent_instance_id
        where j.status = 'queued' order by j.priority desc, j.created_at limit 10`);
    for (const r of rows) log(`  ${r.display_name}  p${r.priority}  ${r.task}`);
    process.exit(0);
  }

  if (depth === 0) {
    log('nothing to do — exiting without spending anything');
    process.exit(0);
  }

  let ran = 0;
  for (let i = 0; i < MAX_JOBS; i++) {
    const [job] = await db.q(`select * from app.claim_agent_job($1)`, [WORKER_ID]);
    if (!job?.job_id) { log('no claimable job (budget or pause)'); break; }
    const full = await db.q(
      `select j.*, j.id as job_id from public.agent_jobs j where j.id = $1`, [job.job_id]);
    await runOne({ ...full[0], ...job, task: full[0].task });
    ran++;
  }
  log(`finished: ${ran} job(s) run`);
  process.exit(0);
})().catch((e) => {
  console.error('WORKER ERROR:', e.message);
  process.exit(1);
});
// Never die silently: an unhandled error in CI is invisible without this.
process.on('uncaughtException', (e) => { console.error('UNCAUGHT:', e && e.stack ? e.stack : e); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error('UNHANDLED:', e && e.stack ? e.stack : e); process.exit(1); });
