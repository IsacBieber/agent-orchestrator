import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { stringifyJson } from '../read-json.mjs';
import { artifactName, artifactPath, validateExports, publishArtifacts, materializeImports } from './artifacts.mjs';

const terminal = new Set(['completed', 'failed', 'handback', 'blocked', 'cancelled']);
const closedToFollowups = new Set(['failed', 'handback', 'blocked', 'cancelled']);
const runnerBindingMessage = id => `Runner binding changed for ${id}. Restore its previous manifest or start a new ticket.`;

function lookup(records, key) {
  return Object.hasOwn(records, key) ? records[key] : undefined;
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a nonempty string`);
  return value;
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

function addTicket(state, input, { goalId = null, dependsOn = [] } = {}) {
  const ticket = {
    id: randomUUID(),
    ...input,
    goalId,
    dependsOn,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'queued',
    outcome: null,
    ticketModels: {},
    followups: [],
    turn: ++state.turn,
  };
  state.tickets[ticket.id] = ticket;
  return ticket;
}

function bindSubscription(state, key, ticketId) {
  Object.defineProperty(state.subscriptions, key, {
    value: { ticketId }, enumerable: true, configurable: true, writable: true,
  });
}

function addNotice(state, ticketId, notice) {
  state.notices.push({
    ...notice,
    id: randomUUID(),
    ticketId,
    quiet: notice.quiet ?? true,
    createdAt: new Date().toISOString(),
  });
}

function settleDispatchFollowup(state, message, status) {
  if (!message?.dispatchFollowup) return;
  const { requestId, index } = message.dispatchFollowup;
  const entry = state.dispatchReceipts[requestId].followupStates[index];
  entry.status = status;
  entry.settledAt = new Date().toISOString();
}

function takePendingInputs(state, ticket, operation, dispatchStatus) {
  const inputs = {
    followups: ticket.followups.splice(0),
    ...(ticket.activeFollowup ? { activeFollowup: ticket.activeFollowup } : {}),
    ...(Object.hasOwn(ticket, 'decision') ? { decision: ticket.decision } : {}),
    ...(operation?.decision ? { inFlightDecision: operation.decision } : {}),
  };
  for (const message of inputs.followups) settleDispatchFollowup(state, message, dispatchStatus);
  settleDispatchFollowup(state, inputs.activeFollowup, dispatchStatus);
  delete ticket.activeFollowup;
  delete ticket.decision;
  return inputs;
}

function holdPausedInputs(state, ticket, operation) {
  ticket.heldInputs = takePendingInputs(state, ticket, operation, 'held');
  delete ticket.pause;
  if (ticket.heldInputs.followups.length || ticket.heldInputs.activeFollowup || ticket.heldInputs.decision) {
    addNotice(state, ticket.id, { code: 'PAUSED_INPUTS_HELD', quiet: false,
      message: 'Paused ticket ended without success; pending inputs were retained, not promoted. Submit replacement work only with explicit intent' });
  }
}

function cancelAtBoundary(state, ticket, operation, settledAs) {
  const request = ticket.cancelRequest;
  ticket.cancellation = {
    ...request, effectiveAt: new Date().toISOString(),
    ...(operation ? { operationId: operation.id, operationKind: operation.kind, settledAs } : {}),
  };
  ticket.cancelledInputs = takePendingInputs(state, ticket, operation, 'cancelled');
  delete ticket.operation;
  delete ticket.pause;
  delete ticket.cancelRequest;
  delete ticket.runnerBindingIssue;
  ticket.status = 'cancelled';
  ticket.outcome ??= 'cancelled';
  ticket.updatedAt = ticket.cancellation.effectiveAt;
  ticket.turn = ++state.turn;
  addNotice(state, ticket.id, { code: 'TASK_CANCELLED', quiet: false,
    message: operation ? `Cancellation effective after ${operation.kind} settled as ${settledAs}; earlier side effects are not undone` : 'Task cancelled before its next operation' });
}

function hasPendingRoleRecovery(ticket) {
  return ticket.uncertainRole || ticket.operation?.retryAuthorized;
}

function cancelUncertainRole(state, ticket) {
  const { operation, uncertainRole } = ticket;
  delete ticket.uncertainRole;
  delete ticket.roleRequest;
  cancelAtBoundary(state, ticket, operation, 'operation_unknown');
  if (uncertainRole) ticket.cancellation.uncertainRole = uncertainRole;
}

function pendingRunnerResult(ticket) {
  return ticket.runnerResultUnknown ?? ticket.runnerTimeout;
}

function clearPendingRunnerResult(ticket) {
  delete ticket.runnerResultUnknown;
  delete ticket.runnerTimeout;
}

function cancelUnconfirmedRunner(state, ticket) {
  const { operation, runnerTimeout, runnerResultUnknown } = ticket;
  clearPendingRunnerResult(ticket);
  cancelAtBoundary(state, ticket, operation, 'runner_result_unknown');
  if (runnerTimeout) ticket.cancellation.runnerTimeout = runnerTimeout;
  if (runnerResultUnknown) ticket.cancellation.runnerResultUnknown = runnerResultUnknown;
}

function orderDag(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) throw new TypeError('A goal requires at least one task');
  const nodes = new Map();
  for (const task of tasks) {
    requireObject(task, 'Task');
    const id = requireText(task.id, 'Task ID');
    if (nodes.has(id)) throw new Error(`Duplicate task ID: ${id}`);
    const dependsOn = task.dependsOn === undefined ? [] : task.dependsOn;
    if (!Array.isArray(dependsOn) || new Set(dependsOn).size !== dependsOn.length) {
      throw new TypeError(`Invalid dependencies for task ${id}`);
    }
    nodes.set(id, { task, dependsOn, remaining: dependsOn.length, dependents: [] });
  }
  for (const [id, node] of nodes) {
    for (const dependencyId of node.dependsOn) {
      const dependency = nodes.get(dependencyId);
      if (!dependency) throw new Error(`Unknown dependency ${dependencyId} for task ${id}`);
      dependency.dependents.push(node);
    }
  }
  const ordered = [...nodes.values()].filter(node => node.remaining === 0);
  for (let index = 0; index < ordered.length; index++) {
    for (const dependent of ordered[index].dependents) {
      if (--dependent.remaining === 0) ordered.push(dependent);
    }
  }
  if (ordered.length !== nodes.size) throw new Error('Goal dependencies contain a cycle');
  return ordered;
}

function nextOperation(ticket, state) {
  if (pendingRunnerResult(ticket) || ticket.uncertainRole || (ticket.operation?.retryAuthorized && ticket.pause)) return undefined;
  if (ticket.operation) return ticket.operation.kind;
  if (ticket.pause || ticket.cancelRequest) return undefined;
  switch (ticket.status) {
    case 'queued':
      return ticket.dependsOn.every(id => state.tickets[id].outcome === 'completed') ? 'start' : undefined;
    case 'running':
      return 'step';
    case 'needs_role':
      return 'role';
    case 'awaiting_human':
      if (Object.hasOwn(ticket, 'decision')) return 'decide';
      if (ticket.activeFollowup) return undefined;
      return ticket.followups.length ? 'followup' : undefined;
    case 'completed':
      return ticket.followups.length ? 'followup' : undefined;
  }
}

const checkpointIdentity = ticket => `${ticket.id}:${ticket.turn}`;
const milestoneIdentity = milestone => createHash('sha256').update(JSON.stringify(milestone)).digest('base64url').slice(0, 22);

function attentionMilestone(state, ticket) {
  if (ticket.runnerBindingIssue) return { status: 'runner_binding_changed', detectedAt: ticket.runnerBindingIssue.detectedAt };
  const unconfirmed = pendingRunnerResult(ticket);
  if (unconfirmed) return { status: 'runner_result_unknown', operationId: unconfirmed.operationId, detectedAt: unconfirmed.detectedAt };
  if (ticket.uncertainRole) return { status: 'operation_unknown', recoveryId: ticket.uncertainRole.recoveryId,
    operationId: ticket.uncertainRole.operationId };
  if (ticket.pause?.effectiveAt && !ticket.operation) return { status: 'paused', effectiveAt: ticket.pause.effectiveAt };
  if (ticket.status === 'awaiting_human' && !nextOperation(ticket, state) && !ticket.cancelRequest) {
    return { status: 'awaiting_human', checkpointId: checkpointIdentity(ticket) };
  }
}

function promote(state, source, message, prompt = message.prompt) {
  const { subscriptionKey, ...input } = message;
  const ticket = addTicket(state, { ...input, prompt });
  if (lookup(state.subscriptions, message.subscriptionKey)?.ticketId === source.id) {
    bindSubscription(state, message.subscriptionKey, ticket.id);
  }
  return ticket;
}

function canPromoteFollowup(message) {
  return !message.dispatchFollowup && !message.targetPinned;
}

function promoteQueuedFollowups(state, source, replacements = new Map()) {
  for (const message of source.followups.splice(0)) {
    if (!canPromoteFollowup(message)) {
      source.heldInputs ??= { followups: [] };
      source.heldInputs.followups.push(message);
      settleDispatchFollowup(state, message, 'held');
      continue;
    }
    const replacement = replacements.get(message.subscriptionKey);
    if (replacement) replacement.followups.push(message);
    else replacements.set(message.subscriptionKey, promote(state, source, message));
  }
}

function persistGoal(state, ordered, { bindCheckpoints = false } = {}) {
  const id = randomUUID();
  const tickets = new Map();
  for (const { task, dependsOn, input, imports, integrate } of ordered) {
    const bound = imports.map(spec => ({ ...spec, from: tickets.get(spec.from) }));
    const ticket = addTicket(state, { ...input, ...(bindCheckpoints ? { bindCheckpoints } : {}),
      ...(bound.length ? { imports: bound } : {}),
      ...(integrate.length ? { integrate: integrate.map(from => tickets.get(from)) } : {}) },
    { goalId: id, dependsOn: dependsOn.map(key => tickets.get(key)) });
    tickets.set(task.id, ticket.id);
  }
  const record = { id, ticketIds: Object.fromEntries(tickets) };
  state.goals[id] = record;
  return record;
}

function summarizeTicket(state, ticket, defaultMaxOperations) {
  return {
    id: ticket.id, prompt: ticket.prompt.slice(0, 160), runnerId: ticket.runnerId,
    status: ticket.status, goalId: ticket.goalId,
    waitingOn: ticket.dependsOn.filter(id => state.tickets[id].outcome !== 'completed'),
    ...(ticket.cancelRequest ? { control: 'cancelling' } : ticket.pause ? { control: ticket.pause.effectiveAt ? 'paused' : 'pausing' } : {}),
    ...(ticket.cancellation ? { cancelledInputs: ticket.cancelledInputs.followups.length + (ticket.cancelledInputs.activeFollowup ? 1 : 0) } : {}),
    ...(ticket.heldInputs ? { heldInputs: ticket.heldInputs.followups.length + (ticket.heldInputs.activeFollowup ? 1 : 0) } : {}),
    operations: ticket.operationCount ?? 0, maxOperations: ticket.maxOperations ?? defaultMaxOperations,
    pendingFollowups: ticket.followups.length + (ticket.activeFollowup ? 1 : 0),
    ...(ticket.operation ? { operation: ticket.operation.kind } : {}),
    ...(ticket.uncertainRole ? { uncertainRole: ticket.uncertainRole } : {}),
    ...(ticket.runnerTimeout ? { runnerTimeout: ticket.runnerTimeout } : {}),
    ...(ticket.runnerResultUnknown ? { runnerResultUnknown: ticket.runnerResultUnknown } : {}),
    ...(ticket.runnerBindingIssue ? { runnerBindingIssue: ticket.runnerBindingIssue } : {}),
    ...(ticket.error ? { error: ticket.error } : {}),
    ...(ticket.workspace ? { workspace: ticket.workspace.path } : {}),
    ...(ticket.updatedAt ? { updatedAt: ticket.updatedAt } : {}),
  };
}

function blockDependents(state) {
  let changed = 0;
  for (const ticket of Object.values(state.tickets)) {
    if (ticket.status !== 'queued' || ticket.operation) continue;
    const blockedBy = ticket.dependsOn.find(id => closedToFollowups.has(state.tickets[id].outcome));
    if (!blockedBy) continue;
    ticket.status = ticket.outcome = 'blocked';
    changed++;
    ticket.blockedBy = blockedBy;
    ticket.updatedAt = new Date().toISOString();
    ticket.turn = ++state.turn;
    addNotice(state, ticket.id, { code: 'DEPENDENCY_BLOCKED', message: `Dependency ${blockedBy} did not complete` });
    if (ticket.pause) holdPausedInputs(state, ticket);
    else promoteQueuedFollowups(state, ticket);
  }
  return changed;
}

/** Persist and advance task tickets and goal DAGs through the runner SPI. */
export class OrchestratorEngine {
  #store;
  #registry;
  #workspaces;
  #router;
  #roleExecutor;
  #roleBackendIdentity;
  #roleReplaySafe;
  #slots;
  #maxOperations;
  #autoPump;
  #clientOptions;
  #dispatchTail = Promise.resolve();
  #dispatchObservers = new Set();
  #unsubscribeDispatchUpdates;
  #inFlight = new Map();
  #finished = 0;
  #backgroundError;
  #stopError;

  constructor({
    store, registry, workspaceManager, roleRouter, roleExecutor, roleBackendIdentity, roleReplaySafe = () => false, maxConcurrency = 2,
    autoPump = true, clientOptions, maxOperations = 200,
  }) {
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError('maxConcurrency must be a positive integer');
    }
    if (!Number.isSafeInteger(maxOperations) || maxOperations < 1) throw new RangeError('maxOperations must be a positive integer');
    this.#maxOperations = maxOperations;
    if (typeof roleExecutor !== 'function') throw new TypeError('roleExecutor must be a function');
    if (roleBackendIdentity !== undefined && typeof roleBackendIdentity !== 'function') throw new TypeError('roleBackendIdentity must be a function');
    if (typeof roleReplaySafe !== 'function') throw new TypeError('roleReplaySafe must be a function');
    this.#store = store;
    this.#registry = registry;
    this.#workspaces = workspaceManager;
    this.#router = roleRouter;
    this.#roleExecutor = roleExecutor;
    this.#roleBackendIdentity = roleBackendIdentity;
    this.#roleReplaySafe = roleReplaySafe;
    this.#slots = maxConcurrency;
    this.#autoPump = autoPump;
    this.#clientOptions = clientOptions;
  }

  /** Persist a queued ticket and optionally subscribe a conversation key to it. */
  async submitTask(task) {
    if (task?.integrate !== undefined) throw new TypeError('Commit integration is only supported in goal DAG tasks');
    if (task?.imports !== undefined) throw new TypeError('Imports are only supported in goal DAG tasks');
    requireObject(task, 'Task input');
    const input = this.#taskInput(JSON.parse(stringifyJson(task)));
    const key = task.subscriptionKey;
    if (key !== undefined) requireText(key, 'Subscription key');
    const ticket = await this.#store.update(state => {
      const created = addTicket(state, input);
      if (key !== undefined) bindSubscription(state, key, created.id);
      return created;
    });
    this.#kick();
    return ticket;
  }

  /** Persist an entire goal and its DAG in one update. Dependency IDs are goal-local. */
  async submitGoalDag(goal) {
    requireObject(goal, 'Goal');
    const ordered = this.#prepareGoal(JSON.parse(stringifyJson(goal)));
    const created = await this.#store.update(state => persistGoal(state, ordered));
    this.#kick();
    return created;
  }

  #prepareGoal(goal) {
    requireObject(goal, 'Goal');
    const ordered = orderDag(goal.tasks).map(node => ({
      ...node,
      input: this.#taskInput(node.task, goal),
    }));
    const nodes = new Map(ordered.map(node => [node.task.id, node]));
    for (const node of ordered) {
      const imports = node.task.imports ?? [];
      if (!Array.isArray(imports) || imports.length > 32) throw new TypeError('Imports must be an array with at most 32 entries');
      node.integrate = node.task.integrate ?? [];
      if (!Array.isArray(node.integrate) || node.integrate.length > 32 || new Set(node.integrate).size !== node.integrate.length) throw new TypeError('Invalid integrate dependency list');
      for (const from of node.integrate) {
        if (!node.dependsOn.includes(from) || !nodes.get(from)?.input.publishCommit) throw new Error('Integration requires a direct dependency with publishCommit: true');
      }
      node.imports = imports.map(spec => {
        requireObject(spec, 'Import');
        if (Object.keys(spec).some(key => !['from', 'artifact', 'to'].includes(key))) throw new TypeError('Unknown import field');
        if (!node.dependsOn.includes(spec.from)) throw new Error('An artifact import must name a direct dependency');
        const artifact = artifactName(spec.artifact);
        if (!nodes.get(spec.from).input.exports?.some(item => item.name === artifact)) throw new Error(`Dependency does not export ${artifact}`);
        return { from: spec.from, artifact, to: artifactPath(spec.to) };
      });
    }
    return ordered;
  }

  /** Link a conversation key to an existing ticket. */
  async subscribe(key, ticketId) {
    requireText(key, 'Subscription key');
    return this.#store.update(state => {
      this.#requireTicket(state, ticketId);
      bindSubscription(state, key, ticketId);
      return state.subscriptions[key];
    });
  }

  /** Route explicit new tasks or followups; optional message IDs deduplicate ingress retries. */
  async routeMessage(message) {
    requireObject(message, 'Message');
    requireText(message.prompt, 'Prompt');
    const { subscriptionKey: key, ticketId, messageId, mode = 'auto' } = message;
    if (key !== undefined) requireText(key, 'Subscription key');
    if (ticketId !== undefined) requireText(ticketId, 'Ticket ID');
    if (messageId !== undefined) requireText(messageId, 'Message ID');
    if (!['auto', 'new', 'followup'].includes(mode)) throw new TypeError('Mode must be auto, new, or followup');
    if (mode === 'new' && ticketId !== undefined) throw new TypeError('A new task cannot target a ticket');
    // Include the exact caller input, not subscription defaults which can change after delivery.
    const receiptKey = JSON.stringify([key ?? null, messageId]);
    const payload = JSON.parse(stringifyJson({ ...message, mode }));
    const routed = await this.#store.update(state => {
      const receipt = messageId === undefined ? undefined : lookup(state.messageReceipts ?? {}, receiptKey);
      if (receipt) {
        if (!isDeepStrictEqual(receipt.payload, payload)) throw new Error('Message ID already used with different input');
        return receipt.result;
      }
      const targetId = ticketId ?? (key === undefined ? undefined : lookup(state.subscriptions, key)?.ticketId);
      const target = targetId === undefined ? undefined : lookup(state.tickets, targetId);
      if (ticketId !== undefined && !target) throw new Error(`Unknown ticket: ${ticketId}`);
      const targetPinned = mode === 'followup' || ticketId !== undefined;
      if (targetPinned && (!target || target.cancelRequest || closedToFollowups.has(target.status))) {
        throw new Error('Followup requires an existing ticket open to followups');
      }
      const input = this.#taskInput(payload, mode === 'new' ? {} : target);
      let result;
      if (mode !== 'new' && target && !target.cancelRequest && !closedToFollowups.has(target.status)) {
        target.followups.push({ ...input, subscriptionKey: key, ...(targetPinned ? { targetPinned } : {}) });
        if (targetPinned) state.version = Math.max(state.version, 5);
        target.updatedAt = new Date().toISOString();
        if (key !== undefined) bindSubscription(state, key, target.id);
        result = { kind: 'followup', ticketId: target.id };
      } else {
        const ticket = addTicket(state, input);
        if (key !== undefined) bindSubscription(state, key, ticket.id);
        result = { kind: 'ticket', ticketId: ticket.id };
      }
      if (messageId !== undefined) {
        state.messageReceipts ??= {};
        state.messageReceipts[receiptKey] = { payload, result, receivedAt: new Date().toISOString() };
      }
      return result;
    });
    this.#kick();
    return routed;
  }

  /** Commit the complete plan for one chat message, including its stable receipt. */
  async dispatchMessage(input) {
    requireObject(input, 'Dispatch');
    const payload = JSON.parse(stringifyJson(input));
    const { requestId, tasks = [], followups = [] } = payload;
    requireText(requestId, 'Dispatch request ID');
    if (!Array.isArray(tasks) || !Array.isArray(followups) || !tasks.length && !followups.length) {
      throw new TypeError('Dispatch requires at least one task or followup');
    }
    const result = await this.#store.update(state => {
      const receipts = state.dispatchReceipts ?? {};
      const existing = lookup(receipts, requestId);
      if (existing) {
        if (!isDeepStrictEqual(existing.payload, payload)) throw new Error('Dispatch request ID already used with different input');
        return existing.acceptance;
      }

      const ordered = tasks.length ? this.#prepareGoal(payload) : [];
      const seenTargets = new Set();
      const targets = followups.map(followup => {
        requireObject(followup, 'Followup');
        const ticketId = requireText(followup.ticketId, 'Followup ticket ID');
        if (seenTargets.has(ticketId)) throw new Error(`Combine followups for ticket ${ticketId} into one prompt`);
        seenTargets.add(ticketId);
        const ticket = this.#requireTicket(state, ticketId);
        if (ticket.cancelRequest || closedToFollowups.has(ticket.status)) throw new Error(`Ticket ${ticketId} is closed to followups`);
        if (Object.hasOwn(ticket, 'decision') || ticket.operation?.kind === 'decide') {
          throw new Error(`Ticket ${ticketId} is processing a decision; wait for it before sending a followup`);
        }
        return { ticket, prompt: requireText(followup.prompt, 'Followup prompt') };
      });

      const acceptedAt = new Date().toISOString();
      const goal = ordered.length ? persistGoal(state, ordered, { bindCheckpoints: true }) : null;
      for (const [index, { ticket, prompt }] of targets.entries()) {
        ticket.followups.push({ ...this.#taskInput({ prompt }, ticket), dispatchFollowup: { requestId, index } });
        ticket.bindCheckpoints = true;
        ticket.updatedAt = acceptedAt;
      }
      const acceptance = { requestId, acceptedAt, goalId: goal?.id ?? null,
        ticketIds: goal?.ticketIds ?? {}, followupTicketIds: targets.map(({ ticket }) => ticket.id) };
      const followupStates = targets.map(() => ({ status: 'queued' }));
      // Older engines must not promote explicitly targeted followups into a different ticket.
      state.version = Math.max(state.version, 3);
      state.dispatchReceipts = receipts;
      Object.defineProperty(receipts, requestId, { value: { payload, acceptance, followupStates }, enumerable: true });
      return acceptance;
    });
    this.#kick();
    return result;
  }

  /** Inspect only tickets named by this dispatch and the disposition of its own followups. */
  async getDispatch(requestId) {
    return this.#dispatchSnapshot(await this.#store.read(), requestId);
  }

  #dispatchSnapshot(state, requestId) {
    const record = lookup(state.dispatchReceipts ?? {}, requestId);
    if (!record) return undefined;
    const { acceptance, followupStates } = record;
    const milestones = [];
    let unsettled = 0;
    const tasks = Object.fromEntries(Object.entries(acceptance.ticketIds).map(([taskId, ticketId]) => {
      const ticket = state.tickets[ticketId];
      if (!ticket.outcome) unsettled++;
      const milestone = ticket.outcome ? { status: ticket.outcome } : attentionMilestone(state, ticket);
      if (milestone) milestones.push({ kind: 'task', taskId, ticketId, ...milestone });
      return [taskId, { ...summarizeTicket(state, ticket, this.#maxOperations), outcome: ticket.outcome }];
    }));
    const followups = acceptance.followupTicketIds.map((ticketId, index) => {
      const ticket = state.tickets[ticketId];
      const entry = followupStates[index];
      if (!entry.settledAt) unsettled++;
      const attention = entry.settledAt ? undefined : attentionMilestone(state, ticket);
      const milestone = entry.settledAt ? { status: entry.status } : attention;
      if (milestone) milestones.push({ kind: 'followup', ticketId, ...milestone,
        ...(attention && entry.status === 'queued' && attention.status === 'awaiting_human' ? { status: 'waiting_for_prior_review' } : {}),
      });
      return { ...entry, ticket: summarizeTicket(state, ticket, this.#maxOperations) };
    });
    const cursor = ['v1', ...milestones.map(milestoneIdentity)].join('.');
    return { ...acceptance, tasks, followups, milestones, settled: unsettled === 0, cursor,
      ...(unsettled && this.#backgroundError ? { schedulerError: this.#backgroundError.message } : {}) };
  }

  /** Wait briefly for a milestone from this dispatch. Ordinary runner progress stays quiet. */
  async waitForDispatch(requestId, { after, timeoutMs = 10_000, signal } = {}) {
    requireText(requestId, 'Dispatch request ID');
    if (after !== undefined && (typeof after !== 'string' || !/^v1(?:\.[A-Za-z0-9_-]{22})*$/.test(after))) {
      throw new TypeError('Invalid dispatch cursor');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 15_000) {
      throw new RangeError('Dispatch wait timeout must be an integer from 0 to 15000 ms');
    }
    signal?.throwIfAborted();
    const deadline = performance.now() + timeoutMs;
    const observed = new Set(after?.split('.').slice(1));
    let latest;
    let wake;
    let expired = false;
    // Subscribe before reading, so a commit made while the initial read is pending is visible.
    const unsubscribe = timeoutMs > 0 && typeof this.#store.subscribeToCommits === 'function'
      ? this.#observeDispatchSnapshots(state => {
        if (state) latest = state;
        wake?.();
      })
      : undefined;
    const timer = unsubscribe ? setTimeout(() => {
      expired = true;
      wake?.();
    }, Math.max(1, Math.ceil(deadline - performance.now()))) : undefined;
    const abort = () => wake?.();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      let state;
      while (true) {
        if (!unsubscribe || !state) state = await this.#store.read();
        signal?.throwIfAborted();
        state = latest ?? state;
        latest = undefined;
        const dispatch = this.#dispatchSnapshot(state, requestId);
        if (!dispatch) throw new Error(`Unknown dispatch: ${requestId}`);
        const reached = dispatch.settled || dispatch.cursor.split('.').slice(1).some(id => !observed.has(id));
        const remaining = deadline - performance.now();
        if (reached || dispatch.schedulerError !== undefined || expired || remaining <= 0) {
          const result = { ...dispatch, timedOut: !reached && dispatch.schedulerError === undefined };
          // Waiters may have read the same committed snapshot. Give each caller its own result.
          return unsubscribe ? structuredClone(result) : result;
        }
        if (unsubscribe) await new Promise(resolve => { wake = resolve; });
        else await delay(Math.min(remaining, 250), undefined, { signal });
      }
    } finally {
      clearTimeout(timer);
      unsubscribe?.();
      signal?.removeEventListener('abort', abort);
    }
  }

  #observeDispatchSnapshots(listener) {
    this.#unsubscribeDispatchUpdates ??= this.#store.subscribeToCommits(content => {
      // Parse once for all active waits, and never parse a commit solely for idle clients.
      const state = JSON.parse(content);
      for (const notify of this.#dispatchObservers) notify(state);
    });
    this.#dispatchObservers.add(listener);
    return () => {
      this.#dispatchObservers.delete(listener);
      if (this.#dispatchObservers.size === 0) {
        this.#unsubscribeDispatchUpdates();
        this.#unsubscribeDispatchUpdates = undefined;
      }
    };
  }

  /** A small read-only projection: attention first, no opaque runner tokens or role payloads. */
  async getInbox() {
    const state = await this.#store.read();
    const groups = { attention: [], active: [], queued: [], done: [] };
    for (const ticket of Object.values(state.tickets).sort((a, b) => b.turn - a.turn)) {
      const pending = nextOperation(ticket, state);
      let group = 'active';
      if (ticket.status === 'cancelled' || (ticket.status === 'completed' && !ticket.operation && !ticket.followups.length && !ticket.activeFollowup && !ticket.cancelRequest)) group = 'done';
      else if (ticket.runnerBindingIssue) group = 'attention';
      else if (ticket.cancelRequest) group = 'active';
      else if (pendingRunnerResult(ticket) || ticket.uncertainRole || ticket.pause?.effectiveAt) group = 'attention';
      else if ((ticket.status === 'awaiting_human' && !pending) || closedToFollowups.has(ticket.status)) group = 'attention';
      else if (ticket.status === 'queued' && !ticket.operation) group = 'queued';
      groups[group].push(summarizeTicket(state, ticket, this.#maxOperations));
    }
    return { maxConcurrency: this.#slots, counts: Object.fromEntries(
      Object.entries(groups).map(([name, tickets]) => [name, tickets.length])), ...groups };
  }

  /** Persist per-ticket scheduler controls. Already dispatched operations settle (or replay) first. */
  async controlTask(input) {
    requireObject(input, 'Task control');
    const { ticketId, action, reason, requestId } = input;
    requireText(ticketId, 'Ticket ID');
    if (!['pause', 'resume', 'cancel'].includes(action)) throw new TypeError('Action must be pause, resume, or cancel');
    if (reason !== undefined) requireText(reason, 'Reason');
    if (requestId !== undefined) requireText(requestId, 'Request ID');
    const receiptKey = JSON.stringify([ticketId, requestId]);
    const payload = { action, ...(reason === undefined ? {} : { reason }) };
    const updated = await this.#store.update(state => {
      const ticket = this.#requireTicket(state, ticketId);
      const receipt = requestId === undefined ? undefined : lookup(state.controlReceipts ?? {}, receiptKey);
      if (receipt) {
        if (!isDeepStrictEqual(receipt.payload, payload)) throw new Error('Request ID already used with different task control');
        return ticket; // Report current truth, without reapplying an old intent over a newer control.
      }
      const remember = () => {
        // Version-1 hosts must fail closed rather than ignore a durable scheduler pause/cancel.
        state.version = Math.max(state.version, 2);
        if (requestId !== undefined) {
          state.controlReceipts ??= {};
          state.controlReceipts[receiptKey] = { payload, receivedAt: new Date().toISOString() };
        }
        return ticket;
      };
      if (action === 'cancel' && (ticket.cancelRequest || ticket.status === 'cancelled')) return remember();
      if (closedToFollowups.has(ticket.status) || ticket.cancelRequest) throw new Error('Ticket is closed or cancellation is already pending');
      const now = new Date().toISOString();
      const unconfirmed = pendingRunnerResult(ticket);
      if (action === 'pause') {
        if (ticket.pause) return remember();
        const settling = ticket.operation && !unconfirmed && !hasPendingRoleRecovery(ticket);
        ticket.pause = { requestedAt: now, ...(reason === undefined ? {} : { reason }),
          ...(!settling ? { effectiveAt: now } : {}) };
        addNotice(state, ticket.id, { code: settling ? 'PAUSE_REQUESTED' : 'TASK_PAUSED', quiet: false,
          message: settling ? 'Pause requested; the dispatched operation must settle first' : 'Task paused; no new operation will start' });
      } else if (action === 'resume') {
        if (!ticket.pause && !unconfirmed) return remember();
        delete ticket.pause;
        clearPendingRunnerResult(ticket);
        addNotice(state, ticket.id, unconfirmed
          ? { code: 'RUNNER_REPLAY_REQUESTED', quiet: false, message: `Recovery requested for Runner operation ${ticket.operation.id}` }
          : { code: 'TASK_RESUMED', quiet: false, message: 'Scheduler pause removed; runner approval and budget rules still apply' });
      } else {
        if (ticket.status === 'completed' && !ticket.operation && !ticket.followups.length && !ticket.activeFollowup) throw new Error('Task is already completed with no pending work to cancel');
        ticket.cancelRequest = { requestedAt: now, ...(reason === undefined ? {} : { reason }) };
        if (unconfirmed) cancelUnconfirmedRunner(state, ticket);
        else if (hasPendingRoleRecovery(ticket)) cancelUncertainRole(state, ticket);
        else if (ticket.operation && ticket.runnerBinding && ticket.runnerBinding !== this.#registry.binding?.(ticket.runnerId)) {
          cancelAtBoundary(state, ticket, ticket.operation, 'runner_binding_changed');
        } else if (ticket.operation) {
          addNotice(state, ticket.id, { code: 'CANCEL_REQUESTED', quiet: false, message: 'Cancellation requested; the dispatched operation may still have side effects before settling' });
        } else cancelAtBoundary(state, ticket);
      }
      ticket.lastControl = { action, requestedAt: now, ...(reason === undefined ? {} : { reason }) };
      ticket.updatedAt = ticket.status === 'cancelled' ? ticket.cancellation.effectiveAt : now;
      blockDependents(state);
      return remember();
    });
    this.#kick();
    return updated;
  }

  /** Authorize one retry after reconciling the current uncertain role operation. */
  async retryUncertainRole({ ticketId, recoveryId, reason }) {
    requireText(ticketId, 'Ticket ID');
    requireText(recoveryId, 'Recovery ID');
    requireText(reason, 'Reconciliation reason');
    const updated = await this.#store.update(state => {
      const ticket = this.#requireTicket(state, ticketId);
      if (ticket.lastRoleRecovery?.recoveryId === recoveryId) {
        if (ticket.lastRoleRecovery.reason !== reason) throw new Error('Recovery ID already used with another reason');
        return ticket;
      }
      if (ticket.uncertainRole?.recoveryId !== recoveryId) throw new Error('Recovery ID does not match the current uncertain operation');
      if (ticket.pause || ticket.cancelRequest) throw new Error('Ticket must be active to authorize this retry');
      const now = new Date().toISOString();
      ticket.operation.roleRoute ??= this.#planRole(ticket);
      const bindingChange = this.#roleBindingChange(ticket.operation.roleRoute);
      if (bindingChange) throw new Error(bindingChange);
      ticket.operation.retryAuthorized = true;
      ticket.lastRoleRecovery = { recoveryId, operationId: ticket.operation.id, reason, authorizedAt: now };
      delete ticket.uncertainRole;
      delete ticket.error;
      ticket.status = 'needs_role';
      ticket.updatedAt = now;
      addNotice(state, ticket.id, { code: 'ROLE_RETRY_AUTHORIZED', quiet: false, message: reason });
      return ticket;
    });
    this.#kick();
    return updated;
  }

  /** Read a ticket and its most recently committed runner state. */
  async getTicket(ticketId) {
    return lookup((await this.#store.read()).tickets, ticketId);
  }

  /** Read the goal and its aggregate status based on each task's first terminal outcome. */
  async getGoal(goalId) {
    const state = await this.#store.read();
    const goal = lookup(state.goals, goalId);
    if (!goal) return undefined;
    const outcomes = Object.values(goal.ticketIds).map(id => state.tickets[id].outcome);
    const status = outcomes.includes(null) ? 'active' : outcomes.every(value => value === 'completed') ? 'completed' : 'failed';
    return { ...goal, status };
  }

  /** Launch at most one operation per available slot without waiting for execution. */
  pump() {
    if (this.#stopError) return Promise.reject(this.#stopError);
    const pending = this.#dispatchTail.then(() => this.#dispatch());
    this.#dispatchTail = pending.catch(() => {});
    return pending;
  }

  /** Drain runnable work, including when background pumping is disabled. */
  async waitForIdle() {
    while (true) {
      const finished = this.#finished;
      await this.pump();
      if (this.#stopError) throw this.#stopError;
      if (this.#backgroundError) throw this.#backgroundError;
      if (this.#inFlight.size) await Promise.race(this.#inFlight.values());
      else if (finished === this.#finished) return;
    }
  }

  /** Stop background dispatch and wait for selected work, optionally closing manual dispatch too. */
  async stop({ allowManualPump = true } = {}) {
    if (!allowManualPump) {
      this.#stopError ??= Object.assign(new Error('Scheduler is stopping'), { code: 'SCHEDULER_STOPPING' });
    }
    this.#autoPump = false;
    await this.#dispatchTail;
    await Promise.all(this.#inFlight.values());
  }

  /** Ask the runner for a checkpoint of the ticket's committed opaque token. */
  async getCheckpoint(ticketId) {
    return (await this.getCheckpointRecord(ticketId)).checkpoint;
  }

  async getCheckpointRecord(ticketId) {
    const ticket = this.#requireTicket(await this.#store.read(), ticketId);
    if (!Object.hasOwn(ticket, 'opaqueToken')) throw new Error('Ticket has no runner checkpoint yet');
    if (ticket.runnerBinding && ticket.runnerBinding !== this.#registry.binding?.(ticket.runnerId)) {
      throw new Error(runnerBindingMessage(ticket.runnerId));
    }
    await this.#workspaces.verifyWorkspace?.(ticket.workspace);
    const response = await this.#client(ticket).checkpoint(this.#request(ticket, { id: randomUUID() }));
    return {
      checkpointId: checkpointIdentity(ticket),
      workspace: ticket.workspace.path,
      checkpoint: response.checkpoint,
    };
  }

  /** Persist one decision for a ticket paused for human input. */
  async submitDecision(ticketId, decision, { checkpointId } = {}) {
    requireObject(decision, 'Decision');
    const payload = JSON.parse(stringifyJson(decision));
    requireObject(payload, 'Decision');
    if (checkpointId !== undefined) requireText(checkpointId, 'Checkpoint ID');
    const updated = await this.#store.update(state => {
      const ticket = this.#requireTicket(state, ticketId);
      const received = checkpointId === undefined ? undefined : lookup(ticket.decisionReceipts ?? {}, checkpointId);
      if (received !== undefined) {
        if (!isDeepStrictEqual(received, payload)) throw new Error('Checkpoint changed; it already accepted a different decision');
        return ticket;
      }
      if (ticket.bindCheckpoints && checkpointId === undefined) {
        throw new Error('checkpointId is required for a decision on this ticket');
      }
      if (checkpointId !== undefined && checkpointId !== checkpointIdentity(ticket)) {
        throw new Error('Checkpoint changed; retrieve the current checkpoint before submitting a decision');
      }
      if (ticket.status !== 'awaiting_human' || ticket.operation || ticket.cancelRequest || Object.hasOwn(ticket, 'decision')) {
        throw new Error('Ticket is not available for a human decision');
      }
      if (ticket.bindCheckpoints && !ticket.activeFollowup && ticket.followups.length) {
        throw new Error('Queued followup may change this checkpoint; wait for the updated review');
      }
      ticket.decision = payload;
      if (checkpointId !== undefined) {
        ticket.decisionReceipts ??= {};
        ticket.decisionReceipts[checkpointId] = payload;
      }
      return ticket;
    });
    this.#kick();
    return updated;
  }

  #taskInput(input, defaults = {}) {
    requireObject(input, 'Task input');
    const prompt = requireText(input.prompt, 'Prompt');
    const runnerId = requireText(input.runnerId ?? defaults.runnerId, 'Runner ID');
    if (!this.#registry.has(runnerId)) throw new Error(`Unknown runner: ${runnerId}`);
    const mandate = input.mandate === undefined ? defaults.mandate ?? null : input.mandate;
    if (input.publishCommit !== undefined && typeof input.publishCommit !== 'boolean') throw new TypeError('publishCommit must be a boolean');
    const maxOperations = input.maxOperations ?? defaults.maxOperations ?? this.#maxOperations;
    if (!Number.isSafeInteger(maxOperations) || maxOperations < 1) throw new RangeError('maxOperations must be a positive integer');
    const exports = input.exports === undefined ? undefined : validateExports(input.exports);
    return { prompt, runnerId, mandate, maxOperations, ...(input.publishCommit === undefined ? {} : { publishCommit: input.publishCommit }), ...(exports === undefined ? {} : { exports }) };
  }

  #requireTicket(state, id) {
    const ticket = lookup(state.tickets, id);
    if (!ticket) throw new Error(`Unknown ticket: ${id}`);
    return ticket;
  }

  #kick() {
    if (this.#autoPump && !this.#backgroundError) {
      void this.pump().catch(error => this.#halt(error));
    }
  }

  #halt(error) {
    if (this.#backgroundError) return;
    this.#backgroundError = error instanceof Error ? error : new Error(String(error));
    for (const notify of this.#dispatchObservers) notify();
  }

  async #dispatch() {
    if (this.#stopError) return 0;
    if (this.#backgroundError) throw this.#backgroundError;
    const available = this.#slots - this.#inFlight.size;
    if (!available) return 0;
    const { jobs: selected, transitions } = await this.#store.update(state => {
      if (this.#stopError) return { jobs: [], transitions: 0 };
      let transitions = blockDependents(state);
      const tickets = Object.values(state.tickets)
        .filter(ticket => !this.#inFlight.has(ticket.id))
        .sort((a, b) => a.turn - b.turn);
      const jobs = [];
      for (const ticket of tickets) {
        const kind = nextOperation(ticket, state);
        if (!kind) continue;
        const binding = this.#registry.binding?.(ticket.runnerId);
        if (ticket.runnerBinding && ticket.runnerBinding !== binding) {
          if (ticket.cancelRequest) {
            cancelAtBoundary(state, ticket, ticket.operation, 'runner_binding_changed');
            transitions++;
          } else if (!ticket.runnerBindingIssue) {
            const message = runnerBindingMessage(ticket.runnerId);
            ticket.runnerBindingIssue = { detectedAt: new Date().toISOString(), message };
            addNotice(state, ticket.id, { code: 'RUNNER_BINDING_CHANGED', message, quiet: false });
            transitions++;
          }
          continue;
        }
        delete ticket.runnerBindingIssue;
        if (kind === 'role' && ticket.operation) {
          const { operation } = ticket;
          const bindingChange = this.#roleBindingChange(operation.roleRoute);
          if (bindingChange) {
            this.#holdUncertainRole(state, ticket, bindingChange);
            transitions++;
            continue;
          }
          if (operation.retryAuthorized) delete operation.retryAuthorized;
          else if (!operation.replaySafe || this.#roleReplaySafe(operation.roleRoute?.model) !== true) {
            this.#holdUncertainRole(state, ticket, 'Scheduler restarted before recording the role result');
            transitions++;
            continue;
          }
        }
        if (!ticket.operation) {
          const limit = ticket.maxOperations ?? this.#maxOperations;
          if ((ticket.operationCount ?? 0) >= limit) {
            ticket.status = 'blocked';
            transitions++;
            ticket.outcome ??= 'blocked';
            ticket.error = `Operation budget exhausted (${limit}); submit a new task with an appropriate budget`;
            ticket.updatedAt = new Date().toISOString();
            addNotice(state, ticket.id, { code: 'OPERATION_LIMIT', message: ticket.error, quiet: false });
            if (ticket.activeFollowup) {
              settleDispatchFollowup(state, ticket.activeFollowup, 'blocked');
              ticket.heldInputs ??= { followups: [] };
              ticket.heldInputs.activeFollowup = ticket.activeFollowup;
              delete ticket.activeFollowup;
            }
            if (Object.hasOwn(ticket, 'decision')) {
              ticket.heldInputs ??= { followups: [] };
              ticket.heldInputs.decision = ticket.decision;
              delete ticket.decision;
            }
            promoteQueuedFollowups(state, ticket);
            continue;
          }
          ticket.operationCount = (ticket.operationCount ?? 0) + 1;
          const operation = { id: randomUUID(), kind };
          if (kind === 'role') {
            operation.roleRoute = this.#planRole(ticket);
            operation.replaySafe = Boolean(operation.roleRoute.model && this.#roleReplaySafe(operation.roleRoute.model) === true);
            state.version = Math.max(state.version, 4);
          }
          if (kind === 'followup') {
            ticket.activeFollowup = ticket.followups.shift();
            const dispatch = ticket.activeFollowup.dispatchFollowup;
            if (dispatch) state.dispatchReceipts[dispatch.requestId].followupStates[dispatch.index].status = 'in_progress';
          }
          if (kind === 'decide') {
            operation.decision = ticket.decision;
            delete ticket.decision;
          }
          if (kind === 'start' && ticket.integrate?.length) {
            ticket.integrationSources ??= ticket.integrate.map(from => state.tickets[from].commitPublication ?? null);
          }
          if (kind === 'start' && ticket.imports?.length) {
            ticket.importSources ??= ticket.imports.map(spec => ({ ...spec, publication: state.tickets[spec.from].publication ?? null }));
          }
          ticket.operation = operation;
        }
        if (binding && !ticket.runnerBinding) {
          ticket.runnerBinding = binding;
          state.version = Math.max(state.version, 6);
        }
        jobs.push(ticket);
        if (jobs.length === available) break;
      }
      transitions += blockDependents(state);
      return { jobs, transitions };
    });
    this.#finished += transitions;
    if (transitions && !selected.length) this.#kick();
    for (const ticket of selected) {
      const work = this.#advance(ticket)
        .catch(error => this.#halt(error))
        .finally(() => {
          this.#inFlight.delete(ticket.id);
          this.#finished++;
          this.#kick();
        });
      this.#inFlight.set(ticket.id, work);
    }
    return selected.length;
  }

  #client(ticket) {
    return this.#registry.client(ticket.runnerId, this.#clientOptions);
  }

  #planRole(ticket) {
    const route = this.#router.route(ticket.roleRequest.role, ticket.ticketModels);
    if (!this.#roleBackendIdentity || !route.model) return route;
    return { ...route, backend: this.#roleBackendIdentity(route.model) ?? null };
  }

  #roleBindingChange(route) {
    if (route?.backend && this.#roleBackendIdentity?.(route.model) !== route.backend) {
      return `Executor binding for ${route.model} changed. Restore the original binding before retrying`;
    }
  }

  #holdUncertainRole(state, ticket, message) {
    const { operation, roleRequest } = ticket;
    const now = new Date().toISOString();
    state.version = Math.max(state.version, 4);
    ticket.uncertainRole = { recoveryId: randomUUID(), operationId: operation.id, role: roleRequest.role,
      ...(operation.roleRoute?.model ? { model: operation.roleRoute.model } : {}), detectedAt: now, message };
    ticket.status = 'operation_unknown';
    ticket.updatedAt = now;
    ticket.turn = ++state.turn;
    if (ticket.pause) ticket.pause.effectiveAt ??= now;
    addNotice(state, ticket.id, { code: 'ROLE_RESULT_UNKNOWN', quiet: false, message });
    if (ticket.cancelRequest) cancelUncertainRole(state, ticket);
  }

  #request(ticket, operation) {
    return {
      ticketId: ticket.id,
      operationId: operation.id,
      workspace: ticket.workspace.path,
      mandate: ticket.mandate,
      ...(ticket.inputs?.length ? { inputs: ticket.inputs } : {}),
      ...(ticket.integration ? { integration: ticket.integration } : {}),
      ...(Object.hasOwn(ticket, 'opaqueToken') ? { opaqueToken: ticket.opaqueToken } : {}),
    };
  }

  async #advance(ticket) {
    const operation = ticket.operation;
    let result;
    let publication;
    let commitPublication;
    if (operation.kind === 'start' && !ticket.workspace) {
      try {
        ticket.workspace = await this.#workspaces.create(ticket.id);
      } catch (error) {
        result = this.#failure(error);
      }
      if (ticket.workspace) {
        await this.#store.update(state => { state.tickets[ticket.id].workspace = ticket.workspace; });
      }
    }
    if (!result) {
      try { await this.#workspaces.verifyWorkspace?.(ticket.workspace); }
      catch (error) { result = { ...this.#failure(error), status: 'blocked' }; }
    }
    if (!result && operation.kind === 'start' && ticket.integrate?.length) {
      try {
        if (ticket.integration) await this.#workspaces.verifyIntegration?.(ticket.id, ticket.integration);
        else {
          if (typeof this.#workspaces.integrate !== 'function') throw new Error('Git commit integration requires Git workspaces');
          ticket.integration = await this.#workspaces.integrate(ticket.id, { operationId: operation.id, sources: ticket.integrationSources });
          await this.#store.update(state => { state.tickets[ticket.id].integration = ticket.integration; });
        }
      } catch (error) { result = { ...this.#failure(error), status: 'blocked' }; }
    }
    if (!result && operation.kind === 'start' && ticket.imports?.length) {
      try {
        const inputs = await materializeImports(ticket.workspace.path, ticket.importSources);
        if (!ticket.inputs) await this.#store.update(state => { state.tickets[ticket.id].inputs = inputs; });
        ticket.inputs = inputs;
      } catch (error) {
        result = { ...this.#failure(error), status: 'blocked' };
      }
    }
    result ??= await this.#execute(ticket, operation).catch(error => ['RUNNER_TIMEOUT', 'RUNNER_RESULT_UNKNOWN'].includes(error?.code)
      ? { status: 'runner_result_unknown', error: error.message, timedOut: error.code === 'RUNNER_TIMEOUT' }
      : this.#failure(error));
    const cancelling = result.status === 'completed' && (ticket.exports?.length || ticket.publishCommit)
      ? (await this.#store.read()).tickets[ticket.id].cancelRequest : false;
    if (!cancelling && result.status === 'completed' && ticket.exports?.length && !ticket.publication) {
      try {
        publication = await publishArtifacts(ticket.workspace.path, {
          ticketId: ticket.id, operationId: operation.id, exports: ticket.exports,
        }, {
          expectedSha: operation.artifactPublicationSha,
          prepare: async sha256 => {
            if (operation.artifactPublicationSha !== undefined) return;
            operation.artifactPublicationSha = sha256;
            await this.#store.update(state => {
              state.tickets[ticket.id].operation.artifactPublicationSha = sha256;
              // Older schedulers cannot safely resume this operation without checking the fingerprint.
              state.version = Math.max(state.version, 11);
            });
          },
        });
      } catch (error) {
        result = operation.artifactPublicationSha === undefined
          ? { ...this.#failure(error), ...(Object.hasOwn(result, 'opaqueToken') ? { opaqueToken: result.opaqueToken } : {}) }
          : { status: 'runner_result_unknown', error: `Cannot finish the prepared artifact publication: ${error.message}` };
      }
    }
    if (!cancelling && result.status === 'completed' && ticket.publishCommit && !ticket.commitPublication) {
      try {
        if (typeof this.#workspaces.captureCommit !== 'function') throw new Error('Publishing commits requires Git workspaces');
        commitPublication = await this.#workspaces.captureCommit(ticket.id, { operationId: operation.id });
      } catch (error) { result = { ...this.#failure(error), ...(Object.hasOwn(result, 'opaqueToken') ? { opaqueToken: result.opaqueToken } : {}) }; }
    }
    await this.#store.update(state => {
      const current = state.tickets[ticket.id];
      const previousOutcome = current.outcome;
      this.#commit(state, current, result, publication, commitPublication);
      if (current.outcome !== previousOutcome && closedToFollowups.has(current.outcome)) blockDependents(state);
    });
  }

  #failure(error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'failed', error: message, notices: [{ code: error?.code ?? 'TASK_FAILED', message }] };
  }

  async #execute(ticket, operation) {
    const request = this.#request(ticket, operation);
    if (operation.kind === 'role') {
      const { role, input } = ticket.roleRequest;
      const route = operation.roleRoute ?? this.#planRole(ticket);
      const { model, warning, violation, backend } = route;
      if (violation) throw Object.assign(new Error(violation.message), { code: violation.code });
      if (Object.hasOwn(route, 'backend') && !backend) {
        throw Object.assign(new Error(`No executor configured for model ${model}`), { code: 'ROLE_NOT_STARTED' });
      }
      const bindingChange = this.#roleBindingChange(route);
      if (bindingChange) return { status: 'operation_unknown', error: bindingChange };
      try {
        const value = await this.#roleExecutor({ ...request, role, model, input });
        const output = JSON.parse(stringifyJson(value ?? null));
        return { status: 'running', roleResult: { role, model, output }, notices: warning ? [warning] : [] };
      } catch (error) {
        if (error?.code === 'ROLE_NOT_STARTED') throw error;
        return { status: 'operation_unknown', error: error instanceof Error ? error.message : String(error) };
      }
    }

    const client = this.#client(ticket);
    switch (operation.kind) {
      case 'start':
        return client.start({ ...request, prompt: ticket.prompt });
      case 'followup':
        return client.followup({ ...request, prompt: ticket.activeFollowup.prompt });
      case 'step':
        return client.step(ticket.roleResult ? { ...request, roleResult: ticket.roleResult } : request);
      case 'decide':
        return client.decide({ ...request, decision: operation.decision });
      default:
        throw new Error(`Unknown operation: ${operation.kind}`);
    }
  }

  #commit(state, ticket, result, publication, commitPublication) {
    if (result.status === 'operation_unknown') {
      this.#holdUncertainRole(state, ticket, result.error);
      return;
    }
    if (result.status === 'runner_result_unknown') {
      const now = new Date().toISOString();
      state.version = Math.max(state.version, result.timedOut ? 7 : 8);
      const field = result.timedOut ? 'runnerTimeout' : 'runnerResultUnknown';
      ticket[field] = { operationId: ticket.operation.id, detectedAt: now, message: result.error };
      ticket.updatedAt = now;
      ticket.turn = ++state.turn;
      if (ticket.pause) ticket.pause.effectiveAt ??= now;
      addNotice(state, ticket.id, { code: 'RUNNER_RESULT_UNKNOWN', quiet: false, message: result.error });
      if (ticket.cancelRequest) cancelUnconfirmedRunner(state, ticket);
      return;
    }
    const dispatched = ticket.operation;
    const operation = dispatched.kind;
    delete ticket.operation;
    delete ticket.roleRequest;
    ticket.status = result.status;
    ticket.updatedAt = new Date().toISOString();
    ticket.turn = ++state.turn;
    if (Object.hasOwn(result, 'opaqueToken')) ticket.opaqueToken = result.opaqueToken;
    if (Object.hasOwn(result, 'output')) ticket.output = result.output;
    if (operation === 'step') delete ticket.roleResult;
    if (operation === 'role' && result.roleResult) {
      ticket.roleResult = result.roleResult;
      ticket.ticketModels[result.roleResult.role] = result.roleResult.model;
    }
    if (result.status === 'needs_role') ticket.roleRequest = { role: result.role, input: result.input ?? null };
    if (result.error !== undefined) ticket.error = result.error;
    else delete ticket.error;
    if (result.status === 'completed' && !ticket.cancelRequest) {
      if (publication) ticket.publication = publication;
      if (commitPublication) ticket.commitPublication = commitPublication;
    }
    for (const notice of result.notices ?? []) addNotice(state, ticket.id, notice);
    if (ticket.cancelRequest) {
      cancelAtBoundary(state, ticket, dispatched, result.status);
      return;
    }
    if (ticket.pause && !ticket.pause.effectiveAt) {
      ticket.pause.effectiveAt = ticket.updatedAt;
      addNotice(state, ticket.id, { code: 'TASK_PAUSED', quiet: false, message: `Pause effective after ${operation} settled as ${result.status}` });
    }
    if (!terminal.has(result.status)) return;

    ticket.outcome ??= result.status;
    if (ticket.pause && closedToFollowups.has(result.status)) {
      if (result.status === 'handback') ticket.handback = result.handback;
      holdPausedInputs(state, ticket, dispatched);
      return;
    }
    const message = ticket.activeFollowup;
    settleDispatchFollowup(state, message, result.status);
    const replacements = new Map();
    if (result.status === 'handback') {
      ticket.handback = result.handback;
      if (message && canPromoteFollowup(message)) {
        const promoted = promote(state, ticket, message, result.handback.prompt ?? message.prompt);
        ticket.handback = { ...result.handback, promotedTicketId: promoted.id };
        replacements.set(message.subscriptionKey, promoted);
      }
    }
    if (closedToFollowups.has(result.status)) {
      if (message && !canPromoteFollowup(message)) {
        ticket.heldInputs ??= { followups: [] };
        ticket.heldInputs.activeFollowup = message;
      }
      delete ticket.pause;
      promoteQueuedFollowups(state, ticket, replacements);
    }
    delete ticket.activeFollowup;
  }
}
