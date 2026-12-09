// ============================================================================
// TRS OPERATING SYSTEM — LIVE MODEL GATEWAY
// ============================================================================
// Implements Model.act() against the GlobalGPT Open API (OpenAI-compatible).
//
// Two things this file is careful about:
//
//  1. Tool names. Capability keys look like `db.write.leads`. Function names
//     sent to a provider may only contain [a-zA-Z0-9_-]. So keys are mapped
//     both ways, and an unknown name coming back is an error, not a guess.
//
//  2. Cost. Every call records its token usage. The runtime must be able to
//     say what a run cost, not just that it ran.
// ============================================================================

import { Model } from './model.mjs';

const ENDPOINT = 'https://api2.glbgpt.com/ai-api/open/v1/chat/completions';

/** `db.write.leads` -> `db__write__leads` */
export function toFnName(key) {
  return String(key).replace(/[^a-zA-Z0-9_]/g, '_');
}

/** JSON-schema for one capability. Kept permissive but typed where it matters. */
function schemaFor(tool) {
  const t = tool.key;

  const base = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const S = (desc) => ({ type: 'string', description: desc });
  const N = (desc) => ({ type: 'number', description: desc });

  if (t === 'db.read') {
    return {
      type: 'object',
      properties: {
        table: {
          type: 'string',
          enum: ['leads', 'customers', 'properties', 'estimates', 'jobs', 'job_tasks',
                 'invoices', 'job_costs', 'recommendations', 'tasks', 'time_entries'],
          description: 'which table to read',
        },
        limit: { type: 'integer', description: 'max rows, 1-50' },
      },
      required: ['table'],
      additionalProperties: false,
    };
  }
  if (t === 'db.write.leads') {
    return {
      type: 'object',
      properties: {
        source: S('how the lead arrived, e.g. website, referral, google_maps'),
        channel: S('phone | email | web_form | sms | social_dm | in_person | other'),
        message: S('what the customer actually said'),
        customer_name: S('customer name if known'),
        customer_email: S('email if known'),
        customer_phone: S('phone if known'),
        address_line1: S('street address of the property, if known'),
        state: S('two-letter state of the property, if known'),
        city: S('city of the property, if known'),
        postal: S('ZIP of the property, if known'),
      },
      required: ['source', 'message'],
      additionalProperties: false,
    };
  }
  if (t === 'db.write.customers') {
    return {
      type: 'object',
      properties: { name: S('full name'), email: S('email'), phone: S('phone') },
      required: ['name'],
      additionalProperties: false,
    };
  }
  if (t === 'db.write.tasks') {
    return {
      type: 'object',
      properties: {
        title: S('short imperative title'),
        detail: S('what needs doing and why'),
        due_at: S('ISO date-time, optional'),
      },
      required: ['title'],
      additionalProperties: false,
    };
  }
  if (t === 'db.write.properties') {
    return {
      type: 'object',
      properties: {
        customer_id: S('uuid of the customer this belongs to'),
        label: S('e.g. Home, Rental'),
        address_line1: S('street address'),
        city: S('city'), state: S('two-letter state'), postal_code: S('ZIP'),
      },
      required: ['customer_id', 'address_line1'],
      additionalProperties: false,
    };
  }
  if (t === 'db.read.service_area') {
    return {
      type: 'object',
      properties: { state: S('two-letter state'), city: S('city'), postal: S('ZIP') },
      required: ['state'],
      additionalProperties: false,
    };
  }
  if (t === 'email.draft' || t === 'email.send') {
    return {
      type: 'object',
      properties: {
        to: S('recipient email'),
        subject: S('subject line'),
        body: S('full plain-text body'),
        lead_id: S('uuid of the lead this relates to, if any'),
      },
      required: ['to', 'subject', 'body'],
      additionalProperties: false,
    };
  }
  if (t === 'db.write.recommendations') {
    return {
      type: 'object',
      properties: {
        title: S('what you are recommending'),
        problem: S('the observed problem'),
        proposal: S('the change you propose'),
        evidence: S('what you actually saw that supports this'),
      },
      required: ['title', 'problem', 'proposal', 'evidence'],
      additionalProperties: false,
    };
  }
  if (t === 'db.write.prospects') {
    return {
      type: 'object',
      properties: {
        company_name: S('company name'),
        contact_name: S('person, if known'),
        email: S('email, if known'),
        phone: S('phone, if known'),
        city: S('city'),
        state: S('two-letter state'),
        postal: S('ZIP'),
        evidence: S('where you found this and what it says'),
      },
      required: ['company_name', 'state'],
      additionalProperties: false,
    };
  }
  if (t === 'analytics.read') {
    return {
      type: 'object',
      properties: { what: { type: 'string', description: 'leads | customers | jobs | tasks | estimates | approvals' } },
      required: ['what'], additionalProperties: false,
    };
  }
  if (t.startsWith('web.')) {
    return {
      type: 'object',
      properties: { query: S('what to search for') },
      required: ['query'],
      additionalProperties: false,
    };
  }
  // Everything else: a single free-text argument.
  return { ...base, properties: { ...base.properties, input: S('what you want to do') } };
}

