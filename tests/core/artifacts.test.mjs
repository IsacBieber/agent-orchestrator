import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { artifactPath, materializeImports, publishArtifacts, validateExports } from '../../src/core/artifacts.mjs';
import { DirWorkspaceManager } from '../../src/core/workspace-manager.mjs';

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orch-artifacts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const producer = path.join(root, 'producer');
  const consumer = path.join(root, 'consumer');
  await mkdir(path.join(producer, 'out', 'empty'), { recursive: true });
  await mkdir(consumer);
  await writeFile(path.join(producer, 'out', 'report.txt'), 'original 结果');
  const spec = { ticketId: 'producer', operationId: 'operation-1', exports: [{ name: 'report', path: 'out' }] };
  return { root, producer, consumer, spec };
}

const source = publication => [{ from: 'producer', artifact: 'report', to: 'inputs/report', publication }];

test('portable artifact paths reject traversal, invalid Unicode, runtime state and Windows aliases', () => {
  for (const value of ['', '.', '../outside', '/absolute', 'a//b', 'a/./b', 'a/../b', 'C:/abs', 'a\\b',
    '.git/config', 'a/.agent-orchestrator/cache', 'NUL.txt', 'output/CoM¹.test', 'LPT²', 'LPT³/output',
    'a/b.', 'a/b ', 'a:b', 'a\0b', 'output/\ud800.txt']) {
    assert.throws(() => artifactPath(value), /Unsafe/);
  }
  assert.equal(artifactPath('输出/nested/report.txt'), '输出/nested/report.txt');
  assert.equal(artifactPath('output/COM10.txt'), 'output/COM10.txt');
  assert.throws(() => validateExports([{ name: 'a', path: 'one' }, { name: 'a', path: 'two' }]), /Duplicate/);
});

test('publication snapshots are stable on replay and consumer copies do not mutate the producer', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, spec);
  await writeFile(path.join(producer, 'out', 'report.txt'), 'changed later');
  assert.deepEqual(await publishArtifacts(producer, spec), publication);
  const inputs = await materializeImports(consumer, source(publication));
  assert.equal(inputs[0].publication.sha256, publication.sha256);
  assert.equal(await readFile(path.join(consumer, 'inputs/report/report.txt'), 'utf8'), 'original 结果');
  await materializeImports(consumer, source(publication));
  await writeFile(path.join(consumer, 'inputs/report/report.txt'), 'consumer change');
  assert.equal(await readFile(path.join(producer, 'out/report.txt'), 'utf8'), 'changed later');
  await assert.rejects(materializeImports(consumer, source(publication)), /overwrite/);
});

