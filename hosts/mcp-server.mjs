import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { acquireStoreLease } from '../src/core/store-lease.mjs';
import {
  AtomicFileStore, createWorkspaceManager, OrchestratorEngine, RoleRouter, RunnerRegistry,
} from '../src/index.mjs';

const builtInRunners = fileURLToPath(new URL('../runners/', import.meta.url));
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = { type: 'string', minLength: 1 };
const flag = { type: 'boolean' };
const schema = (properties = {}, required = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const task = { prompt: text, runnerId: text, mandate: {},
  maxOperations: { type: 'number' }, publishCommit: flag,
  exports: { type: 'array', items: schema({ name: text, path: text }, ['name', 'path']) },
};

function execute(command, args, input, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd, env, encoding: 'utf8', windowsHide: true, timeout: 600_000, maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`Role process failed (${error.code ?? error.signal}): ${stderr.trim().slice(0, 1500)}`));
      else resolve(stdout);
    });
    child.stdin.on('error', error => {
      if (!['EPIPE', 'ERR_STREAM_DESTROYED'].includes(error.code)) reject(error);
    });
    child.stdin.end(input, 'utf8');
  });
}

function openCodeExecutor(command) {
  return async request => {
    const { model, workspace, role, operationId } = request;
    const cache = new AtomicFileStore(path.join(workspace, '.agent-orchestrator', 'opencode-roles.json'));
    const existing = (await cache.read()).roleResults?.[operationId];
    if (existing !== undefined) return existing;
    const prompt = [
      'Perform this orchestrator role in the current workspace. Use the supplied role input and mandate.',
      'Use operationId to recognize retries. Keep changes safe to repeat.',
      'End with exactly one JSON object as the final text, without Markdown fences.',
      JSON.stringify(request),
    ].join('\n');
    const stdout = await execute(command, [
      'run', '--format', 'json', '--agent', `orch-${role}`, '--model', model, '--dir', workspace,
    ], prompt + '\n', {
      cwd: workspace,
      env: {
        ...process.env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { orch: { enabled: false } } }),
      },
    });
    const parts = [];
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type === 'error') throw new Error(`OpenCode role failed: ${JSON.stringify(event.error)}`);
      if (event.type === 'text') parts.push(event.part.text);
    }
    const last = parts.at(-1);
    if (!last) throw new Error('OpenCode returned no text for the role result');
    const result = JSON.parse(last);
    if (!object(result)) throw new Error('OpenCode role result must be a JSON object');
    await cache.update(state => {
      state.roleResults ??= {};
      state.roleResults[operationId] = result;
    });
    return result;
  };
}

