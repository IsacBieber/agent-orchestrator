import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AtomicFileStore } from '../../src/index.mjs';
import { acquireStoreLease } from '../../src/core/store-lease.mjs';

const exec = promisify(execFile);

async function setup(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'orchestrator-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  return { directory, file, store: new AtomicFileStore(file) };
}

test('commits tickets, goals, subscriptions and quiet notices in one snapshot', async t => {
  const { directory, file, store } = await setup(t);
  assert.deepEqual((await store.read()).tickets, {});
  assert.deepEqual(await readdir(directory), []);
  await store.update(state => {
    state.tickets.a = { id: 'a', status: 'queued' };
    state.goals.g = { ticketIds: { task: 'a' } };
    state.subscriptions.chat = { ticketId: 'a' };
    state.notices.push(
      { ticketId: 'a', message: 'default quiet' },
      { ticketId: 'a', message: 'explicit quiet', quiet: true },
      { ticketId: 'a', message: 'visible', quiet: false },
      { ticketId: 'b', message: 'another ticket', quiet: false },
    );
  });
  const reopened = new AtomicFileStore(file);
  const state = await reopened.read();
  assert.deepEqual(state, JSON.parse(await readFile(file, 'utf8')));
  assert.equal(state.goals.g.ticketIds.task, state.tickets.a.id);
  assert.equal(state.subscriptions.chat.ticketId, state.tickets.a.id);
  assert.deepEqual((await reopened.listNotices({ ticketId: 'a' })).map(n => n.message), ['visible']);
  assert.equal((await reopened.listNotices({ ticketId: 'a', includeQuiet: true })).length, 3);
  assert.deepEqual(await readdir(directory), ['state.json']);
});

test('a dangling store link shares ownership with its future target and survives the first write', async t => {
  const { directory } = await setup(t);
  const alias = path.join(directory, 'alias.json');
  const target = path.join(directory, 'new-directory', 'state.json');
  const indirect = path.join(directory, 'indirect.json');
  try {
    await symlink(path.relative(directory, target), alias, 'file');
    await symlink(path.basename(alias), indirect, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit file symlinks');
    throw error;
  }
  const embedded = new AtomicFileStore(indirect);
  assert.deepEqual((await readdir(directory)).sort(), ['alias.json', 'indirect.json']);
  const lease = await acquireStoreLease(indirect);
  try {
    await assert.rejects(async () => {
      const competing = await acquireStoreLease(target);
      await competing.release();
    }, { code: 'STORE_BUSY' });
    await embedded.update(state => { state.turn = 1; });
    assert.equal(JSON.parse(await readFile(target, 'utf8')).turn, 1);
    assert.equal(await readlink(indirect), path.basename(alias));
    assert.equal(await readlink(alias), path.relative(directory, target));
    assert.equal((await new AtomicFileStore(indirect).read()).turn, 1);
  } finally { await lease.release(); }
});

test('Windows keeps distinct stores and source directories that differ only in case', { skip: process.platform !== 'win32' }, async t => {
  const { directory, file } = await setup(t);
  try {
    await exec('fsutil.exe', ['file', 'setCaseSensitiveInfo', directory, 'enable'], { windowsHide: true });
  } catch (error) {
    if ([1, 'ENOENT'].includes(error.code)) return t.skip('Host cannot enable NTFS case sensitivity');
    throw error;
  }
  const upperSource = path.join(directory, 'Source');
  const lowerSource = path.join(directory, 'source');
  await Promise.all([mkdir(upperSource), mkdir(lowerSource)]);
  const [firstRoot, secondRoot] = await Promise.all([realpath(upperSource), realpath(lowerSource)]);
  const upperFile = path.join(directory, 'State.json');
  const upper = await acquireStoreLease(upperFile);
  t.after(() => upper.release());
  const lower = await acquireStoreLease(file);
  t.after(() => lower.release());
  const a = new AtomicFileStore(upper.file, { sourceRoot: firstRoot });
  const b = new AtomicFileStore(lower.file, { sourceRoot: secondRoot });
  const seen = [];
  t.after(b.subscribeToCommits(content => seen.push(JSON.parse(content).turn)));

  await a.update(state => { state.turn = 1; });
  await b.update(state => { state.turn = 2; });
  assert.equal(JSON.parse(await readFile(upperFile, 'utf8')).turn, 1);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).turn, 2);
  assert.deepEqual(seen, [2]);
  await assert.rejects(new AtomicFileStore(upper.file, { sourceRoot: secondRoot }).read(), { code: 'STORE_SOURCE_CHANGED' });
  await assert.rejects(acquireStoreLease(upperFile), { code: 'STORE_BUSY' });
  await assert.rejects(acquireStoreLease(file), { code: 'STORE_BUSY' });
});

