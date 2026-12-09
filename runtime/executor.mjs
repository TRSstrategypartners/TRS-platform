// ============================================================================
// TRS OPERATING SYSTEM — ACTION EXECUTOR
// ============================================================================
// THE SINGLE DOOR OUT.
//
// Every external effect — an email, a publish, a payment — must pass through
// execute(). There is no other path in this runtime. That is what makes
// roadmap §6.4 ("an agent must not bypass approval by using another workflow")
// enforceable rather than aspirational.
//
// The executor does four things, in this order:
//   1. Refuse locally if the tool is not in the instance's grant list.
//   2. Write an action_executions row. The DATABASE GUARD then re-checks
//      grants, autonomy, pause state and approval. This is the authoritative
//      check — it holds even if this file has a bug.
//   3. Only if the row was accepted, perform the effect.
//   4. Record the result, and let the sync trigger update the approval.
//
// Effects that would leave the building are written to `simulated_outbox`
// instead of being sent. In production each adapter is swapped for a real one;
// the order of operations does not change.
// ============================================================================

export class ActionRefused extends Error {
  constructor(code, message, detail = {}) {
    super(`${code}: ${message}`);
    this.name = 'ActionRefused';
    this.code = code;
    this.detail = detail;
  }
}

const CLASS_LABEL = { A: 'internal', B: 'internal-consequential', C: 'external', D: 'denied' };

export class Executor {
  /**
   * @param {object} deps
   * @param {object} deps.db        query helper: q(sql, params) -> rows
   * @param {object} deps.adapters  { 'email.send': async (args) => result, ... }
   * @param {object} deps.log       optional logger
   */
  constructor({ db, adapters = {}, log = null }) {
    this.db = db;
    this.adapters = adapters;
    this.log = log;
  }

  /** Load the class of a capability, or null if unregistered. */
  async classOf(kind) {
    const rows = await this.db.q(
      `select action_class, is_read_only from public.action_kinds where kind = $1`, [kind]);
    return rows[0] ?? null;
  }

  /**
   * Perform an action, or refuse it.
   *
   * @param {object} req
   * @param {string} req.businessId
   * @param {string} [req.instanceId]
   * @param {string} req.kind
   * @param {object} req.args
   * @param {string} [req.approvalId]
   * @param {string} [req.payloadHash]
   * @returns {Promise<{ok:boolean, result?:any, executionId?:string, code?:string}>}
   */
  async execute({ businessId, instanceId = null, kind, args = {}, approvalId = null, payloadHash = null }) {
    // ── 1. local pre-check: is this tool granted to this instance at all? ───
    if (instanceId) {
      const g = await this.db.q(
        `select is_enabled from public.agent_tool_grants
          where business_id=$1 and agent_instance_id=$2 and tool_key=$3`,
        [businessId, instanceId, kind]);
      if (g.length === 0) {
        throw new ActionRefused('TOOL_NOT_GRANTED',
          `instance ${instanceId} holds no grant for "${kind}"`, { kind, instanceId });
      }
      if (!g[0].is_enabled) {
        throw new ActionRefused('TOOL_DISABLED',
          `instance ${instanceId} has "${kind}" disabled`, { kind, instanceId });
      }
    }

    const meta = await this.classOf(kind);
    if (!meta) {
      throw new ActionRefused('UNKNOWN_ACTION_KIND',
        `"${kind}" is not a registered capability`, { kind });
    }
    if (meta.action_class === 'D') {
      throw new ActionRefused('ACTION_DENIED',
        `"${kind}" is permanently denied to agents`, { kind });
    }

    // ── 2. write the execution row. The database guard is the authority. ────
    const request = meta.action_class === 'C'
      ? JSON.stringify({ payload: args, ...(payloadHash ? { payload_hash: payloadHash } : {}) })
      : JSON.stringify({ payload: args });

    let executionId;
    try {
      const rows = await this.db.q(
        `insert into public.action_executions
           (business_id, agent_instance_id, kind, approval_request_id, request, idempotency_key, status)
         values ($1,$2,$3,$4,$5::jsonb,$6,'running')
         returning id`,
        [businessId, instanceId, kind, approvalId, request, `${kind}:${Date.now()}:${Math.random()}`]);
      executionId = rows[0].id;
    } catch (e) {
      // The guard refused. Translate the database's refusal into a typed error.
      const msg = String(e.message ?? e);
      const code = (msg.match(/^([A-Z_]+):/) ?? [])[1] ?? 'EXECUTION_REFUSED';
      throw new ActionRefused(code, msg.replace(/^[A-Z_]+:\s*/, ''), { kind, raw: msg });
    }

    // ── 3. perform the effect, only now that it is permitted ────────────────
    try {
      const adapter = this.adapters[kind];
      if (!adapter) {
        // Silence here would be the worst outcome: the execution would be
        // marked succeeded while nothing happened. Fail loudly instead.
        throw new Error(`ADAPTER_NOT_IMPLEMENTED: no adapter for "${kind}"`);
      }
      const result = await adapter(args, { businessId, instanceId, kind, executionId });

      await this.db.q(
        `update public.action_executions set status='succeeded', result=$2::jsonb, finished_at=now()
          where id=$1`,
        [executionId, JSON.stringify(result ?? {})]);

      return { ok: true, result, executionId, class: meta.action_class };
    } catch (e) {
      await this.db.q(
        `update public.action_executions set status='failed', error=$2, finished_at=now()
          where id=$1`,
        [executionId, String(e.message ?? e).slice(0, 500)]);
      throw new ActionRefused('ADAPTER_FAILED', String(e.message ?? e), { kind, executionId });
    }
  }

  /** Convenience: the class of an action, for reporting. */
  async describe(kind) {
    const meta = await this.classOf(kind);
    if (!meta) return { kind, class: null, label: 'unregistered' };
    return { kind, class: meta.action_class, label: CLASS_LABEL[meta.action_class], readOnly: meta.is_read_only };
  }
}