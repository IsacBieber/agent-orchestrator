import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { createHost, createTools } from '../../hosts/mcp-server.mjs';

const exec = promisify(execFile);

async function environment(t, { git = false, missing = false, perform } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'orch artifact dag '));
  t.after(() => rm(base, { force: true, recursive: true }));
  const root = path.join(base, 'project');
  const runners = path.join(base, 'runner');
  await mkdir(root);
  await mkdir(runners);
  await writeFile(path.join(root, 'tracked.txt'), 'source stays unchanged');
  await writeFile(path.join(root, '.gitignore'), '.agent-orchestrator/\n');
  if (git) {
    const run = (...args) => exec('git', ['-C', root, ...args], { windowsHide: true });
    await run('init', '-b', 'main');
    await run('add', '.');
    await run('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed');
  }
  await writeFile(path.join(runners, 'runner.manifest.json'), JSON.stringify({ id: 'handoff', spiVersion: '1.0', command: process.execPath, args: ['runner.mjs'] }));
  await writeFile(path.join(runners, 'runner.mjs'), `
let text = ''; for await (const chunk of process.stdin) text += chunk;
const req = JSON.parse(text); const command = process.argv[2];
const result = command === 'start'
  ? { status: 'needs_role', role: req.prompt === 'integrate' ? 'check' : 'work', input: req.prompt, opaqueToken: { prompt: req.prompt } }
  : { status: 'completed', opaqueToken: req.opaqueToken, output: req.roleResult?.output };
console.log(JSON.stringify(result));
`);
  const seen = [];
  const options = { root, runners, autoPump: false, roleExecutor: async request => {
    seen.push(request);
    if (perform) return perform(request);
    if (request.input === 'produce') {
      if (!missing) await writeFile(path.join(request.workspace, 'report.txt'), 'upstream v1');
    } else {
      assert.equal(request.inputs.length, 1);
      const content = await readFile(request.inputs[0].path, 'utf8');
      await writeFile(path.join(request.workspace, 'derived.txt'), content + '\n' + request.input);
    }
    return { role: request.input };
  } };
  const host = await createHost(options);
  t.after(() => host.close({ drain: false }));
  return { host, root, seen, options };
}

const tasks = [
  { id: 'a', prompt: 'produce', exports: [{ name: 'report', path: 'report.txt' }] },
  { id: 'b', prompt: 'transform', dependsOn: ['a'], imports: [{ from: 'a', artifact: 'report', to: 'input/report.txt' }], exports: [{ name: 'derived', path: 'derived.txt' }] },
  { id: 'c', prompt: 'consume', dependsOn: ['b'], imports: [{ from: 'b', artifact: 'derived', to: 'input/derived.txt' }] },
];

for (const git of [false, true]) test(`three-stage artifact DAG works in ${git ? 'Git worktrees' : 'directory snapshots'}`, { timeout: 30_000 }, async t => {
  const { host, root, seen } = await environment(t, { git });
  const tools = createTools(host);
  const goal = await tools.get('orch_submit_goal_dag').execute({ runnerId: 'handoff', tasks });
  await host.engine.waitForIdle();
  const result = await host.engine.getGoal(goal.id);
  assert.equal(result.status, 'completed', JSON.stringify(await host.store.read()));
  assert.deepEqual(seen.map(request => request.input), ['produce', 'transform', 'consume']);
  const consumer = await host.engine.getTicket(goal.ticketIds.c);
  assert.equal(await readFile(path.join(consumer.workspace.path, 'derived.txt'), 'utf8'), 'upstream v1\ntransform\nconsume');
  assert.equal(consumer.inputs[0].from, goal.ticketIds.b);
  assert.match(consumer.inputs[0].publication.sha256, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(path.join(root, 'tracked.txt'), 'utf8'), 'source stays unchanged');
  await assert.rejects(readFile(path.join(root, 'report.txt')), { code: 'ENOENT' });
});

