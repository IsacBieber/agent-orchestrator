import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { stopAutoService } from '../../hosts/auto-host.mjs';
import { createHost, createTools } from '../../hosts/mcp-server.mjs';
import { createRemoteHost, startLocalService } from '../../hosts/local-service.mjs';
import { serviceSettings } from '../../hosts/service-discovery.mjs';
import { acquireStoreLease } from '../../src/core/store-lease.mjs';
import { AtomicFileStore, OrchestratorEngine } from '../../src/index.mjs';

const cli = fileURLToPath(new URL('../../bin/orch.mjs', import.meta.url));
const exec = promisify(execFile);
const token = 'local-test-token-with-at-least-32-characters';
const runnerId = 'simple-v3-mock';

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch service '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: path.join(root, '.agent-orchestrator', 'state.json') };
}

async function until(predicate) {
  for (let index = 0; index < 200; index++) {
    if (await predicate()) return;
    await delay(25);
  }
  assert.fail('Timed out waiting for background work');
}

function launch(t, config) {
  const child = spawn(process.execPath, [cli, '--root', config.root, '--store', config.store, 'serve'], {
    windowsHide: true, stdio: 'pipe',
    env: { ...process.env, ORCH_SERVICE_URL: '', ORCH_SERVICE_TOKEN: token },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Service startup timed out')), 10_000);
    lines.once('line', line => { clearTimeout(timer); resolve(JSON.parse(line)); });
    void exited.then(() => { clearTimeout(timer); reject(new Error(stderr)); });
    child.once('error', reject);
  });
  // A losing contender may exit before the test awaits its readiness.
  void ready.catch(() => {});
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; lines.close(); });
  return { child, ready, exited };
}

test('host ownership is exclusive, canonical, released on close and on initialization errors', async t => {
  const config = await setup(t);
  const host = await createHost({ ...config, autoPump: false });
  try {
    await assert.rejects(createHost({ ...config, autoPump: false }), { code: 'STORE_BUSY' });
    await assert.rejects(createHost({ ...config, store: path.join(config.root, '.agent-orchestrator', '..', '.agent-orchestrator', 'state.json') }), { code: 'STORE_BUSY' });
    const queued = await host.engine.submitTask({ runnerId, prompt: 'must stay queued' });
    await host.close();
    await host.close();
    await assert.rejects(host.engine.pump(), /closing/);
    await assert.rejects(host.store.update(state => { state.turn++; }), /closed/);
    const reopened = await createHost({ ...config, autoPump: false });
    try { assert.equal((await reopened.engine.getTicket(queued.id)).status, 'queued'); }
    finally { await reopened.close(); }
    await assert.rejects(createHost({ ...config, maxConcurrency: 0 }), /positive integer/);
    const recovered = await createHost({ ...config, autoPump: false });
    await recovered.close();
  } finally { await host.close(); }
});

test('a stopped scheduler cannot resume a persisted store in a different source project', async t => {
  const config = await setup(t);
  const other = await setup(t);
  const options = { ...config, token, serviceDirectory: path.join(config.root, 'services') };
  const first = await createHost({ ...options, autoPump: false });
  const ticket = await first.engine.submitTask({ runnerId, prompt: 'must run in original source' });
  await first.close();

  await assert.rejects(async () => {
    const wrongProject = await startLocalService({ ...options, root: other.root });
    await wrongProject.close();
  }, { code: 'STORE_SOURCE_CHANGED' });
  const { file } = await serviceSettings(options);
  await assert.rejects(readFile(file), { code: 'ENOENT' });

  const original = await startLocalService(options);
  try {
    const remote = createRemoteHost(original);
    await remote.call('orch_pump', { wait: true });
    const finished = await remote.call('orch_status', { ticketId: ticket.id });
    assert.equal(finished.status, 'completed');
    assert.ok(path.relative(config.root, finished.workspace.path).startsWith('.agent-orchestrator'));
  } finally {
    await original.close();
  }
});

