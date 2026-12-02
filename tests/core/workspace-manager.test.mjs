import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWorkspaceManager, DirWorkspaceManager, GitWorktreeManager } from '../../src/index.mjs';

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
}

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'orchestrator workspace '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function repository(t, { longWindowsPath = false } = {}) {
  let root = await temporaryRoot(t);
  if (longWindowsPath) {
    root = path.join(root, 'p'.repeat(Math.max(4, 156 - root.length)));
    await mkdir(root);
  }
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Orchestrator Test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  await writeFile(path.join(root, 'base.txt'), 'base\n');
  git(root, 'add', 'base.txt');
  git(root, 'commit', '-m', 'base');
  return root;
}

test('Windows worktree checkout and publication support a deeply nested source directory',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await repository(t, { longWindowsPath: true });
    const manager = new GitWorktreeManager(root);
    const ticketId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const operationId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const workspace = await manager.create(ticketId);
    assert.match(await readFile(path.join(workspace.path, 'base.txt'), 'utf8'), /^base\r?\n$/);
    const result = await manager.captureCommit(ticketId, { operationId });
    assert.equal(result.commit, git(root, 'rev-parse', 'HEAD'));
    assert.deepEqual(await manager.captureCommit(ticketId, { operationId }), result);
  });

test('a broken Git source link cannot silently switch to directory snapshots', async t => {
  const root = await temporaryRoot(t);
  const marker = path.join(root, '.git');
  await writeFile(marker, 'gitdir: missing-worktree-registration\n');
  await assert.rejects(createWorkspaceManager(root), /not a git repository/);
  await unlink(marker);
  assert.ok(await createWorkspaceManager(root) instanceof DirWorkspaceManager);
});

test('Git ticket verification requires the original repository as well as the branch', async t => {
  const source = await repository(t);
  const other = await repository(t);
  const manager = new GitWorktreeManager(source);
  const workspace = await manager.create('original-repository');
  await manager.verifyWorkspace(workspace);
  const moved = path.join(source, 'moved-ticket');
  git(source, 'worktree', 'move', workspace.path, moved);

  const otherManager = new GitWorktreeManager(other, { workspaceBase: path.dirname(workspace.path) });
  const replacement = await otherManager.create('original-repository');
  assert.equal(replacement.path, workspace.path);
  assert.equal(replacement.branch, workspace.branch);
  await otherManager.verifyWorkspace(replacement);
  await assert.rejects(new GitWorktreeManager(source).verifyWorkspace(workspace), /different Git repository/);
  await manager.verifyWorkspace({ ...workspace, path: moved });

  const fromLinkedCheckout = new GitWorktreeManager(moved);
  await fromLinkedCheckout.verifyWorkspace({ ...workspace, path: moved });
});

test('Git creates isolated branches, merges parallel commits, and removes clean worktrees', async t => {
  const root = await repository(t);
  const manager = await createWorkspaceManager(root);
  assert.ok(manager instanceof GitWorktreeManager);
  const [one, two] = await Promise.all([manager.create('one'), manager.create('two')]);
  assert.deepEqual(await manager.create('one'), one);
  assert.notEqual(one.path, two.path);
  assert.equal(git(one.path, 'branch', '--show-current'), one.branch);
  assert.equal(git(two.path, 'branch', '--show-current'), two.branch);
  await writeFile(path.join(one.path, 'one.txt'), 'one');
  await writeFile(path.join(two.path, 'two.txt'), 'two');
  await assert.rejects(readFile(path.join(root, 'one.txt')), { code: 'ENOENT' });
  await assert.rejects(manager.merge('one'), /Commit ticket worktree changes/);
  await assert.rejects(manager.remove('one'));
  for (const [workspace, name] of [[one, 'one'], [two, 'two']]) {
    git(workspace.path, 'add', `${name}.txt`);
    git(workspace.path, 'commit', '-m', name);
    assert.equal(await manager.merge(name), git(root, 'rev-parse', 'HEAD'));
  }
  assert.equal(await readFile(path.join(root, 'one.txt'), 'utf8'), 'one');
  assert.equal(await readFile(path.join(root, 'two.txt'), 'utf8'), 'two');
  assert.equal(git(root, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3);
  assert.equal(await manager.remove('one'), true);
  assert.equal(await manager.remove('one'), false);
  assert.ok(git(root, 'rev-parse', one.branch));
  assert.deepEqual(await manager.create('one'), one);
  assert.equal(await manager.remove('one'), true);
  assert.equal(await manager.remove('two'), true);
});

test('a conflicting Git merge restores the clean root and retains ticket changes', async t => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root);
  const work = await manager.create('conflict');
  for (const [directory, text] of [[work.path, 'ticket change\n'], [root, 'root change\n']]) {
    await writeFile(path.join(directory, 'base.txt'), text);
    git(directory, 'add', 'base.txt');
    git(directory, 'commit', '-m', text.trim());
  }
  const head = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(manager.merge('conflict'));
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(git(work.path, 'show', 'HEAD:base.txt'), 'ticket change');
  assert.equal(await manager.remove('conflict'), true);
});

