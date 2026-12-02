import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { workspaceEnvironment } from '../src/core/git-environment.mjs';
import { storeTemporaryPrefix } from '../src/core/store.mjs';
import { acquireStoreLease } from '../src/core/store-lease.mjs';
import { execFileUntilDeadline } from '../src/process-output.mjs';
import { parseJson } from '../src/read-json.mjs';
import { assertRoleExecutorChoice, indexRoleBackends, readRoleBackends } from './role-backends.mjs';
import { expandProjectConfig } from './project-config.mjs';
import {
  AtomicFileStore, createWorkspaceManager, OrchestratorEngine, RoleRouter, RunnerRegistry,
} from '../src/index.mjs';

const builtInRunners = fileURLToPath(new URL('../runners/', import.meta.url));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function execute(command, args, input, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFileUntilDeadline(command, args, {
      cwd, env: workspaceEnvironment(env), encoding: 'buffer', windowsHide: true,
      timeout: 600_000, maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error(`Role process failed (${error.code ?? error.signal}): ${stderr.toString('utf8').trim().slice(0, 1500)}`);
        if (!child.pid) failure.code = 'ROLE_NOT_STARTED';
        reject(failure);
      } else if (!isUtf8(stdout)) reject(new Error('Role process returned invalid UTF-8'));
      else resolve(stdout.toString('utf8'));
    });
    child.stdin.on('error', error => {
      if (!['EPIPE', 'ERR_STREAM_DESTROYED'].includes(error.code)) reject(error);
    });
    child.stdin.end(input, 'utf8');
  });
}

async function executeRole(command, args, request) {
  return parseJson(await execute(command, args, JSON.stringify(request) + '\n', { cwd: request.workspace }));
}

function openCodeRoleConfig(inline) {
  let config = {};
  if (inline) {
    try {
      // Ignore comments and trailing commas outside quoted strings, as OpenCode V1 does.
      const uncommented = inline.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
        token => token.startsWith('"') ? token : ' ');
      const json = uncommented.replace(/"(?:[^"\\]|\\[\s\S])*"|,\s*(?=[}\]])/g, (token, index) => {
        if (token.startsWith('"')) return token;
        const previous = uncommented.slice(0, index).trimEnd().at(-1);
        return previous === '[' || previous === '{' ? token : '';
      });
      config = JSON.parse(json);
    } catch {
      throw new TypeError('OPENCODE_CONFIG_CONTENT must contain valid JSON or JSONC');
    }
    if (!object(config) || (Object.hasOwn(config, 'mcp') && !object(config.mcp))) {
      throw new TypeError('OPENCODE_CONFIG_CONTENT and its mcp setting must be objects');
    }
  }
  const mcp = config.mcp ?? {};
  if (Object.hasOwn(mcp, 'orch') && !object(mcp.orch)) throw new TypeError('OPENCODE_CONFIG_CONTENT mcp.orch must be an object');
  return { ...config, mcp: { ...mcp, orch: { ...mcp.orch, enabled: false } } };
}

async function verifyOpenCodeCache(workspace, file) {
  for (const target of [workspace, path.dirname(file), file]) {
    const entry = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry?.isSymbolicLink()) throw new Error(`OpenCode role cache path contains a link: ${target}`);
  }
}

function openCodeExecutor(command, inlineConfig) {
  return async request => {
    const { model, workspace, role, operationId } = request;
    const agent = `orch-${role}`;
    const file = path.join(workspace, '.agent-orchestrator', 'opencode-roles.json');
    await verifyOpenCodeCache(workspace, file);
    const cache = new AtomicFileStore(file);
    const existing = (await cache.read()).roleResults?.[operationId];
    if (existing !== undefined) return existing;
    const prompt = [
      'Perform this orchestrator role in the current workspace. Use the supplied role input and mandate.',
      'Use operationId to recognize retries. Keep changes safe to repeat.',
      'End with exactly one JSON object as the final text, without Markdown fences.',
      JSON.stringify(request),
    ].join('\n');
    const stdout = await execute(command, [
      'run', '--format', 'json', '--agent', agent, '--model', model, '--dir', workspace,
    ], prompt + '\n', {
      cwd: workspace,
      // OpenCode V1 may fall back to its default agent when --agent is missing or unsuitable.
      env: {
        OPENCODE_AUTO_SHARE: 'false',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...inlineConfig, default_agent: agent, share: 'disabled' }),
      },
    });
    let text;
    let finished;
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type === 'error') throw new Error(`OpenCode role failed: ${JSON.stringify(event.error)}`);
      if (event.type === 'step_start') {
        text = undefined;
        finished = undefined;
      } else if (event.type === 'text') {
        text = event.part.text;
        finished = undefined;
      } else if (event.type === 'step_finish') {
        finished = { text, reason: event.part.reason };
        text = undefined;
      }
    }
    if (finished?.reason !== 'stop') {
      throw new Error(`OpenCode role did not finish normally (${finished?.reason ?? 'missing step_finish'})`);
    }
    if (typeof finished.text !== 'string' || !finished.text.trim()) throw new Error('OpenCode returned no text for the role result');
    const result = parseJson(finished.text);
    if (!object(result)) throw new Error('OpenCode role result must be a JSON object');
    await verifyOpenCodeCache(workspace, file);
    await cache.update(state => {
      state.roleResults ??= {};
      state.roleResults[operationId] = result;
    });
    return result;
  };
}