test('different project roots in one Git repository cannot reopen each other’s store', async t => {
  const { root, store } = await setup(t);
  await exec('git', ['init', '-b', 'main', root], { windowsHide: true });
  const originalRoot = path.join(root, 'app-one');
  const otherRoot = path.join(root, 'app-two');
  await Promise.all([mkdir(originalRoot), mkdir(otherRoot)]);
  const options = { store, autoPump: false };
  const original = await createHost({ ...options, root: originalRoot });
  const ticket = await original.engine.submitTask({ runnerId, prompt: 'belongs to app one' });
  await original.close();

  const other = await createHost({ ...options, root: otherRoot });
  try { await assert.rejects(other.engine.getTicket(ticket.id), { code: 'STORE_SOURCE_CHANGED' }); }
  finally { await other.close(); }

  const reopened = await createHost({ ...options, root: originalRoot });
  try { assert.equal((await reopened.engine.getTicket(ticket.id)).status, 'queued'); }
  finally { await reopened.close(); }

  const persisted = await new AtomicFileStore(store).read();
  assert.equal(persisted.version, 10);
  assert.equal(path.relative(originalRoot, persisted.projectRoot), '');
  assert.equal(path.relative(root, persisted.sourceRoot), '');

  const legacyStore = path.join(path.dirname(store), 'legacy.json');
  delete persisted.projectRoot;
  await writeFile(legacyStore, JSON.stringify({ ...persisted, version: 9 }));
  const legacy = await createHost({ ...options, root: originalRoot, store: legacyStore });
  try {
    assert.equal((await legacy.engine.getTicket(ticket.id)).status, 'queued');
    await legacy.engine.submitTask({ runnerId, prompt: 'bind legacy store to the original project' });
    assert.equal(path.relative(originalRoot, (await legacy.store.read()).projectRoot), '');
  } finally { await legacy.close(); }
});

test('directory ticket snapshots omit scheduler state and discovery files from custom paths', async t => {
  const { root } = await setup(t);
  const data = path.join(root, 'data');
  const store = path.join(data, 'ticket-state.json');
  const options = { root, store, token, serviceDirectory: data };
  const descriptor = (await serviceSettings(options)).file;
  const other = await setup(t);
  const otherDescriptor = (await serviceSettings({ ...other, serviceDirectory: data })).file;
  const oldStoreTemp = path.join(data, '.state-be94e1d2-c0f9-46a3-9daf-f999a7cb0cd6.tmp');
  const oldDescriptorTemp = `${descriptor}.be94e1d2-c0f9-46a3-9daf-f999a7cb0cd6.tmp`;
  const otherDescriptorTemp = `${otherDescriptor}.be94e1d2-c0f9-46a3-9daf-f999a7cb0cd6.tmp`;
  await Promise.all([
    writeFile(path.join(data, 'input.txt'), 'project data'),
    writeFile(oldStoreTemp, 'interrupted state write'),
    writeFile(oldDescriptorTemp, 'interrupted discovery write'),
    writeFile(otherDescriptor, JSON.stringify({ version: 1, token: 'other-fixture-token' })),
    writeFile(otherDescriptorTemp, 'interrupted discovery write for the other project'),
  ]);
  const service = await startLocalService(options);
  try {
    const remote = createRemoteHost(service);
    const ticket = await remote.call('orch_submit_task', { runnerId, prompt: 'check directory isolation' });
    await remote.call('orch_pump', { wait: true });
    const completed = await remote.call('orch_status', { ticketId: ticket.id });
    assert.equal(completed.status, 'completed');
    assert.equal(await readFile(path.join(completed.workspace.path, 'data', 'input.txt'), 'utf8'), 'project data');
    for (const file of [store, descriptor, oldStoreTemp, oldDescriptorTemp, otherDescriptor, otherDescriptorTemp]) {
      await assert.rejects(readFile(path.join(completed.workspace.path, path.relative(root, file))), { code: 'ENOENT' }, path.basename(file));
    }
  } finally { await service.close(); }
});

test('disconnecting a dispatch wait releases the service observer and keeps the ticket', { timeout: 10_000 }, async t => {
  const config = await setup(t);
  const service = await startLocalService({ ...config, serviceDirectory: path.join(config.root, 'services') });
  try {
    const remote = createRemoteHost(service);
    const requestId = 'disconnect-wait';
    const { ticketIds } = await remote.call('orch_dispatch', { requestId, runnerId,
      tasks: [{ id: 'review', prompt: 'keep waiting for approval', mandate: { awaitApproval: true } }] });
    await remote.call('orch_pump', { wait: true });
    const { cursor } = await remote.call('orch_status', { requestId });
    const observing = Promise.withResolvers();
    const released = Promise.withResolvers();
    const subscribe = AtomicFileStore.prototype.subscribeToCommits;
    t.mock.method(AtomicFileStore.prototype, 'subscribeToCommits', function (listener) {
      const unsubscribe = subscribe.call(this, listener);
      observing.resolve();
      return () => { unsubscribe(); released.resolve(true); };
    });

    const controller = new AbortController();
    const wait = assert.rejects(remote.call('orch_wait_dispatch', { requestId, after: cursor, timeoutMs: 15_000 },
      { signal: controller.signal }), { name: 'AbortError' });
    await observing.promise;
    controller.abort();
    await wait;
    assert.equal(await Promise.race([released.promise, delay(1_000, false, { ref: false })]), true);
    const ticket = await remote.call('orch_status', { ticketId: ticketIds.review });
    assert.equal(ticket.status, 'awaiting_human');
  } finally { await service.close(); }
});

