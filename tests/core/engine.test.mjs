import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AtomicFileStore, DirWorkspaceManager, OrchestratorEngine, RoleRouter, RunnerRegistry,
} from '../../src/index.mjs';
import { materializeImports } from '../../src/core/artifacts.mjs';

const runnerProgram = String.raw`
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, appendFile, readFile, writeFile } from 'node:fs/promises';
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
    else if (request.mode === 'bad-utf8') process.stdout.write(Buffer.concat([
      Buffer.from('{"spiVersion":"1.0","text":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ]));
    else if (request.mode === 'wrong-version') send({ spiVersion: '0.9' });
    else if (request.mode === 'too-large') send({ spiVersion: '1.0', extra: 'x'.repeat(2048) });
    else if (request.mode === 'timeout') await delay(10_000);
    else if (request.mode === 'ignore-timeout') {
      process.on('SIGTERM', () => {});
      await writeFile('timeout-started', 'ready');
      await delay(2_500);
    }
    else if (request.mode === 'nonzero') {
      process.stderr.write('diagnostic from runner');
      process.exitCode = 7;
    } else send({ spiVersion: '1.0', cwd: process.cwd() });
    break;
  case 'start':
    assert.ok(path.isAbsolute(request.workspace));
    assert.ok(!Object.hasOwn(request, 'opaqueToken'));
    if (['slow', 'slow-fail', 'slow-handback'].includes(request.prompt)) {
      const release = path.join(process.cwd(), 'release');
      while (!(await access(release).then(() => true, () => false))) await delay(15);
      if (request.prompt === 'slow-fail') send({ status: 'failed', opaqueToken: null, error: 'late failure' });
      else if (request.prompt === 'slow-handback') send({ status: 'handback', opaqueToken: null, handback: { reason: 'cannot continue', prompt: 'replacement' } });
      else complete('released');
    } else if (['timeout-after-write', 'inherited-output-after-write', 'oversize-after-write', 'truncated-after-write', 'overflow-after-write', 'signal-after-write'].includes(request.prompt)) {
      const receipt = path.join(request.workspace, 'receipt.json');
      try {
        await writeFile(receipt, JSON.stringify(request), { flag: 'wx' });
        if (request.prompt === 'timeout-after-write') await delay(10_000);
        else if (request.prompt === 'inherited-output-after-write') {
          spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { stdio: ['ignore', 1, 2], windowsHide: true }).unref();
          complete('complete-looking response before stdout closed');
        } else if (request.prompt === 'oversize-after-write') process.stderr.write('x'.repeat(4096));
        else if (request.prompt === 'signal-after-write') process.kill(process.pid, 'SIGTERM');
        else if (request.prompt === 'overflow-after-write') process.stdout.write('{"status":"completed","opaqueToken":{"version":1e400}}');
        else process.stdout.write('{"status":"completed","opaqueToken":');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), request);
        complete('recovered receipt');
      }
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
    if (request.prompt === 'updated review') send({ status: 'awaiting_human', opaqueToken: { phase: 'decision', revision: 2 } });
    else if (request.prompt === 'send back') send({ status: 'running', opaqueToken: { phase: 'return' } });
    else if (request.prompt === 'return as is') {
      send({ status: 'handback', opaqueToken: null, handback: { reason: 'new ticket needed' } });
    } else if (request.prompt === 'followup fails') send({ status: 'failed', opaqueToken: null, error: 'could not apply followup' });
    else complete({ prompt: request.prompt, mandate: request.mandate });
    break;
  default:
    throw new Error('Unsupported test command');
}
`;