test('a published commit survives branch rewrites and restores a missing publication journal', async t => {
  const root = await repository(t);
  const base = git(root, 'rev-parse', 'HEAD');
  const manager = new GitWorktreeManager(root);
  const producer = await manager.create('producer');
  await writeFile(path.join(producer.path, 'producer.txt'), 'published work');
  git(producer.path, 'add', 'producer.txt');
  git(producer.path, 'commit', '-m', 'producer work');
  const operationId = 'publish';
  const publication = await manager.captureCommit('producer', { operationId });
  const journalFile = path.join(producer.path, '.agent-orchestrator', 'commits', `${operationId}.json`);
  await unlink(journalFile);
  git(producer.path, 'reset', '--keep', base);
  git(root, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
  git(root, 'gc', '--prune=now');

  assert.equal(git(root, 'show', `${publication.commit}:producer.txt`), 'published work');
  assert.deepEqual(await manager.captureCommit('producer', { operationId }), publication);
  assert.deepEqual(JSON.parse(await readFile(journalFile, 'utf8')), publication);
  const consumer = await manager.create('consumer');
  const integration = await manager.integrate('consumer', { operationId: 'integrate', sources: [publication] });
  assert.equal(await readFile(path.join(consumer.path, 'producer.txt'), 'utf8'), 'published work');
  git(consumer.path, 'merge-base', '--is-ancestor', publication.commit, integration.commit);
});

test('integration uses a published literal Git object in the presence of a replacement ref', async t => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root);
  const producer = await manager.create('producer');
  const alternate = await manager.create('alternate');
  for (const [workspace, content] of [[producer, 'published'], [alternate, 'substituted']]) {
    await writeFile(path.join(workspace.path, 'report.txt'), content);
    git(workspace.path, 'add', 'report.txt');
    git(workspace.path, 'commit', '-m', content);
  }
  const publication = await manager.captureCommit('producer', { operationId: 'publish' });
  git(root, 'replace', publication.commit, git(alternate.path, 'rev-parse', 'HEAD'));
  assert.equal(git(root, 'show', `${publication.commit}:report.txt`), 'substituted');

  const consumer = await manager.create('consumer');
  const integration = await manager.integrate('consumer', { operationId: 'integrate', sources: [publication] });
  await manager.verifyIntegration('consumer', integration);
  assert.equal(await readFile(path.join(consumer.path, 'report.txt'), 'utf8'), 'published');
  assert.equal(git(root, 'show', `${integration.commit}:report.txt`), 'published');
});