/** Build a host with a caller-supplied executor or an explicitly configured role process. */
export async function createHost({
  root = process.env.ORCH_ROOT ?? process.cwd(),
  store: storePath = process.env.ORCH_STORE ?? path.join(root, '.agent-orchestrator', 'store.json'),
  runners = process.env.ORCH_RUNNERS?.split(path.delimiter) ?? builtInRunners,
  models = process.env.ORCH_MODELS?.split(',').map(model => model.trim()),
  policies, roleExecutor, roleCommand = process.env.ORCH_ROLE_COMMAND && JSON.parse(process.env.ORCH_ROLE_COMMAND),
  opencode = process.env.ORCH_OPENCODE,
  autoPump = true, maxConcurrency = Number(process.env.ORCH_MAX_CONCURRENCY ?? 2),
  maxOperations = Number(process.env.ORCH_MAX_OPERATIONS ?? 200),
} = {}) {
  const [registry, workspaceManager] = await Promise.all([
    RunnerRegistry.discover(runners), createWorkspaceManager(root),
  ]);
  if (roleCommand && (!Array.isArray(roleCommand) || !roleCommand.length ||
      roleCommand.some(part => typeof part !== 'string') || !roleCommand[0].trim())) {
    throw new TypeError('Role command must be a JSON array containing an executable and optional arguments');
  }
  if (!roleExecutor && (roleCommand || opencode) && !models) {
    throw new Error('Set ORCH_MODELS or --models when using a role process');
  }
  const lease = await acquireStoreLease(storePath);
  try {
    let writable = true;
    const store = new AtomicFileStore(lease.file, { assertWritable() {
      if (!writable) throw new Error('Host store is closed');
    } });
    const engine = new OrchestratorEngine({
      store, registry, workspaceManager, autoPump, maxConcurrency, maxOperations,
      roleRouter: new RoleRouter({ models: models ?? ['unconfigured'], policies }),
      roleExecutor: roleExecutor ?? (roleCommand ? async request => {
        const [program, ...args] = roleCommand;
        return JSON.parse(await execute(program, args, JSON.stringify(request) + '\n', { cwd: request.workspace }));
      } : opencode ? openCodeExecutor(opencode) : async ({ role }) => {
        throw new Error(`No executor configured for ${role}. Set ORCH_ROLE_COMMAND or ORCH_OPENCODE`);
      }),
    });
    let closing = false;
    const calls = new Set();
    const run = action => {
      if (closing) return Promise.reject(new Error('Host is closing'));
      const call = Promise.resolve().then(action);
      calls.add(call);
      void call.finally(() => calls.delete(call)).catch(() => {});
      return call;
    };
    // Bind methods to the actual instance so private engine fields stay private.
    const publicEngine = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? (...args) => run(() => value.apply(target, args)) : value;
    } });
    let closed;
    return { engine: publicEngine, registry, store, workspaceManager,
      close({ drain = autoPump } = {}) {
        if (closed) return closed;
        closing = true;
        closed = (async () => {
          await Promise.allSettled([...calls]);
          // Keep ownership while runners/roles are still executing. Paused tickets remain persisted.
          try {
            if (drain) await engine.waitForIdle();
          } finally {
            await engine.stop();
            writable = false;
            await store.flush();
            await lease.release();
          }
        })();
        return closed;
      },
    };
  } catch (error) {
    await lease.release();
    throw error;
  }
}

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
  } else if ((type && typeof value !== type) || (type === 'string' && !value.trim())) {
    throw new TypeError(`${label} must be a ${type === 'string' ? 'nonempty string' : type}`);
  }
}

/** Share the same tool contract between CLI, MCP and Cordis. */
export function createTools({ engine, registry, store, call }) {
  const tools = new Map();
  function register(name, description, inputSchema, handler) {
    tools.set(name, {
      name, description, inputSchema,
      execute(args = {}) {
        validate(args, inputSchema, 'arguments');
        return call ? call(name, args) : handler(args);
      },
    });
  }
  register('orch_list_runners', 'List discovered runner manifests.', schema(), () => ({ runners: registry.list() }));
  register('orch_submit_task', 'Queue a single task ticket.', schema({ ...task, subscriptionKey: text }, ['prompt', 'runnerId']),
    args => engine.submitTask(args));
  register('orch_submit_goal_dag', 'Queue a goal with task dependencies.', schema({
    runnerId: text, mandate: {}, maxOperations: { type: 'number' },
    tasks: { type: 'array', items: schema({ ...task, id: text, dependsOn: { type: 'array', items: text },
      integrate: { type: 'array', items: text },
      imports: { type: 'array', items: schema({ from: text, artifact: text, to: text }, ['from', 'artifact', 'to']) },
    }, ['id', 'prompt']) },
  }, ['tasks']), args => engine.submitGoalDag(args));
  register('orch_route_message', 'Route input to a subscribed ticket or create a new ticket.',
    schema({ ...task, subscriptionKey: text, ticketId: text, messageId: text,
      mode: { type: 'string', enum: ['auto', 'new', 'followup'] } }, ['prompt']), args => engine.routeMessage(args));
  register('orch_inbox', 'Summarize attention, active, queued and finished tickets with pause/cancel controls, without runner payloads.',
    schema(), () => engine.getInbox());
  register('orch_status', 'Inspect one ticket, one goal, or the current ticket and goal lists.',
    schema({ ticketId: text, goalId: text }), async ({ ticketId, goalId }) => {
      if (ticketId && goalId) throw new TypeError('Supply at most one of ticketId or goalId');
      if (ticketId || goalId) {
        const result = ticketId ? await engine.getTicket(ticketId) : await engine.getGoal(goalId);
        if (!result) throw new Error(`Unknown ${ticketId ? 'ticket' : 'goal'}: ${ticketId ?? goalId}`);
        return result;
      }
      const { tickets, goals } = await store.read();
      return { tickets: Object.values(tickets), goals: Object.values(goals) };
    });
  register('orch_checkpoint', 'Read the checkpoint for the latest committed token.',
    schema({ ticketId: text }, ['ticketId']), async ({ ticketId }) => ({ checkpoint: await engine.getCheckpoint(ticketId) }));
  register('orch_decide', 'Queue an explicit human decision for a paused ticket.',
    schema({ ticketId: text, decision: { type: 'object' } }, ['ticketId', 'decision']),
    ({ ticketId, decision }) => engine.submitDecision(ticketId, decision));
  register('orch_control_task', 'Pause, resume or cancel one ticket. Dispatched operations settle before the control takes effect; no process killing or rollback. Use a stable requestId for delivery retries.',
    schema({ ticketId: text, action: { type: 'string', enum: ['pause', 'resume', 'cancel'] }, reason: text, requestId: text }, ['ticketId', 'action']),
    args => engine.controlTask(args));
  register('orch_pump', 'Dispatch available work. Set wait to drain runnable tickets.',
    schema({ wait: flag }), async ({ wait = false }) => {
      const dispatched = await engine.pump();
      if (wait) await engine.waitForIdle();
      return { dispatched, drained: wait };
    });
  return tools;
}