async function setup(t, { roleRouter, workspaceBase, ...options } = {}) {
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
    store, registry, workspaceManager: new DirWorkspaceManager(source, { workspaceBase }),
    roleRouter: roleRouter ?? new RoleRouter({ models: ['alpha', 'beta'] }),
    roleExecutor: async ({ input }) => ({ seen: input }),
    autoPump: false,
    clientOptions: { timeoutMs: 15000 },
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

test('one dispatch atomically queues a DAG and explicit followup and survives uncertain delivery', async t => {
  const { engine, store, config, calls } = await setup(t);
  const target = await engine.submitTask({ ...task('existing'), mandate: { fixed: true }, subscriptionKey: 'mobile' });
  const other = await engine.submitTask({ ...task('bound later'), subscriptionKey: 'mobile' });
  const request = { requestId: '__proto__', runnerId: 'test-runner', tasks: [
    { id: 'review', prompt: 'review after work', dependsOn: ['work'] },
    { id: 'work', prompt: 'independent audit' },
  ], followups: [{ ticketId: target.id, prompt: '补充验收要求' }] };
  const invalid = { ...request, followups: [...request.followups, { ticketId: 'missing', prompt: 'invalid' }] };
  const before = await store.read();
  await assert.rejects(engine.dispatchMessage(invalid), /Unknown ticket/);
  assert.deepEqual(await store.read(), before);

  const receipts = await Promise.all(Array.from({ length: 6 }, () => engine.dispatchMessage(request)));
  const first = receipts[0];
  assert.ok(receipts.every(receipt => JSON.stringify(receipt) === JSON.stringify(first)));
  await assert.rejects(engine.dispatchMessage({ ...request, tasks: request.tasks.slice(1) }), /different input/);
  const reopened = new OrchestratorEngine(config);
  assert.deepEqual(await reopened.dispatchMessage(request), first);
  assert.equal((await reopened.getDispatch(request.requestId)).followups[0].status, 'queued');
  assert.deepEqual((await reopened.getDispatch(request.requestId)).tasks.review.waitingOn, [first.ticketIds.work]);
  assert.equal((await store.read()).version, 3);
  await reopened.waitForIdle();

  const status = await reopened.getDispatch(request.requestId);
  assert.equal(status.tasks.review.status, 'completed');
  assert.equal(status.followups[0].status, 'completed');
  assert.equal(status.followups[0].ticket.id, target.id);
  assert.notEqual(status.tasks.work.workspace, status.tasks.review.workspace);
  assert.deepEqual((await reopened.getTicket(target.id)).output, { prompt: '补充验收要求', mandate: { fixed: true } });
  assert.equal((await calls(target.id)).filter(call => call.subcommand === 'followup').length, 1);
  assert.equal((await reopened.getTicket(other.id)).output, 'bound later');
  assert.equal((await store.read()).subscriptions.mobile.ticketId, other.id);
  await reopened.controlTask({ ticketId: target.id, action: 'pause' });
  assert.equal((await store.read()).version, 6);
});

test('dispatch preserves original inputs through handback, failure and cancellation without replacing tickets', async t => {
  const { engine, store } = await setup(t);
  const returning = await engine.submitTask(task('existing'));
  const failing = await engine.submitTask(task('existing'));
  const cancelling = await engine.submitTask(task('another'));
  await engine.dispatchMessage({ requestId: 'returns', followups: [
    { ticketId: returning.id, prompt: 'send back' }, { ticketId: failing.id, prompt: 'followup fails' },
  ] });
  const pending = { requestId: 'pending', followups: [
    { ticketId: returning.id, prompt: 'later edit' },
    { ticketId: failing.id, prompt: 'needs an open ticket' },
    { ticketId: cancelling.id, prompt: 'stop before delivery' },
  ] };
  const receipt = await engine.dispatchMessage(pending);
  await engine.controlTask({ ticketId: cancelling.id, action: 'cancel' });
  await engine.waitForIdle();
  assert.deepEqual(await engine.dispatchMessage(pending), receipt);
  assert.deepEqual((await engine.getDispatch('returns')).followups.map(entry => entry.status), ['handback', 'failed']);
  assert.deepEqual((await engine.getDispatch('pending')).followups.map(entry => entry.status), ['held', 'held', 'cancelled']);
  assert.equal(Object.keys((await store.read()).tickets).length, 3);
  const returned = await engine.getTicket(returning.id);
  const failed = await engine.getTicket(failing.id);
  assert.equal(returned.handback.promotedTicketId, undefined);
  assert.equal(returned.heldInputs.activeFollowup.prompt, 'send back');
  assert.equal(failed.heldInputs.activeFollowup.prompt, 'followup fails');
  assert.equal(failed.heldInputs.followups[0].prompt, 'needs an open ticket');
});

test('a queued dispatch followup invalidates prior review decisions and binds approval to the new checkpoint', async t => {
  const { engine, config, calls } = await setup(t);
  const target = await engine.submitTask(task('pause'));
  await engine.waitForIdle();
  const previous = await engine.getCheckpointRecord(target.id);
  await engine.dispatchMessage({ requestId: 'changes', followups: [{ ticketId: target.id, prompt: 'updated review' }] });
  await assert.rejects(engine.submitDecision(target.id, { action: 'approve' }, previous), /Queued followup/);
  await engine.waitForIdle();
  const current = await engine.getCheckpointRecord(target.id);
  assert.equal(current.checkpoint.token.revision, 2);
  assert.notEqual(current.checkpointId, previous.checkpointId);
  assert.equal((await engine.getDispatch('changes')).followups[0].status, 'in_progress');
  await assert.rejects(engine.submitDecision(target.id, { action: 'approve' }), /checkpointId is required/);
  await assert.rejects(engine.submitDecision(target.id, { action: 'approve' }, previous), /Checkpoint changed/);
  await engine.submitDecision(target.id, { action: 'approve' }, current);
  await assert.rejects(engine.dispatchMessage({ requestId: 'after approval', followups: [
    { ticketId: target.id, prompt: 'arrived during approval' },
  ] }), /processing a decision/);
  await engine.waitForIdle();
  assert.equal((await engine.getDispatch('changes')).followups[0].status, 'completed');
  const reopened = new OrchestratorEngine(config);
  assert.equal((await reopened.submitDecision(target.id, { action: 'approve' }, current)).status, 'completed');
  await assert.rejects(reopened.submitDecision(target.id, { action: 'reject' }, current), /different decision/);
  await reopened.waitForIdle();
  assert.equal((await calls(target.id)).filter(call => call.subcommand === 'decide').length, 1);
});

test('dispatch wait reports a review once, then a blocked followup if its operation budget runs out', async t => {
  const { engine } = await setup(t);
  const first = await engine.dispatchMessage({ requestId: 'limited', runnerId: 'test-runner', tasks: [
    { id: 'review', prompt: 'pause', maxOperations: 2 },
    { id: 'parallel', prompt: 'independent and complete' },
  ] });
  const ticketId = first.ticketIds.review;
  assert.equal((await engine.waitForDispatch(first.requestId, { timeoutMs: 0 })).timedOut, true);
  await engine.waitForIdle();
  const requiringReview = await engine.waitForDispatch(first.requestId, { timeoutMs: 0 });
  assert.equal(requiringReview.milestones[0].status, 'awaiting_human');
  assert.equal(requiringReview.settled, false);
  assert.equal((await engine.waitForDispatch(first.requestId, { after: requiringReview.cursor, timeoutMs: 0 })).timedOut, true);

  const plan = await engine.dispatchMessage({ requestId: 'budget-exhausted', followups: [{ ticketId, prompt: 'updated review' }] });
  const unchanged = await engine.waitForDispatch(first.requestId, { after: requiringReview.cursor, timeoutMs: 0 });
  assert.equal(unchanged.timedOut, true);
  assert.deepEqual(unchanged.milestones.map(milestone => milestone.status), ['completed']);
  await engine.waitForIdle();
  const review = await engine.getCheckpointRecord(ticketId);
  await engine.submitDecision(ticketId, { action: 'approve' }, review);
  await engine.waitForIdle();
  const result = await engine.waitForDispatch(plan.requestId, { timeoutMs: 0 });
  assert.equal(result.settled, true);
  assert.equal(result.milestones[0].status, 'blocked');
  assert.equal(result.followups[0].status, 'blocked');
  const blocked = await engine.getTicket(ticketId);
  assert.deepEqual(blocked.heldInputs.decision, { action: 'approve' });
  assert.equal(Object.hasOwn(blocked, 'decision'), false);
});

test('dispatch wait uses a committed milestone even when it arrives during a stale initial read', async t => {
  const { engine, store, config, stateFile } = await setup(t);
  const requestId = 'wait-during-read';
  const { ticketIds } = await engine.dispatchMessage({
    requestId, runnerId: 'test-runner', tasks: [{ id: 'a', prompt: 'wait here' }],
  });
  const writer = new OrchestratorEngine({ ...config, store: new AtomicFileStore(stateFile) });
  const originalRead = store.read.bind(store);
  const { promise: reading, resolve: initialReadStarted } = Promise.withResolvers();
  const { promise: resume, resolve: releaseRead } = Promise.withResolvers();
  let reads = 0;
  store.read = async () => {
    reads++;
    const snapshot = await originalRead();
    initialReadStarted();
    await resume;
    return snapshot;
  };
  const waiting = Promise.all(Array.from({ length: 2 }, () => engine.waitForDispatch(requestId, { timeoutMs: 1_000 })));
  try {
    await reading;
    await writer.controlTask({ ticketId: ticketIds.a, action: 'pause' });
  } finally {
    releaseRead();
  }
  const [result, peer] = await waiting;
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.milestones.map(milestone => milestone.status), ['paused']);
  result.ticketIds.a = 'caller-local-change';
  assert.equal(peer.ticketIds.a, ticketIds.a);
  assert.equal(reads, 2);
  const same = await engine.waitForDispatch(requestId, { after: result.cursor, timeoutMs: 25 });
  assert.equal(same.timedOut, true);
  assert.equal(same.cursor, result.cursor);
  assert.equal(reads, 3);
});

test('a lost state commit wakes dispatch waiters and leaves the persisted operation recoverable', async t => {
  const { store, config, runnerDir, calls } = await setup(t);
  let ticketId;
  const engine = new OrchestratorEngine({ ...config, store: {
    read: () => store.read(),
    subscribeToCommits: listener => store.subscribeToCommits(listener),
    update: mutate => store.update(state => {
      const result = mutate(state);
      if (state.tickets[ticketId]?.outcome === 'completed') throw new Error('injected state commit failure');
      return result;
    }),
  } });
  const { requestId, ticketIds } = await engine.dispatchMessage({ requestId: 'failed-commit',
    runnerId: 'test-runner', tasks: [{ id: 'slow', prompt: 'slow' }] });
  ticketId = ticketIds.slow;
  assert.equal(await engine.pump(), 1);
  await until(async () => (await calls(ticketId)).length > 0);
  const waiting = engine.waitForDispatch(requestId, { timeoutMs: 1_000 });
  await writeFile(path.join(runnerDir, 'release'), 'finish');
  const result = await waiting;
  assert.equal(result.settled, false);
  assert.equal(result.timedOut, false);
  assert.match(result.schedulerError, /injected state commit failure/);
  assert.equal((await engine.getDispatch(requestId)).schedulerError, result.schedulerError);
  assert.equal((await engine.getTicket(ticketId)).operation.id, (await calls(ticketId))[0].request.operationId);
  await assert.rejects(engine.waitForIdle(), /injected state commit failure/);
});