test('an incomplete integration journal requires the original Git base on replay', async t => {
  const root = await repository(t);
  const previous = git(root, 'rev-parse', 'HEAD');
  const manager = new GitWorktreeManager(root);
  const producer = await manager.create('producer');
  await writeFile(path.join(producer.path, 'producer.txt'), 'published work');
  git(producer.path, 'add', 'producer.txt');
  git(producer.path, 'commit', '-m', 'producer work');
  const sources = [await manager.captureCommit('producer', { operationId: 'publish' })];
  await writeFile(path.join(root, 'baseline.txt'), 'new source baseline');
  git(root, 'add', 'baseline.txt');
  git(root, 'commit', '-m', 'update baseline');
  const baseCommit = git(root, 'rev-parse', 'HEAD');
  const consumer = await manager.create('consumer');
  const operationId = 'integrate';
  const journalDir = path.join(consumer.path, '.agent-orchestrator', 'integrations');
  await mkdir(journalDir, { recursive: true });
  const journalFile = path.join(journalDir, `${operationId}.json`);
  const prepared = JSON.stringify({ ticketId: 'consumer', operationId, sources, baseCommit });
  await writeFile(journalFile, prepared);

  git(consumer.path, 'reset', '--keep', previous);
  await assert.rejects(manager.integrate('consumer', { operationId, sources }), { code: 'INTEGRATION_CHANGED' });
  assert.equal(git(consumer.path, 'rev-parse', 'HEAD'), previous);
  assert.equal(await readFile(journalFile, 'utf8'), prepared);
  git(consumer.path, 'reset', '--keep', baseCommit);
  // A merge reached HEAD before the operation could record its result.
  git(consumer.path, 'merge', '--no-ff', '--no-edit', sources[0].commit);
  const merged = git(consumer.path, 'rev-parse', 'HEAD');
  await writeFile(path.join(consumer.path, 'manual.txt'), 'unrelated local commit');
  git(consumer.path, 'add', 'manual.txt');
  git(consumer.path, 'commit', '-m', 'unrelated local commit');
  const local = git(consumer.path, 'rev-parse', 'HEAD');
  await assert.rejects(manager.integrate('consumer', { operationId, sources }), { code: 'INTEGRATION_CHANGED' });
  assert.equal(git(consumer.path, 'rev-parse', 'HEAD'), local);
  assert.equal(await readFile(journalFile, 'utf8'), prepared);
  git(consumer.path, 'reset', '--keep', merged);
  const result = await manager.integrate('consumer', { operationId, sources });
  assert.equal(result.commit, merged);
  assert.equal(result.baseCommit, baseCommit);
  git(consumer.path, 'merge-base', '--is-ancestor', baseCommit, result.commit);
  git(consumer.path, 'merge-base', '--is-ancestor', sources[0].commit, result.commit);
  await manager.verifyIntegration('consumer', result);
  await assert.rejects(manager.verifyIntegration('consumer', { ...result, commit: sources[0].commit }),
    { code: 'INTEGRATION_CHANGED' });
});

test('source merges and DAG integration preserve colliding ignored local files', async t => {
  const root = await repository(t);
  const relative = 'local-output.txt';
  await writeFile(path.join(root, '.gitignore'), `${relative}\nignored/\n.agent-orchestrator/\n`);
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-m', 'ignore local output');
  const base = git(root, 'rev-parse', 'HEAD');
  const manager = new GitWorktreeManager(root);
  const producer = await manager.create('producer');
  const consumer = await manager.create('consumer');
  await writeFile(path.join(producer.path, relative), 'committed producer version');
  await mkdir(path.join(producer.path, 'ignored'));
  await writeFile(path.join(producer.path, 'ignored', 'new.txt'), 'new tracked sibling');
  git(producer.path, 'add', '-f', relative, 'ignored/new.txt');
  git(producer.path, 'commit', '-m', 'publish colliding path');
  const published = await manager.captureCommit('producer', { operationId: 'publish' });
  await writeFile(path.join(root, relative), 'source local file');
  await writeFile(path.join(consumer.path, relative), 'consumer local file');
  for (const directory of [root, consumer.path]) {
    await mkdir(path.join(directory, 'ignored'));
    await writeFile(path.join(directory, 'ignored', 'keep.txt'), 'existing ignored sibling');
  }

  const results = await Promise.allSettled([
    manager.merge('producer'),
    manager.integrate('consumer', { operationId: 'integrate', sources: [published] }),
  ]);
  assert.equal(await readFile(path.join(root, relative), 'utf8'), 'source local file');
  assert.equal(await readFile(path.join(consumer.path, relative), 'utf8'), 'consumer local file');
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
  assert.ok(results.every(result => result.reason?.code === 'GIT_IGNORED_PATH_CONFLICT'));
  assert.equal(git(root, 'rev-parse', 'HEAD'), base);
  assert.equal(git(consumer.path, 'rev-parse', 'HEAD'), base);

  for (const directory of [root, consumer.path]) await rm(path.join(directory, relative));
  await manager.merge('producer');
  await manager.integrate('consumer', { operationId: 'integrate', sources: [published] });
  for (const directory of [root, consumer.path]) {
    assert.equal(await readFile(path.join(directory, 'ignored', 'keep.txt'), 'utf8'), 'existing ignored sibling');
    assert.equal(await readFile(path.join(directory, 'ignored', 'new.txt'), 'utf8'), 'new tracked sibling');
  }
});