/** Serve one MCP connection over UTF-8 newline-delimited JSON-RPC. */
export async function serveMcp(host, { input = process.stdin, output = process.stdout } = {}) {
  const tools = createTools(host);
  const reader = createInterface({ input, crlfDelay: Infinity });
  let phase = 'new';
  let protocolVersion;
  const send = (id, body) => new Promise((resolve, reject) => {
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n', 'utf8',
      error => error ? reject(error) : resolve());
  });
  const fail = (id, code, message) => send(id, { error: { code, message } });
  for await (const line of reader) {
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      await fail(null, -32700, 'Parse error');
      continue;
    }
    const id = request?.id;
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        (id !== undefined && id !== null && !['string', 'number'].includes(typeof id))) {
      await fail(null, -32600, 'Invalid Request');
      continue;
    }
    const { method, params } = request;
    if (id === undefined) {
      if (method === 'notifications/initialized' && phase === 'initializing') phase = 'ready';
      continue;
    }
    if (method === 'initialize') {
      if (phase !== 'new' || typeof params?.protocolVersion !== 'string') {
        await fail(id, -32602, 'Invalid initialize request');
        continue;
      }
      phase = 'initializing';
      protocolVersion = protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : protocolVersions[0];
      await send(id, { result: {
        protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'agent-orchestrator', version: '0.1.0' },
      } });
    } else if (method === 'ping') {
      await send(id, { result: {} });
    } else if (phase !== 'ready') {
      await fail(id, -32002, 'Server is awaiting initialization');
    } else if (method === 'tools/list') {
      const descriptions = [...tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      await send(id, { result: { tools: descriptions } });
    } else if (method === 'tools/call') {
      const tool = tools.get(params?.name);
      if (!tool || (params.arguments !== undefined && !object(params.arguments))) {
        await fail(id, -32602, 'Unknown tool or invalid arguments');
        continue;
      }
      let result;
      try {
        const value = await tool.execute(params.arguments);
        result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
        if (protocolVersion >= '2025-06-18') result.structuredContent = value;
      } catch (error) {
        result = { content: [{ type: 'text', text: error.message }], isError: true };
      }
      await send(id, { result });
    } else {
      await fail(id, -32601, 'Method not found');
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Do not top-level-await a dynamic import that itself imports this tool implementation.
  void (async () => {
    const { createAutoHost } = await import('./auto-host.mjs');
    const host = await createAutoHost();
    try { await serveMcp(host); } finally { await host.close(); }
  })().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
