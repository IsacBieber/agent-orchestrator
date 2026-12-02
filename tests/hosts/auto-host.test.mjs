import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createAutoHost, stopAutoService } from '../../hosts/auto-host.mjs';
import { readDescriptor, removeDescriptor, serviceSettings, writeDescriptor } from '../../hosts/service-discovery.mjs';
import { createHost } from '../../hosts/mcp-server.mjs';
import { startLocalService } from '../../hosts/local-service.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../bin/orch.mjs', import.meta.url));
const runnerId = 'simple-v3-mock';
async function until(predicate) {
  for (let attempt = 0; attempt < 300; attempt++) { if (await predicate()) return; await delay(25); }
  assert.fail('Timed out waiting for automatic scheduler lifecycle');
}
async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch one window '));
  const options = { root, serviceDirectory: path.join(root, '.agent-orchestrator/discovery') };
  const settings = await serviceSettings(options);
  t.after(async () => {
    await stopAutoService(options);
    await until(async () => !await readDescriptor(settings.file));
    await rm(root, { force: true, recursive: true });
  });
  return { options, settings };
}

test('two independent CLI processes auto-start one scheduler and tasks survive client exits', { timeout: 30_000 }, async t => {
  const { options, settings } = await setup(t);
  const env = { ...process.env, ORCH_SERVICE_DIRECTORY: options.serviceDirectory, ORCH_SERVICE_URL: '' };
  const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, '--root', options.root, ...args], { windowsHide: true, env })).stdout);
  const tickets = await Promise.all([run('submit', '--runner', runnerId, 'first window'), run('submit', '--runner', runnerId, 'second window')]);
  const descriptor = await readDescriptor(settings.file);
  assert.notEqual(descriptor.pid, process.pid);
  assert.ok(tickets[0].id !== tickets[1].id);
  await until(async () => (await run('inbox')).counts.done === 2);
  assert.equal((await readDescriptor(settings.file)).instanceId, descriptor.instanceId);
  const host = await createAutoHost(options);
  t.after(() => host.close());
  assert.equal((await host.call('orch_status', {})).tickets.length, 2);
  if (process.platform !== 'win32') assert.equal((await stat(settings.file)).mode & 0o077, 0);
  assert.ok((await readFile(settings.file, 'utf8')).includes('token'));
  assert.deepEqual(await run('stop'), { running: true, stopping: true });
  await until(async () => !await readDescriptor(settings.file));
  assert.deepEqual(await run('stop'), { running: false });
});

test('discovery overwrites a dead instance only after reacquiring the store and retains message receipts', { timeout: 30_000 }, async t => {
  const { options, settings } = await setup(t);
  const host = await createAutoHost(options);
  t.after(() => host.close());
  const message = { runnerId, mode: 'new', prompt: 'survive crash', messageId: 'stable-message' };
  const first = await host.call('orch_route_message', message);
  await host.call('orch_pump', { wait: true });
  const original = await readDescriptor(settings.file);
  process.kill(original.pid, 'SIGKILL');
  await until(async () => {
    try { process.kill(original.pid, 0); return false; } catch { return true; }
  });
  assert.deepEqual(await host.call('orch_route_message', message), first);
  assert.notEqual((await readDescriptor(settings.file)).instanceId, original.instanceId);
  assert.equal((await host.call('orch_status', {})).tickets.length, 1);
});

test('a recycled port with an unrelated health response does not strand stale discovery', { timeout: 15_000 }, async t => {
  const { options, settings } = await setup(t);
  const unrelated = http.createServer((_request, response) => response.end('<html>another service</html>'));
  await new Promise(resolve => unrelated.listen(0, '127.0.0.1', resolve));
  const stale = { version: 1, status: 'ready', instanceId: 'expired-scheduler',
    url: `http://127.0.0.1:${unrelated.address().port}`, token: 'stale-test-token-with-32-characters' };
  const host = await createAutoHost(options);
  try {
    await writeDescriptor(settings.file, stale);
    const { runners } = await host.call('orch_list_runners', {});
    assert.ok(runners.some(runner => runner.id === runnerId));
    assert.notEqual((await readDescriptor(settings.file)).instanceId, stale.instanceId);
  } finally {
    await host.close();
    await removeDescriptor(settings.file, stale.instanceId);
    await new Promise(resolve => unrelated.close(resolve));
  }
});