test('losing a linked worktree Git marker blocks a ticket before its next role or checkpoint call', async t => {
  const { host, seen } = await environment(t, { git: true });
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks });
  assert.equal(await host.engine.pump(), 1);
  await host.engine.stop();
  const runnerStarted = await host.engine.getTicket(goal.ticketIds.a);
  assert.equal(runnerStarted.status, 'needs_role');
  await rm(path.join(runnerStarted.workspace.path, '.git'));
  await assert.rejects(host.engine.getCheckpointRecord(runnerStarted.id), /worktree Git link is missing/);
  await host.engine.waitForIdle();
  const blocked = await host.engine.getTicket(runnerStarted.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error, /worktree Git link is missing/);
  assert.equal((await host.engine.getTicket(goal.ticketIds.b)).status, 'blocked');
  assert.deepEqual(seen, []);
});

test('a missing declared export fails the producer and blocks descendants', async t => {
  const { host, seen } = await environment(t, { missing: true });
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks });
  await host.engine.waitForIdle();
  assert.equal((await host.engine.getTicket(goal.ticketIds.a)).status, 'failed');
  assert.equal((await host.engine.getTicket(goal.ticketIds.b)).status, 'blocked');
  assert.equal((await host.engine.getTicket(goal.ticketIds.c)).status, 'blocked');
  assert.equal(seen.length, 1);
});

test('import conflicts block only the consumer, never dispatch its role, and appear in attention', async t => {
  const { host, seen } = await environment(t);
  const spec = structuredClone(tasks.slice(0, 2));
  spec[1].imports[0].to = 'tracked.txt';
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks: spec });
  await host.engine.waitForIdle();
  const consumer = await host.engine.getTicket(goal.ticketIds.b);
  assert.equal(consumer.status, 'blocked');
  assert.match(consumer.error, /overwrite/);
  assert.equal(seen.length, 1);
  assert.equal((await host.engine.getInbox()).attention[0].id, consumer.id);
});

test('invalid artifact wiring rejects the entire goal without partial tickets', async t => {
  const { host } = await environment(t);
  for (const change of [
    spec => { spec[1].dependsOn = []; },
    spec => { spec[1].imports[0].artifact = 'missing'; },
    spec => { spec[1].imports[0].to = '../escape'; },
    spec => { spec[0].exports[0].path = '.git/config'; },
  ]) {
    const spec = structuredClone(tasks);
    change(spec);
    await assert.rejects(host.engine.submitGoalDag({ runnerId: 'handoff', tasks: spec }));
  }
  assert.deepEqual((await host.store.read()).tickets, {});
});

test('restart reuses the original publication and resumes partially materialized inputs', async t => {
  const { host, options } = await environment(t);
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks });
  let producer;
  for (let attempt = 0; attempt < 200; attempt++) {
    producer = await host.engine.getTicket(goal.ticketIds.a);
    if (producer.publication) break;
    await host.engine.pump();
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.ok(producer.publication);
  await host.close();
  const consumerWorkspace = await host.workspaceManager.create(goal.ticketIds.b);
  await mkdir(path.join(consumerWorkspace.path, 'input'), { recursive: true });
  await writeFile(path.join(consumerWorkspace.path, 'input/report.txt'), 'upstream v1');
  // A runner completed, but the host died before committing its terminal transition.
  // The original operation snapshot exists even though the producer's working files changed.
  await writeFile(path.join(producer.workspace.path, 'report.txt'), 'later unreviewed change');
  const reopened = await createHost(options);
  t.after(() => reopened.close({ drain: false }));
  await reopened.store.update(state => {
    const a = state.tickets[goal.ticketIds.a];
    a.status = 'running';
    a.outcome = null;
    a.operation = { kind: 'step', id: producer.publication.operationId };
    delete a.publication;
    const b = state.tickets[goal.ticketIds.b];
    b.workspace = consumerWorkspace;
  });
  await reopened.engine.waitForIdle();
  assert.equal((await reopened.engine.getGoal(goal.id)).status, 'completed');
  const a = await reopened.engine.getTicket(goal.ticketIds.a);
  assert.deepEqual(a.publication, producer.publication);
  const c = await reopened.engine.getTicket(goal.ticketIds.c);
  assert.equal(await readFile(path.join(c.workspace.path, 'derived.txt'), 'utf8'), 'upstream v1\ntransform\nconsume');
});