test('directory renames preserve ignored files at Git-generated merge paths', async t => {
  const root = await repository(t);
  git(root, 'config', 'merge.directoryRenames', 'true');
  git(root, 'config', 'merge.observe.driver', 'printf invoked >> driver.log');
  await writeFile(path.join(root, '.gitattributes'), 'base.txt merge=observe\n');
  await writeFile(path.join(root, '.gitignore'), '/new/added.txt\n/driver.log\n/.agent-orchestrator/\n');
  await mkdir(path.join(root, 'old'));
  await writeFile(path.join(root, 'old', 'anchor.txt'), 'anchor\n');
  git(root, 'add', '.gitattributes', '.gitignore', 'old');
  git(root, 'commit', '-m', 'base directory');
  const manager = new GitWorktreeManager(root);
  const producer = await manager.create('adds-file');
  const consumer = await manager.create('renames-directory');
  await writeFile(path.join(producer.path, 'old', 'added.txt'), 'producer\n');
  await writeFile(path.join(producer.path, 'base.txt'), 'producer change\n');
  git(producer.path, 'add', 'old', 'base.txt');
  git(producer.path, 'commit', '-m', 'add file inside old directory');
  const published = await manager.captureCommit('adds-file', { operationId: 'publish' });
  const receivers = [root, consumer.path];
  for (const directory of receivers) {
    git(directory, 'mv', 'old', 'new');
    await writeFile(path.join(directory, 'base.txt'), 'receiver change\n');
    git(directory, 'add', 'base.txt');
    git(directory, 'commit', '-m', 'rename directory');
    await writeFile(path.join(directory, 'new', 'added.txt'), 'ignored local bytes');
  }
  const heads = receivers.map(directory => git(directory, 'rev-parse', 'HEAD'));
  await assert.rejects(manager.merge('adds-file'), { code: 'GIT_IGNORED_PATH_CONFLICT' });
  await assert.rejects(manager.integrate('renames-directory', { operationId: 'integrate', sources: [published] }),
    { code: 'GIT_IGNORED_PATH_CONFLICT' });
  for (const [index, directory] of receivers.entries()) {
    assert.equal(git(directory, 'rev-parse', 'HEAD'), heads[index]);
    assert.equal(await readFile(path.join(directory, 'new', 'added.txt'), 'utf8'), 'ignored local bytes');
    await assert.rejects(readFile(path.join(directory, 'driver.log')), { code: 'ENOENT' });
    await unlink(path.join(directory, 'new', 'added.txt'));
  }
  await manager.merge('adds-file');
  await manager.integrate('renames-directory', { operationId: 'integrate', sources: [published] });
  for (const directory of receivers) {
    assert.equal((await readFile(path.join(directory, 'new', 'added.txt'), 'utf8')).trim(), 'producer');
    assert.equal(await readFile(path.join(directory, 'driver.log'), 'utf8'), 'invoked');
  }
});

