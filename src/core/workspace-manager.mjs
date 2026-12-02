import { randomUUID } from 'node:crypto';
import { replaceFile } from './atomic-file.mjs';
import { workspaceEnvironment } from './git-environment.mjs';
import { resolveStoreFile } from './store-path.mjs';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runtimeDir = '.agent-orchestrator';
const defaultBase = path.join(runtimeDir, 'workspaces');
const gitOperationMarkers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
const gitObjectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function git(root, ...args) {
  const options = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
  return exec('git', ['-C', root, ...options, ...args], {
    windowsHide: true,
    env: workspaceEnvironment({ LC_ALL: 'C' }),
  });
}

function location(root, workspaceBase) {
  const base = path.resolve(root, workspaceBase);
  const relative = path.relative(base, root);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new Error('Workspace base must be below or outside the source root');
  }
  return base;
}

function workspacePath(base, id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)) {
    throw new TypeError('Invalid ticket ID for a workspace');
  }
  return path.join(base, `ticket-${id}`);
}

async function fileInfo(file, options) {
  return lstat(file, options).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

const directoryIdentity = info => `${info.dev}:${info.ino}`;

async function occupiedPath(root, relative) {
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const entry = await fileInfo(current);
    if (!entry) return false;
    if (!entry.isDirectory()) return true;
  }
  return true;
}

async function mergePathChanges(workspace, revision) {
  const { stdout } = await git(workspace, 'diff', '--name-status', '--diff-filter=ADMT', '--no-renames', '-z', revision, '--');
  const fields = stdout.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({ status: fields[i], relative: fields[i + 1] });
  }
  return changes;
}

async function previewMergeTree(workspace, source) {
  const { stdout: drivers } = await git(workspace, 'config', '--null', '--name-only', '--get-regexp', '^merge\\..*\\.driver$')
    .catch(error => {
      if (error.code === 1) return { stdout: '' };
      throw error;
    });
  // The preview needs the paths only. Run repository merge drivers and filters only during the actual merge.
  const options = ['-c', 'merge.renormalize=false'];
  for (const driver of new Set(drivers.split('\0').filter(Boolean))) options.push('-c', `${driver}=exit 1`);
  const { stdout } = await git(workspace, ...options, 'merge-tree', '--write-tree', '--no-messages', '-z', 'HEAD', source)
    .catch(error => {
      if (error.code === 1 && error.stdout) return error;
      const detail = /unknown option.*write-tree/.test(error.stderr ?? '')
        ? ' This check requires Git 2.38 or newer.'
        : '';
      throw new Error(`Cannot check Git-generated merge paths.${detail}`, { cause: error });
    });
  const tree = stdout.split(/[\0\r\n]/, 1)[0];
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw new Error('Git merge preview did not report a tree');
  return tree;
}

/** Manage ticket branches in linked worktrees of a Git repository. */
export class GitWorktreeManager {
  #root;
  #base;
  #commonDirectory;
  #tail = Promise.resolve();

  constructor(root, { workspaceBase = defaultBase } = {}) {
    this.#root = path.resolve(root);
    this.#base = location(this.#root, workspaceBase);
  }

  get sourceRoot() { return this.#root; }

  /** Create or reopen a linked worktree for the ticket. */
  create(id) {
    return this.#run(async () => {
      const workspace = await this.#workspace(id, { createBase: true });
      if (!(await this.#isRegistered(workspace))) {
        if (await fileInfo(workspace.path)) throw new Error(`Workspace path is occupied: ${workspace.path}`);
        const ref = `refs/heads/${workspace.branch}`;
        const exists = await git(this.#root, 'show-ref', '--verify', '--quiet', ref).then(() => true, error => {
          if (error.code === 1) return false;
          throw error;
        });
        // A relative path keeps Git for Windows' checkout subprocess below its explicit GIT_DIR length limit.
        const source = await realpath(this.#root);
        const target = path.relative(source, workspace.path);
        const branchArgs = exists ? ['--', target, workspace.branch] : ['-b', workspace.branch, '--', target, 'HEAD'];
        await git(source, 'worktree', 'add', ...branchArgs);
      }
      const entry = await lstat(workspace.path, { bigint: true });
      return { ...workspace, directoryIdentity: directoryIdentity(entry) };
    });
  }

