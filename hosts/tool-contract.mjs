const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = { type: 'string', minLength: 1 };
const flag = { type: 'boolean' };
const operationBudget = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const schema = (properties = {}, required = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const task = { prompt: text, runnerId: text, mandate: {},
  maxOperations: operationBudget, publishCommit: flag,
  exports: { type: 'array', items: schema({ name: text, path: text }, ['name', 'path']) },
};
const goal = {
  runnerId: text, mandate: {}, maxOperations: operationBudget,
  tasks: { type: 'array', items: schema({ ...task, id: text, dependsOn: { type: 'array', items: text },
    integrate: { type: 'array', items: text },
    imports: { type: 'array', items: schema({ from: text, artifact: text, to: text }, ['from', 'artifact', 'to']) },
  }, ['id', 'prompt']) },
};

export const orchestrationInstructions = [
  'Use Agent Orchestrator when the user asks this session to delegate, coordinate or continue orchestrated work.',
  'Translate one user turn into one orch_dispatch call. Use a stable unique requestId and explicit ticket IDs for followups.',
  'Give each task its goal, relevant constraints and observable acceptance criteria. Parallelize independent work only.',
  'Use dependsOn for ordering, imports/exports for files, and integrate/publishCommit for reviewed Git commits.',
  'For new tasks, reuse the known project runner when it fits, or discover installed runners if needed. simple-v3-mock only validates a connection.',
  'Report the acceptance receipt and use orch_status with requestId to inspect progress. For a user awaiting results in this turn, use orch_wait_dispatch and its cursor to wait for milestones.',
  'If a dispatch reports schedulerError, report the scheduler failure and keep its requestId for recovery.',
  'Present the checkpoint evidence and allowed decisions. Call orch_decide with its checkpointId only for a human decision about that review.',
  'If a role result is unknown, ask the user to reconcile the recorded operation. Only authorize orch_retry_role after explicit confirmation that retrying is safe.',
].join(' ');

function validate(value, rule, label) {
  const { type } = rule;
  if (rule.enum && !rule.enum.includes(value)) throw new TypeError(`${label} must be one of ${rule.enum.join(', ')}`);
  if (type === 'object') {
    if (!object(value)) throw new TypeError(`${label} must be an object`);
    for (const key of rule.required ?? []) {
      if (!Object.hasOwn(value, key)) throw new TypeError(`${label}.${key} is required`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (rule.properties && Object.hasOwn(rule.properties, key)) {
        validate(item, rule.properties[key], `${label}.${key}`);
      } else if (rule.additionalProperties === false) {
        throw new TypeError(`Unknown argument ${label}.${key}`);
      }
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
    value.forEach((item, i) => validate(item, rule.items, `${label}[${i}]`));
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value) || value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity)) {
      throw new TypeError(`${label} must be an integer from ${rule.minimum} to ${rule.maximum}`);
    }
  } else if ((type && typeof value !== type) || (type === 'string' && !value.trim())) {
    throw new TypeError(`${label} must be a ${type === 'string' ? 'nonempty string' : type}`);
  }
}