test('a clean-looking worktree with an unfinished cherry-pick cannot publish a commit', async t => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root);
  const workspace = await manager.create('pick');
  git(root, 'commit', '--allow-empty', '-m', 'empty candidate');
  const candidate = git(root, 'rev-parse', 'HEAD');
  assert.throws(() => git(workspace.path, 'cherry-pick', candidate));
  assert.equal(git(workspace.path, 'status', '--porcelain'), '');
  assert.equal(git(workspace.path, 'rev-parse', 'CHERRY_PICK_HEAD'), candidate);
  await assert.rejects(manager.captureCommit('pick', { operationId: 'capture' }), /Git operation in progress/);
  git(workspace.path, 'cherry-pick', '--abort');
  const result = await manager.captureCommit('pick', { operationId: 'capture' });
  assert.equal(result.commit, git(workspace.path, 'rev-parse', 'HEAD'));
});

test('Git handoff checks submodule changes hidden by repository status settings', async t => {
  const module = await repository(t);
  const root = await repository(t);
  const relative = 'vendor/tool';
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', module, relative);
  git(root, 'config', '-f', '.gitmodules', `submodule.${relative}.ignore`, 'all');
  git(root, 'add', '.gitmodules');
  git(root, 'commit', '-m', 'Add local submodule');
  const manager = new GitWorktreeManager(root);
  const work = await manager.create('module-change');
  // Give the ticket an independent submodule checkout for the two cleanliness checks.
  git(work.path, 'clone', '--quiet', '--', module, relative);

  const ticketFile = path.join(work.path, relative, 'base.txt');
  await writeFile(ticketFile, 'Uncommitted ticket work\n');
  assert.equal(git(work.path, 'status', '--porcelain'), '');
  await assert.rejects(manager.captureCommit('module-change', { operationId: 'dirty-submodule' }), /requires a clean committed worktree/);
  await assert.rejects(manager.merge('module-change'), /Commit ticket worktree changes/);
  git(path.dirname(ticketFile), 'restore', '--', 'base.txt');

  git(root, 'config', 'status.showUntrackedFiles', 'no');
  const draft = path.join(work.path, 'draft.txt');
  await writeFile(draft, 'Untracked ticket work\n');
  assert.equal(git(work.path, 'status', '--porcelain'), '');
  await assert.rejects(manager.merge('module-change'), /Commit ticket worktree changes/);
  await unlink(draft);
  assert.equal(git(work.path, 'status', '--porcelain', '--ignore-submodules=none'), '',
    git(path.dirname(ticketFile), 'status', '--porcelain', '--untracked-files=all'));

  await writeFile(path.join(root, relative, 'base.txt'), 'Uncommitted source work\n');
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=no'), '');
  await assert.rejects(manager.merge('module-change'), /Source checkout must be clean/);
  const clean = await manager.captureCommit('module-change', { operationId: 'clean-submodule' });
  assert.equal(clean.commit, git(work.path, 'rev-parse', 'HEAD'));
});

test('a registered worktree without its Git link cannot fall back to the source checkout', async t => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root);
  const workspace = await manager.create('broken');
  await rm(path.join(workspace.path, '.git'));
  assert.equal(path.relative(root, git(workspace.path, 'rev-parse', '--show-toplevel')), '');
  await assert.rejects(manager.create('broken'), /worktree Git link is missing/);
  await assert.rejects(manager.captureCommit('broken', { operationId: 'publish' }), /worktree Git link is missing/);
  const other = await manager.create('other');
  await writeFile(path.join(workspace.path, '.git'), await readFile(path.join(other.path, '.git')));
  await assert.rejects(manager.create('broken'), /does not point back/);
});

