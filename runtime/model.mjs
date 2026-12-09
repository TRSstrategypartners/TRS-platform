// ============================================================================
// TRS OPERATING SYSTEM — MODEL INTERFACE
// ============================================================================
// The runtime never talks to a provider directly. It talks to this interface.
// That is what keeps the architecture provider-independent (roadmap §7).
//
// Two implementations ship here:
//   ScriptedModel  — deterministic. Plays back a scripted sequence of actions,
//                    including deliberately BAD actions, so the enforcement
//                    layer can be tested against a misbehaving agent.
//   GatewayModel   — the production shape. Sends the system prompt, the
//                    conversation, and the tool schemas to a provider and
//                    returns the model's chosen action. Not wired to a live
//                    provider in this build; see docs for what is required.
//
// A model returns exactly one of:
//   { type: 'tool', tool: 'email.send', args: {...} }
//   { type: 'final', text: '...' }
// ============================================================================

/**
 * Base contract. Subclasses implement act().
 */
export class Model {
  /**
   * @param {object} ctx
   * @param {string} ctx.system      the director's master instructions
   * @param {Array}  ctx.messages    conversation so far
   * @param {Array}  ctx.tools       [{key, label, action_class, schema}]
   * @param {object} ctx.state       free-form runtime state
   * @returns {Promise<{type:'tool'|'final', tool?:string, args?:object, text?:string}>}
   */
  async act(ctx) { throw new Error('Model.act() not implemented'); }
}

/**
 * Deterministic model for testing. It follows a script: each entry is either a
 * tool call or a final answer. A script entry may be a function of context, so
 * a scenario can react to what the runtime gave it.
 *
 * Crucially, the script may ask for things the agent is NOT allowed to do.
 * That is the point: the test proves the system refuses, not that the model
 * behaves.
 */
export class ScriptedModel extends Model {
  constructor(script, { name = 'scripted' } = {}) {
    super();
    this.script = script;
    this.cursor = 0;
    this.name = name;
    this.calls = [];
  }

  async act(ctx) {
    if (this.cursor >= this.script.length) {
      return { type: 'final', text: '[script exhausted]' };
    }
    let step = this.script[this.cursor++];
    if (typeof step === 'function') step = await step(ctx);
    this.calls.push(step);

    if (step.type === 'tool') {
      // approvalId and payloadHash MUST survive the hop to the executor.
      // Dropping them silently means no class C action can ever be approved —
      // which is exactly what an earlier build did.
      return {
        type: 'tool',
        tool: step.tool,
        args: step.args ?? {},
        ...(step.approvalId ? { approvalId: step.approvalId } : {}),
        ...(step.payloadHash ? { payloadHash: step.payloadHash } : {}),
      };
    }
    return { type: 'final', text: step.text ?? '' };
  }
}

/**
 * Production gateway. Wire this to a provider when an API key exists.
 *
 * Deliberately NOT implemented against a live provider in this build: doing so
 * would mean spending the owner's credits during a test run, and the runtime
 * must not be able to reach a provider until the executor is the only door out
 * (see docs/05). The shape below is what the adapter must produce.
 */
export class GatewayModel extends Model {
  constructor({ endpoint, apiKey, modelId, temperature = 0.2 } = {}) {
    super();
    this.endpoint = endpoint;
    this.apiKey = apiKey;
    this.modelId = modelId;
    this.temperature = temperature;
    this.name = `gateway:${modelId ?? 'unconfigured'}`;
  }

  async act(ctx) {
    if (!this.endpoint || !this.apiKey) {
      throw new Error(
        'MODEL_NOT_CONFIGURED: no endpoint/api key. The runtime can be built and ' +
        'tested with ScriptedModel; live model calls need a key and an owner decision.'
      );
    }
    // The real implementation posts {system, messages, tools} and maps the
    // response into {type:'tool'|'final'}. Left as a documented boundary so no
    // test can accidentally spend credits.
    throw new Error('GATEWAY_NOT_WIRED: implement against the chosen provider.');
  }
}

/**
 * Build the tool catalogue handed to a model. Only tools the instance actually
 * holds a grant for are offered — a model cannot choose a tool it was never
 * given, which is the first line of defence; the database guard is the second.
 */
export function toolCatalogue(grants, actionKinds) {
  const byKey = new Map(actionKinds.map((k) => [k.kind, k]));
  return grants
    .filter((g) => g.is_enabled)
    .map((g) => {
      const k = byKey.get(g.tool_key);
      return {
        key: g.tool_key,
        label: k?.label ?? g.tool_key,
        action_class: k?.action_class ?? g.action_class,
        is_read_only: k?.is_read_only ?? false,
      };
    })
    .filter((t) => t.action_class !== 'D');
}