  /** Merge the ticket branch into the source checkout and return its resulting HEAD. */
  merge(id) {
    return this.#run(async () => {
      const workspace = await this.#workspace(id);
      if (!(await this.#isRegistered(workspace))) throw new Error(`No worktree for ticket ${id}`);
      if ((await git(workspace.path, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none')).stdout) {
        throw new Error('Commit ticket worktree changes before merging');
      }
      if ((await git(this.#root, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=none')).stdout ||
          await this.#pendingGitOperation(this.#root)) {
        throw new Error('Source checkout must be clean before merging');
      }
      const source = `refs/heads/${workspace.branch}`;
      await this.#checkIgnoredMergePaths(this.#root, source);
      try {
        await git(this.#root, 'merge', '--no-edit', '--no-overwrite-ignore', source);
      } catch (error) {
        if (await this.#mergeInProgress()) {
          try {
            await git(this.#root, 'merge', '--abort');
          } catch (abortError) {
            throw new AggregateError([error, abortError], 'Git merge failed and could not be aborted');
          }
        }
        throw error;
      }
      return (await git(this.#root, 'rev-parse', 'HEAD')).stdout.trim();
    });
  }

  /** Freeze a clean, committed producer HEAD for DAG integration. */
  captureCommit(id, { operationId }) {
    return this.#run(async () => {
      const workspace = await this.#workspace(id);
      if (!(await this.#isRegistered(workspace))) throw new Error(`No worktree for ticket ${id}`);
      const file = await this.#journal(workspace, 'commits', operationId);
      const existing = await this.#readJournal(file);
      const ref = `refs/agent-orchestrator/publications/${id}/${operationId}`;
      const pinned = await git(this.#root, 'rev-parse', '--verify', '--quiet', ref).then(({ stdout }) => stdout.trim(), error => {
        if (error.code !== 1) throw error;
      });
      if (existing && (existing.ticketId !== id || existing.operationId !== operationId ||
          (pinned !== undefined && existing.commit !== pinned))) {
        throw new Error('Commit publication identity mismatch');
      }
      let commit;
      if (existing || pinned !== undefined) {
        commit = existing ? existing.commit : pinned;
        await this.#verifyCommit(commit);
      } else {
        await this.#requireClean(workspace.path);
        commit = (await git(workspace.path, 'rev-parse', 'HEAD')).stdout.trim();
      }
      // Pin before recording the journal, so Git GC and an interrupted journal write cannot change this result.
      if (pinned === undefined) await git(this.#root, 'update-ref', '--no-deref', ref, commit, '');
      if (existing) return existing;
      const publication = { kind: 'git-commit', ticketId: id, operationId, commit };
      await this.#writeJournal(file, publication);
      return publication;
    });
  }

  /** Serial, replayable integration into the consumer worktree only. Never touch source HEAD. */
  integrate(id, { operationId, sources }) {
    return this.#run(async () => {
      const workspace = await this.#workspace(id);
      if (!(await this.#isRegistered(workspace))) throw new Error(`No worktree for ticket ${id}`);
      if (!sources.length || sources.some(source => !source || source.kind !== 'git-commit')) throw new Error('Dependency has no published Git commit');
      for (const source of sources) await this.#verifyCommit(source.commit);
      const file = await this.#journal(workspace, 'integrations', operationId);
      let journal = await this.#readJournal(file);
      if (journal && (journal.ticketId !== id || journal.operationId !== operationId || JSON.stringify(journal.sources) !== JSON.stringify(sources))) {
        throw new Error('Integration replay identity mismatch');
      }
      await this.#requireClean(workspace.path);
      const head = (await git(workspace.path, 'rev-parse', 'HEAD')).stdout.trim();
      if (journal && head !== journal.baseCommit && !(await this.#includesCommit(workspace.path, journal.baseCommit, head))) {
        throw Object.assign(new Error('Integration workspace HEAD no longer includes the pinned base commit'), { code: 'INTEGRATION_CHANGED' });
      }
      if (journal?.result) {
        if (head !== journal.result.commit) throw new Error('Integration workspace HEAD changed after preparation');
        return journal.result;
      }
      if (journal && head !== journal.baseCommit) await this.#checkIntegrationReplay(workspace.path, journal, head);
      if (!journal) {
        journal = { ticketId: id, operationId, sources, baseCommit: head };
        await this.#writeJournal(file, journal);
      }
      for (const source of sources) {
        if (await this.#includesCommit(workspace.path, source.commit)) continue;
        await this.#checkIgnoredMergePaths(workspace.path, source.commit);
        try {
          await git(workspace.path, '-c', 'user.name=Agent Orchestrator', '-c', 'user.email=orchestrator@localhost',
            '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '--no-overwrite-ignore', source.commit);
        } catch (error) {
          const merging = await git(workspace.path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD').then(() => true, () => false);
          if (merging) {
            const conflicts = (await git(workspace.path, 'diff', '--name-only', '--diff-filter=U')).stdout.trim();
            try { await git(workspace.path, 'merge', '--abort'); }
            catch (abortError) { throw new AggregateError([error, abortError], 'Integration failed and merge could not be aborted; worktree retained'); }
            throw Object.assign(new Error(`Integration conflict from ${source.ticketId}: ${conflicts || error.message.slice(0, 1500)}`), { code: 'INTEGRATION_CONFLICT' });
          }
          throw error;
        }
      }
      await this.#requireClean(workspace.path);
      journal.result = { operationId, baseCommit: journal.baseCommit, commit: (await git(workspace.path, 'rev-parse', 'HEAD')).stdout.trim(), sources };
      await this.#writeJournal(file, journal);
      return journal.result;
    });
  }

  /** Verify a recovered start still runs on the pinned integration or a descendant. */
  verifyIntegration(id, { commit, baseCommit }) {
    return this.#run(async () => {
      const workspace = await this.#workspace(id);
      if (!(await this.#isRegistered(workspace))) throw new Error(`No worktree for ticket ${id}`);
      if (!(await this.#includesCommit(workspace.path, commit))) {
        throw Object.assign(new Error('Consumer worktree HEAD no longer includes the pinned integration'), { code: 'INTEGRATION_CHANGED' });
      }
      if (baseCommit !== undefined && baseCommit !== commit && !(await this.#includesCommit(workspace.path, baseCommit, commit))) {
        throw Object.assign(new Error('Pinned integration no longer includes its base commit'), { code: 'INTEGRATION_CHANGED' });
      }
    });
  }

  async verifyWorkspace(workspace) {
    await this.#verifyWorkspaceLink(workspace);
    if (workspace.directoryIdentity !== undefined) {
      const entry = await lstat(workspace.path, { bigint: true });
      if (!entry.isDirectory() || directoryIdentity(entry) !== workspace.directoryIdentity) {
        throw new Error(`Worktree directory changed: ${workspace.path}`);
      }
    }
    const branch = await git(workspace.path, 'symbolic-ref', '--quiet', 'HEAD').then(({ stdout }) => stdout.trim(), error => {
      if (error.code !== 1) throw error;
    });
    if (branch !== `refs/heads/${workspace.branch}`) {
      throw new Error(`Worktree is no longer on the expected ticket branch ${workspace.branch}: ${workspace.path}`);
    }
  }

  async #verifyWorkspaceLink(workspace) {
    const marker = path.join(workspace.path, '.git');
    if (!(await fileInfo(marker))?.isFile()) throw new Error(`Linked worktree Git link is missing: ${marker}`);
    const physicalMarker = await realpath(marker);
    const pointer = (await readFile(marker, 'utf8')).replace(/\r?\n$/, '');
    const prefix = 'gitdir: ';
    if (!pointer.startsWith(prefix) || pointer.length === prefix.length) throw new Error(`Invalid worktree Git link: ${marker}`);
    const directory = path.resolve(path.dirname(physicalMarker), pointer.slice(prefix.length));
    const backlink = await readFile(path.join(directory, 'gitdir'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const linkedMarker = backlink && await realpath(path.resolve(directory, backlink.replace(/\r?\n$/, ''))).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!linkedMarker || path.relative(physicalMarker, linkedMarker) !== '') {
      throw new Error(`Worktree Git link does not point back to ${marker}`);
    }
    const common = await readFile(path.join(directory, 'commondir'), 'utf8');
    const worktreeRepository = await realpath(path.resolve(directory, common.replace(/\r?\n$/, '')));
    if (path.relative(await this.#sourceCommonDirectory(), worktreeRepository) !== '') {
      throw new Error(`Worktree belongs to a different Git repository: ${workspace.path}`);
    }
  }

  #sourceCommonDirectory() {
    return this.#commonDirectory ??= git(this.#root, 'rev-parse', '--git-common-dir')
      .then(({ stdout }) => realpath(path.resolve(this.#root, stdout.replace(/\r?\n$/, ''))))
      .catch(error => {
        this.#commonDirectory = undefined;
        throw error;
      });
  }

  #includesCommit(workspace, commit, descendant = 'HEAD') {
    if (typeof commit !== 'string' || !gitObjectId.test(commit)) throw new Error('Invalid Git commit SHA');
    return git(workspace, 'merge-base', '--is-ancestor', commit, descendant).then(() => true, error => {
      if (error.code === 1) return false;
      throw error;
    });
  }

  async #checkIntegrationReplay(workspace, { baseCommit, sources }, head) {
    const { stdout } = await git(workspace, 'rev-list', '--first-parent', '--reverse', '--parents',
      `--max-count=${sources.length + 1}`, `${baseCommit}..${head}`, '--');
    const commits = stdout.trim().split('\n').filter(Boolean).map(line => line.trim().split(' '));
    let previous = baseCommit;
    let index = 0;
    for (const { commit: source } of sources) {
      if (previous === head) return;
      if (await this.#includesCommit(workspace, source, previous)) continue;
      const parents = commits[index++];
      if (parents?.length !== 3 || parents[1] !== previous || parents[2] !== source) break;
      [previous] = parents;
    }
    if (previous !== head) {
      throw Object.assign(new Error('Integration workspace HEAD contains changes outside the prepared merge sequence'),
        { code: 'INTEGRATION_CHANGED' });
    }
  }

  async #checkIgnoredMergePaths(workspace, source) {
    // Git's non-fast-forward merge can overwrite ignored files despite --no-overwrite-ignore.
    const { stdout: ignored } = await git(workspace, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z');
    if (!ignored) return;
    const incoming = await mergePathChanges(workspace, `HEAD...${source}`);
    const pathKey = relative => process.platform === 'win32' ? relative.toLowerCase() : relative;
    const protectedPaths = new Map();
    for (const relative of ignored.split('\0').filter(Boolean)) {
      const directory = relative.endsWith('/');
      const key = pathKey(directory ? relative.slice(0, -1) : relative);
      protectedPaths.set(key, directory ? 'directory' : 'file');
      for (let parent = path.posix.dirname(key); parent !== '.'; parent = path.posix.dirname(parent)) {
        if (!protectedPaths.has(parent)) protectedPaths.set(parent, 'ancestor');
      }
    }
    const checkPath = async relative => {
      const key = pathKey(relative);
      let conflict = protectedPaths.has(key);
      for (let parent = path.posix.dirname(key); !conflict && parent !== '.'; parent = path.posix.dirname(parent)) {
        const kind = protectedPaths.get(parent);
        if (kind === 'file') conflict = true;
        if (kind === 'directory') {
          conflict = await occupiedPath(workspace, relative);
          break;
        }
      }
      if (conflict) throw Object.assign(new Error(`Git merge would overwrite an ignored local path: ${relative}`),
        { code: 'GIT_IGNORED_PATH_CONFLICT' });
    };
    for (const { status, relative } of incoming) {
      if (status !== 'D') await checkPath(relative);
    }

    // A directory rename needs additions on both sides and a deletion on the side that moved the directory.
    if (!incoming.some(change => change.status === 'A')) return;
    const local = await mergePathChanges(workspace, `${source}...HEAD`);
    if (!local.some(change => change.status === 'A')) return;
    if (!incoming.some(change => change.status === 'D') && !local.some(change => change.status === 'D')) return;
    const tree = await previewMergeTree(workspace, source);
    for (const { status, relative } of await mergePathChanges(workspace, `HEAD..${tree}`)) {
      if (status !== 'D') await checkPath(relative);
    }
  }

  async #verifyCommit(commit) {
    if (typeof commit !== 'string' || !gitObjectId.test(commit)) throw new Error('Invalid published commit SHA');
    await git(this.#root, 'cat-file', '-e', `${commit}^{commit}`);
  }

  async #requireClean(root) {
    const dirty = (await git(root, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none',
      '--', '.', ':(top,exclude).agent-orchestrator')).stdout;
    const pending = await this.#pendingGitOperation(root);
    if (pending) throw new Error(`Git operation in progress (${pending}); finish it before the handoff`);
    if (dirty) throw new Error('Git handoff requires a clean committed worktree');
  }

  async #pendingGitOperation(root) {
    const { stdout } = await git(root, 'rev-parse', '--absolute-git-dir');
    const directory = stdout.replace(/\r?\n$/, '');
    for (const marker of gitOperationMarkers) {
      if (await fileInfo(path.join(directory, marker))) return marker;
    }
  }

  async #journal(workspace, kind, operationId) {
    if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(operationId)) throw new Error('Invalid integration operation ID');
    let target = workspace.path;
    for (const part of [runtimeDir, kind, `${operationId}.json`]) {
      target = path.join(target, part);
      if ((await fileInfo(target))?.isSymbolicLink()) throw new Error('Git handoff journal path contains a symbolic link');
    }
    return target;
  }

  async #readJournal(file) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  async #writeJournal(file, value) {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(value), { flag: 'wx' });
      await replaceFile(temp, file);
    } finally { await rm(temp, { force: true }); }
  }

  /** Remove a clean worktree. The ticket branch remains available. */
  remove(id) {
    return this.#run(async () => {
      const workspace = await this.#workspace(id);
      if (!(await this.#isRegistered(workspace))) return false;
      await git(this.#root, 'worktree', 'remove', workspace.path);
      return true;
    });
  }

  async #workspace(id, { createBase = false } = {}) {
    const requested = workspacePath(this.#base, id);
    if (createBase) await mkdir(this.#base, { recursive: true });
    const base = await realpath(this.#base).catch(error => {
      if (error.code === 'ENOENT' && !createBase) return this.#base;
      throw error;
    });
    const physicalBase = location(await realpath(this.#root), base);
    return { kind: 'git', path: path.join(physicalBase, path.basename(requested)), branch: `agent-orchestrator/${id}` };
  }

  async #isRegistered(workspace) {
    const { stdout } = await git(this.#root, 'worktree', 'list', '--porcelain', '-z');
    const entry = stdout.split('\0\0').map(record => record.split('\0')).find(([first]) => {
      if (!first.startsWith('worktree ')) return false;
      return path.relative(workspace.path, first.slice('worktree '.length)) === '';
    });
    if (!entry) return false;
    if (!entry.includes(`branch refs/heads/${workspace.branch}`)) {
      throw new Error(`Workspace has an unexpected branch: ${workspace.path}`);
    }
    if (!(await fileInfo(workspace.path))?.isDirectory()) {
      throw new Error(`Registered worktree directory is missing: ${workspace.path}`);
    }
    await this.#verifyWorkspaceLink(workspace);
    return true;
  }

  async #mergeInProgress() {
    return git(this.#root, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD').then(() => true, error => {
      if (error.code === 1) return false;
      throw error;
    });
  }

  #run(operation) {
    const pending = this.#tail.then(operation);
    this.#tail = pending.catch(() => {});
    return pending;
  }
}

/** Provide isolated directory snapshots for a source root outside Git. */
export class DirWorkspaceManager {
  #root;
  #base;
  #snapshotExclusions;

  constructor(root, { workspaceBase = defaultBase, snapshotExclusions = [] } = {}) {
    this.#root = path.resolve(root);
    this.#base = location(this.#root, workspaceBase);
    this.#snapshotExclusions = snapshotExclusions;
  }

  get sourceRoot() { return this.#root; }

  /** Copy the source into a ticket directory or reopen an existing snapshot. */
  async create(id) {
    const requested = workspacePath(this.#base, id);
    await mkdir(this.#base, { recursive: true });
    const { source, base } = await this.#snapshotRoots();
    const destination = path.join(base, path.basename(requested));
    const workspace = { kind: 'directory', path: destination, canonicalPath: true };
    const existing = await fileInfo(destination, { bigint: true });
    if (existing?.isDirectory()) return { ...workspace, directoryIdentity: directoryIdentity(existing) };
    if (existing) throw new Error(`Workspace path is occupied: ${destination}`);
    const exclusions = this.#snapshotExclusions.map(({ file, nameIsReserved }) => {
      const physicalFile = resolveStoreFile(file);
      return { file: physicalFile, directory: path.dirname(physicalFile), nameIsReserved };
    });
    const stage = await mkdtemp(path.toNamespacedPath(path.join(base, '.stage-')));
    try {
      await this.#copy(source, stage, base, exclusions);
      // Keep even an empty snapshot nonempty so a concurrent rename cannot replace it.
      await mkdir(path.join(stage, runtimeDir), { mode: 0o700 });
      let identity = directoryIdentity(await lstat(stage, { bigint: true }));
      try {
        await rename(stage, destination);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        const winner = await fileInfo(destination, { bigint: true });
        if (!winner?.isDirectory()) throw error;
        identity = directoryIdentity(winner);
      }
      return { ...workspace, directoryIdentity: identity };
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async verifyWorkspace(workspace) {
    const directory = workspace.path;
    const entry = await fileInfo(directory, { bigint: true });
    // Older snapshots stored a configured base alias instead of a physical path.
    if (!entry?.isDirectory() || (workspace.canonicalPath && await realpath(directory) !== directory) ||
        (workspace.directoryIdentity !== undefined && directoryIdentity(entry) !== workspace.directoryIdentity)) {
      throw new Error(`Workspace directory changed or is missing: ${directory}`);
    }
  }

  /** Directory snapshots require a caller-managed merge. */
  async merge(id) {
    workspacePath(this.#base, id);
    throw new Error('Merging directory workspaces is unsupported');
  }

  /** Delete the ticket's isolated directory. */
  async remove(id) {
    const requested = workspacePath(this.#base, id);
    const roots = await this.#snapshotRoots().catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!roots) return false;
    const target = path.join(roots.base, path.basename(requested));
    const info = await fileInfo(target);
    if (!info) return false;
    if (!info.isDirectory()) throw new Error(`Workspace path is occupied: ${target}`);
    await rm(target, { recursive: true });
    return true;
  }

  async #snapshotRoots() {
    const [source, base] = await Promise.all([realpath(this.#root), realpath(this.#base)]);
    return { source, base: location(source, base) };
  }

  async #copy(source, destination, base, exclusions, atRoot = true) {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const from = path.join(source, entry.name);
      const to = path.join(destination, entry.name);
      const name = entry.name.toLowerCase();
      if (name === '.git' || (atRoot && name === runtimeDir) || path.relative(base, from) === '') continue;
      if (exclusions.some(({ file, directory, nameIsReserved }) => from === file ||
          (source === directory && entry.isFile() && nameIsReserved(entry.name)))) continue;
      if (entry.isDirectory()) {
        await mkdir(to);
        await this.#copy(from, to, base, exclusions, false);
      } else if (entry.isFile()) {
        await copyFile(from, to);
      }
    }
  }
}

/** Use a linked worktree for Git checkouts and a directory snapshot otherwise. */
export async function createWorkspaceManager(root, options) {
  root = await realpath(path.resolve(root));
  if (!(await stat(root)).isDirectory()) throw new Error(`Source root is not a directory: ${root}`);
  try {
    const { stdout } = await git(root, 'rev-parse', '--show-toplevel');
    return new GitWorktreeManager(await realpath(stdout.replace(/\r?\n$/, '')), options);
  } catch (error) {
    if (error.code === 128 && error.stderr?.includes('not a git repository (')) {
      if (await fileInfo(path.join(root, '.git'))) throw error;
      return new DirWorkspaceManager(root, options);
    }
    if (error.code === 'ENOENT') {
      for (let directory = root; ; directory = path.dirname(directory)) {
        if (await fileInfo(path.join(directory, '.git'))) throw error;
        if (path.dirname(directory) === directory) break;
      }
      return new DirWorkspaceManager(root, options);
    }
    throw error;
  }
}
