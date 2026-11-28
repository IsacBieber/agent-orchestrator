import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AtomicFileStore, DirWorkspaceManager, OrchestratorEngine, RoleRouter, RunnerRegistry,
} from '../../src/index.mjs';

const runnerProgram = String.raw`
import assert from 'node:assert/strict';
import { access, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [subcommand] = process.argv.slice(2);
let stdin = '';
for await (const chunk of process.stdin.setEncoding('utf8')) stdin += chunk;
const request = JSON.parse(stdin);
if (request.ticketId) {
  const file = path.join(process.cwd(), 'calls-' + request.ticketId + '.jsonl');
  await appendFile(file, JSON.stringify({ subcommand, request }) + '\n');
}
const send = result => process.stdout.write(JSON.stringify(result));
const complete = output => send({ status: 'completed', opaqueToken: null, output });
const { opaqueToken: token, roleResult } = request;

switch (subcommand) {
  case 'probe':
    if (request.mode === 'bad-json') process.stdout.write('log before JSON');
    else if (request.mode === 'wrong-version') send({ spiVersion: '0.9' });
    else if (request.mode === 'too-large') send({ spiVersion: '1.0', extra: 'x'.repeat(2048) });
    else if (request.mode === 'timeout') await delay(10_000);
    else if (request.mode === 'nonzero') {
      process.stderr.write('diagnostic from runner');
      process.exitCode = 7;
    } else send({ spiVersion: '1.0', cwd: process.cwd() });
    break;
  case 'start':
    assert.ok(path.isAbsolute(request.workspace));
    assert.ok(!Object.hasOwn(request, 'opaqueToken'));
    if (request.prompt === 'slow') {
      const release = path.join(process.cwd(), 'release');
      while (!(await access(release).then(() => true, () => false))) await delay(15);
      complete('released');
    } else if (request.prompt === 'review-flow') {
      send({ status: 'running', opaqueToken: { phase: 'work' } });
    } else if (request.prompt === 'gate') {
      send({ status: 'needs_role', opaqueToken: { phase: 'gate' }, role: 'work', input: request.prompt });
    } else if (request.prompt === 'pause') {
      send({ status: 'awaiting_human', opaqueToken: { phase: 'decision' } });
    } else if (request.prompt === 'fail') {
      send({ status: 'failed', opaqueToken: 'failure', error: 'failed intentionally' });
    } else complete(request.prompt);
    break;
  case 'step':
    if (token.phase === 'work') {
      assert.ok(!roleResult);
      send({ status: 'needs_role', opaqueToken: { phase: 'review' }, role: 'work', input: 'implement' });
    } else if (token.phase === 'review') {
      assert.equal(roleResult.role, 'work');
      assert.deepEqual(roleResult.output, { seen: 'implement' });
      send({ status: 'needs_role', opaqueToken: { phase: 'approve', workModel: roleResult.model },
        role: 'reviewer', input: 'inspect' });
    } else if (token.phase === 'approve') {
      assert.equal(roleResult.role, 'reviewer');
      assert.notEqual(roleResult.model, token.workModel);
      assert.deepEqual(roleResult.output, { seen: 'inspect' });
      send({ status: 'awaiting_human', opaqueToken: { phase: 'decision', nested: [null, 7, '状态'] },
        notices: [{ message: 'quiet by default' }, { message: 'please decide', quiet: false }] });
    } else if (token.phase === 'return') {
      send({ status: 'handback', opaqueToken: ['returned'], handback: { reason: 'different task', prompt: 'promoted' } });
    } else {
      assert.equal(token.phase, 'gate');
      assert.equal(roleResult.role, 'work');
      complete(roleResult.output);
    }
    break;
  case 'checkpoint':
    send({ checkpoint: { token, workspace: request.workspace } });
    break;
  case 'decide':
    assert.equal(token.phase, 'decision');
    complete(request.decision);
    break;
  case 'followup':
    assert.ok(Object.hasOwn(request, 'opaqueToken'));
    if (request.prompt === 'send back') send({ status: 'running', opaqueToken: { phase: 'return' } });
    else if (request.prompt === 'return as is') {
      send({ status: 'handback', opaqueToken: null, handback: { reason: 'new ticket needed' } });
    } else complete({ prompt: request.prompt, mandate: request.mandate });
    break;
  default:
    throw new Error('Unsupported test command');
}
`;

