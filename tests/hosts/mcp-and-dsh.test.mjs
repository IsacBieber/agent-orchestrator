import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { apply, inject, name } from '../../hosts/dsh-bundle/index.js';
import { createHost, serveMcp } from '../../hosts/mcp-server.mjs';
import { stopAutoService } from '../../hosts/auto-host.mjs';
import { readDescriptor, serviceSettings } from '../../hosts/service-discovery.mjs';

const exec = promisify(execFile);
const at = relative => fileURLToPath(new URL(relative, import.meta.url));
const cli = at('../../bin/orch.mjs');
const mcp = at('../../hosts/mcp-server.mjs');
const runner = at('../../runners/simple-v3-mock/runner.manifest.json');
const runnerId = 'simple-v3-mock';
const names = [
  'orch_list_runners', 'orch_submit_task', 'orch_submit_goal_dag', 'orch_route_message', 'orch_dispatch', 'orch_wait_dispatch',
  'orch_inbox', 'orch_status', 'orch_checkpoint', 'orch_decide', 'orch_control_task', 'orch_retry_role', 'orch_pump',
];

async function environment(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-host-'));
  const config = { root, store: path.join(root, '.agent-orchestrator', 'store.json'), runners: runner };
  t.after(async () => {
    await stopAutoService(config);
    const { file } = await serviceSettings(config);
    for (let attempt = 0; attempt < 200 && await readDescriptor(file); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
    await rm(root, { force: true, recursive: true });
  });
  return config;
}

test('slow checkpoint and drain calls leave MCP controls responsive on the same connection', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = createInterface({ input: output });
  const replies = reader[Symbol.asyncIterator]();
  const slowCalls = Promise.withResolvers();
  const serving = serveMcp({ call: (name, args) => name === 'orch_control_task' ? args : slowCalls.promise }, { input, output });
  const send = (method, id, params) => input.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
  const receive = async () => JSON.parse((await replies.next()).value);
  try {
    send('initialize', 1, { protocolVersion: '2025-06-18' });
    assert.equal((await receive()).id, 1);
    send('notifications/initialized');
    input.write(Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","method":"ping","id":"'), Buffer.from([0xff]), Buffer.from('"}\r\n'),
    ]));
    assert.equal((await receive()).error?.code, -32700);
    send('tools/call', 2, { name: 'orch_checkpoint', arguments: { ticketId: 'waiting' } });
    send('tools/call', 3, { name: 'orch_pump', arguments: { wait: true } });
    send('tools/call', 4, { name: 'orch_control_task', arguments: { ticketId: 'another', action: 'cancel' } });
    const response = await Promise.race([receive(), delay(750, null, { ref: false })]);
    assert.equal(response?.id, 4, 'control should complete before the two slow calls');
    assert.equal(response.result.structuredContent.action, 'cancel');
    slowCalls.resolve({ ok: true });
    const completed = [(await receive()).id, (await receive()).id].sort();
    assert.deepEqual(completed, [2, 3]);
  } finally {
    slowCalls.resolve({ ok: true });
    input.end();
    await serving;
    reader.close();
  }
});

test('cancelling an MCP dispatch wait releases it without cancelling a ticket or replying', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = createInterface({ input: output });
  const replies = reader[Symbol.asyncIterator]();
  const stopped = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const calls = [];
  const serving = serveMcp({ call(name, _args, { signal } = {}) {
    calls.push(name);
    signal?.addEventListener('abort', () => {
      stopped.resolve(true);
      waiting.resolve({ timedOut: false });
    }, { once: true });
    return waiting.promise;
  } }, { input, output });
  const send = (method, id, params) => input.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
  const receive = async () => JSON.parse((await replies.next()).value);
  try {
    send('initialize', 1, { protocolVersion: '2025-11-25' });
    assert.equal((await receive()).id, 1);
    send('notifications/initialized');
    send('tools/call', 2, { name: 'orch_wait_dispatch', arguments: { requestId: 'existing-dispatch' } });
    for (const id of [2, null, 3.5, 2 ** 53]) {
      send('ping', id);
      const invalid = await receive();
      assert.equal(invalid.error?.code, -32600);
      assert.equal(invalid.id, null);
    }
    send('notifications/cancelled', undefined, { requestId: 2 });
    send('ping', 3);
    assert.equal((await receive()).id, 3);
    assert.equal(await Promise.race([stopped.promise, delay(100, false)]), true);
    send('ping', 4);
    assert.equal((await receive()).id, 4);
    assert.deepEqual(calls, ['orch_wait_dispatch']);
  } finally {
    waiting.resolve({ timedOut: true });
    input.end();
    await serving;
    reader.close();
  }
});