export class GlobalGPTModel extends Model {
  /**
   * @param {object} o
   * @param {string} o.apiKey
   * @param {string} [o.modelId]
   * @param {number} [o.temperature]
   * @param {number} [o.maxTokens]
   */
  constructor({ apiKey, modelId = 'gpt-6-luna', temperature = 0.2, maxTokens = 1200,
                sendTemperature = false } = {}) {
    super();
    if (!apiKey) throw new Error('MODEL_NOT_CONFIGURED: no api key');
    this.apiKey = apiKey;
    this.modelId = modelId;
    this.temperature = temperature;
    this.sendTemperature = sendTemperature;
    this.maxTokens = maxTokens;
    this.name = `globalgpt:${modelId}`;
    this.usage = { calls: 0, in: 0, out: 0 };
    this.lastRaw = null;
  }

  async act(ctx) {
    const tools = (ctx.tools || []).map((t) => ({
      type: 'function',
      function: {
        name: toFnName(t.key),
        description: `${t.label || t.key} [${t.action_class}${t.is_read_only ? ', read-only' : ''}]`,
        parameters: schemaFor(t),
      },
    }));

    const byFn = new Map((ctx.tools || []).map((t) => [toFnName(t.key), t.key]));

    const msgs = [{ role: 'system', content: ctx.system }];

    // The runtime keeps the assignment in `state`, not in `messages` — a
    // scripted model can read state, a live model cannot. Without this the
    // provider receives a system prompt and no user turn, and rejects it.
    // The task is re-stated every turn so the model never loses the thread
    // after a tool result.
    const st = ctx.state || {};
    if (st.task) {
      let u = String(st.task);
      if (st.context && Object.keys(st.context).length) {
        u += '\n\nCONTEXT\n' + JSON.stringify(st.context, null, 2);
      }
      msgs.push({ role: 'user', content: u });
    }

    for (const m of ctx.messages || []) {
      if (m.role === 'tool') {
        // A tool result is not something the user said. Label it, or the
        // model reads "OK {...}" as a new instruction and loses the thread.
        msgs.push({ role: 'user', content: 'TOOL RESULT\n' + String(m.content ?? '') });
      } else if (m.role === 'assistant') {
        msgs.push({ role: 'assistant', content: String(m.content ?? '') });
      } else {
        msgs.push({ role: 'user', content: String(m.content ?? '') });
      }
    }

    // ── loop guard ────────────────────────────────────────────────────────
    // A model that repeats the same call is not making progress. Tell it so
    // once, explicitly, instead of burning steps and credits.
    const toolMsgs = (ctx.messages || []).filter((m) => m.role === 'tool');
    const lastTool = toolMsgs[toolMsgs.length - 1];
    const repeats = lastTool
      ? toolMsgs.filter((m) => m.content === lastTool.content).length
      : 0;
    if (repeats >= 3) {
      msgs.push({
        role: 'user',
        content:
          'STOP. You have repeated the same action without progress. ' +
          'Do not call another tool. Reply now with your final answer, ' +
          'stating what you found, what you could not do, and what should happen next.',
      });
    }

    const body = {
      model: this.modelId,
      messages: msgs,
      max_tokens: this.maxTokens,
    };
    // Some models reject `temperature` outright (gpt-6-luna does, with an
    // opaque upstream_rejected). Only send it when explicitly enabled.
    if (this.sendTemperature) body.temperature = this.temperature;
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const raw = await res.text();
    let json;
    try { json = JSON.parse(raw); } catch { json = null; }
    this.lastRaw = json || raw;

    if (!res.ok) {
      const msg = json?.error?.message || json?.message || raw.slice(0, 200);
      if (process.env.TRS_DEBUG_BODY) {
        const b = JSON.parse(JSON.stringify(body));
        b.messages = b.messages.map((m) => ({ ...m, content: String(m.content ?? '').slice(0, 120) }));
        console.error('REQUEST BODY:', JSON.stringify(b).slice(0, 1800));
      }
      throw new Error(`MODEL_HTTP_${res.status}: ${msg}`);
    }

    const u = json.usage || {};
    this.usage.calls += 1;
    this.usage.in += u.prompt_tokens || 0;
    this.usage.out += u.completion_tokens || 0;

    const msg = json.choices?.[0]?.message || {};
    const call = msg.tool_calls?.[0];

    if (call) {
      const fn = call.function?.name;
      const key = byFn.get(fn);
      if (!key) {
        // A model cannot invent a capability. Refusing here is deliberate:
        // the executor would reject it anyway, but a silent pass-through
        // would make the failure look like a policy problem instead of a
        // model problem.
        throw new Error(`MODEL_CALLED_UNKNOWN_TOOL: ${fn}`);
      }
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); }
      catch { args = {}; }
      return { type: 'tool', tool: key, args };
    }

    const text = (msg.content || '').trim();
    return { type: 'final', text: text || '(no content)' };
  }
}