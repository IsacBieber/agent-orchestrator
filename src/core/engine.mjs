import { randomUUID } from 'node:crypto';

const terminal = new Set(['completed', 'failed', 'handback', 'blocked']);
const closedToFollowups = new Set(['failed', 'handback', 'blocked']);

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
  const ticket = addTicket(state, { prompt, runnerId: message.runnerId, mandate: message.mandate });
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
  for (const ticket of Object.values(state.tickets)) {
    if (ticket.status !== 'queued' || ticket.operation) continue;
    const blockedBy = ticket.dependsOn.find(id => closedToFollowups.has(state.tickets[id].outcome));
    if (!blockedBy) continue;
    ticket.status = ticket.outcome = 'blocked';
    ticket.blockedBy = blockedBy;
    addNotice(state, ticket.id, { code: 'DEPENDENCY_BLOCKED', message: `Dependency ${blockedBy} did not complete` });
    promoteQueuedFollowups(state, ticket);
  }
}

/** Persist and advance task tickets and goal DAGs through the runner SPI. */
export class OrchestratorEngine {
  #store;
  #registry;
  #workspaces;
  #router;
  #roleExecutor;
  #slots;
  #autoPump;
  #clientOptions;
  #dispatchTail = Promise.resolve();
  #inFlight = new Map();
  #finished = 0;
  #backgroundError;

  constructor({
    store, registry, workspaceManager, roleRouter, roleExecutor, maxConcurrency = 2,
    autoPump = true, clientOptions,
  }) {
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError('maxConcurrency must be a positive integer');
    }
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
    const created = await this.#store.update(state => {
      const id = randomUUID();
      const tickets = new Map();
      for (const { task, dependsOn, input } of ordered) {
        const ticket = addTicket(state, input, { goalId: id, dependsOn: dependsOn.map(key => tickets.get(key)) });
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

  /** Queue a subscription followup or create a new ticket for an unbound conversation. */
  async routeMessage(message) {
    requireObject(message, 'Message');
    const key = message.subscriptionKey;
    if (key !== undefined) requireText(key, 'Subscription key');
    const routed = await this.#store.update(state => {
      const targetId = key === undefined ? undefined : lookup(state.subscriptions, key)?.ticketId;
      const target = targetId === undefined ? undefined : lookup(state.tickets, targetId);
      const input = this.#taskInput(message, target);
      if (target && !closedToFollowups.has(target.status)) {
        target.followups.push({ ...input, subscriptionKey: key });
        return { kind: 'followup', ticketId: target.id };
      }
      const ticket = addTicket(state, input);
      if (key !== undefined) bindSubscription(state, key, ticket.id);
      return { kind: 'ticket', ticketId: ticket.id };
    });
    this.#kick();
    return routed;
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
      if (ticket.status !== 'awaiting_human' || ticket.operation || Object.hasOwn(ticket, 'decision')) {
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
    return { prompt, runnerId, mandate };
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
    const selected = await this.#store.update(state => {
      blockDependents(state);
      const tickets = Object.values(state.tickets)
        .filter(ticket => !this.#inFlight.has(ticket.id))
        .sort((a, b) => a.turn - b.turn);
      const jobs = [];
      for (const ticket of tickets) {
        const kind = nextOperation(ticket, state);
        if (!kind) continue;
        if (!ticket.operation) {
          const operation = { id: randomUUID(), kind };
          if (kind === 'followup') ticket.activeFollowup = ticket.followups.shift();
          if (kind === 'decide') {
            operation.decision = ticket.decision;
            delete ticket.decision;
          }
          ticket.operation = operation;
        }
        jobs.push(ticket);
        if (jobs.length === available) break;
      }
      return jobs;
    });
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
      ...(Object.hasOwn(ticket, 'opaqueToken') ? { opaqueToken: ticket.opaqueToken } : {}),
    };
  }

  async #advance(ticket) {
    const operation = ticket.operation;
    let result;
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
    result ??= await this.#execute(ticket, operation).catch(error => this.#failure(error));
    await this.#store.update(state => this.#commit(state, state.tickets[ticket.id], result));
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

  #commit(state, ticket, result) {
    const operation = ticket.operation.kind;
    delete ticket.operation;
    delete ticket.roleRequest;
    ticket.status = result.status;
    ticket.turn = ++state.turn;
    if (Object.hasOwn(result, 'opaqueToken')) ticket.opaqueToken = result.opaqueToken;
    if (Object.hasOwn(result, 'output')) ticket.output = result.output;
    if (operation === 'step') delete ticket.roleResult;
    if (operation === 'role' && result.roleResult) {
      ticket.roleResult = result.roleResult;
      ticket.ticketModels[result.roleResult.role] = result.roleResult.model;
    }
    if (result.status === 'needs_role') ticket.roleRequest = { role: result.role, input: result.input ?? null };
    if (result.status === 'failed') ticket.error = result.error;
    for (const notice of result.notices ?? []) addNotice(state, ticket.id, notice);
    if (!terminal.has(result.status)) return;

    ticket.outcome ??= result.status;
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
    if (closedToFollowups.has(result.status)) promoteQueuedFollowups(state, ticket, replacements);
  }
}
