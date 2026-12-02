import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AtomicFileStore, DirWorkspaceManager, GitWorktreeManager, OrchestratorEngine, RoleRouter, RunnerRegistry,
} from '../../src/index.mjs';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const harnessId = 'agent-task-harness-2.2.2';
const mockId = 'simple-v3-mock';
const git = (root, ...args) => exec('git', ['-C', root, ...args], { windowsHide: true });

for (const [directory, message] of [
  ['.agent-orchestrator', /Harness runtime path contains a link/],
  ['1_input', /Harness input path contains a link/],
  ['3_runs', /Harness round path contains a link/],
]) test(`the Harness adapter refuses a link in ${directory}`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-harness-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'ticket');
  const other = path.join(root, 'outside-ticket');
  const tools = path.join(workspace, '2_tools');
  await Promise.all([mkdir(tools, { recursive: true }), mkdir(other)]);
  await copyFile(path.join(repo, 'tests', 'fixtures', harnessId, '2_tools', 'harness.py'), path.join(tools, 'harness.py'));
  const registry = await RunnerRegistry.discover(path.join(repo, 'runners', harnessId));
  const client = registry.client(harnessId);
  const request = { ticketId: 'linked', operationId: 'start-linked', workspace, prompt: 'Preserve the other directory', mandate: null };
  const started = directory === '3_runs' ? await client.start(request) : undefined;
  try { await symlink(other, path.join(workspace, directory), 'junction'); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit directory links');
    throw error;
  }
  if (started) {
    await assert.rejects(client.step({ ticketId: request.ticketId, operationId: 'step-linked', workspace,
      opaqueToken: started.opaqueToken, mandate: null }), message);
    await assert.rejects(readFile(path.join(workspace, '1_input', 'processed.md')), { code: 'ENOENT' });
  } else {
    await assert.rejects(client.start(request), message);
    await assert.rejects(readFile(path.join(workspace, '1_input', 'raw.md')), { code: 'ENOENT' });
  }
  assert.deepEqual(await readdir(other), []);
});

test('a Harness ledger write failure after appending input keeps the original operation recoverable', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-harness-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await mkdir(path.join(source, '2_tools'), { recursive: true });
  const wrapper = path.join(root, 'inject_ledger_fault.py');
  const manifest = path.join(root, 'runner.manifest.json');
  const adapter = path.join(repo, 'runners', harnessId, '2_tools', 'runner_adapter.py');
  const fixture = path.join(repo, 'tests', 'fixtures', harnessId, '2_tools', 'harness.py');
  await Promise.all([
    copyFile(fixture, path.join(source, '2_tools', 'harness.py')),
    writeFile(manifest, JSON.stringify({
      id: harnessId, spiVersion: '1.0', command: 'python', args: ['-X', 'utf8', wrapper, adapter],
    })),
    writeFile(wrapper, `
import json
from pathlib import Path
import runpy
import sys

replace = Path.replace

def fail_one_commit(source, target):
    target = Path(target)
    marker = target.with_suffix('.injected-fault')
    if target.name == 'state.json' and not marker.exists():
        ledger = json.loads(source.read_text(encoding='utf-8'))
        if ledger['head'] and ledger['pending'] is None:
            marker.touch()
            raise PermissionError('simulated Harness ledger sharing conflict')
    return replace(source, target)

Path.replace = fail_one_commit
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
`),
  ]);
  const storePath = path.join(root, 'store.json');
  const options = {
    registry: await RunnerRegistry.discover(manifest),
    workspaceManager: new DirWorkspaceManager(source),
    roleRouter: new RoleRouter({ models: ['local/unused'] }),
    roleExecutor: () => assert.fail('No role runs within one operation'),
    autoPump: false,
  };
  const open = () => new OrchestratorEngine({ ...options, store: new AtomicFileStore(storePath) });
  const engine = open();
  const { id } = await engine.submitTask({ runnerId: harnessId, prompt: '只追加一次', maxOperations: 1 });
  await engine.waitForIdle();
  const interrupted = await engine.getTicket(id);
  const raw = path.join(interrupted.workspace.path, '1_input', 'raw.md');
  const content = await readFile(raw, 'utf8');
  assert.match(content, /只追加一次/);
  assert.equal(interrupted.outcome, null);
  assert.match(interrupted.runnerResultUnknown.message, /simulated Harness ledger sharing conflict/);
  const { operationId } = interrupted.runnerResultUnknown;

  const reopened = open();
  const edited = content.replace('只追加一次', '换成别的需求');
  await writeFile(raw, edited);
  await reopened.controlTask({ ticketId: id, action: 'resume' });
  await reopened.waitForIdle();
  const held = await reopened.getTicket(id);
  assert.equal(held.runnerResultUnknown.operationId, operationId);
  assert.match(held.runnerResultUnknown.message, /Raw input changed during message append/);
  assert.equal(held.outcome, null);
  assert.equal(await readFile(raw, 'utf8'), edited);

  await writeFile(raw, content);
  await reopened.controlTask({ ticketId: id, action: 'resume' });
  await reopened.waitForIdle();
  const recovered = await reopened.getTicket(id);
  assert.equal(recovered.runnerResultUnknown, undefined);
  assert.equal(recovered.operationCount, 1);
  assert.equal(recovered.opaqueToken.operationId, operationId);
  assert.equal(recovered.output.stage, 'INPUT_PROCESSING');
  assert.equal(await readFile(raw, 'utf8'), content);
});