test('restart rejects a replaced publication even when its new manifest matches the files', async t => {
  const { host, options } = await environment(t);
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks });
  const producerId = goal.ticketIds.a;
  const update = host.store.update.bind(host.store);
  host.store.update = mutate => update(state => {
    const result = mutate(state);
    if (state.tickets[producerId].publication) throw new Error('injected completion write failure');
    return result;
  });
  await assert.rejects(host.engine.waitForIdle(), /injected completion write failure/);
  const producer = await host.engine.getTicket(producerId);
  const operationId = producer.operation.id;
  const snapshot = path.join(producer.workspace.path, '.agent-orchestrator/exports', operationId);
  const manifestPath = path.join(snapshot, 'manifest.json');
  const artifactPath = path.join(snapshot, 'files/report');
  const originalManifest = await readFile(manifestPath);
  const originalArtifact = await readFile(artifactPath);
  const replacement = Buffer.from('different contents');
  const manifest = JSON.parse(originalManifest);
  Object.assign(manifest.artifacts[0].files[0], {
    size: replacement.length, sha256: createHash('sha256').update(replacement).digest('hex'),
  });
  await host.close({ drain: false });
  await writeFile(artifactPath, replacement);
  await writeFile(manifestPath, JSON.stringify(manifest));

  const reopened = await createHost(options);
  t.after(() => reopened.close({ drain: false }));
  await reopened.engine.waitForIdle();
  const pending = await reopened.engine.getTicket(producerId);
  assert.equal(pending.runnerResultUnknown?.operationId, operationId);
  assert.equal((await reopened.engine.getTicket(goal.ticketIds.b)).status, 'queued');
  assert.deepEqual(await readFile(artifactPath), replacement);
  assert.deepEqual(JSON.parse(await readFile(manifestPath)), manifest);

  await writeFile(artifactPath, originalArtifact);
  await writeFile(manifestPath, originalManifest);
  await reopened.engine.controlTask({ ticketId: producerId, action: 'resume' });
  await reopened.engine.waitForIdle();
  assert.equal((await reopened.engine.getGoal(goal.id)).status, 'completed');
  const consumer = await reopened.engine.getTicket(goal.ticketIds.c);
  assert.equal(await readFile(path.join(consumer.workspace.path, 'derived.txt'), 'utf8'), 'upstream v1\ntransform\nconsume');
});