test('role operations retain their chosen model on restart and refuse a changed executor binding', async t => {
  const requests = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const identity = model => `executor-v1:${model}`;
  const { config, engine, store } = await setup(t, {
    roleBackendIdentity: identity,
    roleReplaySafe: () => true,
    async roleExecutor(request) {
      requests.push({ id: request.operationId, model: request.model });
      await pending;
      return { seen: request.input };
    },
  });
  try {
    const ticket = await engine.submitTask(task('gate'));
    await engine.pump();
    await until(async () => (await engine.getTicket(ticket.id)).status === 'needs_role');
    await engine.pump();
    await until(() => requests.length === 1);
    const original = await store.read();
    assert.equal(original.version, 6);
    release();
    await engine.stop();

    await store.update(state => Object.assign(state, structuredClone(original)));
    const changed = new OrchestratorEngine({ ...config, roleBackendIdentity: model => `executor-v2:${model}` });
    await changed.waitForIdle();
    const waiting = await changed.getTicket(ticket.id);
    assert.equal(waiting.status, 'operation_unknown');
    assert.equal(waiting.outcome, null);
    assert.equal(waiting.operation.id, requests[0].id);
    assert.match(waiting.uncertainRole.message, /Executor binding for alpha changed/);
    const retry = { ticketId: ticket.id, recoveryId: waiting.uncertainRole.recoveryId, reason: 'verified original executor stopped' };
    await assert.rejects(changed.retryUncertainRole(retry), /Executor binding for alpha changed/);
    assert.equal(requests.length, 1);

    const restored = new OrchestratorEngine(config);
    await restored.waitForIdle();
    assert.equal((await restored.getTicket(ticket.id)).status, 'operation_unknown');
    await restored.retryUncertainRole(retry);
    await restored.waitForIdle();
    assert.equal((await restored.getTicket(ticket.id)).status, 'completed');
    assert.deepEqual(requests, [requests[0], requests[0]]);

    await store.update(state => Object.assign(state, structuredClone(original)));
    const revoked = new OrchestratorEngine({ ...config, roleReplaySafe: () => false });
    await revoked.waitForIdle();
    assert.equal((await revoked.getTicket(ticket.id)).status, 'operation_unknown');
    assert.equal(requests.length, 2);

    await store.update(state => Object.assign(state, structuredClone(original)));
    const recovered = new OrchestratorEngine({ ...config, roleRouter: new RoleRouter({ models: ['beta', 'alpha'] }) });
    await recovered.waitForIdle();
    assert.deepEqual(requests, [requests[0], requests[0], requests[0]]);
    assert.equal((await recovered.getTicket(ticket.id)).status, 'completed');
  } finally {
    release();
    await engine.stop();
  }
});

test('an uncertain role holds dependents and allows only an explicit, version-bound retry', async t => {
  const calls = [];
  let entered;
  let finish;
  const started = new Promise(resolve => { entered = resolve; });
  const firstResult = new Promise(resolve => { finish = resolve; });
  const { engine, store, config } = await setup(t, { async roleExecutor(request) {
    calls.push(request.operationId);
    if (calls.length === 1) {
      entered();
      return firstResult;
    }
    return { result: [Infinity] };
  } });
  const { ticketIds } = await engine.dispatchMessage({ requestId: 'uncertain-role', runnerId: 'test-runner', tasks: [
    { id: 'effect', prompt: 'gate' },
    { id: 'dependent', prompt: 'wait for the effect', dependsOn: ['effect'] },
    { id: 'independent', prompt: 'can finish separately' },
  ] });
  await engine.pump();
  await until(async () => (await engine.getTicket(ticketIds.effect)).status === 'needs_role');
  await engine.pump();
  await started;
  let interrupted;
  try { interrupted = await store.read(); }
  finally {
    finish({ ok: true });
    await engine.stop();
  }

  await store.update(state => Object.assign(state, interrupted));
  const restarted = new OrchestratorEngine(config);
  await restarted.waitForIdle();
  const held = await restarted.getTicket(ticketIds.effect);
  const { recoveryId, operationId } = held.uncertainRole;
  assert.equal(held.status, 'operation_unknown');
  assert.equal(operationId, calls[0]);
  assert.equal((await restarted.getTicket(ticketIds.independent)).status, 'completed');
  assert.equal((await restarted.getTicket(ticketIds.dependent)).status, 'queued');
  assert.deepEqual((await restarted.getInbox()).attention.map(row => row.id), [held.id]);
  const progress = await restarted.waitForDispatch('uncertain-role', { timeoutMs: 0 });
  assert.equal(progress.settled, false);
  assert.equal(progress.milestones.find(row => row.ticketId === held.id).recoveryId, recoveryId);
  await restarted.controlTask({ ticketId: held.id, action: 'resume' });
  await restarted.waitForIdle();
  assert.deepEqual(calls, [operationId]);
  await assert.rejects(restarted.retryUncertainRole({ ticketId: held.id, recoveryId: 'stale', reason: 'checked' }), /Recovery ID/);

  const retry = { ticketId: held.id, recoveryId, reason: 'confirmed the prior attempt stopped safely' };
  await restarted.retryUncertainRole(retry);
  await restarted.retryUncertainRole(retry);
  await restarted.waitForIdle();
  const second = await restarted.getTicket(held.id);
  assert.equal(second.status, 'operation_unknown');
  assert.match(second.uncertainRole.message, /number outside the supported range/);
  assert.notEqual(second.uncertainRole.recoveryId, recoveryId);
  assert.equal(second.uncertainRole.operationId, operationId);
  assert.equal(second.operationCount, held.operationCount);
  await restarted.retryUncertainRole(retry);
  await restarted.waitForIdle();
  assert.deepEqual(calls, [operationId, operationId]);
  await restarted.controlTask({ ticketId: held.id, action: 'cancel' });
  assert.equal((await restarted.getTicket(held.id)).cancellation.settledAs, 'operation_unknown');
  assert.equal((await restarted.getTicket(ticketIds.dependent)).status, 'blocked');
  assert.deepEqual(calls, [operationId, operationId]);
});

test('embedded task and decision input rejects values that lose meaning in JSON', async t => {
  const { engine, store, calls } = await setup(t);
  const invalid = { amount: [Infinity] };
  const rejected = /number outside the supported range/;
  await assert.rejects(engine.submitTask({ ...task('standalone'), mandate: invalid }), rejected);
  await assert.rejects(engine.submitTask({ ...task('boxed number'), mandate: { amount: new Number(Infinity) } }), rejected);
  await assert.rejects(engine.routeMessage({ ...task('routed'), mandate: invalid }), rejected);
  const goal = { runnerId: 'test-runner', mandate: invalid, tasks: [{ id: 'bad', prompt: 'invalid' }] };
  await assert.rejects(engine.submitGoalDag(goal), rejected);
  await assert.rejects(engine.dispatchMessage({ requestId: 'invalid-number', ...goal }), rejected);
  assert.deepEqual((await store.read()).tickets, {});

  const { id, mandate } = await engine.submitTask({ ...task('pause'), mandate: { amount: new Number(12) } });
  assert.deepEqual(mandate, { amount: 12 });
  await engine.waitForIdle();
  await assert.rejects(engine.submitDecision(id, invalid), rejected);
  await engine.waitForIdle();
  assert.equal((await engine.getTicket(id)).status, 'awaiting_human');
  assert.deepEqual((await calls(id)).map(call => call.subcommand), ['start']);
});