test('overlapping writers preserve every update and readers only observe committed snapshots', async t => {
  const { directory, file, store } = await setup(t);
  const second = new AtomicFileStore(file);
  const writes = Array.from({ length: 20 }, (_, index) => (index % 2 ? store : second).update(state => {
    state.tickets[index] = { id: index };
    state.turn++;
    return state.turn;
  }));
  const reads = Promise.all(Array.from({ length: 20 }, () => store.read()));
  const [turns, snapshots] = await Promise.all([Promise.all(writes), reads]);
  for (const state of snapshots) assert.equal(Object.keys(state.tickets).length, state.turn);
  assert.deepEqual(turns, Array.from({ length: 20 }, (_, index) => index + 1));
  assert.equal(Object.keys((await store.read()).tickets).length, 20);
  assert.deepEqual(await readdir(directory), ['state.json']);
});

test('embedded store writers through directory aliases use the same transaction queue', async t => {
  const { directory } = await setup(t);
  const physical = path.join(directory, 'physical');
  const alias = path.join(directory, 'alias');
  await mkdir(physical);
  try { await symlink(physical, alias, 'junction'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit directory links'); throw error; }

  const store = new AtomicFileStore(path.join(physical, 'later', 'state.json'));
  const reader = new AtomicFileStore(path.join(alias, 'later', 'state.json'));
  assert.deepEqual(await readdir(physical), []);
  const seen = [];
  t.after(reader.subscribeToCommits(content => seen.push(JSON.parse(content).turn)));
  const [first, second] = await Promise.all([
    store.update(state => ++state.turn), reader.update(state => ++state.turn),
  ]);
  assert.deepEqual([first, second], [1, 2]);
  assert.deepEqual(seen, [1, 2]);
  assert.equal((await store.read()).turn, 2);
});

test('failed mutations keep the previous snapshot and allow later writes', async t => {
  const { file, store } = await setup(t);
  await store.update(state => { state.turn = 1; });
  const before = await readFile(file, 'utf8');
  await assert.rejects(store.update(state => {
    state.turn = 2;
    throw new Error('mutator failed');
  }), /mutator failed/);
  await assert.rejects(store.update(state => { state.tickets.circular = state; }), /circular/i);
  await assert.rejects(store.update(async state => {
    state.turn = 3;
    throw new Error('asynchronous mutator failed');
  }), /must be synchronous/);
  assert.equal(await readFile(file, 'utf8'), before);
  await store.update(state => { state.turn++; });
  assert.equal((await store.read()).turn, 2);

  const corrupt = Buffer.concat([
    Buffer.from('{"version":1,"turn":2,"tickets":{"a":{"prompt":"'), Buffer.from([0xff]), Buffer.from('"}}}'),
  ]);
  await writeFile(file, corrupt);
  await assert.rejects(store.read(), /UTF-8/);
  await assert.rejects(store.update(state => { state.turn++; }), /UTF-8/);
  assert.deepEqual(await readFile(file), corrupt);

  await writeFile(file, '{"version":999}');
  await assert.rejects(store.read(), /Unsupported store version/);
});

test('commit observers share the file key and only see successful changes', async t => {
  const { file, store } = await setup(t);
  const writer = new AtomicFileStore(file);
  const seen = [];
  const remove = store.subscribeToCommits(content => seen.push(JSON.parse(content).turn));
  const removeFailing = store.subscribeToCommits(() => { throw new Error('observer failed'); });
  t.after(remove);
  t.after(removeFailing);
  await writer.update(state => { state.turn = 1; });
  await writer.update(state => state.turn);
  await assert.rejects(writer.update(state => {
    state.turn = 2;
    throw new Error('mutation failed');
  }), /mutation failed/);
  remove();
  await writer.update(state => { state.turn = 3; });
  assert.deepEqual(seen, [1]);
  assert.equal((await store.read()).turn, 3);
});