/** Build a host with a caller-supplied executor or an explicitly configured role process. */
export async function createHost(options = {}) {
  const {
    root = process.env.ORCH_ROOT ?? process.cwd(),
    store: storePath = process.env.ORCH_STORE ?? path.join(root, '.agent-orchestrator', 'store.json'),
    runners = process.env.ORCH_RUNNERS?.split(path.delimiter) ?? builtInRunners,
    models = process.env.ORCH_MODELS?.split(',').map(model => model.trim()),
    policies, roleExecutor, roleCommand = process.env.ORCH_ROLE_COMMAND && JSON.parse(process.env.ORCH_ROLE_COMMAND),
    roleBackends = process.env.ORCH_ROLE_BACKENDS,
    opencode = process.env.ORCH_OPENCODE,
    openCodeConfigContent = process.env.OPENCODE_CONFIG_CONTENT,
    discoveryFile,
    autoPump = true, maxConcurrency = Number(process.env.ORCH_MAX_CONCURRENCY ?? 2),
    maxOperations = Number(process.env.ORCH_MAX_OPERATIONS ?? 200),
  } = await expandProjectConfig(options);
  const projectRoot = await realpath(path.resolve(root));
  const [registry, backends] = await Promise.all([
    RunnerRegistry.discover(runners), readRoleBackends(roleBackends, root),
  ]);
  assertRoleExecutorChoice({ roleBackends: backends, roleCommand, opencode, roleExecutor });
  const backendByModel = backends && indexRoleBackends(backends);
  if (backendByModel && models && (!Array.isArray(models) || models.some(model => !backendByModel.has(model)))) {
    throw new Error('Every configured role model must belong to a role backend');
  }
  if (roleCommand && (!Array.isArray(roleCommand) || !roleCommand.length ||
      roleCommand.some(part => typeof part !== 'string') || !roleCommand[0].trim())) {
    throw new TypeError('Role command must be a JSON array containing an executable and optional arguments');
  }
  if (!roleExecutor && (roleCommand || opencode) && !models) {
    throw new Error('Set ORCH_MODELS or --models when using a role process');
  }
  const useOpenCode = !roleExecutor && !roleCommand && opencode;
  const inheritedOpenCodeConfig = useOpenCode ? openCodeConfigContent : undefined;
  const inlineOpenCodeConfig = useOpenCode ? openCodeRoleConfig(inheritedOpenCodeConfig) : undefined;
  const openCodeBinding = inheritedOpenCodeConfig
    ? ['opencode', opencode, JSON.stringify(inlineOpenCodeConfig)] : ['opencode', opencode];
  const commandBinding = !roleExecutor && (roleCommand || opencode)
    ? createHash('sha256').update(JSON.stringify(roleCommand ? ['stdio', roleCommand] : openCodeBinding)).digest('hex')
    : undefined;
  const executeConfiguredRole = backendByModel ? async request => {
    const backend = backendByModel.get(request.model);
    return executeRole(backend.command, backend.args, request);
  } : roleCommand ? request => {
    const [program, ...args] = roleCommand;
    return executeRole(program, args, request);
  } : useOpenCode ? openCodeExecutor(opencode, inlineOpenCodeConfig) : async ({ role }) => {
    throw Object.assign(new Error(`No executor configured for ${role}. Set ORCH_ROLE_BACKENDS, ORCH_ROLE_COMMAND, or ORCH_OPENCODE`),
      { code: 'ROLE_NOT_STARTED' });
  };
  const lease = await acquireStoreLease(storePath);
  try {
    const snapshotExclusions = [{ file: lease.file, temporaryPrefix: storeTemporaryPrefix }];
    if (discoveryFile) snapshotExclusions.push({ file: discoveryFile, temporaryPrefix: `${path.basename(discoveryFile)}.` });
    const workspaceManager = await createWorkspaceManager(projectRoot, { snapshotExclusions });
    let writable = true;
    const store = new AtomicFileStore(lease.file, { canonicalPath: true, sourceRoot: workspaceManager.sourceRoot, projectRoot, assertWritable() {
      if (!writable) throw new Error('Host store is closed');
    } });
    const engine = new OrchestratorEngine({
      store, registry, workspaceManager, autoPump, maxConcurrency, maxOperations,
      roleRouter: new RoleRouter({ models: models ?? (backendByModel ? [...backendByModel.keys()] : ['unconfigured']), policies }),
      roleExecutor: roleExecutor ?? executeConfiguredRole,
      roleBackendIdentity: backendByModel ? model => backendByModel.get(model)?.identity
        : commandBinding ? () => commandBinding : undefined,
      roleReplaySafe: backendByModel ? model => backendByModel.get(model)?.replaySafe === true : undefined,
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
      close({ drain = autoPump, beforeRelease } = {}) {
        if (closed) return closed;
        closing = true;
        const stopped = drain ? undefined : engine.stop({ allowManualPump: false });
        closed = (async () => {
          await Promise.allSettled([...calls]);
          // Keep ownership while runners/roles are still executing. Paused tickets remain persisted.
          try {
            if (drain) await engine.waitForIdle();
          } finally {
            await (stopped ?? engine.stop({ allowManualPump: false }));
            writable = false;
            await store.flush();
            try { await beforeRelease?.(); }
            finally { await lease.release(); }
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
