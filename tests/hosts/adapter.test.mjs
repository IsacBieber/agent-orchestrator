import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHostAdapter } from 'agent-orchestrator/host';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../bin/orch.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../../runners/simple-v3-mock/runner.manifest.json', import.meta.url));

test('the host refuses corrupt UTF-8 in runtime configuration files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-config-utf8-'));
  const hosts = [];
  t.after(async () => {
    await Promise.all(hosts.map(host => host.close()));
    await rm(root, { force: true, recursive: true });
  });
  const writeCorrupt = async (name, value) => {
    const file = path.join(root, name);
    const bytes = Buffer.from(JSON.stringify(value));
    bytes[bytes.indexOf('~')] = 0xff;
    await writeFile(file, bytes);
    return file;
  };
  const projectConfig = await writeCorrupt('project.json', { runners: ['./~'] });
  const roleBackends = await writeCorrupt('roles.json', [{ id: 'worker', command: '~', models: ['demo/model'] }]);
  const manifest = await writeCorrupt('runner.manifest.json', { id: 'worker', spiVersion: '1.0', command: '~' });
  const configs = [
    { file: projectConfig, options: { projectConfig } },
    { file: roleBackends, options: { roleBackends } },
    { file: manifest, options: { runners: [manifest] } },
  ];
  for (const { file, options } of configs) {
    hosts.push(createHostAdapter({ standalone: true, root, store: `${file}.state`, runners: [runner],
      autoPump: false, url: '', ...options }));
  }
  const results = await Promise.allSettled(hosts.map(host => host.call('orch_list_runners')));
  for (const [index, result] of results.entries()) {
    const { file } = configs[index];
    assert.equal(result.status, 'rejected', file);
    const error = result.reason.cause ?? result.reason;
    assert.match(error.message, /invalid UTF-8/i, file);
    assert.ok(error.message.includes(file), file);
  }
});

test('the CLI rejects corrupt task JSON before queueing anything', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-cli-utf8-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = path.join(root, 'state.json');
  const file = path.join(root, 'dispatch.json');
  const plan = Buffer.from(JSON.stringify({ requestId: 'bad-bytes', runnerId: 'simple-v3-mock',
    tasks: [{ id: 'one', prompt: 'inspect ~' }] }));
  plan[plan.indexOf('~')] = 0xff;
  await writeFile(file, plan);
  const args = ['--standalone', '--root', root, '--store', store, '--runners', runner];
  const options = { windowsHide: true, env: { ...process.env, ORCH_SERVICE_URL: '' } };
  await assert.rejects(exec(process.execPath, [cli, ...args, 'dispatch', file], options), /Invalid UTF-8/);
  const stdin = exec(process.execPath, [cli, ...args, 'call', 'orch_dispatch'], options);
  stdin.child.stdin.end(plan);
  await assert.rejects(stdin, /Invalid UTF-8/);
  await assert.rejects(readFile(store), { code: 'ENOENT' });
});

test('closing a native adapter releases active dispatch observers and retains their tickets', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-observer-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const options = { standalone: true, root, store: path.join(root, 'state.json'), runners: runner, autoPump: false, url: '' };
  const native = createHostAdapter(options);
  t.after(() => native.close());
  const requestId = 'still-queued';
  const receipt = await native.call('orch_dispatch', { requestId, runnerId: 'simple-v3-mock',
    tasks: [{ id: 'work', prompt: 'keep the ticket' }] });
  const caller = new AbortController();
  const waiting = native.call('orch_wait_dispatch', { requestId, timeoutMs: 15_000 }, { signal: caller.signal })
    .catch(error => error);
  const closing = native.close();
  try {
    const result = await Promise.race([waiting, delay(750, undefined, { ref: false })]);
    assert.match(result?.message ?? '', /adapter is closing/i);
    await closing;
  } finally {
    caller.abort();
    await closing;
  }
  const reopened = createHostAdapter(options);
  try {
    const snapshot = await reopened.call('orch_status', { requestId });
    assert.equal(snapshot.tasks.work.id, receipt.ticketIds.work);
    assert.equal(snapshot.tasks.work.status, 'queued');
  } finally { await reopened.close(); }
});

test('an independent host can use the same public catalog through Node and a JSON subprocess', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-native-adapter-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = path.join(root, 'state.json');
  const native = createHostAdapter({ standalone: true, root, store, runners: runner, autoPump: false, url: '' });
  t.after(() => native.close());

  const jsonCli = async (args, input) => {
    const run = exec(process.execPath, [cli, ...args], { windowsHide: true, timeout: 10_000 });
    run.child.stdin.end(input === undefined ? undefined : JSON.stringify(input), 'utf8');
    const { stdout, stderr } = await run;
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  };
  const catalog = await jsonCli(['tools']);
  assert.equal(catalog.protocolVersion, native.protocolVersion);
  assert.equal(catalog.instructions, native.instructions);
  assert.deepEqual(catalog.tools, native.listTools());
  const dispatchTool = native.listTools().find(tool => tool.name === 'orch_dispatch');
  const budget = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(dispatchTool.inputSchema.properties.maxOperations, budget);
  assert.deepEqual(dispatchTool.inputSchema.properties.tasks.items.properties.maxOperations, budget);
  dispatchTool.inputSchema.required.length = 0;
  await assert.rejects(native.call('orch_dispatch', {}), /requestId is required/);
  await assert.rejects(native.call('orch_dispatch', { requestId: 'invalid-budget', maxOperations: 4.5 }), /maxOperations must be an integer/);
  await assert.rejects(native.call('missing'), /Unknown orchestrator tool/);
  assert.deepEqual(await readdir(root), []);

  const request = { requestId: 'portable-chat-turn', runnerId: 'simple-v3-mock', tasks: [{ id: 'work', prompt: '跨宿主派工' }] };
  const receipt = await native.call('orch_dispatch', request);
  assert.equal((await native.call('orch_status', { requestId: request.requestId })).tasks.work.status, 'queued');
  await native.close();
  await assert.rejects(native.call('orch_status', { requestId: request.requestId }), /closing/);

  const args = ['--standalone', '--root', root, '--store', store, '--runners', runner];
  assert.deepEqual(await jsonCli([...args, 'call', 'orch_dispatch'], request), receipt);
  await jsonCli([...args, 'call', 'orch_pump'], { wait: true });
  const result = await jsonCli([...args, 'status', '--request-id', request.requestId]);
  assert.equal(result.tasks.work.status, 'completed');
  assert.equal(result.tasks.work.id, receipt.ticketIds.work);
});