test('service shutdown still owns the store when removing its discovery descriptor', async t => {
  const config = await setup(t);
  const options = { ...config, token, serviceDirectory: path.join(config.root, 'services') };
  const { file } = await serviceSettings(options);
  const service = await startLocalService(options);
  let checked = false;
  const remove = fs.rm;
  t.mock.method(fs, 'rm', async (target, ...args) => {
    if (target === file) {
      checked = true;
      await assert.rejects(async () => {
        const contender = await acquireStoreLease(config.store);
        await contender.release();
      }, { code: 'STORE_BUSY' });
    }
    return remove(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    await service.close();
    assert.equal(checked, true);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    const contender = await acquireStoreLease(config.store);
    await contender.release();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('stopping the service releases active dispatch waits and keeps their tickets', { timeout: 10_000 }, async t => {
  const config = await setup(t);
  const options = { ...config, serviceDirectory: path.join(config.root, 'services') };
  const service = await startLocalService(options);
  const controller = new AbortController();
  try {
    const remote = createRemoteHost(service);
    const requestId = 'shutdown-wait';
    const { ticketIds } = await remote.call('orch_dispatch', { requestId, runnerId,
      tasks: [{ id: 'review', prompt: 'keep the approval pending', mandate: { awaitApproval: true } }] });
    await remote.call('orch_pump', { wait: true });
    const { cursor } = await remote.call('orch_status', { requestId });
    const observing = Promise.withResolvers();
    const subscribe = AtomicFileStore.prototype.subscribeToCommits;
    t.mock.method(AtomicFileStore.prototype, 'subscribeToCommits', function (listener) {
      const unsubscribe = subscribe.call(this, listener);
      observing.resolve();
      return unsubscribe;
    });
    const wait = remote.call('orch_wait_dispatch', { requestId, after: cursor, timeoutMs: 15_000 },
      { signal: controller.signal });
    void wait.catch(() => {});
    await observing.promise;

    assert.deepEqual(await stopAutoService(options), { running: true, stopping: true });
    const closed = service.closed.then(() => true);
    assert.equal(await Promise.race([closed, delay(1_000, false, { ref: false })]), true);
    await assert.rejects(wait, /Service is stopping/);
    const reopened = await createHost({ ...options, autoPump: false });
    try { assert.equal((await reopened.engine.getTicket(ticketIds.review)).status, 'awaiting_human'); }
    finally { await reopened.close(); }
  } finally {
    controller.abort();
    await service.close();
  }
});

test('shutdown can finish while clients still have incomplete tool requests', { timeout: 10_000 }, async t => {
  const config = await setup(t);
  const options = { ...config, token, serviceDirectory: path.join(config.root, 'services') };
  const uploading = Promise.withResolvers();
  const { createServer } = http;
  t.mock.method(http, 'createServer', (...args) => createServer(...args).on('request', request => {
    if (request.url === '/tools/call') uploading.resolve();
  }));
  const service = await startLocalService(options);
  const request = http.request(service.url + '/tools/call', { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': 100,
  } });
  const rejected = http.request(service.url + '/tools/call', { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain', 'Content-Length': 100,
  } });
  request.on('error', () => {});
  rejected.on('error', () => {});
  try {
    request.write('{');
    await uploading.promise;
    const response = once(rejected, 'response');
    rejected.write('partial text');
    const [reply] = await response;
    reply.resume();
    assert.equal(reply.statusCode, 415);
    assert.deepEqual(await stopAutoService(options), { running: true, stopping: true });
    assert.equal(await Promise.race([service.closed.then(() => true), delay(1_000, false, { ref: false })]), true);
    const lease = await acquireStoreLease(config.store);
    await lease.release();
  } finally {
    request.destroy();
    rejected.destroy();
    await service.close();
  }
});

test('the service does not report ready before the initial scheduler pass finishes', async t => {
  const config = await setup(t);
  const options = { ...config, token, serviceDirectory: path.join(config.root, 'services') };
  const { file, launch } = await serviceSettings(options);
  const initialRead = Promise.withResolvers();
  const read = fs.readFile;
  t.mock.method(fs, 'readFile', async (target, ...args) => {
    if (target === launch.store) await initialRead.promise;
    return read(target, ...args);
  });
  syncBuiltinESMExports();
  const starting = startLocalService(options);
  try {
    let descriptor;
    await until(async () => {
      try { descriptor = JSON.parse(await read(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return descriptor;
    });
    const headers = { Authorization: `Bearer ${token}` };
    const response = await fetch(descriptor.url + '/health', { headers });
    assert.equal((await response.json()).status, 'starting');
    await assert.rejects(createRemoteHost(descriptor).call('orch_list_runners'), /Service is starting/);
    initialRead.resolve();
    const service = await starting;
    assert.equal((await (await fetch(service.url + '/health', { headers })).json()).status, 'ready');
  } finally {
    initialRead.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await (await starting).close();
  }
});

test('stop can shut down a service that has published discovery but is still starting', async t => {
  const config = await setup(t);
  const options = { ...config, token, serviceDirectory: path.join(config.root, 'services') };
  const unrelatedRoot = path.join(config.root, 'other-project');
  await mkdir(unrelatedRoot);
  const { file, launch } = await serviceSettings(options);
  const initialRead = Promise.withResolvers();
  const read = fs.readFile;
  t.mock.method(fs, 'readFile', async (target, ...args) => {
    if (target === launch.store) await initialRead.promise;
    return read(target, ...args);
  });
  syncBuiltinESMExports();
  const starting = startLocalService(options);
  void starting.catch(() => {});
  try {
    await until(async () => read(file).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }));
    await assert.rejects(stopAutoService({ ...options, root: unrelatedRoot }), /different root/);
    assert.deepEqual(await stopAutoService(options), { running: true, stopping: true });
    await assert.rejects(async () => {
      const contender = await acquireStoreLease(config.store);
      await contender.release();
    }, { code: 'STORE_BUSY' });
    initialRead.resolve();
    await assert.rejects(starting, /stopped during startup/);
    assert.deepEqual(await stopAutoService(options), { running: false });
    const lease = await acquireStoreLease(config.store);
    await lease.release();
  } finally {
    initialRead.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await (await starting.catch(() => undefined))?.close();
  }
});

test('stopping during discovery publication waits for the initial write', { timeout: 10_000 }, async t => {
  const config = await setup(t);
  const options = { ...config, token, serviceDirectory: path.join(config.root, 'services') };
  const { file } = await serviceSettings(options);
  const publishing = Promise.withResolvers();
  const release = Promise.withResolvers();
  let server;
  let writes = 0;
  const { createServer } = http;
  const { mkdir, rename } = fs;
  t.mock.method(http, 'createServer', (...args) => server = createServer(...args));
  t.mock.method(fs, 'mkdir', (target, ...args) => {
    if (target === options.serviceDirectory) writes++;
    return mkdir(target, ...args);
  });
  t.mock.method(fs, 'rename', async (source, target) => {
    if (target === file && writes === 1) {
      publishing.resolve();
      await release.promise;
    }
    return rename(source, target);
  });
  syncBuiltinESMExports();
  const starting = startLocalService(options);
  void starting.catch(() => {});
  try {
    await publishing.promise;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/shutdown`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 202);
    assert.equal(writes, 1);
    release.resolve();
    await assert.rejects(starting, /stopped during startup/);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    const lease = await acquireStoreLease(config.store);
    await lease.release();
  } finally {
    release.resolve();
    await (await starting.catch(() => undefined))?.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('local service rejects tokens that cannot be sent in an authorization header', async t => {
  const config = await setup(t);
  const invalid = '令'.repeat(32);
  await assert.rejects(async () => {
    const service = await startLocalService({ ...config, token: invalid, serviceDirectory: path.join(config.root, 'services') });
    await service.close();
  }, /valid in an HTTP authorization header/);
  assert.throws(() => createRemoteHost({ url: 'http://127.0.0.1:1', token: invalid }), /invalid in an HTTP authorization header/);
});

test('remote JavaScript callers cannot send non-finite numbers as null', async () => {
  const remote = createRemoteHost({ url: 'http://127.0.0.1:1', token });
  await assert.rejects(remote.call('orch_submit_task', { prompt: 'invalid amount', mandate: { limit: Infinity } }),
    /number outside the supported range/);
});

test('loopback API authenticates all calls, rejects browser origins and invalid requests', async t => {
  const config = await setup(t);
  const service = await startLocalService({ ...config, token });
  t.after(() => service.close());
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(service.url + '/health')).status, 401);
  assert.equal((await fetch(service.url + '/health', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(service.url + '/health', { headers: { ...headers, Origin: 'https://example.test' } })).status, 401);
  assert.deepEqual(await (await fetch(service.url + '/health', { headers })).json(), { status: 'ready', instanceId: service.instanceId });
  for (const body of ['not-json', '{}', JSON.stringify({ name: 'orch_submit_task', arguments: {} })]) {
    assert.equal((await fetch(service.url + '/tools/call', { method: 'POST', headers, body })).status, 400);
  }
  const badEncoding = Buffer.concat([
    Buffer.from(`{"name":"orch_submit_task","arguments":{"runnerId":"${runnerId}","prompt":"`),
    Buffer.from([0xff]), Buffer.from('"}}'),
  ]);
  assert.equal((await fetch(service.url + '/tools/call', { method: 'POST', headers, body: badEncoding })).status, 400);
  const unrepresentable = `{"name":"orch_submit_task","arguments":{"runnerId":"${runnerId}","prompt":"must not enqueue","mandate":{"n":-1e400}}}`;
  const rejected = await fetch(service.url + '/tools/call', { method: 'POST', headers, body: unrepresentable });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /outside the supported range/);
  const json = JSON.stringify({ name: 'orch_status' });
  for (const [contentType, status] of [['Application/JSON; charset=UTF-8', 200], ['application/jsonp', 415]]) {
    assert.equal((await fetch(service.url + '/tools/call', {
      method: 'POST', headers: { ...headers, 'Content-Type': contentType }, body: json,
    })).status, status);
  }
  const chunked = Readable.from([Buffer.alloc(1024 * 1024 + 1)]);
  assert.equal((await fetch(service.url + '/tools/call', { method: 'POST', headers, body: chunked, duplex: 'half' })).status, 413);
  const oversized = http.request(service.url + '/tools/call', {
    method: 'POST', headers: { ...headers, 'Content-Length': 1024 * 1024 + 1 },
  });
  try {
    const replied = once(oversized, 'response');
    oversized.flushHeaders();
    const response = await Promise.race([replied, delay(1_000, [], { ref: false })]);
    assert.equal(response[0]?.statusCode, 413);
    response[0].resume();
  } finally { oversized.destroy(); }
  const remote = createRemoteHost({ url: service.url, token });
  const tools = createTools(remote);
  assert.deepEqual((await tools.get('orch_status').execute()).tickets, []);
  assert.equal((await tools.get('orch_inbox').execute()).counts.queued, 0);
  for (const url of ['https://127.0.0.1:123', 'http://example.com', 'http://127.0.0.1:12/path', 'http://user@127.0.0.1:12']) {
    assert.throws(() => createRemoteHost({ url, token }), /Service URL/);
  }
  await assert.rejects(createRemoteHost({ url: service.url, token: 'wrong' }).call('orch_inbox', {}), /Unauthorized/);
});

test('multiple clients share one scheduler and preserve ingress receipts across service restarts', async t => {
  const config = await setup(t);
  let service = await startLocalService({ ...config, token, maxConcurrency: 1 });
  t.after(() => service.close());
  let remote = createRemoteHost({ url: service.url, token });
  const message = { mode: 'new', runnerId, prompt: 'mobile retry', subscriptionKey: 'personal', messageId: 'mobile-1' };
  const results = await Promise.all(Array.from({ length: 12 }, () => remote.call('orch_route_message', message)));
  assert.ok(results.every(value => value.ticketId === results[0].ticketId));
  const tickets = await Promise.all(Array.from({ length: 5 }, (_, index) => remote.call('orch_submit_task', { runnerId, prompt: `task ${index}` })));
  await remote.call('orch_pump', { wait: true });
  assert.equal((await remote.call('orch_inbox', {})).counts.done, 6);
  assert.equal((await remote.call('orch_inbox', {})).maxConcurrency, 1);
  await service.close();
  service = await startLocalService({ ...config, token });
  remote = createRemoteHost({ url: service.url, token });
  assert.deepEqual(await remote.call('orch_route_message', message), results[0]);
  assert.equal((await remote.call('orch_status', {})).tickets.length, tickets.length + 1);
});

test('two actual service processes cannot own one store; crash releases ownership and queued operations replay', { timeout: 30_000 }, async t => {
  const config = await setup(t);
  const seed = await createHost({ ...config, autoPump: false });
  const ticket = await seed.engine.submitTask({ runnerId, prompt: 'resume persisted operation' });
  await seed.store.update(state => { state.tickets[ticket.id].operation = { id: 'stable-before-crash', kind: 'start' }; });
  await seed.close();
  const contenders = [launch(t, config), launch(t, config)];
  const started = await Promise.allSettled(contenders.map(value => value.ready));
  assert.equal(started.filter(value => value.status === 'fulfilled').length, 1);
  const winnerIndex = started.findIndex(value => value.status === 'fulfilled');
  const winner = contenders[winnerIndex];
  const loser = contenders[1 - winnerIndex];
  assert.equal((await loser.exited)[0], 1);
  const remote = createRemoteHost({ ...started[winnerIndex].value });
  await until(async () => (await remote.call('orch_status', { ticketId: ticket.id })).status === 'completed');
  const status = await remote.call('orch_status', { ticketId: ticket.id });
  const record = JSON.parse(await readFile(path.join(status.workspace.path, '.agent-orchestrator', 'mock-v3.json'), 'utf8'));
  assert.equal(record.entries[0].request.operationId, 'stable-before-crash');
  const base = ['--connect', started[winnerIndex].value.url, '--token', token];
  const reply = await exec(process.execPath, [cli, ...base, 'message', '--mode', 'new', '--runner', runnerId, 'from second window'], { windowsHide: true });
  assert.equal(JSON.parse(reply.stdout).kind, 'ticket');
  await assert.rejects(exec(process.execPath, [cli, '--standalone', '--root', config.root, '--store', config.store, 'pump']), /Store already owned/);
  // Kill rather than gracefully closing: no stale PID file or lock timeout is involved.
  await remote.call('orch_pump', { wait: true });
  winner.child.kill('SIGKILL');
  await winner.exited;
  const restarted = launch(t, config);
  const restartedRemote = createRemoteHost(await restarted.ready);
  assert.equal((await restartedRemote.call('orch_status', {})).tickets.length, 2);
});

test('service shutdown settles the active operation and leaves queued work for the next service', { timeout: 10_000 }, async t => {
  const config = await setup(t);
  config.serviceDirectory = path.join(config.root, 'discovery');
  const host = await createHost({ ...config, autoPump: false });
  const active = await host.engine.submitTask({ runnerId, prompt: 'active role' });
  const queued = await host.engine.submitTask({ runnerId, prompt: 'must survive shutdown in queue' });
  await host.store.update(state => Object.assign(state.tickets[active.id], {
    status: 'needs_role', workspace: { path: config.root, kind: 'directory' },
    roleRequest: { role: 'work', input: null },
  }));
  await host.close();

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const originalWait = OrchestratorEngine.prototype.waitForIdle;
  t.mock.method(OrchestratorEngine.prototype, 'waitForIdle', function () {
    waiting.resolve();
    return originalWait.call(this);
  });
  const service = await startLocalService({ ...config, token, maxConcurrency: 1, roleExecutor: () => {
    started.resolve();
    return release.promise;
  } });
  try {
    await started.promise;
    const remote = createRemoteHost(service);
    const pump = remote.call('orch_pump', { wait: true }).catch(error => error);
    await Promise.race([waiting.promise, pump.then(value => assert.fail(value))]);
    assert.deepEqual(await stopAutoService(config), { running: true, stopping: true });
    release.resolve({ done: true });
    const pumpResult = await pump;
    await service.closed;
    const state = await new AtomicFileStore(config.store).read();
    assert.equal(state.tickets[queued.id].status, 'queued');
    assert.equal(state.tickets[queued.id].operation, undefined);
    assert.deepEqual(state.tickets[active.id].roleResult.output, { done: true });
    assert.match(pumpResult.message, /stopping/);
  } finally {
    release.resolve({ done: true });
    await service.close();
  }
});

test('host close retains ownership until an in-flight role finishes', async t => {
  const config = await setup(t);
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const host = await createHost({ ...config, autoPump: false,
    roleExecutor: () => { entered(); return new Promise(resolve => { release = resolve; }); },
  });
  const ticket = await host.engine.submitTask({ runnerId, prompt: 'slow role' });
  await host.store.update(state => {
    const row = state.tickets[ticket.id];
    row.status = 'needs_role';
    row.workspace = { path: config.root, kind: 'directory' };
    row.roleRequest = { role: 'work', input: null };
  });
  await host.engine.pump();
  await started;
  const closing = host.close();
  try { await assert.rejects(createHost({ ...config, autoPump: false }), { code: 'STORE_BUSY' }); }
  finally { release({ done: true }); await closing; }
  const reopened = await createHost({ ...config, autoPump: false });
  await reopened.close();
});

test('MCP and Cordis can proxy the same live service without acquiring another lease', { timeout: 20_000 }, async t => {
  const config = await setup(t);
  const service = await startLocalService({ ...config, token });
  t.after(() => service.close());
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'orch_submit_task', arguments: { runnerId, prompt: 'MCP proxy task' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'orch_pump', arguments: { wait: true } } },
  ];
  const result = exec(process.execPath, [cli, '--connect', service.url, '--token', token, 'mcp'], { windowsHide: true });
  result.child.stdin.end(input.map(value => JSON.stringify(value)).join('\n') + '\n');
  const replies = (await result).stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies[1].result.structuredContent.status, 'queued');
  assert.equal(replies[2].result.structuredContent.drained, true);
  const { apply } = await import('../../hosts/dsh-bundle/index.js');
  let registered;
  let cleanup;
  apply({
    provide(_name, value) { registered = value; },
    tools: { register() {} },
    effect(effect) { cleanup = effect(); },
  }, { url: service.url, token });
  assert.equal((await registered.call('orch_inbox', {})).counts.done, 1);
  await cleanup();
  await assert.rejects(registered.call('orch_inbox', {}), /closing/);
  // Disconnecting either proxy must not shut down the shared scheduler.
  assert.equal((await createRemoteHost({ url: service.url, token }).call('orch_inbox', {})).counts.done, 1);
});

test('failed service bind releases ownership without executing queued tasks', async t => {
  const config = await setup(t);
  const occupied = await startLocalService({ ...config, token });
  t.after(() => occupied.close());
  const other = await setup(t);
  const seed = await createHost({ ...other, autoPump: false });
  const ticket = await seed.engine.submitTask({ runnerId, prompt: 'do not execute on failed startup' });
  await seed.close();
  await assert.rejects(startLocalService({ ...other, token, port: Number(new URL(occupied.url).port) }), { code: 'EADDRINUSE' });
  const recovered = await createHost({ ...other, autoPump: false });
  try { assert.equal((await recovered.engine.getTicket(ticket.id)).status, 'queued'); }
  finally { await recovered.close(); }
});


test('CLI submits an artifact goal file through the shared service', async t => {
  const config = await setup(t);
  await writeFile(path.join(config.root, 'seed.txt'), 'input artifact');
  const service = await startLocalService({ ...config, token });
  t.after(() => service.close());
  const file = path.join(config.root, 'goal.json');
  await writeFile(file, JSON.stringify({ runnerId, tasks: [
    { id: 'a', prompt: 'publish seed', exports: [{ name: 'seed', path: 'seed.txt' }] },
    { id: 'b', prompt: 'read seed', dependsOn: ['a'], imports: [{ from: 'a', artifact: 'seed', to: 'inputs/seed.txt' }] },
  ] }));
  const output = await exec(process.execPath, [cli, '--connect', service.url, '--token', token, 'goal', file], { windowsHide: true });
  const goal = JSON.parse(output.stdout);
  const remote = createRemoteHost({ url: service.url, token });
  await remote.call('orch_pump', { wait: true });
  assert.equal((await remote.call('orch_status', { goalId: goal.id })).status, 'completed');
  const consumer = await remote.call('orch_status', { ticketId: goal.ticketIds.b });
  assert.equal(await readFile(path.join(consumer.workspace.path, 'inputs/seed.txt'), 'utf8'), 'input artifact');
});