test('mixed runner goal reworks, separates role models, releases through Harness, and merges', {
  timeout: 60_000,
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = path.join(root, '2_tools');
  await mkdir(tools);
  const fixture = path.join(repo, 'tests', 'fixtures', harnessId, '2_tools', 'harness.py');
  await Promise.all([
    copyFile(fixture, path.join(tools, 'harness.py')),
    copyFile(path.join(repo, 'runners', harnessId, '2_tools', 'runner_adapter.py'), path.join(tools, 'runner_adapter.py')),
    copyFile(path.join(repo, 'runners', harnessId, 'runner.manifest.json'), path.join(root, 'runner.manifest.json')),
    writeFile(path.join(root, '.gitignore'), '.agent-orchestrator/\n', 'utf8'),
    writeFile(path.join(root, '.gitattributes'), '* text=auto eol=lf\n', 'utf8'),
  ]);
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'orch@example.test');
  await git(root, 'config', 'user.name', 'Orchestrator Test');
  await git(root, 'config', 'commit.gpgSign', 'false');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'Seed harness checkout');

  const registry = await RunnerRegistry.discover([
    path.join(root, 'runner.manifest.json'), path.join(repo, 'runners', mockId),
  ]);
  assert.equal((await registry.client(harnessId).probe()).harnessVersion, '2.2.2');
  assert.equal((await registry.client(mockId).probe()).implementation, 3);
  const store = new AtomicFileStore(path.join(root, '.agent-orchestrator', 'store.json'));
  const workspaces = new GitWorktreeManager(root);
  const calls = [];
  let engine;
  let mockTicketId;
  const settings = {
    store, registry, workspaceManager: workspaces, maxConcurrency: 2, autoPump: false,
    roleRouter: new RoleRouter({ models: ['local/builder', 'local/auditor'] }),
    async roleExecutor({ ticketId, role, model, input, workspace }) {
      calls.push({ ticketId, role, model, round: input.round });
      const first = input.round === 'round_001';
      const artifact = path.join(workspace, input.artifactDir, '结果.txt');
      if (role === 'gate') {
        assert.ok(!first || (await engine.getTicket(mockTicketId)).workspace,
          'The other runner must allocate its own workspace while this ticket is active');
        if (!first) {
          assert.match(await readFile(path.join(workspace, input.previousRound.checkPath), 'utf8'), /结论：FAIL/);
        }
        return { verdict: 'ADMIT', summary: '任务范围可执行' };
      }
      if (role === 'work') {
        await writeFile(artifact, first ? '初版\n' : '修订通过\n', 'utf8');
        return { summary: '写入结果' };
      }
      if (role === 'check') {
        const passed = (await readFile(artifact, 'utf8')) === '修订通过\n';
        const log = `${input.evidenceDir}/验证.log`;
        await writeFile(path.join(workspace, log), passed ? '验证通过\n' : '初版不满足要求\n', 'utf8');
        return {
          verdict: passed ? 'PASS' : 'FAIL', summary: '核对交付内容',
          evidence: Object.keys(input.requirements).map(requirement => ({
            requirement, output: log, command: '读取结果并比对', outcome: passed ? 'passed' : 'failed',
          })),
        };
      }
      assert.equal(role, 'reviewer');
      assert.equal(model, 'local/auditor');
      assert.equal(input.checkVerdict, first ? 'FAIL' : 'PASS');
      assert.equal(JSON.parse(await readFile(path.join(workspace, input.checkPath), 'utf8')).verdict, input.checkVerdict);
      return { verdict: first ? 'FAIL' : 'PASS', summary: '独立复核' };
    },
  };
  engine = new OrchestratorEngine(settings);
  const requestId = 'chat-with-harness';
  const dispatch = await engine.dispatchMessage({ requestId,
    tasks: [
      { id: 'implementation', runnerId: harnessId, prompt: '生成已修订的中文交付文件。' },
      { id: 'parallel', runnerId: mockId, prompt: '并行回显', mandate: { awaitApproval: true } },
      { id: 'dependent', runnerId: mockId, prompt: '等待交付发布', dependsOn: ['implementation'] },
    ],
  });
  const { implementation, parallel, dependent } = dispatch.ticketIds;
  mockTicketId = parallel;
  assert.equal(await engine.pump(), 2);
  await engine.waitForIdle();
  const harness = await engine.getTicket(implementation);
  const mock = await engine.getTicket(parallel);
  assert.equal(harness.status, 'awaiting_human', harness.error);
  assert.equal(mock.status, 'awaiting_human', mock.error);
  assert.notEqual(harness.workspace.path, mock.workspace.path);
  assert.ok((await readdir(path.join(mock.workspace.path, '.agent-orchestrator'))).includes('mock-v3.json'));
  assert.equal((await engine.getTicket(dependent)).status, 'queued');
  assert.deepEqual(calls.map(({ role, model, round }) => [round, role, model]), [
    ['round_001', 'gate', 'local/builder'], ['round_001', 'work', 'local/builder'],
    ['round_001', 'check', 'local/builder'], ['round_001', 'reviewer', 'local/auditor'],
    ['round_002', 'gate', 'local/builder'], ['round_002', 'work', 'local/builder'],
    ['round_002', 'check', 'local/builder'], ['round_002', 'reviewer', 'local/auditor'],
  ]);
  assert.deepEqual(harness.ticketModels, {
    gate: 'local/builder', work: 'local/builder', check: 'local/builder', reviewer: 'local/auditor',
  });
  const roundFile = (number, ...parts) => path.join(harness.workspace.path, '3_runs', `round_00${number}`, ...parts);
  assert.match(await readFile(roundFile(1, 'check.md'), 'utf8'), /结论：FAIL/);
  assert.match(await readFile(roundFile(2, 'meta.md'), 'utf8'), /parent_round：round_001/);
  assert.match(await readFile(roundFile(2, 'check.md'), 'utf8'), /结论：PASS/);
  assert.match(await readFile(roundFile(2, 'evidence', 'index.md'), 'utf8'), /outcome：passed/);

  // Open the same persisted store again before the human decision.
  engine = new OrchestratorEngine(settings);
  const { checkpoint, checkpointId } = await engine.getCheckpointRecord(implementation);
  assert.equal(checkpoint.stage, 'WAIT_HUMAN');
  assert.equal(checkpoint.round, 'round_002');
  assert.equal(checkpoint.review.review_kind, 'PASS');
  assert.match(checkpoint.reviewText, /自动检查：PASS/);
  assert.deepEqual(checkpoint.allowedDecisions, ['approve', 'reject']);
  const parallelCheckpoint = await engine.getCheckpointRecord(parallel);
  assert.equal(parallelCheckpoint.checkpoint.echoed, '并行回显');
  await engine.submitDecision(implementation, { action: 'reject' }, { checkpointId });
  await engine.waitForIdle();
  const invalidDecision = await engine.getTicket(implementation);
  assert.equal(invalidDecision.status, 'awaiting_human', invalidDecision.error);
  assert.match(invalidDecision.error, /Rejection requires feedback/);
  assert.equal((await engine.getTicket(dependent)).status, 'queued');
  await assert.rejects(readFile(path.join(harness.workspace.path, '5_release/release_001/meta.md')), { code: 'ENOENT' });
  const retryCheckpoint = await engine.getCheckpointRecord(implementation);
  assert.notEqual(retryCheckpoint.checkpointId, checkpointId);
  assert.deepEqual(retryCheckpoint.checkpoint, checkpoint);
  await assert.rejects(engine.submitDecision(implementation, { action: 'approve' }, { checkpointId }), /Checkpoint changed/);
  await engine.submitDecision(implementation, { action: 'approve', feedback: '验收通过' }, retryCheckpoint);
  await engine.submitDecision(parallel, { action: 'approve' }, parallelCheckpoint);
  await engine.waitForIdle();
  const completed = await engine.getTicket(implementation);
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(completed.error, undefined);
  assert.equal(completed.output.release, '5_release/release_001');
  assert.equal((await engine.getTicket(dependent)).status, 'completed');
  assert.equal((await engine.getGoal(dispatch.goalId)).status, 'completed');
  assert.equal((await engine.getDispatch(requestId)).tasks.implementation.status, 'completed');
  const release = path.join(completed.workspace.path, completed.output.release);
  const releaseMeta = await readFile(path.join(release, 'meta.md'), 'utf8');
  assert.ok(releaseMeta.includes(`review_id：${checkpoint.review.review_id}`));
  assert.ok(releaseMeta.includes(`review_sha：${checkpoint.review.review_sha}`));
  assert.match(releaseMeta, /candidate_round：round_002/);
  await assert.rejects(readFile(path.join(root, completed.output.release, 'meta.md')), { code: 'ENOENT' });
  await git(completed.workspace.path, 'add', '1_input', '3_runs', '4_review', '5_release');
  await git(completed.workspace.path, 'commit', '-m', 'Commit verified release');
  assert.equal(await workspaces.merge(implementation), (await git(root, 'rev-parse', 'HEAD')).stdout.trim());
  assert.equal(await readFile(path.join(root, completed.output.release, 'artifact', '结果.txt'), 'utf8'), '修订通过\n');
  assert.deepEqual(await readFile(path.join(root, '2_tools', 'harness.py')), await readFile(fixture));
});