test('two role backends plug into one provider-free scheduler through the process contract', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-role-backends-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const manifest = path.join(root, 'runner.manifest.json');
  const runnerScript = path.join(root, 'runner.mjs');
  const backendScript = path.join(root, 'role.mjs');
  const backendFile = path.join(root, 'roles.json');
  const models = ['example/build', 'example/review'];
  const backends = ['builder', 'auditor'].map((id, index) => ({
    id, command: process.execPath, args: [backendScript, id], models: [models[index]],
  }));
  await Promise.all([
    writeFile(manifest, JSON.stringify({ id: 'custom-runner', spiVersion: '1.0', command: process.execPath, args: [runnerScript] })),
    writeFile(backendFile, JSON.stringify(backends)),
    writeFile(runnerScript, `
import assert from 'node:assert/strict';
let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
const req = JSON.parse(input);
const [operation] = process.argv.slice(2);
assert.equal(process.env.GIT_DIR, undefined);
assert.equal(process.env.GIT_WORK_TREE, undefined);
assert.equal(process.env.GIT_NO_REPLACE_OBJECTS, '1');
let result;
if (operation === 'start') {
  result = { status: 'needs_role', opaqueToken: 'work', role: 'work', input: req.prompt };
} else if (req.opaqueToken === 'work') {
  assert.equal(req.roleResult.output.executor, 'builder');
  assert.equal(req.roleResult.output.input, '一个第三方宿主的任务');
  result = { status: 'needs_role', opaqueToken: 'review', role: 'reviewer', input: 'verify' };
} else {
  assert.equal(req.roleResult.output.executor, 'auditor');
  assert.equal(req.roleResult.output.input, 'verify');
  result = { status: 'completed', opaqueToken: 'done', output: req.roleResult.output };
}
console.log(JSON.stringify(result));
`, 'utf8'),
    writeFile(backendScript, `
import assert from 'node:assert/strict';
let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
const req = JSON.parse(input);
const [executor] = process.argv.slice(2);
assert.equal(process.env.GIT_DIR, undefined);
assert.equal(process.env.GIT_WORK_TREE, undefined);
assert.equal(process.env.GIT_NO_REPLACE_OBJECTS, '1');
assert.equal(req.workspace, process.cwd());
assert.ok(req.operationId);
if (req.input === 'invalid-utf8') {
  process.stdout.write(Buffer.concat([Buffer.from('{"input":"'), Buffer.from([0xff]), Buffer.from('"}')]));
} else console.log(JSON.stringify({ executor, model: req.model, input: req.input }));
`, 'utf8'),
  ]);

  const native = createHostAdapter({ standalone: true, root, runners: manifest, roleBackends: 'roles.json', autoPump: false, url: '' });
  t.after(() => native.close());
  const inherited = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  t.after(() => {
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.GIT_DIR = path.join(root, 'another-repository', '.git');
  process.env.GIT_WORK_TREE = path.join(root, 'another-repository');
  const receipt = await native.call('orch_dispatch', { requestId: 'two-backends', runnerId: 'custom-runner',
    tasks: [{ id: 'task', prompt: '一个第三方宿主的任务' }],
  });
  await native.call('orch_pump', { wait: true });
  const task = await native.call('orch_status', { ticketId: receipt.ticketIds.task });
  assert.equal(task.status, 'completed', task.error);
  assert.deepEqual(task.ticketModels, { work: models[0], reviewer: models[1] });
  assert.deepEqual(task.output, { executor: 'auditor', model: models[1], input: 'verify' });
  const bad = await native.call('orch_submit_task', { runnerId: 'custom-runner', prompt: 'invalid-utf8' });
  await native.call('orch_pump', { wait: true });
  const held = await native.call('orch_status', { ticketId: bad.id });
  assert.equal(held.status, 'operation_unknown');
  assert.match(held.uncertainRole.message, /invalid UTF-8/);
  await native.close();

  const conflicting = createHostAdapter({ standalone: true, root, runners: manifest,
    roleBackends: [...backends, { ...backends[0], id: 'overlapping' }], url: '',
  });
  t.after(() => conflicting.close());
  await assert.rejects(conflicting.call('orch_list_runners'), /belongs to more than one role backend/);
});