test('an MCP output failure releases observers and lets a durable call finish', { timeout: 3000 }, async () => {
  const input = new PassThrough();
  const brokenPipe = new Error('simulated broken pipe');
  const output = new Writable({ write(bytes, _encoding, callback) {
    callback(JSON.parse(bytes).id === 4 ? brokenPipe : undefined);
  } });
  const stopped = Promise.withResolvers();
  const checkpoint = Promise.withResolvers();
  const serving = serveMcp({ call(name, _args, { signal } = {}) {
    if (name === 'orch_checkpoint') return checkpoint.promise;
    signal.addEventListener('abort', () => stopped.resolve({ cancelled: true }), { once: true });
    return stopped.promise;
  } }, { input, output });
  let settled = false;
  const failure = assert.rejects(serving.finally(() => { settled = true; }), error => error === brokenPipe);
  const send = (method, id, params) => input.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
  try {
    send('initialize', 1, { protocolVersion: '2025-11-25' });
    send('notifications/initialized');
    send('tools/call', 2, { name: 'orch_wait_dispatch', arguments: { requestId: 'existing-dispatch' } });
    send('tools/call', 3, { name: 'orch_checkpoint', arguments: { ticketId: 'waiting' } });
    send('ping', 4);
    assert.deepEqual(await Promise.race([stopped.promise, delay(500, null, { ref: false })]), { cancelled: true });
    assert.equal(input.destroyed, true);
    assert.equal(settled, false);
  } finally {
    input.destroy();
    stopped.resolve({ timedOut: true });
    checkpoint.resolve({ ok: true });
    await failure;
  }
  assert.equal(output.listenerCount('error'), 0);
});