const gitAt = (root, ...args) => exec('git', ['-C', root, ...args], { windowsHide: true });
async function commitFile(request, file, text) {
  await writeFile(path.join(request.workspace, file), text);
  await gitAt(request.workspace, 'add', file);
  await gitAt(request.workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', request.input);
}
const commitTasks = [
  { id: 'left', prompt: 'left', publishCommit: true },
  { id: 'right', prompt: 'right', publishCommit: true },
  { id: 'integration', prompt: 'integrate', dependsOn: ['left', 'right'], integrate: ['left', 'right'] },
];

test('parallel clean commits integrate in an isolated worktree before its verification role runs', { timeout: 30_000 }, async t => {
  const { host, root, seen } = await environment(t, { git: true, perform: async request => {
    if (request.input === 'integrate') {
      assert.equal(request.role, 'check');
      assert.equal(await readFile(path.join(request.workspace, 'left.txt'), 'utf8'), 'left');
      assert.equal(await readFile(path.join(request.workspace, 'right.txt'), 'utf8'), 'right');
      assert.equal(request.integration.sources.length, 2);
      for (const source of request.integration.sources) await gitAt(request.workspace, 'merge-base', '--is-ancestor', source.commit, 'HEAD');
      return { verified: true };
    }
    await commitFile(request, request.input + '.txt', request.input);
    return { committed: true };
  } });
  const original = (await gitAt(root, 'rev-parse', 'HEAD')).stdout;
  const goal = await createTools(host).get('orch_submit_goal_dag').execute({ runnerId: 'handoff', tasks: commitTasks });
  await host.engine.waitForIdle();
  assert.equal((await host.engine.getGoal(goal.id)).status, 'completed', JSON.stringify(await host.store.read()));
  assert.equal(seen.filter(item => item.input === 'integrate').length, 1);
  assert.equal((await gitAt(root, 'rev-parse', 'HEAD')).stdout, original);
  assert.equal((await gitAt(root, 'status', '--porcelain')).stdout, '');
  const consumer = await host.engine.getTicket(goal.ticketIds.integration);
  const replay = await host.workspaceManager.integrate(consumer.id, {
    operationId: consumer.integration.operationId, sources: consumer.integration.sources,
  });
  assert.deepEqual(replay, consumer.integration);
  // Simulate a crash after Git committed the merges but before the completion journal write.
  const journalFile = path.join(consumer.workspace.path, '.agent-orchestrator/integrations', consumer.integration.operationId + '.json');
  const journal = JSON.parse(await readFile(journalFile, 'utf8'));
  delete journal.result;
  await writeFile(journalFile, JSON.stringify(journal));
  assert.deepEqual(await host.workspaceManager.integrate(consumer.id, {
    operationId: consumer.integration.operationId, sources: consumer.integration.sources,
  }), replay);
  const producer = await host.engine.getTicket(goal.ticketIds.left);
  await writeFile(path.join(producer.workspace.path, 'left.txt'), 'uncommitted later edit');
  assert.deepEqual(await host.workspaceManager.captureCommit(producer.id, {
    operationId: producer.commitPublication.operationId,
  }), producer.commitPublication);
});

test('replaying a prepared Git handoff requires the pinned merge to remain in the consumer history', { timeout: 30_000 }, async t => {
  const { host, seen, options } = await environment(t, { git: true, perform: async request => {
    if (request.input === 'produce') await commitFile(request, 'producer.txt', 'producer');
    return { verified: true };
  } });
  const { ticketIds } = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks: [
    { id: 'producer', prompt: 'produce', publishCommit: true },
    ...['diverged', 'advanced'].map(id => ({ id, prompt: id, dependsOn: ['producer'], integrate: ['producer'] })),
  ] });
  for (const id of ['diverged', 'advanced']) await host.engine.controlTask({ ticketId: ticketIds[id], action: 'pause' });
  await host.engine.waitForIdle();
  const { commitPublication } = await host.engine.getTicket(ticketIds.producer);
  const integrationSources = [commitPublication];
  for (const name of ['diverged', 'advanced']) {
    const id = ticketIds[name];
    const operation = { kind: 'start', id: name + '-start' };
    const workspace = await host.workspaceManager.create(id);
    const integration = await host.workspaceManager.integrate(id, { operationId: operation.id, sources: integrationSources });
    await host.store.update(state => {
      const row = state.tickets[id];
      Object.assign(row, { workspace, operation, operationCount: 1, integrationSources, integration });
      delete row.pause;
    });
    if (name === 'diverged') await gitAt(workspace.path, 'reset', '--keep', integration.baseCommit);
    else await commitFile({ workspace: workspace.path, input: 'start progress' }, 'progress.txt', 'keep this');
  }
  await host.close({ drain: false });
  const reopened = await createHost(options);
  try {
    await reopened.engine.waitForIdle();
    const diverged = await reopened.engine.getTicket(ticketIds.diverged);
    assert.equal(diverged.status, 'blocked');
    assert.match(diverged.error, /no longer includes the pinned integration/);
    const advanced = await reopened.engine.getTicket(ticketIds.advanced);
    assert.equal(advanced.status, 'completed');
    assert.equal(await readFile(path.join(advanced.workspace.path, 'progress.txt'), 'utf8'), 'keep this');
    assert.deepEqual(seen.map(request => request.input), ['produce', 'advanced']);
  } finally { await reopened.close({ drain: false }); }
});