async function setup(t, { roleRouter, ...options } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'orchestrator engine '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestDir = path.join(root, 'plugins', 'test runner');
  const runnerDir = path.join(manifestDir, 'working directory');
  const source = path.join(root, 'source');
  await mkdir(runnerDir, { recursive: true });
  await mkdir(source);
  const manifestPath = path.join(manifestDir, 'runner.manifest.json');
  const manifest = {
    id: 'test-runner', spiVersion: '1.0', command: process.execPath,
    cwd: 'working directory', args: ['test runner.mjs'],
  };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(path.join(runnerDir, 'test runner.mjs'), runnerProgram);
  const registry = await RunnerRegistry.discover([path.join(root, 'plugins'), manifestPath]);
  const stateFile = path.join(root, 'state.json');
  const store = new AtomicFileStore(stateFile);
  const config = {
    store, registry, workspaceManager: new DirWorkspaceManager(source),
    roleRouter: roleRouter ?? new RoleRouter({ models: ['alpha', 'beta'] }),
    roleExecutor: async ({ input }) => ({ seen: input }),
    autoPump: false,
    clientOptions: { timeoutMs: 5000 },
    ...options,
  };
  const engine = new OrchestratorEngine(config);
  const calls = async id => {
    let content;
    try {
      content = await readFile(path.join(runnerDir, 'calls-' + id + '.jsonl'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return content.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  return { engine, store, stateFile, registry, root, runnerDir, manifest, config, calls };
}

const task = prompt => ({ runnerId: 'test-runner', prompt });

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.fail('Timed out waiting for test condition');
}

test('registry discovers manifests and the SPI client reports subprocess and wire errors', async t => {
  const { runnerDir, registry, root, manifest } = await setup(t);
  assert.deepEqual(registry.list().map(entry => entry.id), ['test-runner']);
  const client = registry.client('test-runner');
  assert.deepEqual(await client.probe(), { spiVersion: '1.0', cwd: runnerDir });
  await assert.rejects(client.probe({ mode: 'bad-json' }), /invalid JSON/);
  await assert.rejects(client.probe({ mode: 'wrong-version' }), /invalid SPI response/);
  await assert.rejects(client.probe({ mode: 'nonzero' }), /\(7\): diagnostic from runner/);
  await assert.rejects(registry.client('test-runner', { maxBuffer: 512 }).probe({ mode: 'too-large' }), /MAXBUFFER/);
  await assert.rejects(registry.client('test-runner', { timeoutMs: 200 }).probe({ mode: 'timeout' }), /timeout/);
  assert.throws(() => registry.client('unknown'), /Unknown runner/);

  const another = path.join(root, 'plugins', 'second');
  await mkdir(another);
  const anotherManifest = path.join(another, 'runner.manifest.json');
  await writeFile(anotherManifest, JSON.stringify(manifest));
  await assert.rejects(RunnerRegistry.discover(path.join(root, 'plugins')), /Duplicate runner ID/);
  await writeFile(anotherManifest, JSON.stringify({ ...manifest, spiVersion: '2.0' }));
  await assert.rejects(RunnerRegistry.discover(anotherManifest), /Invalid runner manifest/);
});

test('submission and pump return while an actual runner process is still working', { timeout: 10_000 }, async t => {
  const { engine, calls, runnerDir } = await setup(t, { maxConcurrency: 1 });
  const slow = await engine.submitTask(task('slow'));
  try {
    assert.equal(slow.status, 'queued');
    assert.deepEqual(await calls(slow.id), []);
    assert.equal(await engine.pump(), 1);
    await until(async () => (await calls(slow.id)).length === 1);
    const next = await engine.submitTask(task('next'));
    assert.equal(await engine.pump(), 0);
    assert.deepEqual(await calls(next.id), []);
  } finally {
    await writeFile(path.join(runnerDir, 'release'), '');
    await engine.waitForIdle();
  }
  assert.equal((await engine.getTicket(slow.id)).output, 'released');
});

test('automatic advancement executes separated roles, pauses, exposes a checkpoint, and resumes on decision', async t => {
  const { engine, store, calls } = await setup(t, { autoPump: true, maxConcurrency: 1 });
  const ticket = await engine.submitTask({ ...task('review-flow'), mandate: { boundary: 'review' } });
  await until(async () => (await engine.getTicket(ticket.id)).status === 'awaiting_human');
  await engine.waitForIdle();
  const waiting = await engine.getTicket(ticket.id);
  assert.deepEqual(waiting.ticketModels, { work: 'alpha', reviewer: 'beta' });
  const checkpoint = await engine.getCheckpoint(ticket.id);
  assert.deepEqual(checkpoint, { token: { phase: 'decision', nested: [null, 7, '状态'] }, workspace: waiting.workspace.path });
  assert.deepEqual((await store.listNotices()).map(n => n.message), ['please decide']);
  assert.deepEqual((await store.listNotices({ includeQuiet: true })).map(n => n.message), ['quiet by default', 'please decide']);

  const independent = await engine.submitTask(task('independent'));
  await engine.waitForIdle();
  assert.equal((await engine.getTicket(independent.id)).status, 'completed');
  const decisions = await Promise.allSettled([
    engine.submitDecision(ticket.id, { accept: true }),
    engine.submitDecision(ticket.id, { accept: false }),
  ]);
  assert.deepEqual(decisions.map(decision => decision.status), ['fulfilled', 'rejected']);
  await engine.waitForIdle();
  assert.deepEqual((await engine.getTicket(ticket.id)).output, { accept: true });
  assert.equal((await engine.getCheckpoint(ticket.id)).token, null);
  assert.deepEqual((await calls(ticket.id)).map(call => call.subcommand),
    ['start', 'step', 'step', 'step', 'checkpoint', 'decide', 'checkpoint']);
});

test('DAG unlocks after all prerequisites and honors a shared role and runner slot limit', async t => {
  const seen = [];
  const releases = new Map();
  const { engine, calls } = await setup(t, {
    maxConcurrency: 2,
    roleExecutor: ({ ticketId }) => new Promise(resolve => {
      seen.push(ticketId);
      releases.set(ticketId, () => resolve(ticketId));
    }),
  });
  const goal = await engine.submitGoalDag({
    runnerId: 'test-runner',
    tasks: [
      { id: 'join', prompt: 'join', dependsOn: ['left', 'right'] },
      { id: 'left', prompt: 'gate' },
      { id: 'right', prompt: 'gate' },
    ],
  });
  const { left, right, join } = goal.ticketIds;
  const draining = engine.waitForIdle();
  try {
    await until(() => releases.size === 2);
    assert.equal((await engine.getGoal(goal.id)).status, 'active');
    const outsider = await engine.submitTask(task('outsider'));
    assert.equal(await engine.pump(), 0);
    assert.deepEqual(await calls(outsider.id), []);
    assert.deepEqual(await calls(join), []);
    releases.get(left)();
    await until(async () => (await engine.getTicket(left)).status === 'completed');
    assert.deepEqual(await calls(join), []);
    assert.deepEqual(new Set(seen), new Set([left, right]));
  } finally {
    for (const release of releases.values()) release();
    await draining;
  }
  assert.equal((await engine.getTicket(join)).status, 'completed');
  assert.equal((await engine.getGoal(goal.id)).status, 'completed');
});

test('bad DAGs have no partial writes and failed prerequisites block descendants transitively', async t => {
  const { engine, store, calls } = await setup(t);
  const submit = tasks => engine.submitGoalDag({ runnerId: 'test-runner', tasks });
  await assert.rejects(submit([{ id: 'a', prompt: 'a', dependsOn: ['missing'] }]), /Unknown dependency/);
  await assert.rejects(submit([
    { id: 'a', prompt: 'a', dependsOn: ['b'] }, { id: 'b', prompt: 'b', dependsOn: ['a'] },
  ]), /cycle/);
  await assert.rejects(submit([{ id: 'a', prompt: 'a' }, { id: 'a', prompt: 'b' }]), /Duplicate task ID/);
  assert.deepEqual((await store.read()).tickets, {});
  const goal = await submit([
    { id: 'b', prompt: 'b', dependsOn: ['a'] },
    { id: 'a', prompt: 'fail' },
    { id: 'c', prompt: 'c', dependsOn: ['b'] },
    { id: 'd', prompt: 'd' },
  ]);
  await engine.waitForIdle();
  const { a, b, c, d } = goal.ticketIds;
  assert.equal((await engine.getTicket(a)).error, 'failed intentionally');
  assert.equal((await engine.getTicket(b)).blockedBy, a);
  assert.equal((await engine.getTicket(c)).blockedBy, b);
  assert.equal((await engine.getTicket(d)).status, 'completed');
  assert.deepEqual(await calls(b), []);
  assert.deepEqual(await calls(c), []);
  assert.equal((await engine.getGoal(goal.id)).status, 'failed');
});

test('a paused prerequisite keeps dependents queued until the human decision completes it', async t => {
  const { engine, calls } = await setup(t);
  const goal = await engine.submitGoalDag({
    runnerId: 'test-runner',
    tasks: [{ id: 'approval', prompt: 'pause' }, { id: 'next', prompt: 'next', dependsOn: ['approval'] }],
  });
  await engine.waitForIdle();
  const { approval, next } = goal.ticketIds;
  assert.equal((await engine.getTicket(approval)).status, 'awaiting_human');
  assert.equal((await engine.getTicket(next)).status, 'queued');
  assert.deepEqual(await calls(next), []);
  await engine.submitDecision(approval, { accept: true });
  await engine.waitForIdle();
  assert.equal((await engine.getTicket(next)).status, 'completed');
});

test('subscribed followups use the ticket mandate and an indirect handback promotes and rebinds atomically', async t => {
  const { engine, store, calls } = await setup(t);
  const key = '__proto__';
  const original = await engine.routeMessage({ ...task('first'), subscriptionKey: key, mandate: { scope: 1 } });
  assert.equal(original.kind, 'ticket');
  await engine.waitForIdle();
  const followup = await engine.routeMessage({ prompt: 'continue', subscriptionKey: key, mandate: { scope: 2 } });
  assert.deepEqual(followup, { kind: 'followup', ticketId: original.ticketId });
  await engine.waitForIdle();
  const initial = await engine.getTicket(original.ticketId);
  assert.deepEqual(initial.output, { prompt: 'continue', mandate: { scope: 1 } });

  await engine.routeMessage({ prompt: 'send back', subscriptionKey: key, mandate: { scope: 3 } });
  await engine.routeMessage({ prompt: 'queued after handback', subscriptionKey: key });
  await engine.waitForIdle();
  const snapshot = await store.read();
  const origin = snapshot.tickets[original.ticketId];
  const promotedId = origin.handback.promotedTicketId;
  const promoted = snapshot.tickets[promotedId];
  assert.equal(origin.status, 'handback');
  assert.equal(origin.outcome, 'completed');
  assert.equal(snapshot.subscriptions[key].ticketId, promotedId);
  assert.equal(promoted.prompt, 'promoted');
  assert.notEqual(promoted.workspace.path, origin.workspace.path);
  assert.deepEqual(promoted.output, { prompt: 'queued after handback', mandate: { scope: 3 } });
  assert.deepEqual((await calls(promotedId)).map(call => call.subcommand), ['start', 'followup']);
  assert.deepEqual(await engine.routeMessage({ prompt: 'next', subscriptionKey: key }),
    { kind: 'followup', ticketId: promotedId });
  await engine.waitForIdle();
});

test('a followup handback without a replacement prompt preserves the original message', async t => {
  const { engine } = await setup(t);
  const ticket = await engine.submitTask(task('first'));
  await engine.subscribe('chat', ticket.id);
  await engine.waitForIdle();
  await engine.routeMessage({ prompt: 'return as is', subscriptionKey: 'chat' });
  await engine.waitForIdle();
  const { handback } = await engine.getTicket(ticket.id);
  assert.equal((await engine.getTicket(handback.promotedTicketId)).output, 'return as is');
});

test('a reopened engine replays a persisted operation using its original ID', async t => {
  const { engine, store, stateFile, config, calls } = await setup(t);
  const ticket = await engine.submitTask(task('resume'));
  await store.update(state => {
    state.tickets[ticket.id].operation = { id: 'persisted-operation', kind: 'start' };
  });
  const reopened = new OrchestratorEngine({ ...config, store: new AtomicFileStore(stateFile) });
  await reopened.waitForIdle();
  assert.equal((await reopened.getTicket(ticket.id)).output, 'resume');
  const [call] = await calls(ticket.id);
  assert.equal(call.request.operationId, 'persisted-operation');
});

test('strict model separation fails with a quiet policy notice before executing the conflicting role', async t => {
  const selected = [];
  const { engine, store } = await setup(t, {
    roleRouter: new RoleRouter({ models: ['only-model'] }),
    roleExecutor: async ({ role, input }) => {
      selected.push(role);
      return { seen: input };
    },
  });
  const ticket = await engine.submitTask(task('review-flow'));
  await engine.waitForIdle();
  assert.equal((await engine.getTicket(ticket.id)).status, 'failed');
  assert.deepEqual(selected, ['work']);
  assert.deepEqual(await store.listNotices(), []);
  assert.equal((await store.listNotices({ includeQuiet: true }))[0].code, 'MODEL_SEPARATION');
});

test('explicit message intent separates tasks in one conversation and targets older tickets', async t => {
  const { engine, store } = await setup(t);
  const first = await engine.routeMessage({ ...task('first'), subscriptionKey: 'chat' });
  const second = await engine.routeMessage({ ...task('second'), subscriptionKey: 'chat', mode: 'new' });
  assert.notEqual(first.ticketId, second.ticketId);
  assert.equal((await store.read()).subscriptions.chat.ticketId, second.ticketId);
  const routed = await engine.routeMessage({ prompt: 'extra for first', ticketId: first.ticketId, mode: 'followup' });
  assert.deepEqual(routed, { kind: 'followup', ticketId: first.ticketId });
  assert.equal((await store.read()).subscriptions.chat.ticketId, second.ticketId);
  await engine.waitForIdle();
  assert.deepEqual((await engine.getTicket(first.ticketId)).output, { prompt: 'extra for first', mandate: null });
  assert.equal((await engine.getTicket(second.ticketId)).output, 'second');
});

test('message receipts deduplicate concurrent retries and survive restarts and subscription rebinding', async t => {
  const { engine, store, config } = await setup(t);
  const message = { ...task('original'), subscriptionKey: '__proto__', messageId: '__proto__', mode: 'new' };
  const results = await Promise.all(Array.from({ length: 8 }, () => engine.routeMessage(message)));
  assert.ok(results.every(result => result.ticketId === results[0].ticketId));
  assert.equal(Object.keys((await store.read()).tickets).length, 1);
  const second = await engine.routeMessage({ ...message, prompt: 'second', messageId: '2' });
  const reopened = new OrchestratorEngine(config);
  assert.deepEqual(await reopened.routeMessage(message), results[0]);
  assert.equal((await store.read()).subscriptions.__proto__.ticketId, second.ticketId);
  await assert.rejects(reopened.routeMessage({ ...message, prompt: 'changed' }), /different input/);
  // IDs are scoped to the conversation, not globally.
  const other = await reopened.routeMessage({ ...message, subscriptionKey: 'other' });
  assert.notEqual(other.ticketId, results[0].ticketId);
  await reopened.waitForIdle();
});

test('followup retry is stored only once and never reapplies after completion', async t => {
  const { engine, calls } = await setup(t);
  const target = await engine.submitTask(task('first'));
  const message = { prompt: 'append once', ticketId: target.id, messageId: 'one', mode: 'followup' };
  await Promise.all([engine.routeMessage(message), engine.routeMessage(message)]);
  assert.equal((await engine.getTicket(target.id)).followups.length, 1);
  await engine.waitForIdle();
  await engine.routeMessage(message);
  await engine.waitForIdle();
  assert.deepEqual((await calls(target.id)).map(call => call.subcommand), ['start', 'followup']);
});

test('invalid routing is atomic and explicit followups never silently become new tasks', async t => {
  const { engine, store } = await setup(t);
  const before = await store.read();
  for (const message of [
    { ...task('bad'), mode: 'guess' },
    { ...task('bad'), mode: 'new', ticketId: 'missing' },
    { ...task('bad'), mode: 'followup' },
    { ...task('bad'), ticketId: 'missing' },
    { ...task('bad'), messageId: '' },
  ]) await assert.rejects(engine.routeMessage(message));
  assert.deepEqual(await store.read(), before);
  const failed = await engine.submitTask(task('fail'));
  await engine.waitForIdle();
  const snapshot = await store.read();
  await assert.rejects(engine.routeMessage({ prompt: 'extra', ticketId: failed.id }), /open to followups/);
  // New tasks must choose a runner rather than accidentally inheriting the old mandate.
  await engine.subscribe('chat', failed.id);
  await assert.rejects(engine.routeMessage({ prompt: 'new', mode: 'new', subscriptionKey: 'chat' }), /Runner ID/);
  assert.equal(Object.keys((await store.read()).tickets).length, Object.keys(snapshot.tickets).length);
});

test('inbox distinguishes attention, queued dependencies, pending decisions and completed tickets', async t => {
  const { engine, store } = await setup(t, { maxConcurrency: 3 });
  const goal = await engine.submitGoalDag({ runnerId: 'test-runner', tasks: [
    { id: 'approval', prompt: 'pause' }, { id: 'dependent', prompt: 'next', dependsOn: ['approval'] },
  ] });
  const done = await engine.submitTask(task('done'));
  const failed = await engine.submitTask(task('fail'));
  await engine.waitForIdle();
  // Simulate a version-1 snapshot without newly introduced timestamps or receipt collection.
  await store.update(state => { delete state.tickets[done.id].updatedAt; });
  const inbox = await engine.getInbox();
  assert.equal(inbox.maxConcurrency, 3);
  assert.deepEqual(inbox.counts, { attention: 2, active: 0, queued: 1, done: 1 });
  assert.deepEqual(new Set(inbox.attention.map(ticket => ticket.id)), new Set([failed.id, goal.ticketIds.approval]));
  assert.deepEqual(inbox.queued[0].waitingOn, [goal.ticketIds.approval]);
  assert.equal(inbox.done[0].id, done.id);
  assert.equal(JSON.stringify(inbox).includes('opaqueToken'), false);
  await engine.submitDecision(goal.ticketIds.approval, { accept: true });
  assert.equal((await engine.getInbox()).active[0].id, goal.ticketIds.approval);
  await engine.waitForIdle();
  assert.deepEqual((await engine.getInbox()).counts, { attention: 1, active: 0, queued: 0, done: 3 });
});

test('inbox treats a dispatched start as active and an undeliverable followup as attention', async t => {
  const { engine, store } = await setup(t);
  const starting = await engine.submitTask(task('starting'));
  const paused = await engine.submitTask(task('pause'));
  await store.update(state => {
    state.tickets[starting.id].operation = { kind: 'start', id: 'persisted-start' };
    const ticket = state.tickets[paused.id];
    ticket.status = 'awaiting_human';
    ticket.activeFollowup = task('current followup waiting for input');
    ticket.followups.push(task('later followup'));
  });
  const inbox = await engine.getInbox();
  assert.equal(inbox.active[0].id, starting.id);
  assert.equal(inbox.active[0].operation, 'start');
  assert.equal(inbox.attention[0].id, paused.id);
  assert.equal(inbox.attention[0].pendingFollowups, 2);
  assert.equal(inbox.counts.queued, 0);
});

test('operation budget blocks runaway work without starving unrelated tasks or its descendants', async t => {
  const { engine, store, calls } = await setup(t, { maxOperations: 2 });
  const goal = await engine.submitGoalDag({ runnerId: 'test-runner', tasks: [
    { id: 'loop', prompt: 'review-flow' },
    { id: 'dependent', prompt: 'never run', dependsOn: ['loop'] },
    { id: 'unrelated', prompt: 'done' },
  ] });
  await engine.waitForIdle();
  const limited = await engine.getTicket(goal.ticketIds.loop);
  assert.equal(limited.status, 'blocked');
  assert.equal(limited.operationCount, 2);
  assert.match(limited.error, /budget exhausted/);
  assert.equal((await calls(limited.id)).length, 2);
  assert.equal((await engine.getTicket(goal.ticketIds.dependent)).status, 'blocked');
  assert.equal((await engine.getTicket(goal.ticketIds.unrelated)).status, 'completed');
  assert.equal((await store.listNotices()).some(notice => notice.code === 'OPERATION_LIMIT'), true);
});

test('persisted operation replay does not spend another budget slot', async t => {
  const { engine, store, config, calls } = await setup(t, { maxOperations: 1 });
  const ticket = await engine.submitTask(task('resume'));
  await store.update(state => {
    const row = state.tickets[ticket.id];
    row.operationCount = 1;
    row.operation = { kind: 'start', id: 'replay-at-limit' };
  });
  const reopened = new OrchestratorEngine(config);
  await reopened.waitForIdle();
  const done = await reopened.getTicket(ticket.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.operationCount, 1);
  assert.equal((await calls(ticket.id))[0].request.operationId, 'replay-at-limit');
  await assert.rejects(engine.submitTask({ ...task('invalid'), maxOperations: 0 }), /positive integer/);
});


test('budget-blocked queued followups are promoted and drained without an extra manual pump', async t => {
  const { engine, store } = await setup(t, { maxOperations: 1 });
  const ticket = await engine.submitTask({ ...task('review-flow'), subscriptionKey: 'budget-followup' });
  await engine.routeMessage({ ticketId: ticket.id, subscriptionKey: 'budget-followup', prompt: 'independent followup' });
  await engine.waitForIdle();
  const state = await store.read();
  const promotedId = state.subscriptions['budget-followup'].ticketId;
  assert.notEqual(promotedId, ticket.id);
  assert.equal(state.tickets[ticket.id].status, 'blocked');
  assert.equal(state.tickets[promotedId].status, 'completed');
  assert.equal((await engine.getInbox()).counts.queued, 0);
});