test('Git worktrees under a directory alias are reopened and verified at their physical path', async t => {
  const root = await repository(t);
  await writeFile(path.join(root, '.git', 'info', 'exclude'), '/.agent-orchestrator/\n');
  const physical = await temporaryRoot(t);
  const alias = path.join(root, 'workspace-alias');
  try { await symlink(physical, alias, 'junction'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit symlinks'); throw error; }
  const manager = new GitWorktreeManager(root, { workspaceBase: path.join(alias, 'worktrees') });
  const workspace = await manager.create('alias');
  assert.equal(path.relative(path.join(physical, 'worktrees', 'ticket-alias'), workspace.path), '');
  assert.deepEqual(await manager.create('alias'), workspace);
  await manager.verifyWorkspace({ ...workspace, path: path.join(alias, 'worktrees', 'ticket-alias') });
  const publication = await manager.captureCommit('alias', { operationId: 'publish' });
  assert.equal(publication.commit, git(workspace.path, 'rev-parse', 'HEAD'));
  assert.equal(await manager.remove('alias'), true);
});

test('Git ticket verification requires the original branch in its linked worktree', async t => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root);
  const workspace = await manager.create('owned');
  await manager.verifyWorkspace(workspace);

  git(workspace.path, 'switch', '-c', 'different-work');
  await assert.rejects(manager.verifyWorkspace(workspace), /expected ticket branch/);
  git(workspace.path, 'switch', '--detach');
  await assert.rejects(manager.verifyWorkspace(workspace), /expected ticket branch/);
  git(workspace.path, 'switch', workspace.branch);
  await manager.verifyWorkspace(workspace);

  const moved = path.join(root, 'saved-ticket');
  git(root, 'worktree', 'move', workspace.path, moved);
  git(moved, 'switch', '-c', 'retired-workspace');
  const replacement = await manager.create('owned');
  await manager.verifyWorkspace(replacement);
  await assert.rejects(manager.verifyWorkspace(workspace), /Worktree directory changed/);
});