test('MCP stdin shutdown releases a dispatch observer', { timeout: 3000 }, async () => {
  const input = Readable.from([
    { method: 'initialize', id: 1, params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { method: 'tools/call', id: 2, params: { name: 'orch_wait_dispatch', arguments: { requestId: 'existing-dispatch' } } },
  ].map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'));
  const sent = [];
  const output = new Writable({ write(bytes, _encoding, callback) {
    sent.push(JSON.parse(bytes).id);
    callback();
  } });
  const wait = Promise.withResolvers();
  const serving = serveMcp({ call(name, _args, { signal }) {
    assert.equal(name, 'orch_wait_dispatch');
    signal.addEventListener('abort', () => wait.resolve({ cancelled: true }), { once: true });
    return wait.promise;
  } }, { input, output });
  try {
    assert.deepEqual(await Promise.race([wait.promise, delay(500, null)]), { cancelled: true });
    await serving;
    assert.deepEqual(sent, [1]);
  } finally {
    wait.resolve({ timedOut: true });
    await serving;
  }
});

test('an oversized MCP line is discarded and the following request is still parsed', async () => {
  const fragmented = Buffer.from('{"jsonrpc":"2.0","method":"ping","id":"下一条"}\n');
  const input = Readable.from([
    '{"jsonrpc":"2.0","method":"ping","id":"large","params":{"data":"',
    'x'.repeat(600 * 1024),
    'y'.repeat(600 * 1024),
    '"}}\n',
    '{"jsonrpc":"2.0","method":"ping","id":1e400}\n',
    ...Array.from(fragmented, byte => Buffer.from([byte])),
  ]);
  const output = new PassThrough();
  const reader = createInterface({ input: output });
  const replies = reader[Symbol.asyncIterator]();
  const serving = serveMcp({ call: () => assert.fail('No tool should run') }, { input, output });
  try {
    const oversized = JSON.parse((await replies.next()).value);
    assert.equal(oversized.id, null);
    assert.match(oversized.error.message, /1 MiB/);
    const overflow = JSON.parse((await replies.next()).value);
    assert.equal(overflow.error.code, -32700);
    const next = JSON.parse((await replies.next()).value);
    assert.deepEqual(next, { jsonrpc: '2.0', id: '下一条', result: {} });
  } finally {
    input.destroy();
    await serving;
    reader.close();
  }
});

test('stdio MCP negotiates a session and exposes the complete orchestration surface', { timeout: 45_000 }, async t => {
  const { root, store, runners } = await environment(t);
  const child = spawn(process.execPath, [mcp], {
    windowsHide: true, stdio: 'pipe',
    env: { ...process.env, ORCH_ROOT: root, ORCH_STORE: store, ORCH_RUNNERS: runners },
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = reader[Symbol.asyncIterator]();
  t.after(async () => { if (child.exitCode === null) child.kill(); await closed; });
  let serial = 0;
  const send = request => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n', 'utf8');
  const receive = async () => {
    const { value, done } = await replies.next();
    assert.equal(done, false, stderr);
    return JSON.parse(value);
  };
  const request = async (method, params) => {
    const id = ++serial;
    send({ id, method, ...(params === undefined ? {} : { params }) });
    const reply = await receive();
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    return reply;
  };
  const tool = async (name, args = {}) => {
    const { result, error } = await request('tools/call', { name, arguments: args });
    assert.equal(error, undefined, JSON.stringify(error));
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  };

  child.stdin.write('{bad json\n');
  assert.equal((await receive()).error.code, -32700);
  assert.equal((await request('tools/list')).error.code, -32002);
  const initialized = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {
    name: 'test', version: '1',
  } });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  assert.match(initialized.result.instructions, /one orch_dispatch call/);
  send({ method: 'notifications/initialized' });
  const listed = (await request('tools/list')).result.tools;
  assert.deepEqual(listed.map(entry => entry.name), names);
  assert.ok(listed.every(entry => entry.inputSchema.type === 'object'));
  assert.equal((await request('unknown')).error.code, -32601);
  assert.equal((await request('tools/call', { name: 'unknown' })).error.code, -32602);
  assert.equal((await request('tools/call', { name: 'orch_submit_task', arguments: {} })).result.isError, true);
  assert.deepEqual((await tool('orch_list_runners')).runners.map(x => x.id), [runnerId]);

  const ticket = await tool('orch_submit_task', {
    prompt: '需要验收', runnerId, mandate: { awaitApproval: true }, subscriptionKey: 'thread',
  });
  assert.equal((await tool('orch_pump', { wait: true })).drained, true);
  assert.equal((await tool('orch_status', { ticketId: ticket.id })).status, 'awaiting_human');
  assert.equal((await tool('orch_inbox')).attention[0].id, ticket.id);
  assert.equal((await tool('orch_checkpoint', { ticketId: ticket.id })).checkpoint.echoed, '需要验收');
  await tool('orch_decide', { ticketId: ticket.id, decision: { action: 'approve' } });
  await tool('orch_pump', { wait: true });
  assert.equal((await tool('orch_status', { ticketId: ticket.id })).output.approved, true);
  assert.deepEqual(await tool('orch_route_message', { prompt: '追加输入', subscriptionKey: 'thread' }), {
    kind: 'followup', ticketId: ticket.id,
  });
  await tool('orch_pump', { wait: true });
  assert.equal((await tool('orch_checkpoint', { ticketId: ticket.id })).checkpoint.echoed, '追加输入');
  await tool('orch_decide', { ticketId: ticket.id, decision: { action: 'approve' } });
  await tool('orch_pump', { wait: true });

  const goal = await tool('orch_submit_goal_dag', { runnerId, tasks: [
    { id: 'one', prompt: '一' }, { id: 'two', prompt: '二', dependsOn: ['one'] },
  ] });
  await tool('orch_pump', { wait: true });
  assert.equal((await tool('orch_status', { goalId: goal.id })).status, 'completed');
  const dispatch = { requestId: 'chat-turn', runnerId, tasks: [{ id: 'alpha', prompt: '派工' }],
    followups: [{ ticketId: ticket.id, prompt: '另一个验收要求' }] };
  const receipt = await tool('orch_dispatch', dispatch);
  assert.deepEqual(await tool('orch_dispatch', dispatch), receipt);
  await tool('orch_pump', { wait: true });
  const status = await tool('orch_status', { requestId: dispatch.requestId });
  assert.equal(status.tasks.alpha.status, 'completed');
  assert.equal(status.followups[0].ticket.status, 'awaiting_human');
  const waiting = ++serial;
  send({ id: waiting, method: 'tools/call', params: { name: 'orch_wait_dispatch', arguments: {
    requestId: dispatch.requestId, after: status.cursor, timeoutMs: 3000,
  } } });
  assert.deepEqual((await request('ping')).result, {});
  const { checkpointId } = await tool('orch_checkpoint', { ticketId: ticket.id });
  await tool('orch_decide', { ticketId: ticket.id, checkpointId, decision: { action: 'approve' } });
  const response = await receive();
  assert.equal(response.id, waiting);
  assert.equal(response.result.structuredContent.followups[0].status, 'completed');
  assert.equal(response.result.structuredContent.timedOut, false);
  assert.equal((await tool('orch_status', { requestId: dispatch.requestId })).followups[0].status, 'completed');
  child.stdin.end();
  assert.deepEqual(await closed, [0, null], stderr);
  assert.equal(stderr, '');
});

test('CLI reopens a custom store across invocations and approves a mock ticket', { timeout: 35_000 }, async t => {
  const { root, store, runners } = await environment(t);
  const args = ['--standalone', '--root', root, '--store', store, '--runners', runners];
  const run = async (...command) => JSON.parse((await exec(process.execPath, [cli, ...args, ...command], {
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  })).stdout);
  assert.deepEqual((await run('runners')).runners.map(x => x.id), [runnerId]);
  const ticket = await run('submit', '--runner', runnerId, '--mandate', '{"awaitApproval":true}', 'CLI smoke');
  assert.equal((await run('status', ticket.id)).status, 'queued');
  await run('pump');
  assert.equal((await run('checkpoint', ticket.id)).checkpoint.echoed, 'CLI smoke');
  await run('decide', ticket.id, 'approve');
  await run('pump');
  assert.equal((await run('status', ticket.id)).output.approved, true);
  const pending = exec(process.execPath, [cli, ...args, 'mcp'], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  pending.child.stdin.end(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' },
  }) + '\n');
  assert.equal(JSON.parse((await pending).stdout).result.protocolVersion, '2025-11-25');
});

test('Cordis bundle provides a service and registers executable tools with no external imports', async t => {
  const config = await environment(t);
  const bundle = at('../../hosts/dsh-bundle/');
  const manifest = JSON.parse(await readFile(path.join(bundle, 'package.json'), 'utf8'));
  assert.equal(manifest.engines.dsh, '>=0.2.1-rc.3 <0.3.0');
  assert.equal(manifest.dependencies, undefined);
  const patch = await readFile(path.join(bundle, manifest.dsh.bundle.patch), 'utf8');
  assert.ok(patch.includes(`id: ${name}`));
  assert.ok(patch.includes(`name: '${manifest.name}'`));
  assert.deepEqual(inject, ['tools']);

  const services = new Map();
  const tools = new Map();
  const ctx = {
    provide(key, value) { services.set(key, value); },
    tools: { register(tool) { tools.set(tool.name, tool); } },
  };
  apply(ctx, config);
  assert.deepEqual([...services.keys()], ['agentOrchestrator']);
  assert.deepEqual([...tools.keys()], names);
  const registered = tools.get('orch_list_runners');
  assert.equal(registered.parameters.type, 'object');
  const value = await registered.execute({});
  assert.deepEqual(value.runners.map(entry => entry.id), [runnerId]);
  assert.deepEqual(registered.output.render({}, value), [{ type: 'text', text: JSON.stringify(value) }]);
  const service = services.get('agentOrchestrator');
  const ticket = await service.call('orch_submit_task', { runnerId, prompt: 'Cordis' });
  await tools.get('orch_pump').execute({ wait: true });
  assert.equal((await service.call('orch_status', { ticketId: ticket.id })).status, 'completed');
});

test('Cordis forwards cancellation of a registered dispatch wait', async t => {
  const registered = new Map();
  apply({ provide() {}, tools: { register(tool) { registered.set(tool.name, tool); } } },
    { url: 'http://127.0.0.1:1', token: 'fixture-only' });
  const invoked = Promise.withResolvers();
  const response = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    invoked.resolve(signal);
    signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
    return response.promise;
  });
  const execution = new AbortController();
  const wait = registered.get('orch_wait_dispatch').execute({ requestId: 'dispatch' }, { signal: execution.signal });
  void wait.catch(() => {});
  try {
    const signal = await invoked.promise;
    execution.abort();
    assert.equal(signal.aborted, true);
    await assert.rejects(wait, { name: 'AbortError' });
  } finally {
    response.resolve(new Response('{"result":{}}'));
    await wait.catch(() => {});
  }
});

