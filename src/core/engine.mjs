import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { artifactName, artifactPath, validateExports, publishArtifacts, materializeImports } from './artifacts.mjs';

const terminal = new Set(['completed', 'failed', 'handback', 'blocked', 'cancelled']);
const closedToFollowups = new Set(['failed', 'handback', 'blocked', 'cancelled']);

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

function takePendingInputs(ticket, operation) {
  const inputs = {
    followups: ticket.followups.splice(0),
    ...(ticket.activeFollowup ? { activeFollowup: ticket.activeFollowup } : {}),
    ...(Object.hasOwn(ticket, 'decision') ? { decision: ticket.decision } : {}),
    ...(operation?.decision ? { inFlightDecision: operation.decision } : {}),
  };
  delete ticket.activeFollowup;
  delete ticket.decision;
  return inputs;
}

function holdPausedInputs(state, ticket, operation) {
  ticket.heldInputs = takePendingInputs(ticket, operation);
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
  ticket.cancelledInputs = takePendingInputs(ticket, operation);
  delete ticket.pause;
  delete ticket.cancelRequest;
  ticket.status = 'cancelled';
  ticket.outcome ??= 'cancelled';
  ticket.updatedAt = ticket.cancellation.effectiveAt;
  ticket.turn = ++state.turn;
  addNotice(state, ticket.id, { code: 'TASK_CANCELLED', quiet: false,
    message: operation ? `Cancellation effective after ${operation.kind} settled as ${settledAs}; earlier side effects are not undone` : 'Task cancelled before its next operation' });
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

function promote(state, source, message, prompt = message.prompt) {
  const { subscriptionKey, ...input } = message;
  const ticket = addTicket(state, { ...input, prompt });
  if (lookup(state.subscriptions, message.subscriptionKey)?.ticketId === source.id) {
    bindSubscription(state, message.subscriptionKey, ticket.id);
  }
  return ticket;
}

function promoteQueuedFollowups(state, source, replacements = new Map()) {
  for (const message of source.followups.splice(0)) {
    const replacement = replacements.get(message.subscriptionKey);
    if (replacement) replacement.followups.push(message);
    else replacements.set(message.subscriptionKey, promote(state, source, message));
  }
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
  #slots;
  #maxOperations;
  #autoPump;
  #clientOptions;
  #dispatchTail = Promise.resolve();
  #inFlight = new Map();
  #finished = 0;
  #backgroundError;

  constructor({
    store, registry, workspaceManager, roleRouter, roleExecutor, maxConcurrency = 2,
    autoPump = true, clientOptions, maxOperations = 200,
  }) {
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError('maxConcurrency must be a positive integer');
    }
    if (!Number.isSafeInteger(maxOperations) || maxOperations < 1) throw new RangeError('maxOperations must be a positive integer');
    this.#maxOperations = maxOperations;
    if (typeof roleExecutor !== 'function') throw new TypeError('roleExecutor must be a function');
    this.#store = store;
    this.#registry = registry;
    this.#workspaces = workspaceManager;
    this.#router = roleRouter;
    this.#roleExecutor = roleExecutor;
    this.#slots = maxConcurrency;
    this.#autoPump = autoPump;
    this.#clientOptions = clientOptions;
  }

  /** Persist a queued ticket and optionally subscribe a conversation key to it. */
  async submitTask(task) {
    if (task?.integrate !== undefined) throw new TypeError('Commit integration is only supported in goal DAG tasks');
    if (task?.imports !== undefined) throw new TypeError('Imports are only supported in goal DAG tasks');
    const input = this.#taskInput(task);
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
    const created = await this.#store.update(state => {
      const id = randomUUID();
      const tickets = new Map();
      for (const { task, dependsOn, input, imports, integrate } of ordered) {
        const bound = imports.map(spec => ({ ...spec, from: tickets.get(spec.from) }));
        const ticket = addTicket(state, { ...input, ...(bound.length ? { imports: bound } : {}), ...(integrate.length ? { integrate: integrate.map(from => tickets.get(from)) } : {}) }, { goalId: id, dependsOn: dependsOn.map(key => tickets.get(key)) });
        tickets.set(task.id, ticket.id);
      }
      const record = { id, ticketIds: Object.fromEntries(tickets) };
      state.goals[id] = record;
      return record;
    });
    this.#kick();
    return created;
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
    const payload = JSON.parse(JSON.stringify({ ...message, mode }));
    const routed = await this.#store.update(state => {
      const receipt = messageId === undefined ? undefined : lookup(state.messageReceipts ?? {}, receiptKey);
      if (receipt) {
        if (!isDeepStrictEqual(receipt.payload, payload)) throw new Error('Message ID already used with different input');
        return receipt.result;
      }
      const targetId = ticketId ?? (key === undefined ? undefined : lookup(state.subscriptions, key)?.ticketId);
      const target = targetId === undefined ? undefined : lookup(state.tickets, targetId);
      if (ticketId !== undefined && !target) throw new Error(`Unknown ticket: ${ticketId}`);
      if ((mode === 'followup' || ticketId !== undefined) && (!target || target.cancelRequest || closedToFollowups.has(target.status))) {
        throw new Error('Followup requires an existing ticket open to followups');
      }
      const input = this.#taskInput(message, mode === 'new' ? {} : target);
      let result;
      if (mode !== 'new' && target && !target.cancelRequest && !closedToFollowups.has(target.status)) {
        target.followups.push({ ...input, subscriptionKey: key });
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

  /** A small read-only projection: attention first, no opaque runner tokens or role payloads. */
  async getInbox() {
    const state = await this.#store.read();
    const groups = { attention: [], active: [], queued: [], done: [] };
    for (const ticket of Object.values(state.tickets).sort((a, b) => b.turn - a.turn)) {
      const waitingOn = ticket.dependsOn.filter(id => state.tickets[id].outcome !== 'completed');
      const pending = nextOperation(ticket, state);
      let group = 'active';
      if (ticket.status === 'cancelled' || (ticket.status === 'completed' && !ticket.operation && !ticket.followups.length && !ticket.activeFollowup && !ticket.cancelRequest)) group = 'done';
      else if (ticket.cancelRequest) group = 'active';
      else if (ticket.pause && !ticket.operation) group = 'attention';
      else if ((ticket.status === 'awaiting_human' && !pending) || closedToFollowups.has(ticket.status)) group = 'attention';
      else if (ticket.status === 'queued' && !ticket.operation) group = 'queued';
      groups[group].push({
        id: ticket.id, prompt: ticket.prompt.slice(0, 160), runnerId: ticket.runnerId,
        status: ticket.status, goalId: ticket.goalId, waitingOn,
        ...(ticket.cancelRequest ? { control: 'cancelling' } : ticket.pause ? { control: ticket.operation ? 'pausing' : 'paused' } : {}),
        ...(ticket.cancellation ? { cancelledInputs: ticket.cancelledInputs.followups.length + (ticket.cancelledInputs.activeFollowup ? 1 : 0) } : {}),
        ...(ticket.heldInputs ? { heldInputs: ticket.heldInputs.followups.length + (ticket.heldInputs.activeFollowup ? 1 : 0) } : {}),
        operations: ticket.operationCount ?? 0, maxOperations: ticket.maxOperations ?? this.#maxOperations,
        pendingFollowups: ticket.followups.length + (ticket.activeFollowup ? 1 : 0),
        ...(ticket.operation ? { operation: ticket.operation.kind } : {}),
        ...(ticket.error ? { error: ticket.error } : {}),
        ...(ticket.workspace ? { workspace: ticket.workspace.path } : {}),
        ...(ticket.updatedAt ? { updatedAt: ticket.updatedAt } : {}),
      });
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
        state.version = 2;
        if (requestId !== undefined) {
          state.controlReceipts ??= {};
          state.controlReceipts[receiptKey] = { payload, receivedAt: new Date().toISOString() };
        }
        return ticket;
      };
      if (action === 'cancel' && (ticket.cancelRequest || ticket.status === 'cancelled')) return remember();
      if (closedToFollowups.has(ticket.status) || ticket.cancelRequest) throw new Error('Ticket is closed or cancellation is already pending');
      const now = new Date().toISOString();
      if (action === 'pause') {
        if (ticket.pause) return remember();
        ticket.pause = { requestedAt: now, ...(reason === undefined ? {} : { reason }),
          ...(!ticket.operation ? { effectiveAt: now } : {}) };
        addNotice(state, ticket.id, { code: ticket.operation ? 'PAUSE_REQUESTED' : 'TASK_PAUSED', quiet: false,
          message: ticket.operation ? 'Pause requested; the dispatched operation must settle first' : 'Task paused; no new operation will start' });
      } else if (action === 'resume') {
        if (!ticket.pause) return remember();
        delete ticket.pause;
        addNotice(state, ticket.id, { code: 'TASK_RESUMED', quiet: false, message: 'Scheduler pause removed; runner approval and budget rules still apply' });
      } else {
        if (ticket.status === 'completed' && !ticket.operation && !ticket.followups.length && !ticket.activeFollowup) throw new Error('Task is already completed with no pending work to cancel');
        ticket.cancelRequest = { requestedAt: now, ...(reason === undefined ? {} : { reason }) };
        if (ticket.operation) {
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
    const pending = this.#dispatchTail.then(() => this.#dispatch());
    this.#dispatchTail = pending.catch(() => {});
    return pending;
  }

  /** Drain runnable work, including when background pumping is disabled. */
  async waitForIdle() {
    while (true) {
      const finished = this.#finished;
      await this.pump();
      if (this.#backgroundError) throw this.#backgroundError;
      if (this.#inFlight.size) await Promise.race(this.#inFlight.values());
      else if (finished === this.#finished) return;
    }
  }

  /** Stop background dispatch and wait for operations already in flight, without starting queued work. */
  async stop() {
    this.#autoPump = false;
    await this.#dispatchTail;
    await Promise.all(this.#inFlight.values());
  }

  /** Ask the runner for a checkpoint of the ticket's committed opaque token. */
  async getCheckpoint(ticketId) {
    const ticket = this.#requireTicket(await this.#store.read(), ticketId);
    if (!Object.hasOwn(ticket, 'opaqueToken')) throw new Error('Ticket has no runner checkpoint yet');
    const response = await this.#client(ticket).checkpoint(this.#request(ticket, { id: randomUUID() }));
    return response.checkpoint;
  }

  /** Persist one decision for a ticket paused for human input. */
  async submitDecision(ticketId, decision) {
    requireObject(decision, 'Decision');
    const updated = await this.#store.update(state => {
      const ticket = this.#requireTicket(state, ticketId);
      if (ticket.status !== 'awaiting_human' || ticket.operation || ticket.cancelRequest || Object.hasOwn(ticket, 'decision')) {
        throw new Error('Ticket is not available for a human decision');
      }
      ticket.decision = decision;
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
      void this.pump().catch(error => { this.#backgroundError ??= error; });
    }
  }

  async #dispatch() {
    if (this.#backgroundError) throw this.#backgroundError;
    const available = this.#slots - this.#inFlight.size;
    if (!available) return 0;
    const { jobs: selected, transitions } = await this.#store.update(state => {
      let transitions = blockDependents(state);
      const tickets = Object.values(state.tickets)
        .filter(ticket => !this.#inFlight.has(ticket.id))
        .sort((a, b) => a.turn - b.turn);
      const jobs = [];
      for (const ticket of tickets) {
        const kind = nextOperation(ticket, state);
        if (!kind) continue;
        if (!ticket.operation) {
          const limit = ticket.maxOperations ?? this.#maxOperations;
          if ((ticket.operationCount ?? 0) >= limit) {
            ticket.status = 'blocked';
            transitions++;
            ticket.outcome ??= 'blocked';
            ticket.error = `Operation budget exhausted (${limit}); submit a new task with an appropriate budget`;
            ticket.updatedAt = new Date().toISOString();
            addNotice(state, ticket.id, { code: 'OPERATION_LIMIT', message: ticket.error, quiet: false });
            promoteQueuedFollowups(state, ticket);
            continue;
          }
          ticket.operationCount = (ticket.operationCount ?? 0) + 1;
          const operation = { id: randomUUID(), kind };
          if (kind === 'followup') ticket.activeFollowup = ticket.followups.shift();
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
        .catch(error => { this.#backgroundError ??= error; })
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
    if (!result && operation.kind === 'start' && ticket.integrate?.length && !ticket.integration) {
      try {
        if (typeof this.#workspaces.integrate !== 'function') throw new Error('Git commit integration requires Git workspaces');
        ticket.integration = await this.#workspaces.integrate(ticket.id, { operationId: operation.id, sources: ticket.integrationSources });
        await this.#store.update(state => { state.tickets[ticket.id].integration = ticket.integration; });
      } catch (error) { result = { ...this.#failure(error), status: 'blocked' }; }
    }
    if (!result && operation.kind === 'start' && ticket.imports?.length && !ticket.inputs) {
      try {
        ticket.inputs = await materializeImports(ticket.workspace.path, ticket.importSources);
        await this.#store.update(state => { state.tickets[ticket.id].inputs = ticket.inputs; });
      } catch (error) {
        result = { ...this.#failure(error), status: 'blocked' };
      }
    }
    result ??= await this.#execute(ticket, operation).catch(error => this.#failure(error));
    const cancelling = result.status === 'completed' && (ticket.exports?.length || ticket.publishCommit)
      ? (await this.#store.read()).tickets[ticket.id].cancelRequest : false;
    if (!cancelling && result.status === 'completed' && ticket.exports?.length && !ticket.publication) {
      try {
        publication = await publishArtifacts(ticket.workspace.path, {
          ticketId: ticket.id, operationId: operation.id, exports: ticket.exports,
        });
      } catch (error) {
        result = { ...this.#failure(error), ...(Object.hasOwn(result, 'opaqueToken') ? { opaqueToken: result.opaqueToken } : {}) };
      }
    }
    if (!cancelling && result.status === 'completed' && ticket.publishCommit && !ticket.commitPublication) {
      try {
        if (typeof this.#workspaces.captureCommit !== 'function') throw new Error('Publishing commits requires Git workspaces');
        commitPublication = await this.#workspaces.captureCommit(ticket.id, { operationId: operation.id });
      } catch (error) { result = { ...this.#failure(error), ...(Object.hasOwn(result, 'opaqueToken') ? { opaqueToken: result.opaqueToken } : {}) }; }
    }
    await this.#store.update(state => this.#commit(state, state.tickets[ticket.id], result, publication, commitPublication));
  }

  #failure(error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'failed', error: message, notices: [{ code: error?.code ?? 'TASK_FAILED', message }] };
  }

  async #execute(ticket, operation) {
    const request = this.#request(ticket, operation);
    if (operation.kind === 'role') {
      const { role, input } = ticket.roleRequest;
      const { model, warning, violation } = this.#router.route(role, ticket.ticketModels);
      if (violation) throw Object.assign(new Error(violation.message), { code: violation.code });
      const value = await this.#roleExecutor({ ...request, role, model, input });
      const output = JSON.parse(JSON.stringify(value ?? null));
      return {
        status: 'running',
        roleResult: { role, model, output },
        notices: warning ? [warning] : [],
      };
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
    const replacements = new Map();
    if (result.status === 'handback') {
      ticket.handback = result.handback;
      if (ticket.activeFollowup) {
        const message = ticket.activeFollowup;
        const promoted = promote(state, ticket, message, result.handback.prompt ?? message.prompt);
        ticket.handback = { ...result.handback, promotedTicketId: promoted.id };
        replacements.set(message.subscriptionKey, promoted);
      }
    }
    delete ticket.activeFollowup;
    if (closedToFollowups.has(result.status)) {
      delete ticket.pause;
      promoteQueuedFollowups(state, ticket, replacements);
    }
  }
}