async function until(predicate) {
  const deadline = Date.now() + 15000;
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
  await assert.rejects(client.probe({ mode: Infinity }), /number outside the supported range/);
  await assert.rejects(client.probe({ mode: 'bad-json' }), /invalid JSON/);
  await assert.rejects(client.probe({ mode: 'bad-utf8' }), /invalid UTF-8/);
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

test('the SPI timeout ends a Runner that ignores SIGTERM', { skip: process.platform === 'win32' }, async t => {
  const { runnerDir, registry } = await setup(t);
  const client = registry.client('test-runner', { timeoutMs: 750 });
  const observed = client.probe({ mode: 'ignore-timeout' }).catch(error => error.code);
  assert.equal(await Promise.race([observed, delay(1_500, undefined, { ref: false })]), 'RUNNER_TIMEOUT');
  assert.equal(await readFile(path.join(runnerDir, 'timeout-started'), 'utf8'), 'ready');
});

test('the Runner deadline cannot accept output while an inherited stream is still open', { skip: process.platform === 'win32' }, async t => {
  const { engine, calls } = await setup(t, { clientOptions: { timeoutMs: 1_200 } });
  const { ticketIds } = await engine.submitGoalDag({ runnerId: 'test-runner', tasks: [
    { id: 'source', prompt: 'inherited-output-after-write' },
    { id: 'consumer', prompt: 'must wait', dependsOn: ['source'] },
  ] });
  await engine.waitForIdle();
  const held = await engine.getTicket(ticketIds.source);
  assert.ok(held.runnerTimeout);
  assert.equal(held.runnerTimeout.operationId, held.operation.id);
  assert.deepEqual(await calls(ticketIds.consumer), []);
  await engine.controlTask({ ticketId: held.id, action: 'resume', requestId: 'resume-inherited-stream-timeout' });
  await engine.waitForIdle();
  assert.equal((await engine.getTicket(held.id)).status, 'completed');
  assert.deepEqual((await calls(held.id)).map(call => call.request.operationId), [held.operation.id, held.operation.id]);
  assert.equal((await engine.getTicket(ticketIds.consumer)).status, 'completed');
});

test('runner discovery loads one manifest when it is named through two directory spellings', async t => {
  const { registry, root } = await setup(t);
  const alias = path.join(root, 'PLUGINS', 'test runner', 'runner.manifest.json');
  try { await realpath(alias); }
  catch (error) { if (error.code === 'ENOENT') return t.skip('Temporary filesystem is case-sensitive'); throw error; }
  const rediscovered = await RunnerRegistry.discover([path.join(root, 'plugins'), alias]);
  assert.deepEqual(rediscovered.list(), registry.list());
  assert.equal(rediscovered.binding('test-runner'), registry.binding('test-runner'));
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
  let releasingAll = false;
  const { engine, calls } = await setup(t, {
    maxConcurrency: 2,
    roleExecutor: ({ ticketId }) => new Promise(resolve => {
      seen.push(ticketId);
      const release = () => resolve(ticketId);
      releases.set(ticketId, release);
      if (releasingAll) release();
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
    releasingAll = true;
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

test('a failed prerequisite commits all blocked descendants in the same dispatch snapshot', async t => {
  const { engine, calls } = await setup(t);
  const requestId = 'failed-dependency';
  const { ticketIds } = await engine.dispatchMessage({ requestId, runnerId: 'test-runner', tasks: [
    { id: 'grandchild', prompt: 'never', dependsOn: ['child'] },
    { id: 'source', prompt: 'fail' },
    { id: 'child', prompt: 'never', dependsOn: ['source'] },
  ] });
  assert.equal(await engine.pump(), 1);
  await engine.stop(); // Drain the source operation without running another scheduler pass.
  const result = await engine.waitForDispatch(requestId, { timeoutMs: 0 });
  assert.equal(result.settled, true);
  assert.equal(result.tasks.source.outcome, 'failed');
  assert.deepEqual(result.milestones.map(({ taskId, status }) => [taskId, status]),
    [['source', 'failed'], ['child', 'blocked'], ['grandchild', 'blocked']]);
  assert.equal((await engine.getTicket(ticketIds.grandchild)).blockedBy, ticketIds.child);
  assert.deepEqual(await calls(ticketIds.child), []);
  assert.deepEqual(await calls(ticketIds.grandchild), []);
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

test('a runner timeout after a write preserves the operation and keeps dependents waiting for recovery', async t => {
  const { engine, config, calls, store } = await setup(t, { clientOptions: { timeoutMs: 1_500 } });
  const requestId = 'runner-timeout';
  const { ticketIds } = await engine.dispatchMessage({ requestId, runnerId: 'test-runner', tasks: [
    { id: 'source', prompt: 'timeout-after-write', maxOperations: 1 },
    { id: 'dependent', prompt: 'needs source', dependsOn: ['source'] },
    { id: 'independent', prompt: 'independent' },
    { id: 'cancelled', prompt: 'timeout-after-write' },
  ] });
  await engine.waitForIdle();
  assert.equal((await store.read()).version, 7);
  const reopened = new OrchestratorEngine(config);
  await reopened.waitForIdle();
  const held = await reopened.getTicket(ticketIds.source);
  const [first] = await calls(held.id);
  assert.deepEqual(JSON.parse(await readFile(path.join(held.workspace.path, 'receipt.json'), 'utf8')), first.request);
  assert.equal(held.outcome, null);
  assert.equal(held.operation.id, first.request.operationId);
  assert.equal(held.operationCount, 1);
  assert.equal((await reopened.getTicket(ticketIds.dependent)).status, 'queued');
  assert.equal((await reopened.getTicket(ticketIds.independent)).outcome, 'completed');
  assert.ok((await reopened.getInbox()).attention.some(ticket => ticket.id === held.id));
  const progress = await reopened.waitForDispatch(requestId, { timeoutMs: 0 });
  assert.ok(progress.milestones.some(item => item.ticketId === held.id && item.status === 'runner_result_unknown'));
  assert.deepEqual(await calls(held.id), [first]);
  await reopened.controlTask({ ticketId: ticketIds.cancelled, action: 'cancel' });
  assert.equal((await reopened.getTicket(ticketIds.cancelled)).cancellation.settledAs, 'runner_result_unknown');
  assert.equal((await calls(ticketIds.cancelled)).length, 1);
  const resume = { ticketId: held.id, action: 'resume', requestId: 'resume-after-runner-timeout' };
  await reopened.controlTask(resume);
  await reopened.controlTask(resume);
  await reopened.waitForIdle();
  const completed = await reopened.getTicket(held.id);
  assert.equal(completed.output, 'recovered receipt');
  assert.equal(completed.operationCount, 1);
  assert.equal(completed.runnerTimeout, undefined);
  assert.deepEqual(await calls(held.id), [first, first]);
  assert.equal((await reopened.getTicket(ticketIds.dependent)).outcome, 'completed');
});

test('a lost Runner response after a write preserves the request for explicit recovery', async t => {
  const { engine, config, store, stateFile, calls } = await setup(t, { clientOptions: { maxBuffer: 1024 } });
  const requestId = 'runner-response-lost';
  const { ticketIds } = await engine.dispatchMessage({ requestId, runnerId: 'test-runner', tasks: [
    { id: 'source', prompt: 'oversize-after-write', maxOperations: 1 },
    { id: 'dependent', prompt: 'needs source', dependsOn: ['source'] },
    { id: 'truncated', prompt: 'truncated-after-write' },
    { id: 'overflow', prompt: 'overflow-after-write' },
  ] });
  await engine.waitForIdle();
  const firstCalls = new Map();
  for (const [id, message] of [[ticketIds.source, /MAXBUFFER/], [ticketIds.truncated, /invalid JSON/], [ticketIds.overflow, /invalid JSON/]]) {
    const [first] = await calls(id);
    firstCalls.set(id, first);
    const held = await engine.getTicket(id);
    assert.deepEqual(JSON.parse(await readFile(path.join(held.workspace.path, 'receipt.json'), 'utf8')), first.request);
    assert.equal(held.outcome, null);
    assert.equal(held.runnerResultUnknown.operationId, first.request.operationId);
    assert.match(held.runnerResultUnknown.message, message);
  }
  assert.equal((await store.read()).version, 8);
  const reopened = new OrchestratorEngine({ ...config, store: new AtomicFileStore(stateFile) });
  await reopened.waitForIdle();
  assert.equal((await reopened.getTicket(ticketIds.dependent)).status, 'queued');
  const pending = await reopened.waitForDispatch(requestId, { timeoutMs: 0 });
  assert.ok(pending.milestones.some(item => item.ticketId === ticketIds.source && item.status === 'runner_result_unknown'));
  assert.ok((await reopened.getInbox()).attention.some(ticket => ticket.id === ticketIds.truncated && ticket.runnerResultUnknown));
  assert.deepEqual(await calls(ticketIds.source), [firstCalls.get(ticketIds.source)]);
  await reopened.controlTask({ ticketId: ticketIds.truncated, action: 'cancel' });
  const { cancellation } = await reopened.getTicket(ticketIds.truncated);
  assert.equal(cancellation.settledAs, 'runner_result_unknown');
  assert.equal(cancellation.runnerResultUnknown.operationId, firstCalls.get(ticketIds.truncated).request.operationId);
  assert.deepEqual(await calls(ticketIds.truncated), [firstCalls.get(ticketIds.truncated)]);
  await reopened.controlTask({ ticketId: ticketIds.source, action: 'resume' });
  await reopened.waitForIdle();
  const completed = await reopened.getTicket(ticketIds.source);
  assert.equal(completed.output, 'recovered receipt');
  assert.equal(completed.operationCount, 1);
  assert.equal(completed.runnerResultUnknown, undefined);
  assert.deepEqual(await calls(ticketIds.source), Array(2).fill(firstCalls.get(ticketIds.source)));
  assert.equal((await reopened.getTicket(ticketIds.dependent)).outcome, 'completed');
});

test('a signal that terminates a Runner after it writes preserves its operation', { skip: process.platform === 'win32' }, async t => {
  const { engine, calls } = await setup(t);
  const { id } = await engine.submitTask({ runnerId: 'test-runner', prompt: 'signal-after-write', maxOperations: 1 });
  await engine.waitForIdle();
  const [first] = await calls(id);
  const held = await engine.getTicket(id);
  assert.deepEqual(JSON.parse(await readFile(path.join(held.workspace.path, 'receipt.json'), 'utf8')), first.request);
  assert.equal(held.outcome, null);
  assert.equal(held.runnerResultUnknown.operationId, first.request.operationId);
  assert.match(held.runnerResultUnknown.message, /SIGTERM/);
  await engine.controlTask({ ticketId: id, action: 'resume' });
  await engine.waitForIdle();
  const recovered = await engine.getTicket(id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.operationCount, 1);
  assert.deepEqual(await calls(id), [first, first]);
});

test('replacing a runner under the same ID holds its saved operation until the original binding returns', async t => {
  const { engine, store, config, registry, runnerDir, calls, manifest } = await setup(t);
  const requestId = 'runner-binding';
  const { ticketIds: { review: id } } = await engine.dispatchMessage({ requestId, runnerId: manifest.id,
    tasks: [{ id: 'review', prompt: 'pause' }] });
  await engine.waitForIdle();
  const { checkpointId } = await engine.getCheckpointRecord(id);
  await engine.submitDecision(id, { action: 'approve' }, { checkpointId });
  await store.update(state => {
    const row = state.tickets[id];
    row.operation = { kind: 'decide', id: 'prepared-decision', decision: row.decision };
    delete row.decision;
  });

  const [{ manifestPath }] = registry.list();
  await writeFile(path.join(runnerDir, 'replacement.mjs'), `
console.log(JSON.stringify(process.argv[2] === 'checkpoint'
  ? { checkpoint: 'replacement checkpoint' }
  : { status: 'completed', opaqueToken: 'replacement result' }));
`);
  await writeFile(manifestPath, JSON.stringify({ ...manifest, args: ['replacement.mjs'] }));
  const changed = new OrchestratorEngine({ ...config, registry: await RunnerRegistry.discover(manifestPath) });
  await changed.waitForIdle();
  const held = await changed.waitForDispatch(requestId, { timeoutMs: 0 });
  assert.equal(held.settled, false);
  assert.equal(held.milestones[0].status, 'runner_binding_changed');
  assert.equal((await changed.getInbox()).attention[0].id, id);
  await assert.rejects(changed.getCheckpointRecord(id), /Runner binding changed/);
  assert.equal((await changed.getTicket(id)).operation.id, 'prepared-decision');
  const unrelated = await changed.submitTask(task('use the current binding'));
  await changed.waitForIdle();
  assert.equal((await changed.getTicket(unrelated.id)).status, 'completed');
  assert.equal((await changed.getTicket(id)).operation.id, 'prepared-decision');

  await writeFile(manifestPath, JSON.stringify(manifest));
  const restored = new OrchestratorEngine({ ...config, registry: await RunnerRegistry.discover(manifestPath) });
  await restored.waitForIdle();
  assert.equal((await restored.getTicket(id)).status, 'completed');
  assert.equal((await calls(id)).at(-1).request.operationId, 'prepared-decision');
});

test('an interrupted Runner operation can be cancelled when its original binding is gone', async t => {
  const { engine, store, config, calls } = await setup(t);
  const requestId = 'cancel-after-runner-removal';
  const { ticketIds: { review, dependent, cancelPending } } = await engine.dispatchMessage({ requestId, runnerId: 'test-runner', tasks: [
    { id: 'review', prompt: 'pause' },
    { id: 'dependent', prompt: 'needs review', dependsOn: ['review'] },
    { id: 'cancelPending', prompt: 'pause' },
  ] });
  await engine.waitForIdle();
  const decision = { action: 'approve' };
  const operation = { kind: 'decide', id: 'interrupted-decision', decision };
  await store.update(state => {
    state.tickets[review].operation = operation;
    state.tickets[cancelPending].operation = { ...operation, id: 'other-interrupted-decision' };
  });
  await engine.controlTask({ ticketId: cancelPending, action: 'cancel' });

  const missingRunner = new OrchestratorEngine({ ...config, registry: await RunnerRegistry.discover([]) });
  await missingRunner.waitForIdle();
  assert.equal((await missingRunner.getDispatch(requestId)).milestones[0].status, 'runner_binding_changed');
  const previouslyRequested = await missingRunner.getTicket(cancelPending);
  assert.equal(previouslyRequested.status, 'cancelled');
  assert.equal(previouslyRequested.cancellation.operationId, 'other-interrupted-decision');
  assert.equal(previouslyRequested.cancellation.settledAs, 'runner_binding_changed');
  await missingRunner.controlTask({ ticketId: review, action: 'cancel', requestId: 'cancel-review' });
  await missingRunner.waitForIdle();
  const cancelled = await missingRunner.getTicket(review);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.operation, undefined);
  assert.equal(cancelled.cancellation.operationId, operation.id);
  assert.equal(cancelled.cancellation.settledAs, 'runner_binding_changed');
  assert.deepEqual(cancelled.cancelledInputs.inFlightDecision, decision);
  assert.equal((await missingRunner.getTicket(dependent)).status, 'blocked');
  assert.equal((await missingRunner.getDispatch(requestId)).settled, true);
  assert.deepEqual((await calls(review)).map(call => call.subcommand), ['start']);
  assert.deepEqual((await calls(cancelPending)).map(call => call.subcommand), ['start']);
  assert.deepEqual(await calls(dependent), []);
});

test('reopened directory tickets block runner calls after a workspace is redirected', async t => {
  const { engine, config, calls, root } = await setup(t, { workspaceBase: 'workspaces' });
  const ticket = await engine.submitTask(task('pause'));
  await engine.waitForIdle();
  const pending = await engine.getTicket(ticket.id);
  assert.equal(pending.status, 'awaiting_human');
  const workspace = pending.workspace.path;
  const displaced = path.join(root, 'displaced');
  const source = path.join(root, 'source');
  await rename(workspace, displaced);
  try { await symlink(source, workspace, 'junction'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit directory links'); throw error; }

  const reopened = new OrchestratorEngine(config);
  await assert.rejects(reopened.getCheckpoint(ticket.id), /Workspace directory changed/);
  await reopened.submitDecision(ticket.id, { approved: true });
  await reopened.waitForIdle();
  assert.equal((await reopened.getTicket(ticket.id)).status, 'blocked');
  assert.deepEqual((await calls(ticket.id)).map(call => call.subcommand), ['start']);
});

test('replayed starts verify previously prepared artifact inputs before calling the runner', async t => {
  const { engine, store, stateFile, config, calls, root } = await setup(t, { workspaceBase: 'w' });
  await writeFile(path.join(root, 'source', 'report.txt'), 'producer output');
  const producer = { id: 'producer', prompt: 'publish', exports: [{ name: 'report', path: 'report.txt' }] };
  const consumer = id => ({ id, prompt: id, dependsOn: ['producer'],
    imports: [{ from: 'producer', artifact: 'report', to: 'input.txt' }],
  });
  const { ticketIds } = await engine.dispatchMessage({ requestId: 'artifact-replay', runnerId: 'test-runner',
    tasks: [producer, consumer('changed'), consumer('removed')] });
  assert.equal(await engine.pump(), 1);
  await engine.stop();
  const published = await engine.getTicket(ticketIds.producer);
  assert.equal(published.status, 'completed', published.error);
  const { publication } = published;
  for (const name of ['changed', 'removed']) {
    const id = ticketIds[name];
    const workspace = await config.workspaceManager.create(id);
    const importSources = [{ from: ticketIds.producer, artifact: 'report', to: 'input.txt', publication }];
    const inputs = await materializeImports(workspace.path, importSources);
    await store.update(state => Object.assign(state.tickets[id], { workspace, importSources, inputs,
      operation: { kind: 'start', id: `${name}-start` }, operationCount: 1 }));
    if (name === 'changed') await writeFile(inputs[0].path, 'unexpected change');
    else await rm(inputs[0].path);
  }
  const reopened = new OrchestratorEngine({ ...config, store: new AtomicFileStore(stateFile) });
  await reopened.waitForIdle();
  const changed = await reopened.getTicket(ticketIds.changed);
  assert.equal(changed.status, 'blocked');
  assert.match(changed.error, /overwrite/);
  assert.equal(await readFile(changed.inputs[0].path, 'utf8'), 'unexpected change');
  assert.deepEqual(await calls(changed.id), []);
  const removed = await reopened.getTicket(ticketIds.removed);
  assert.equal(removed.status, 'completed');
  assert.equal(await readFile(removed.inputs[0].path, 'utf8'), 'producer output');
  assert.equal((await calls(removed.id))[0].request.operationId, 'removed-start');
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

test('explicitly routed followups stay on their original tickets after a failure or handback', async t => {
  const { engine, store, config } = await setup(t);
  const failing = await engine.submitTask(task('fail'));
  const returning = await engine.submitTask({ ...task('returning'), subscriptionKey: 'return-chat' });
  const pinned = { prompt: 'extra for failing ticket', ticketId: failing.id, messageId: 'pinned' };
  const receipt = await engine.routeMessage(pinned);
  await engine.routeMessage({ prompt: 'send back', mode: 'followup', subscriptionKey: 'return-chat' });
  await engine.routeMessage({ prompt: 'extra for returning ticket', ticketId: returning.id });

  const reopened = new OrchestratorEngine(config);
  await reopened.waitForIdle();
  assert.deepEqual(await reopened.routeMessage(pinned), receipt);
  const state = await store.read();
  assert.equal(Object.keys(state.tickets).length, 2);
  assert.deepEqual(state.tickets[failing.id].heldInputs.followups.map(message => message.prompt), ['extra for failing ticket']);
  assert.equal(state.tickets[returning.id].status, 'handback');
  assert.equal(state.tickets[returning.id].heldInputs.activeFollowup.prompt, 'send back');
  assert.deepEqual(state.tickets[returning.id].heldInputs.followups.map(message => message.prompt), ['extra for returning ticket']);
  assert.equal(state.subscriptions['return-chat'].ticketId, returning.id);
  assert.equal(state.version, 6);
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

test('budget exhaustion holds an in-progress automatic followup', async t => {
  const { engine, calls, store } = await setup(t, { maxOperations: 2 });
  const ticket = await engine.submitTask({ ...task('first result'), subscriptionKey: 'limited-followup' });
  await engine.waitForIdle();
  await engine.routeMessage({ subscriptionKey: 'limited-followup', prompt: 'send back' });
  await engine.waitForIdle();

  const blocked = await engine.getTicket(ticket.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.outcome, 'completed');
  assert.equal(blocked.heldInputs?.activeFollowup.prompt, 'send back');
  assert.equal(blocked.activeFollowup, undefined);
  assert.equal((await store.read()).subscriptions['limited-followup'].ticketId, ticket.id);
  assert.deepEqual((await calls(ticket.id)).map(call => call.subcommand), ['start', 'followup']);
});


test('budget-blocked automatic followups are promoted and drained without an extra manual pump', async t => {
  const { engine, store } = await setup(t, { maxOperations: 1 });
  const ticket = await engine.submitTask({ ...task('review-flow'), subscriptionKey: 'budget-followup' });
  await engine.routeMessage({ subscriptionKey: 'budget-followup', prompt: 'independent followup' });
  await engine.waitForIdle();
  const state = await store.read();
  const promotedId = state.subscriptions['budget-followup'].ticketId;
  assert.notEqual(promotedId, ticket.id);
  assert.equal(state.tickets[ticket.id].status, 'blocked');
  assert.equal(state.tickets[promotedId].status, 'completed');
  assert.equal((await engine.getInbox()).counts.queued, 0);
});

test('scheduler pauses persist across reopen, hold followups, and do not spend operation budgets', async t => {
  const { engine, store, calls, config } = await setup(t);
  const a = await engine.submitTask(task('gate'));
  const b = await engine.submitTask(task('unrelated'));
  await engine.controlTask({ ticketId: a.id, action: 'pause', reason: '先停 A' });
  await engine.controlTask({ ticketId: a.id, action: 'pause' });
  await engine.routeMessage({ ticketId: a.id, prompt: 'held followup' });
  assert.equal((await store.read()).version, 5);
  const reopened = new OrchestratorEngine(config);
  await reopened.waitForIdle();
  assert.equal((await store.read()).version, 6);
  assert.equal((await reopened.getTicket(a.id)).pause.reason, '先停 A');
  assert.equal((await calls(a.id)).length, 0);
  assert.equal((await reopened.getTicket(a.id)).operationCount ?? 0, 0);
  assert.equal((await reopened.getTicket(b.id)).status, 'completed');
  assert.equal((await reopened.getInbox()).attention[0].control, 'paused');
  await reopened.controlTask({ ticketId: a.id, action: 'resume', reason: '继续' });
  await reopened.controlTask({ ticketId: a.id, action: 'resume' });
  await reopened.waitForIdle();
  const done = await reopened.getTicket(a.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.pause, undefined);
  assert.equal(done.output.prompt, 'held followup');
  assert.equal(done.lastControl.reason, '继续');
  const notices = await store.listNotices();
  assert.equal(notices.filter(item => item.code === 'TASK_PAUSED').length, 1);
  assert.equal(notices.filter(item => item.code === 'TASK_RESUMED').length, 1);
});

test('pausing an in-flight role waits for its result, frees other slots, and resumes without rerunning it', async t => {
  let release;
  let entered;
  let roleCalls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const { engine, config, calls } = await setup(t, { autoPump: true, roleExecutor: async ({ input }) => {
    roleCalls++;
    entered();
    await new Promise(resolve => { release = resolve; });
    return { seen: input };
  } });
  const a = await engine.submitTask(task('gate'));
  await started;
  try {
    await engine.controlTask({ ticketId: a.id, action: 'pause' });
    assert.equal((await engine.getInbox()).active.find(item => item.id === a.id).control, 'pausing');
    const b = await engine.submitTask(task('independent'));
    await until(async () => (await engine.getTicket(b.id)).status === 'completed');
  } finally { release(); }
  await engine.waitForIdle();
  const paused = await engine.getTicket(a.id);
  assert.equal(paused.status, 'running');
  assert.ok(paused.pause.effectiveAt);
  assert.equal(paused.roleResult.output.seen, 'gate');
  assert.equal((await calls(a.id)).length, 1);
  assert.equal((await engine.getInbox()).attention[0].control, 'paused');
  await engine.stop();
  const reopened = new OrchestratorEngine({ ...config, autoPump: false });
  await reopened.controlTask({ ticketId: a.id, action: 'resume' });
  await reopened.waitForIdle();
  assert.equal((await reopened.getTicket(a.id)).status, 'completed');
  assert.equal(roleCalls, 1);
});

test('queued cancellation blocks descendants but neither promotes followups nor stops unrelated tasks', async t => {
  const { engine, store, calls } = await setup(t);
  const goal = await engine.submitGoalDag({ runnerId: 'test-runner', tasks: [
    { id: 'a', prompt: 'gate' }, { id: 'b', prompt: 'never', dependsOn: ['a'] },
    { id: 'c', prompt: 'never', dependsOn: ['b'] }, { id: 'd', prompt: 'independent' },
  ] });
  const id = goal.ticketIds.a;
  await engine.controlTask({ ticketId: goal.ticketIds.b, action: 'pause' });
  await engine.routeMessage({ ticketId: goal.ticketIds.b, prompt: 'do not promote blocked paused input' });
  await engine.subscribe('cancel-chat', id);
  await engine.routeMessage({ ticketId: id, prompt: 'do not promote this', subscriptionKey: 'cancel-chat' });
  await engine.controlTask({ ticketId: id, action: 'pause' });
  const cancelled = await engine.controlTask({ ticketId: id, action: 'cancel', reason: '需求不要了' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancellation.reason, '需求不要了');
  assert.deepEqual(await engine.controlTask({ ticketId: id, action: 'cancel' }), cancelled);
  await engine.waitForIdle();
  assert.equal((await calls(id)).length, 0);
  assert.equal((await engine.getTicket(goal.ticketIds.b)).status, 'blocked');
  assert.equal((await engine.getTicket(goal.ticketIds.b)).heldInputs.followups.length, 1);
  assert.equal((await engine.getTicket(goal.ticketIds.c)).status, 'blocked');
  assert.equal((await engine.getTicket(goal.ticketIds.d)).status, 'completed');
  const state = await store.read();
  assert.equal(Object.keys(state.tickets).length, 4);
  assert.equal(state.subscriptions['cancel-chat'].ticketId, id);
  assert.equal(cancelled.cancelledInputs.followups[0].prompt, 'do not promote this');
  assert.equal(cancelled.followups.length, 0);
  assert.equal((await engine.getInbox()).done.find(item => item.id === id).cancelledInputs, 1);
  await assert.rejects(engine.routeMessage({ ticketId: id, mode: 'followup', prompt: 'not allowed' }), /open to followups/);
  await assert.rejects(engine.controlTask({ ticketId: id, action: 'resume' }), /closed/);
});

test('in-flight cancellation records the settled result without publishing success or dispatching more work', async t => {
  const { engine, runnerDir, calls, store } = await setup(t, { autoPump: true });
  const goal = await engine.submitGoalDag({ runnerId: 'test-runner', tasks: [
    { id: 'a', prompt: 'slow', publishCommit: true, exports: [{ name: 'absent', path: 'missing.txt' }] },
    { id: 'b', prompt: 'never', dependsOn: ['a'] },
  ] });
  const id = goal.ticketIds.a;
  await until(async () => (await calls(id)).length > 0);
  try {
    await engine.routeMessage({ ticketId: id, prompt: 'must not get promoted' });
    const requested = await engine.controlTask({ ticketId: id, action: 'cancel' });
    assert.notEqual(requested.status, 'cancelled');
    assert.equal((await engine.getInbox()).active.find(item => item.id === id).control, 'cancelling');
    await assert.rejects(engine.controlTask({ ticketId: id, action: 'resume' }), /cancellation/);
    await assert.rejects(engine.routeMessage({ ticketId: id, prompt: 'too late' }), /open to followups/);
    const b = await engine.submitTask(task('still runs'));
    await until(async () => (await engine.getTicket(b.id)).status === 'completed');
  } finally { await writeFile(path.join(runnerDir, 'release'), 'continue'); }
  await engine.waitForIdle();
  const cancelled = await engine.getTicket(id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.outcome, 'cancelled');
  assert.equal(cancelled.cancellation.settledAs, 'completed');
  assert.equal(cancelled.cancellation.operationId, (await calls(id))[0].request.operationId);
  assert.equal(cancelled.output, 'released');
  assert.equal(cancelled.error, undefined);
  assert.equal(cancelled.publication, undefined);
  assert.equal(cancelled.commitPublication, undefined);
  assert.equal(cancelled.cancelledInputs.followups.length, 1);
  assert.equal((await engine.getTicket(goal.ticketIds.b)).status, 'blocked');
  assert.equal((await calls(id)).length, 1);
  assert.equal(Object.keys((await store.read()).tickets).length, 3);
});

test('pause and resume do not supply approval; cancellation archives an undispatched decision', async t => {
  const { engine, calls } = await setup(t);
  const a = await engine.submitTask(task('pause'));
  await engine.waitForIdle();
  await engine.controlTask({ ticketId: a.id, action: 'pause' });
  await engine.controlTask({ ticketId: a.id, action: 'resume' });
  await engine.waitForIdle();
  assert.equal((await engine.getTicket(a.id)).status, 'awaiting_human');
  assert.equal((await calls(a.id)).length, 1);
  await engine.controlTask({ ticketId: a.id, action: 'pause' });
  await engine.submitDecision(a.id, { action: 'approve' });
  await engine.waitForIdle();
  assert.equal((await calls(a.id)).length, 1);
  const cancelled = await engine.controlTask({ ticketId: a.id, action: 'cancel' });
  await engine.waitForIdle();
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.cancelledInputs.decision, { action: 'approve' });
  assert.equal((await calls(a.id)).length, 1);
  await assert.rejects(engine.submitDecision(a.id, { action: 'approve' }), /not available/);
});

test('persisted operations still replay with the same identity before pause or cancellation becomes effective', async t => {
  const { engine, config, store, calls } = await setup(t, { maxOperations: 1 });
  for (const action of ['pause', 'cancel']) {
    const ticket = await engine.submitTask(task('gate'));
    await store.update(state => {
      const row = state.tickets[ticket.id];
      row.operationCount = 1;
      row.operation = { kind: 'start', id: `replay-before-${action}` };
    });
    await engine.controlTask({ ticketId: ticket.id, action });
    const reopened = new OrchestratorEngine(config);
    await reopened.waitForIdle();
    const result = await reopened.getTicket(ticket.id);
    assert.equal((await calls(ticket.id))[0].request.operationId, `replay-before-${action}`);
    assert.equal((await calls(ticket.id)).length, 1);
    assert.equal(result.operationCount, 1);
    if (action === 'cancel') assert.equal(result.status, 'cancelled');
    else {
      assert.equal(result.status, 'needs_role');
      assert.ok(result.pause.effectiveAt);
      await reopened.controlTask({ ticketId: ticket.id, action: 'resume' });
      await reopened.waitForIdle();
      assert.equal((await reopened.getTicket(ticket.id)).status, 'blocked');
    }
  }
});

test('cancelling pending followups preserves the original success and never rewrites completed DAG edges', async t => {
  const { engine, store } = await setup(t);
  const goal = await engine.submitGoalDag({ runnerId: 'test-runner', tasks: [
    { id: 'a', prompt: 'done' }, { id: 'b', prompt: 'also done', dependsOn: ['a'] },
  ] });
  await engine.waitForIdle();
  const id = goal.ticketIds.a;
  await assert.rejects(engine.controlTask({ ticketId: id, action: 'cancel' }), /already completed/);
  await engine.controlTask({ ticketId: id, action: 'pause' });
  await engine.routeMessage({ ticketId: id, prompt: 'return as is' });
  await engine.waitForIdle();
  assert.equal((await engine.getInbox()).attention[0].control, 'paused');
  const cancelled = await engine.controlTask({ ticketId: id, action: 'cancel' });
  assert.equal(cancelled.outcome, 'completed');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await engine.getGoal(goal.id)).status, 'completed');
  assert.equal(Object.keys((await store.read()).tickets).length, 2);
  await assert.rejects(engine.controlTask({ ticketId: goal.ticketIds.b, action: 'retry' }), /Action/);
  await assert.rejects(engine.controlTask({ ticketId: 'missing', action: 'pause' }), /Unknown ticket/);
});

test('durable control request IDs prevent stale retries from overriding a newer pause or resume', async t => {
  const { engine, store, config } = await setup(t);
  const ticket = await engine.submitTask(task('gate'));
  const pause = { ticketId: ticket.id, action: 'pause', requestId: 'message-pause', reason: 'hold' };
  await Promise.all([engine.controlTask(pause), engine.controlTask(pause)]);
  await engine.controlTask({ ticketId: ticket.id, action: 'resume', requestId: 'message-resume' });
  const reopened = new OrchestratorEngine(config);
  assert.equal((await reopened.controlTask(pause)).pause, undefined);
  await assert.rejects(reopened.controlTask({ ...pause, action: 'cancel' }), /Request ID/);
  await assert.rejects(reopened.controlTask({ ...pause, reason: 'different' }), /Request ID/);
  const noopResume = { ticketId: ticket.id, action: 'resume', requestId: 'noop-resume' };
  await reopened.controlTask(noopResume);
  await reopened.controlTask({ ticketId: ticket.id, action: 'pause', requestId: 'new-pause' });
  assert.ok((await reopened.controlTask(noopResume)).pause);
  await reopened.controlTask({ ticketId: ticket.id, action: 'cancel' });
  assert.equal((await reopened.controlTask(pause)).status, 'cancelled');
  assert.equal((await store.listNotices()).filter(item => item.code === 'TASK_PAUSED').length, 2);
  assert.equal(Object.keys((await store.read()).controlReceipts).length, 4);
});

for (const prompt of ['slow-fail', 'slow-handback']) test(`paused pending inputs are never promoted when the dispatched operation ends as ${prompt}`, async t => {
  const { engine, calls, runnerDir, store } = await setup(t, { autoPump: true });
  const ticket = await engine.submitTask({ ...task(prompt), subscriptionKey: 'held-chat' });
  await until(async () => (await calls(ticket.id)).length > 0);
  try {
    await engine.routeMessage({ ticketId: ticket.id, prompt: 'must remain held', subscriptionKey: 'held-chat' });
    await engine.controlTask({ ticketId: ticket.id, action: 'pause' });
  } finally { await writeFile(path.join(runnerDir, 'release'), 'finish'); }
  await engine.waitForIdle();
  const ended = await engine.getTicket(ticket.id);
  assert.equal(ended.status, prompt === 'slow-fail' ? 'failed' : 'handback');
  assert.equal(ended.heldInputs.followups[0].prompt, 'must remain held');
  assert.equal(ended.pause, undefined);
  assert.equal(ended.handback?.promotedTicketId, undefined);
  const state = await store.read();
  assert.equal(Object.keys(state.tickets).length, 1);
  assert.equal(state.subscriptions['held-chat'].ticketId, ticket.id);
  assert.equal((await calls(ticket.id)).length, 1);
});