test('conflicting commits abort only the active integration merge and never change source HEAD', { timeout: 30_000 }, async t => {
  const { host, root, seen } = await environment(t, { git: true, perform: async request => {
    assert.notEqual(request.input, 'integrate', 'Do not run verification after a failed merge');
    await commitFile(request, 'tracked.txt', request.input);
    return { committed: true };
  } });
  const original = (await gitAt(root, 'rev-parse', 'HEAD')).stdout;
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks: commitTasks });
  await host.engine.waitForIdle();
  const consumer = await host.engine.getTicket(goal.ticketIds.integration);
  assert.equal(consumer.status, 'blocked');
  assert.match(consumer.error, /Integration conflict.*tracked.txt/);
  assert.equal(seen.length, 2);
  assert.equal((await gitAt(root, 'rev-parse', 'HEAD')).stdout, original);
  assert.equal(await readFile(path.join(root, 'tracked.txt'), 'utf8'), 'source stays unchanged');
  assert.equal((await gitAt(consumer.workspace.path, 'status', '--porcelain')).stdout, '');
  await assert.rejects(gitAt(consumer.workspace.path, 'rev-parse', '--verify', 'MERGE_HEAD'));
  assert.equal((await host.engine.getInbox()).attention[0].id, consumer.id);
});

test('uncommitted producer code cannot be published as a successful Git dependency', async t => {
  const { host, seen } = await environment(t, { git: true, perform: async request => {
    await writeFile(path.join(request.workspace, 'uncommitted.txt'), 'not a commit');
    return {};
  } });
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks: [commitTasks[0],
    { id: 'integration', prompt: 'integrate', dependsOn: ['left'], integrate: ['left'] },
  ] });
  await host.engine.waitForIdle();
  const producer = await host.engine.getTicket(goal.ticketIds.left);
  assert.equal(producer.status, 'failed');
  assert.match(producer.error, /clean committed worktree/);
  assert.equal((await host.engine.getTicket(goal.ticketIds.integration)).status, 'blocked');
  assert.equal(seen.length, 1);
  const bad = structuredClone(commitTasks);
  bad[0].publishCommit = false;
  await assert.rejects(host.engine.submitGoalDag({ runnerId: 'handoff', tasks: bad }), /publishCommit/);
});

test('cancelling later followups retains already delivered publications and successful dependency outcomes', async t => {
  const { host } = await environment(t);
  const goal = await host.engine.submitGoalDag({ runnerId: 'handoff', tasks: tasks.slice(0, 2) });
  await host.engine.waitForIdle();
  const id = goal.ticketIds.a;
  const before = await host.engine.getTicket(id);
  const consumer = await host.engine.getTicket(goal.ticketIds.b);
  await host.engine.controlTask({ ticketId: id, action: 'pause' });
  await host.engine.routeMessage({ ticketId: id, prompt: 'hold future work' });
  const cancelled = await host.engine.controlTask({ ticketId: id, action: 'cancel' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.outcome, 'completed');
  assert.deepEqual(cancelled.publication, before.publication);
  assert.deepEqual((await host.engine.getTicket(consumer.id)).inputs, consumer.inputs);
  assert.equal(await readFile(consumer.inputs[0].path, 'utf8'), 'upstream v1');
  assert.equal((await host.engine.getGoal(goal.id)).status, 'completed');
});