test('an existing manually started service is discovered, not duplicated or reconfigured', async t => {
  const { options } = await setup(t);
  const service = await startLocalService({ ...options, maxConcurrency: 1 });
  t.after(() => service.close());
  const host = await createAutoHost(options);
  assert.equal((await host.call('orch_inbox', {})).maxConcurrency, 1);
  const mismatch = await createAutoHost({ ...options, maxConcurrency: 2 });
  await assert.rejects(mismatch.call('orch_inbox', {}), /different maxConcurrency/);
  await host.close();
  assert.equal((await fetch(service.url + '/health', { headers: { Authorization: `Bearer ${service.token}` } })).status, 200);
});

test('local tools, discovery and shutdown stay on loopback when Node enables an HTTP proxy', { timeout: 15_000 }, async t => {
  if (!process.allowedNodeEnvironmentFlags.has('--use-env-proxy')) return t.skip('Node has no environment proxy support');
  const { options, settings } = await setup(t);
  let proxied = 0;
  const proxy = http.createServer((request, response) => {
    proxied++;
    request.resume();
    response.writeHead(502, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'request reached proxy fixture' }));
  });
  proxy.on('connect', (_request, socket) => {
    proxied++;
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const service = await startLocalService(options);
  try {
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const proxyKeys = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !proxyKeys.has(key.toUpperCase())));
    Object.assign(env, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: '',
      ORCH_SERVICE_DIRECTORY: options.serviceDirectory, ORCH_SERVICE_URL: '', ORCH_SERVICE_TOKEN: service.token });
    const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], {
      windowsHide: true, timeout: 5000, env,
    })).stdout);
    const direct = await run('--connect', service.url, 'status').catch(error => error);
    assert.equal(proxied, 0);
    assert.deepEqual(direct, { tickets: [], goals: [] });
    assert.deepEqual(await run('--root', options.root, 'status'), { tickets: [], goals: [] });
    assert.equal((await readDescriptor(settings.file)).instanceId, service.instanceId);
    assert.deepEqual(await run('--root', options.root, 'stop'), { running: true, stopping: true });
    await service.closed;
    assert.equal(proxied, 0);
  } finally {
    await service.close();
  }
});

