import { createHash } from 'node:crypto';
import { lstat, mkdir, readlink, realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

/** Resolve the same store identity for ownership and service discovery. */
export async function canonicalStorePath(file) {
  let resolved = path.resolve(file);
  let canonical;
  const followed = new Set();
  while (true) {
    const parent = path.dirname(resolved);
    await mkdir(parent, { recursive: true });
    try {
      canonical = await realpath(resolved);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    canonical = path.join(await realpath(parent), path.basename(resolved));
    const entry = await lstat(canonical).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entry?.isSymbolicLink()) break;
    if (followed.has(canonical)) throw Object.assign(new Error(`Circular store link: ${canonical}`), { code: 'ELOOP' });
    followed.add(canonical);
    // The link can have a real identity before its target file exists.
    resolved = path.resolve(path.dirname(canonical), await readlink(canonical));
  }
  if (process.platform === 'win32') canonical = canonical.toLowerCase();
  return canonical;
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
