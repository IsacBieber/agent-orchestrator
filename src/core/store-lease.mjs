import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readlink, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

function realpathIfPresent(file) {
  return realpath(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function windowsStorePath(file, exists) {
  const folded = file.toLowerCase();
  if (folded === file) return file;
  if (exists) return (await realpathIfPresent(folded)) === file ? folded : file;

  const directory = path.dirname(file);
  if ((await realpathIfPresent(path.dirname(folded))) !== directory) return file;
  const name = path.basename(file);
  const foldedName = path.basename(folded);
  if (name === foldedName) return folded;

  // For a new store, verify that both spellings match on this directory's filesystem.
  const probe = await mkdtemp(path.join(directory, '.orch-case-'));
  const sample = path.join(probe, name);
  try {
    await writeFile(sample, '', { flag: 'wx', mode: 0o600 });
    return (await realpathIfPresent(path.join(probe, foldedName))) ? folded : file;
  } finally {
    await rm(sample, { force: true });
    await rmdir(probe);
  }
}

/** Resolve the same store identity for ownership and service discovery. */
export async function canonicalStorePath(file) {
  let resolved = path.resolve(file);
  const followed = new Set();
  while (true) {
    const parent = path.dirname(resolved);
    await mkdir(parent, { recursive: true });
    const existing = await realpathIfPresent(resolved);
    if (existing) return process.platform === 'win32' ? windowsStorePath(existing, true) : existing;
    const canonical = path.join(await realpath(parent), path.basename(resolved));
    const entry = await lstat(canonical).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entry?.isSymbolicLink()) return process.platform === 'win32' ? windowsStorePath(canonical, false) : canonical;
    if (followed.has(canonical)) throw Object.assign(new Error(`Circular store link: ${canonical}`), { code: 'ELOOP' });
    followed.add(canonical);
    // The link can have a real identity before its target file exists.
    resolved = path.resolve(path.dirname(canonical), await readlink(canonical));
  }
}

/** OS-owned lease: no PID files, stale-lock deletion, or unsafe timeout takeover. */
export async function acquireStoreLease(file) {
  const canonical = await canonicalStorePath(file);
  const hash = createHash('sha256').update(canonical).digest('hex');
  // Named pipes / Linux abstract sockets disappear when their owner exits, without stale files.
  // Other platforms use a deterministic loopback port. Collisions fail closed; never probe another port.
  const address = process.platform === 'win32' ? { path: `\\\\.\\pipe\\agent-orchestrator-${hash}` }
    : process.platform === 'linux' ? { path: `\0agent-orchestrator-${hash}` }
    : { host: '127.0.0.1', port: 15000 + Number.parseInt(hash.slice(0, 8), 16) % 45000 };
  const server = net.createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ ...address, exclusive: true }, resolve);
    });
  } catch (error) {
    if (['EADDRINUSE', 'EACCES'].includes(error.code)) {
      throw Object.assign(new Error(`Store already owned or ownership endpoint busy: ${canonical}. Use --connect for the running service.`), { code: 'STORE_BUSY' });
    }
    throw error;
  }
  server.unref();
  let released = false;
  return {
    file: canonical,
    async release() {
      if (released) return;
      released = true;
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
