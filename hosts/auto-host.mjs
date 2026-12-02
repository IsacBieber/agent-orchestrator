import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRemoteHost } from './local-service.mjs';
import { readDescriptor, serviceSettings } from './service-discovery.mjs';
import { createServiceRequest } from './service-transport.mjs';
import { acquireStoreLease } from '../src/core/store-lease.mjs';

const startupTimeoutMs = 30_000;

async function discover(settings, signal) {
  signal?.throwIfAborted();
  const descriptor = await readDescriptor(settings.file);
  signal?.throwIfAborted();
  if (typeof descriptor?.instanceId !== 'string' || !descriptor.instanceId) return;
  if (descriptor.status === 'stopping') {
    try {
      const lease = await acquireStoreLease(settings.launch.store);
      await lease.release();
      return; // A crashed shutdown left stale discovery; the OS lease is authoritative.
    } catch (error) {
      if (error.code === 'STORE_BUSY') return { stopping: true };
      throw error;
    }
  }
  let request;
  try { request = createServiceRequest(descriptor); } catch { return; }
  let health;
  try {
    const timeout = AbortSignal.timeout(1500);
    const response = await request('/health', { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) return;
    health = response.json();
  } catch {
    signal?.throwIfAborted();
    return;
  }
  if (health?.instanceId !== descriptor.instanceId) return;
  for (const key of settings.explicit) {
    if (descriptor.hashes?.[key] !== settings.hashes[key]) throw new Error(`Shared scheduler already running with different ${key}; stop it before changing execution settings`);
  }
  if (health.status === 'starting') return { starting: true, request };
  if (health.status !== 'ready') return { stopping: true };
  return { remote: createRemoteHost(descriptor), request };
}

async function findAvailable(settings, signal, deadline = performance.now() + startupTimeoutMs) {
  while (true) {
    const found = await discover(settings, signal);
    if (found?.stopping) throw new Error('Shared scheduler is stopping; wait for its current work to finish');
    if (!found?.starting) return found?.remote;
    if (performance.now() >= deadline) throw new Error('Shared scheduler did not become ready before startup timed out');
    await delay(100, undefined, { signal });
  }
}

function launch(options, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./service-worker.mjs', import.meta.url))], {
      detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timer = setTimeout(() => complete(new Error('Background scheduler startup timed out')), startupTimeoutMs);
    let settled = false;
    const complete = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      listener[Symbol.dispose]();
      if (child.connected) child.disconnect();
      child.unref();
      error ? reject(error) : resolve();
    };
    // A detached worker can keep starting after this client closes.
    const listener = addAbortListener(signal, () => complete(signal.reason));
    child.once('error', complete);
    child.once('exit', (code, signal) => complete(new Error(`Background scheduler exited during startup (${code ?? signal})`)));
    child.once('message', message => complete(message.ready ? undefined : Object.assign(new Error(message.error ?? 'Service startup failed'), { code: message.code })));
    child.send(options, error => { if (error) complete(error); });
  });
}

async function waitForConnection(connection, signal) {
  if (!signal) return connection;
  const canceled = Promise.withResolvers();
  const listener = addAbortListener(signal, () => canceled.reject(signal.reason));
  try {
    // Discovery is shared by callers. Cancellation only interrupts this caller's wait.
    return await Promise.race([connection, canceled.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}

/** One-window entry: discover or start a single detached scheduler, then use its tools. */
export async function createAutoHost(options = {}) {
  const url = options.url ?? process.env.ORCH_SERVICE_URL;
  if (url) return createRemoteHost({ url, token: options.token ?? process.env.ORCH_SERVICE_TOKEN });
  if (options.roleExecutor) throw new TypeError('Background hosts use roleBackends, roleCommand, or opencode. Use createHost for an in-memory roleExecutor');
  const settings = await serviceSettings(options);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const connecting = new Set();
  let pending;
  let closed = false;
  const connect = () => pending ??= (async () => {
    const existing = await findAvailable(settings, signal);
    if (existing) return existing;
    try { await launch(settings.launch, signal); }
    catch (error) {
      if (error.code !== 'STORE_BUSY') throw error;
      // Another window may be between ownership acquisition and descriptor publication.
      const deadline = performance.now() + startupTimeoutMs;
      for (let attempt = 0; attempt < 60 && performance.now() < deadline; attempt++) {
        const winner = await findAvailable(settings, signal, deadline);
        if (winner) return winner;
        await delay(100, undefined, { signal });
      }
      throw new Error('Store is owned by an embedded/standalone host or its service has not become ready; close that host first');
    }
    const started = await findAvailable(settings, signal);
    if (!started) throw new Error('Background scheduler started but discovery failed');
    return started;
  })().finally(() => { pending = undefined; });
  return {
    async call(name, args, context) {
      if (closed) throw new Error('Host is closing');
      const caller = context?.signal;
      caller?.throwIfAborted();
      const connection = waitForConnection(connect(), caller);
      connecting.add(connection);
      try {
        const remote = await connection;
        // Never retry a submitted call: delivery may have succeeded even if the connection failed.
        return remote.call(name, args, context);
      } finally { connecting.delete(connection); }
    },
    async close() {
      closed = true;
      // Calls still awaiting delivery keep their connection. An abandoned discovery may stop.
      await Promise.allSettled(connecting);
      lifetime.abort(new Error('Host is closing'));
      await pending?.catch(() => {});
    },
  };
}

/** Stop only an already discovered scheduler. Never start one just to stop it. */
export async function stopAutoService(options = {}) {
  const settings = await serviceSettings(options, { identityOnly: true });
  const found = await discover(settings);
  if (!found) return { running: false };
  if (found.stopping) return { running: true, stopping: true };
  const response = await found.request('/shutdown', { method: 'POST', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Scheduler stop failed (${response.status})`);
  response.json();
  return { running: true, stopping: true };
}