test('Windows artifact publication retries a brief sharing conflict', { skip: process.platform !== 'win32' }, async t => {
  const { producer, spec } = await setup(t);
  const rename = fs.rename;
  let attempts = 0;
  t.mock.method(fs, 'rename', (source, target) => {
    if (path.basename(target) === spec.operationId && ++attempts === 1) {
      throw Object.assign(new Error('temporary sharing conflict'), { code: 'EPERM' });
    }
    return rename(source, target);
  });
  syncBuiltinESMExports();
  try {
    const publication = await publishArtifacts(producer, spec);
    assert.equal(attempts, 2);
    assert.equal(await readFile(path.join(publication.path, 'files/report/report.txt'), 'utf8'), 'original 结果');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('overlapping exports in one publication use the same captured files and listings', async t => {
  const { producer, spec } = await setup(t);
  const file = path.join(producer, 'out', 'report.txt');
  const original = await readFile(file);
  const changed = Buffer.alloc(original.length, 65);
  const originalOpen = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (target, ...args) => {
    const handle = await originalOpen(target, ...args);
    if (target === file && ++reads === 1) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await writeFile(file, changed);
        await writeFile(path.join(producer, 'out', 'later.txt'), 'added after listing');
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const publication = await publishArtifacts(producer, {
      ...spec, exports: [...spec.exports, { name: 'same', path: 'out/report.txt' }, { name: 'directory', path: 'out' }],
    });
    assert.deepEqual(await readFile(file), changed);
    assert.deepEqual(await readFile(path.join(publication.path, 'files/report/report.txt')), original);
    assert.deepEqual(await readFile(path.join(publication.path, 'files/same')), original);
    assert.deepEqual((await readdir(path.join(publication.path, 'files/directory'))).sort(), ['empty', 'report.txt']);
    assert.equal(reads, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('import copies verified bytes without rereading a published file for each destination', async t => {
  const { producer, consumer, spec } = await setup(t);
  const extra = { name: 'other', path: 'other.txt' };
  await writeFile(path.join(producer, extra.path), 'also published');
  const publication = await publishArtifacts(producer, { ...spec, exports: [...spec.exports, extra] });
  const report = path.join(publication.path, 'files/report/report.txt');
  const other = path.join(publication.path, 'files/other');
  const reads = new Map();
  const originalOpen = fs.open;
  t.mock.method(fs, 'open', (target, ...args) => {
    if (target === report || target === other) reads.set(target, (reads.get(target) ?? 0) + 1);
    return originalOpen(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    const [first] = source(publication);
    await materializeImports(consumer, [first, { ...first, to: 'also/report' }]);
    assert.deepEqual([reads.get(report), reads.get(other)], [1, 1]);
    assert.equal(await readFile(path.join(consumer, first.to, 'report.txt'), 'utf8'), 'original 结果');
    assert.equal(await readFile(path.join(consumer, 'also/report/report.txt'), 'utf8'), 'original 结果');

    await writeFile(other, 'wrong');
    await assert.rejects(materializeImports(consumer, [{ ...first, to: 'third/report' }]), /hash mismatch/);
    await assert.rejects(readFile(path.join(consumer, 'third/report/report.txt')), { code: 'ENOENT' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('directory workspaces and publications support deep Windows paths', async t => {
  const { root, producer, consumer, spec } = await setup(t);
  const workspaceBase = path.join(root, 'a'.repeat(110), 'b'.repeat(110));
  const { path: workspace } = await new DirWorkspaceManager(producer, { workspaceBase }).create(spec.ticketId);
  const publication = await publishArtifacts(workspace, spec);
  await materializeImports(consumer, source(publication));
  assert.equal(await readFile(path.join(consumer, 'inputs/report/report.txt'), 'utf8'), 'original 结果');
});

test('hash mismatch blocks delivery before any consumer files are written', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, spec);
  await writeFile(path.join(publication.path, 'files/report/report.txt'), 'tampered');
  await assert.rejects(materializeImports(consumer, source(publication)), /hash mismatch/);
  await assert.rejects(readFile(path.join(consumer, 'inputs/report/report.txt')), { code: 'ENOENT' });
  await assert.rejects(publishArtifacts(producer, spec), /manifest does not match the published files/);
});

test('destination conflicts and overlapping file-directory imports never clobber existing content', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, spec);
  await mkdir(path.join(consumer, 'inputs/report'), { recursive: true });
  await writeFile(path.join(consumer, 'inputs/report/report.txt'), 'keep me');
  await assert.rejects(materializeImports(consumer, source(publication)), /overwrite/);
  assert.equal(await readFile(path.join(consumer, 'inputs/report/report.txt'), 'utf8'), 'keep me');
  const filePub = await publishArtifacts(producer, { ...spec, operationId: 'file-export', exports: [{ name: 'single', path: 'out/report.txt' }] });
  await assert.rejects(materializeImports(consumer, [
    { from: 'producer', artifact: 'single', to: 'new-file', publication: filePub },
    { from: 'producer', artifact: 'single', to: 'new-file/child', publication: filePub },
  ]), /parent is a file/);
  await assert.rejects(readFile(path.join(consumer, 'new-file')), { code: 'ENOENT' });
});

test('imports reject case and canonically equivalent Unicode conflicts before writing', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, { ...spec, exports: [{ name: 'single', path: 'out/report.txt' }] });
  for (const [first, second] of [['Results', 'results'], ['Café', 'Cafe\u0301']]) {
    await assert.rejects(materializeImports(consumer, [
      { from: 'producer', artifact: 'single', to: `inputs/${first}/first.txt`, publication },
      { from: 'producer', artifact: 'single', to: `inputs/${second}/second.txt`, publication },
    ]), /Conflicting import directories/);
    await assert.rejects(readdir(path.join(consumer, 'inputs')), { code: 'ENOENT' });
  }
});

test('imports reject casing aliases of existing consumer directories and files', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, { ...spec, exports: [{ name: 'single', path: 'out/report.txt' }] });
  const directory = path.join(consumer, 'Inputs', 'Reports');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'Existing.txt'), 'original 结果');
  const makeImport = to => ({ from: 'producer', artifact: 'single', to, publication });
  const independent = makeImport('create-only-after-preflight.txt');
  for (const target of ['Inputs/reports/new.txt', 'Inputs/Reports/existing.txt']) {
    await assert.rejects(materializeImports(consumer, [independent, makeImport(target)]), /case.*existing/i);
    assert.deepEqual(await readdir(path.join(consumer, 'Inputs')), ['Reports']);
    assert.deepEqual(await readdir(directory), ['Existing.txt']);
    await assert.rejects(readFile(path.join(consumer, independent.to)), { code: 'ENOENT' });
  }
  await materializeImports(consumer, [independent, makeImport('Inputs/Reports/Existing.txt')]);
  assert.equal(await readFile(path.join(directory, 'Existing.txt'), 'utf8'), 'original 结果');
});

test('a file created during input staging is checked and never overwritten', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, spec);
  const target = path.join(consumer, 'inputs/report/report.txt');
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    await write(file, ...args);
    if (path.basename(file).startsWith('.input-')) await write(target, 'concurrent local edit', { flag: 'wx' });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(materializeImports(consumer, source(publication)), /overwrite/);
    assert.equal(await readFile(target, 'utf8'), 'concurrent local edit');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('manifest tampering and mismatched replay identity are rejected', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, spec);
  await assert.rejects(publishArtifacts(producer, { ...spec, ticketId: 'other' }), /identity mismatch/);
  const manifestPath = path.join(publication.path, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.artifacts[0].files = manifest.artifacts[0].files.filter(entry => entry.path !== 'report.txt');
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(materializeImports(consumer, source(publication)), /manifest hash mismatch/);
  await assert.rejects(publishArtifacts(producer, spec), /manifest does not match the published files/);
});

test('both publication replay and import reject oversized manifests before reading them', async t => {
  const { producer, consumer, spec } = await setup(t);
  const publication = await publishArtifacts(producer, spec);
  const manifest = path.join(publication.path, 'manifest.json');
  const file = await open(manifest, 'r+');
  try { await file.truncate(2 * 1024 * 1024 + 1); }
  finally { await file.close(); }

  const read = fs.readFile;
  t.mock.method(fs, 'readFile', (target, ...args) => {
    if (target === manifest) assert.fail('Oversized manifest should be rejected before loading it');
    return read(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(publishArtifacts(producer, spec), /Manifest size limit exceeded/);
    await assert.rejects(materializeImports(consumer, source(publication)), /Manifest size limit exceeded/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('symlink exports and destination junctions cannot escape the workspace', async t => {
  const { root, producer, consumer, spec } = await setup(t);
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  try { await symlink(outside, path.join(producer, 'link'), 'junction'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit symlinks'); throw error; }
  await assert.rejects(publishArtifacts(producer, { ...spec, exports: [{ name: 'escape', path: 'link' }] }), /Symbolic links/);
  const publication = await publishArtifacts(producer, spec);
  await symlink(outside, path.join(consumer, 'inputs'), 'junction');
  await assert.rejects(materializeImports(consumer, source(publication)), /Symbolic links/);
});

test('oversized exports fail before loading the entire file', async t => {
  const { producer, spec } = await setup(t);
  const file = await open(path.join(producer, 'large.bin'), 'w');
  try { await file.truncate(64 * 1024 * 1024 + 1); }
  finally { await file.close(); }
  await assert.rejects(publishArtifacts(producer, { ...spec, exports: [{ name: 'large', path: 'large.bin' }] }), /byte limit/);
});

test('a growing export is rejected without an unbounded read', async t => {
  const { producer, spec } = await setup(t);
  const target = path.join(producer, 'out', 'report.txt');
  const lstat = fs.lstat;
  const readFile = fs.readFile;
  let measurements = 0;
  let wholeFileReads = 0;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    const found = await lstat(file, ...args);
    if (file === target && ++measurements === 2) await fs.appendFile(target, ' additional bytes');
    return found;
  });
  t.mock.method(fs, 'readFile', (file, ...args) => {
    if (file === target) wholeFileReads++;
    return readFile(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(publishArtifacts(producer, { ...spec, exports: [{ name: 'report', path: 'out/report.txt' }] }), /changed during publication/);
    assert.equal(wholeFileReads, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