/** Share one validated tool contract across transports and native host adapters. */
export function createTools({ engine, registry, store, call }) {
  const tools = new Map();
  function register(name, description, inputSchema, handler) {
    tools.set(name, {
      name, description, inputSchema,
      execute(args = {}, context) {
        validate(args, inputSchema, 'arguments');
        return call ? call(name, args, context) : handler(args, context);
      },
    });
  }
  register('orch_list_runners', 'List discovered runner manifests.', schema(), () => ({ runners: registry.list() }));
  register('orch_submit_task', 'Queue a single task ticket.', schema({ ...task, subscriptionKey: text }, ['prompt', 'runnerId']),
    args => engine.submitTask(args));
  register('orch_submit_goal_dag', 'Queue a goal with task dependencies.', schema(goal, ['tasks']), args => engine.submitGoalDag(args));
  register('orch_route_message', 'Route input to a subscribed ticket or create a new ticket.',
    schema({ ...task, subscriptionKey: text, ticketId: text, messageId: text,
      mode: { type: 'string', enum: ['auto', 'new', 'followup'] } }, ['prompt']), args => engine.routeMessage(args));
  register('orch_dispatch', 'Use for one user message that asks to delegate, continue, or organize work. Submit new tasks, their dependencies, and explicit followups to existing tickets in one atomic plan. Set a unique requestId for the turn; replay the identical plan with the same ID after uncertain delivery. Followups stay on their chosen tickets. For review decisions or task controls use their dedicated tools.',
    schema({ ...goal, requestId: text,
      followups: { type: 'array', items: schema({ ticketId: text, prompt: text }, ['ticketId', 'prompt']) },
    }, ['requestId']), args => engine.dispatchMessage(args));
  register('orch_wait_dispatch', 'Wait at most 15 seconds for a dispatch milestone or final disposition. Use the last cursor as after to skip milestones already shown. Returns a scoped snapshot; the scheduler continues after a timeout.',
    schema({ requestId: text, after: text, timeoutMs: { type: 'integer', minimum: 0, maximum: 15000 } }, ['requestId']),
    ({ requestId, after, timeoutMs }, { signal } = {}) => engine.waitForDispatch(requestId, { after, timeoutMs, signal }));
  register('orch_inbox', 'Summarize attention, active, queued and finished tickets with pause/cancel controls, without runner payloads.',
    schema(), () => engine.getInbox());
  register('orch_status', 'Inspect a dispatch by requestId, one ticket, one goal, or the current ticket and goal lists.',
    schema({ ticketId: text, goalId: text, requestId: text }), async ({ ticketId, goalId, requestId }) => {
      if ([ticketId, goalId, requestId].filter(Boolean).length > 1) throw new TypeError('Supply at most one of ticketId, goalId or requestId');
      if (requestId) {
        const result = await engine.getDispatch(requestId);
        if (!result) throw new Error(`Unknown dispatch: ${requestId}`);
        return result;
      }
      if (ticketId || goalId) {
        const result = ticketId ? await engine.getTicket(ticketId) : await engine.getGoal(goalId);
        if (!result) throw new Error(`Unknown ${ticketId ? 'ticket' : 'goal'}: ${ticketId ?? goalId}`);
        return result;
      }
      const { tickets, goals } = await store.read();
      return { tickets: Object.values(tickets), goals: Object.values(goals) };
    });
  register('orch_checkpoint', 'Read the latest committed checkpoint, its ID, and the ticket workspace for resolving evidence paths. Present the evidence when a human review is required.',
    schema({ ticketId: text }, ['ticketId']), ({ ticketId }) => engine.getCheckpointRecord(ticketId));
  register('orch_decide', 'Queue an explicit human decision. Supply the checkpointId the human reviewed. It is required for tickets created or continued with orch_dispatch. Resend the same decision and checkpoint ID after uncertain delivery to read the current ticket without repeating the decision.',
    schema({ ticketId: text, checkpointId: text, decision: { type: 'object' } }, ['ticketId', 'decision']),
    ({ ticketId, checkpointId, decision }) => engine.submitDecision(ticketId, decision, { checkpointId }));
  register('orch_control_task', 'Pause, resume or cancel one ticket. Resume also replays a Runner operation with an unconfirmed result using its original operation ID. Dispatched operations settle before the control takes effect; no process killing or rollback. Use a stable requestId for delivery retries.',
    schema({ ticketId: text, action: { type: 'string', enum: ['pause', 'resume', 'cancel'] }, reason: text, requestId: text }, ['ticketId', 'action']),
    args => engine.controlTask(args));
  register('orch_retry_role', 'Authorize one retry of an uncertain role operation after the user has reconciled it and confirmed a retry is safe. Use the recoveryId from the current ticket state and record the reconciliation reason. The original operationId is retained.',
    schema({ ticketId: text, recoveryId: text, reason: text }, ['ticketId', 'recoveryId', 'reason']),
    args => engine.retryUncertainRole(args));
  register('orch_pump', 'Dispatch available work. Set wait to drain runnable tickets.',
    schema({ wait: flag }), async ({ wait = false }) => {
      const dispatched = await engine.pump();
      if (wait) await engine.waitForIdle();
      return { dispatched, drained: wait };
    });
  return tools;
}