test('OpenCode role bridge sends the engine-selected agent, model, and UTF-8 request', { timeout: 30_000 }, async t => {
  const { root, store } = await environment(t);
  const original = process.env.OPENCODE_CONFIG_CONTENT;
  const originalAutoShare = process.env.OPENCODE_AUTO_SHARE;
  process.env.OPENCODE_AUTO_SHARE = '1';
  process.env.OPENCODE_CONFIG_CONTENT = `{
    // Preserve the host's provider, permission, and other server settings.
    "default_agent": "orch-lead",
    "share": "auto",
    "provider": { "example": { "options": { "baseURL": "http://provider.invalid/v1", "apiKey": "{env:MOCK_KEY}" } } },
    "permission": { "bash": "deny" },
    "mcp": {
      "orch": { "type": "local", "command": ["mock-orch"], "enabled": true },
      "docs": { "type": "remote", "url": "https://docs.invalid/mcp" }, /* keep this server */
    },
  }`;
  t.after(() => {
    if (original === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = original;
    if (originalAutoShare === undefined) delete process.env.OPENCODE_AUTO_SHARE;
    else process.env.OPENCODE_AUTO_SHARE = originalAutoShare;
  });
  const harnessId = 'agent-task-harness-2.2.2';
  const tools = path.join(root, '2_tools');
  const cacheTarget = path.join(root, 'other-cache-location');
  await Promise.all([mkdir(tools), mkdir(cacheTarget)]);
  await Promise.all([
    copyFile(at(`../fixtures/${harnessId}/2_tools/harness.py`), path.join(tools, 'harness.py')),
    writeFile(path.join(root, 'run'), `
const assert = require('node:assert/strict');
const { renameSync, symlinkSync } = require('node:fs');
const path = require('node:path');
process.stdin.setEncoding('utf8');
let input = '';
process.stdin.on('data', text => { input += text; });
process.stdin.on('end', () => {
  const request = JSON.parse(input.trimEnd().split('\\n').at(-1));
  assert.deepEqual(process.argv.slice(2), [
    '--format', 'json', '--agent', 'orch-gate', '--model', 'example/worker', '--dir', process.cwd(),
  ]);
  assert.equal(request.role, 'gate');
  assert.equal(request.workspace, process.cwd());
  assert.ok(Object.values(request.input.requirements).some(text => text.includes('范围检查')));
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.default_agent, 'orch-gate');
  assert.equal(config.share, 'disabled');
  assert.equal(process.env.OPENCODE_AUTO_SHARE, 'false');
  assert.deepEqual(config.provider.example.options, { baseURL: 'http://provider.invalid/v1', apiKey: '{env:MOCK_KEY}' });
  assert.deepEqual(config.permission, { bash: 'deny' });
  assert.deepEqual(config.mcp.orch, { type: 'local', command: ['mock-orch'], enabled: false });
  assert.deepEqual(config.mcp.docs, { type: 'remote', url: 'https://docs.invalid/mcp' });
  const truncated = Object.values(request.input.requirements).some(text => text.includes('截断'));
  const emit = (type, part) => console.log(JSON.stringify({ type, sessionID: 'ses_fixture', part }));
  emit('step_start', {});
  emit('text', {
    text: JSON.stringify({ verdict: 'BLOCKED', summary: '无法执行范围检查' }),
  });
  emit('step_finish', { reason: truncated ? 'tool-calls' : 'stop' });
  if (truncated) {
    emit('step_start', {});
    emit('step_finish', { reason: 'length' });
  }
  if (request.mandate?.cacheTarget) {
    const runtime = path.join(request.workspace, '.agent-orchestrator');
    renameSync(runtime, path.join(request.workspace, 'test-runtime-backup'));
    symlinkSync(request.mandate.cacheTarget, runtime, 'junction');
  }
});
`, 'utf8'),
  ]);
  const host = await createHost({
    root, store, runners: at(`../../runners/${harnessId}`),
    models: ['example/worker', 'example/reviewer'], roleCommand: null, opencode: process.execPath,
    autoPump: false,
  });
  t.after(() => host.close());
  const { engine } = host;
  const ticket = await engine.submitTask({ runnerId: harnessId, prompt: '范围检查' });
  await engine.waitForIdle();
  const result = await engine.getTicket(ticket.id);
  assert.equal(result.status, 'awaiting_human', result.error);
  assert.deepEqual(result.ticketModels, { gate: 'example/worker' });
  assert.deepEqual((await engine.getCheckpoint(ticket.id)).allowedDecisions, ['reject']);

  const truncated = await engine.submitTask({ runnerId: harnessId, prompt: '范围检查后截断' });
  await engine.waitForIdle();
  const held = await engine.getTicket(truncated.id);
  assert.equal(held.status, 'operation_unknown');
  assert.match(held.uncertainRole.message, /OpenCode.*length/);
  assert.deepEqual(held.ticketModels, {});

  const linked = await engine.submitTask({ runnerId: harnessId, prompt: '范围检查后切换缓存目录', mandate: { cacheTarget } });
  await engine.waitForIdle();
  await assert.rejects(readFile(path.join(cacheTarget, 'opencode-roles.json')), { code: 'ENOENT' });
  const blocked = await engine.getTicket(linked.id);
  assert.equal(blocked.status, 'operation_unknown');
  assert.match(blocked.uncertainRole.message, /OpenCode role cache path contains a link/);
});

test('CLI message ingress persists receipts and exposes a compact inbox', { timeout: 35_000 }, async t => {
  const { root, store, runners } = await environment(t);
  const args = ['--standalone', '--root', root, '--store', store, '--runners', runners, '--max-concurrency', '1'];
  const run = async (...command) => JSON.parse((await exec(process.execPath, [cli, ...args, ...command], {
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  })).stdout);
  const input = ['message', '--mode', 'new', '--runner', runnerId, '--subscription', 'thread',
    '--message-id', 'mobile-1', 'new task'];
  const first = await run(...input);
  assert.deepEqual(await run(...input), first);
  const second = await run('message', '--mode', 'new', '--runner', runnerId, '--subscription', 'thread', 'another task');
  assert.notEqual(second.ticketId, first.ticketId);
  await run('message', '--mode', 'followup', '--ticket', first.ticketId, 'extra requirement');
  const inbox = await run('inbox');
  assert.equal(inbox.maxConcurrency, 1);
  assert.equal(inbox.counts.queued, 2);
  assert.equal(inbox.queued.find(ticket => ticket.id === first.ticketId).pendingFollowups, 1);
  await run('pump');
  assert.equal((await run('inbox')).counts.done, 2);
  for (const invalid of ['0', '-1', '1.5', 'nope']) {
    await assert.rejects(exec(process.execPath, [cli, '--root', root, `--max-concurrency=${invalid}`, 'inbox']), /positive integer/);
  }
  await assert.rejects(run('message', '--mode', 'guess', '--runner', runnerId, 'bad'), /must be one of/);
});