test('Git workspace selection ignores another repository inherited from a hook environment', async t => {
  const root = await repository(t);
  const other = await repository(t);
  await writeFile(path.join(other, 'base.txt'), 'wrong repository\n');
  git(other, 'add', 'base.txt');
  git(other, 'commit', '-m', 'different base');
  const previous = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = path.join(other, '.git');
  process.env.GIT_WORK_TREE = other;
  try {
    const manager = await createWorkspaceManager(root);
    const workspace = await manager.create('isolated');
    assert.equal((await readFile(path.join(workspace.path, 'base.txt'), 'utf8')).trim(), 'base');
    assert.ok(path.relative(root, workspace.path).startsWith('.agent-orchestrator'));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('directory fallback copies nested files, isolates changes, and keeps the source intact', async t => {
  const root = await temporaryRoot(t);
  const nested = path.join(root, 'nested');
  const runtime = '.Agent-Orchestrator';
  await mkdir(nested);
  await mkdir(path.join(root, runtime));
  await writeFile(path.join(root, runtime, 'state.json'), '{"internal":true}');
  await writeFile(path.join(nested, 'base.txt'), 'original');
  const manager = await createWorkspaceManager(root, { workspaceBase: 'nested/snapshots' });
  assert.ok(manager instanceof DirWorkspaceManager);
  const copies = await Promise.all([manager.create('one'), manager.create('one'), manager.create('two')]);
  const [one, again, two] = copies;
  assert.deepEqual(one, again);
  const oneFile = path.join(one.path, 'nested', 'base.txt');
  await writeFile(oneFile, 'changed');
  assert.equal(await readFile(path.join(two.path, 'nested', 'base.txt'), 'utf8'), 'original');
  assert.equal(await readFile(path.join(nested, 'base.txt'), 'utf8'), 'original');
  await assert.rejects(readFile(path.join(one.path, 'nested', 'snapshots')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(one.path, runtime, 'state.json')), { code: 'ENOENT' });
  await assert.rejects(manager.merge('one'), /unsupported/);
  await assert.rejects(manager.remove('../nested'), /Invalid ticket ID/);
  assert.equal(await manager.remove('one'), true);
  assert.equal(await manager.remove('one'), false);
  assert.equal(await readFile(path.join(nested, 'base.txt'), 'utf8'), 'original');
});

test('directory workspace aliases cannot reuse or remove a source directory as a ticket', async t => {
  const root = await temporaryRoot(t);
  const source = path.join(root, 'source');
  const alias = path.join(root, 'alias');
  const protectedFile = path.join(source, 'ticket-existing', 'keep.txt');
  await mkdir(path.dirname(protectedFile), { recursive: true });
  await writeFile(protectedFile, 'source data');
  try { await symlink(source, alias, 'junction'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit directory links'); throw error; }
  const unsafe = new DirWorkspaceManager(source, { workspaceBase: alias });
  await assert.rejects(unsafe.create('existing'), /Workspace base must be below or outside/);
  await assert.rejects(unsafe.remove('existing'), /Workspace base must be below or outside/);
  assert.equal(await readFile(protectedFile, 'utf8'), 'source data');

  const snapshots = path.join(source, 'snapshots');
  const nestedAlias = path.join(root, 'nested-alias');
  await mkdir(snapshots);
  await symlink(snapshots, nestedAlias, 'junction');
  const manager = new DirWorkspaceManager(source, { workspaceBase: nestedAlias });
  const created = await manager.create('safe');
  assert.equal(await readFile(path.join(created.path, 'ticket-existing', 'keep.txt'), 'utf8'), 'source data');
  await assert.rejects(readFile(path.join(created.path, 'snapshots')), { code: 'ENOENT' });
  assert.equal(await manager.remove('safe'), true);

  const pinned = await manager.create('pinned');
  await manager.verifyWorkspace(pinned);
  await manager.verifyWorkspace({ kind: 'directory', path: path.join(nestedAlias, path.basename(pinned.path)) });
  const replacement = path.join(root, 'replacement');
  await mkdir(replacement);
  await unlink(nestedAlias);
  await symlink(replacement, nestedAlias, 'junction');
  await manager.verifyWorkspace(pinned);
  assert.equal(await readFile(path.join(pinned.path, 'ticket-existing', 'keep.txt'), 'utf8'), 'source data');

  await rename(snapshots, path.join(root, 'saved-snapshots'));
  await mkdir(path.join(replacement, path.basename(pinned.path)));
  await symlink(replacement, snapshots, 'junction');
  await assert.rejects(manager.verifyWorkspace(pinned), /Workspace directory changed/);
});

test('reopening a directory ticket detects a replacement at the same physical path', async t => {
  const root = await temporaryRoot(t);
  const manager = new DirWorkspaceManager(root);
  const reopened = new DirWorkspaceManager(root);
  const [workspace, same] = await Promise.all([manager.create('pinned-directory'), reopened.create('pinned-directory')]);
  assert.deepEqual(same, workspace);
  await writeFile(path.join(workspace.path, 'keep.txt'), 'original workspace');
  const moved = `${workspace.path}-saved`;
  await rename(workspace.path, moved);
  await mkdir(workspace.path);
  await writeFile(path.join(workspace.path, 'keep.txt'), 'different workspace');
  await assert.rejects(reopened.verifyWorkspace(workspace), /Workspace directory changed/);
  assert.equal(await readFile(path.join(workspace.path, 'keep.txt'), 'utf8'), 'different workspace');
  await rename(workspace.path, `${workspace.path}-other`);
  await rename(moved, workspace.path);
  await reopened.verifyWorkspace(workspace);
  assert.equal(await readFile(path.join(workspace.path, 'keep.txt'), 'utf8'), 'original workspace');
});

test('directory snapshots copy nested worktree files without retaining their original Git link', async t => {
  const repo = await repository(t);
  const source = await temporaryRoot(t);
  const linked = await new GitWorktreeManager(repo, { workspaceBase: path.join(source, 'nested') }).create('linked');
  const snapshot = await new DirWorkspaceManager(source).create('directory');
  const copied = path.join(snapshot.path, path.relative(source, linked.path));
  assert.deepEqual(await readFile(path.join(copied, 'base.txt')), await readFile(path.join(linked.path, 'base.txt')));
  await assert.rejects(readFile(path.join(copied, '.git')), { code: 'ENOENT' });
  assert.throws(() => git(copied, 'rev-parse', '--absolute-git-dir'));
});