test('a client waits for a known starting scheduler without launching a second worker', async t => {
  const { options, settings } = await setup(t);
  const instanceId = 'starting-test-scheduler';
  let healthChecked = Promise.withResolvers();
  let ready = false;
  let calls = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    if (request.url === '/health') {
      response.end(JSON.stringify({ instanceId, status: ready ? 'ready' : 'starting' }));
      healthChecked.resolve();
    } else {
      calls++;
      response.end(JSON.stringify({ result: { ready: true } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = await createAutoHost(options);
  const observer = await createAutoHost(options);
  try {
    await writeDescriptor(settings.file, { version: 1, status: 'ready', instanceId,
      url: `http://127.0.0.1:${server.address().port}`, token: 'local-fixture', hashes: settings.hashes });
    t.mock.method(childProcess, 'spawn', () => { throw new Error('A second worker was launched'); });
    syncBuiltinESMExports();
    const controller = new AbortController();
    const canceled = host.call('orch_status', {}, { signal: controller.signal }).catch(error => error);
    const continuing = host.call('orch_status', {});
    const continuingResult = continuing.catch(error => error);
    await healthChecked.promise;
    const reason = new Error('caller canceled');
    controller.abort(reason);
    assert.equal(await Promise.race([canceled, delay(750, 'still waiting for startup', { ref: false })]), reason);
    const closing = host.close();
    ready = true;
    assert.deepEqual(await continuingResult, { ready: true });
    await closing;
    assert.equal(calls, 1);

    ready = false;
    healthChecked = Promise.withResolvers();
    const observation = new AbortController();
    const waited = observer.call('orch_wait_dispatch', {}, { signal: observation.signal }).catch(error => error);
    await healthChecked.promise;
    observation.abort(reason);
    assert.equal(await waited, reason);
    const observerClosed = observer.close().then(() => 'closed');
    assert.equal(await Promise.race([observerClosed, delay(750, 'still discovering', { ref: false })]), 'closed');
    assert.equal(calls, 1);
  } finally {
    ready = true;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await host.close();
    await observer.close();
    await removeDescriptor(settings.file, instanceId);
    await new Promise(resolve => server.close(resolve));
  }
});

test('a running scheduler freezes the role backend table and can stop after the file changes', async t => {
  const { options, settings } = await setup(t);
  const file = path.join(options.root, 'role-backends.json');
  const backend = { id: 'local', models: ['test/model'], command: process.execPath, args: ['--version'] };
  await writeFile(file, JSON.stringify([backend]));
  const configured = { ...options, roleBackends: 'role-backends.json' };
  const first = await createAutoHost(configured);
  t.after(() => first.close());
  assert.ok((await first.call('orch_list_runners', {})).runners.some(runner => runner.id === runnerId));
  await writeFile(file, JSON.stringify([{ ...backend, args: ['--help'] }]));
  const mismatched = await createAutoHost(configured);
  t.after(() => mismatched.close());
  await assert.rejects(mismatched.call('orch_inbox', {}), /different roleBackends/);
  await writeFile(file, '{');
  assert.deepEqual(await stopAutoService(configured), { running: true, stopping: true });
  await until(async () => !await readDescriptor(settings.file));
});

test('automatic clients reject a different inline OpenCode role config', async t => {
  const { options } = await setup(t);
  const configured = { ...options, opencode: process.execPath, models: ['mock/model'], roleCommand: null };
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  });
  process.env.OPENCODE_CONFIG_CONTENT = '{"permission":{"bash":"deny"}}';
  const original = await createAutoHost(configured);
  try {
    assert.ok((await original.call('orch_list_runners', {})).runners.some(runner => runner.id === runnerId));
    process.env.OPENCODE_CONFIG_CONTENT = '{"permission":{"bash":"ask"}}';
    const changed = await createAutoHost(configured);
    try { await assert.rejects(changed.call('orch_list_runners', {}), /different openCodeConfigContent/); }
    finally { await changed.close(); }
  } finally { await original.close(); }
});

test('ambiguous role process settings fail before a scheduler is connected or started', async t => {
  const { options } = await setup(t);
  const configured = { ...options, models: ['mock/model'],
    roleCommand: [process.execPath, '--version'], opencode: process.execPath };
  for (const open of [createHost, createAutoHost]) {
    await assert.rejects(async () => {
      const host = await open(configured);
      await host.close();
    }, /Choose roleBackends, roleCommand, opencode, or roleExecutor/);
  }
});

test('stale discovery never permits stealing a live embedded host lease', { timeout: 15_000 }, async t => {
  const { options, settings } = await setup(t);
  const host = await createHost({ ...options, autoPump: false });
  t.after(() => host.close());
  const auto = await createAutoHost(options);
  await assert.rejects(auto.call('orch_inbox', {}), /embedded\/standalone host/);
  await host.close();
  assert.equal((await auto.call('orch_inbox', {})).counts.done, 0);
});

test('invalid background configuration fails without leaving an owned store or live worker', async t => {
  const { options, settings } = await setup(t);
  await assert.rejects(createAutoHost({ ...options, maxConcurrency: 0 }), /positive integer/);
  const bad = await createAutoHost({ ...options, runners: path.join(options.root, 'missing-runner') });
  await assert.rejects(bad.call('orch_inbox', {}));
  assert.equal(await readDescriptor(settings.file), undefined);
  const good = await createAutoHost(options);
  assert.equal((await good.call('orch_inbox', {})).counts.done, 0);
});

test('MCP and Cordis automatically share the CLI-started scheduler with no URL or token configuration', { timeout: 20_000 }, async t => {
  const { options, settings } = await setup(t);
  const host = await createAutoHost(options);
  const ticket = await host.call('orch_submit_task', { runnerId, prompt: 'single window' });
  await host.call('orch_pump', { wait: true });
  const descriptor = await readDescriptor(settings.file);
  const pending = exec(process.execPath, [fileURLToPath(new URL('../../hosts/mcp-server.mjs', import.meta.url))], {
    windowsHide: true, timeout: 10_000,
    env: { ...process.env, ORCH_ROOT: options.root, ORCH_SERVICE_DIRECTORY: options.serviceDirectory, ORCH_SERVICE_URL: '' },
  });
  pending.child.stdin.end([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'orch_status', arguments: { ticketId: ticket.id } } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  const output = await pending;
  assert.equal(output.stderr, '');
  assert.equal(JSON.parse(output.stdout.trim().split('\n')[1]).result.structuredContent.status, 'completed');
  const { apply } = await import('../../hosts/dsh-bundle/index.js');
  let plugin;
  apply({ provide(_name, value) { plugin = value; }, tools: { register() {} } }, options);
  assert.equal((await plugin.call('orch_inbox', {})).counts.done, 1);
  await plugin.close();
  await host.close();
  assert.equal((await readDescriptor(settings.file)).instanceId, descriptor.instanceId);
});

test('graceful stop reports draining, holds ownership and does not launch a competing worker', async t => {
  const { options, settings } = await setup(t);
  const seed = await createHost({ ...options, autoPump: false });
  const ticket = await seed.engine.submitTask({ runnerId, prompt: 'long role' });
  await seed.store.update(state => Object.assign(state.tickets[ticket.id], {
    status: 'needs_role', workspace: { kind: 'directory', path: options.root },
    roleRequest: { role: 'work', input: null },
  }));
  await seed.close();
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const service = await startLocalService({ ...options, roleExecutor: () => {
    entered(); return new Promise(resolve => { release = resolve; });
  } });
  await started;
  const auto = await createAutoHost(options);
  try {
    assert.deepEqual(await stopAutoService(options), { running: true, stopping: true });
    await until(async () => (await readDescriptor(settings.file))?.status === 'stopping');
    await assert.rejects(auto.call('orch_inbox', {}), /scheduler is stopping/);
    assert.deepEqual(await stopAutoService(options), { running: true, stopping: true });
    assert.equal((await readDescriptor(settings.file)).instanceId, service.instanceId);
  } finally { release({ done: true }); await service.closed; }
});

test('CLI MCP and Cordis control the same durable pause without bypassing a human decision', { timeout: 20_000 }, async t => {
  const { options } = await setup(t);
  const seed = await createHost({ ...options, autoPump: false });
  const ticket = await seed.engine.submitTask({ runnerId, prompt: 'hold approval', mandate: { awaitApproval: true } });
  await seed.engine.waitForIdle();
  await seed.close();
  const env = { ...process.env, ORCH_SERVICE_DIRECTORY: options.serviceDirectory, ORCH_SERVICE_URL: '' };
  const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, '--root', options.root, ...args], { windowsHide: true, env })).stdout);
  assert.equal((await run('pause', ticket.id, '先处理另一个', '--request-id', 'pause-message')).pause.reason, '先处理另一个');
  const { apply } = await import('../../hosts/dsh-bundle/index.js');
  let plugin;
  apply({ provide(_name, value) { plugin = value; }, tools: { register() {} } }, options);
  t.after(() => plugin.close());
  assert.equal((await plugin.call('orch_control_task', { ticketId: ticket.id, action: 'resume' })).pause, undefined);
  assert.equal((await run('status', ticket.id)).status, 'awaiting_human');
  assert.equal((await run('pause', ticket.id, '先处理另一个', '--request-id', 'pause-message')).pause, undefined);
  const pending = exec(process.execPath, [cli, '--root', options.root, 'mcp'], { windowsHide: true, env, timeout: 10_000 });
  pending.child.stdin.end([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'orch_control_task', arguments: { ticketId: ticket.id, action: 'pause' } } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  const response = JSON.parse((await pending).stdout.trim().split('\n')[1]);
  assert.ok(response.result.structuredContent.pause.effectiveAt);
  await run('decide', ticket.id, 'approve');
  await run('pump');
  assert.equal((await run('status', ticket.id)).status, 'awaiting_human');
  const cancelled = await run('cancel', ticket.id, '不需要继续');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancellation.reason, '不需要继续');
  assert.equal(cancelled.cancelledInputs.decision.action, 'approve');
  assert.equal((await run('cancel', ticket.id)).status, 'cancelled');
  await assert.rejects(run('resume', ticket.id), /closed/);
});
