import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Resolve aliases without creating directories, even before the store's first write. */
export function resolveStoreFile(file) {
  let current = path.resolve(file);
  const missing = [];
  const followed = new Set();
  while (true) {
    try {
      return path.join(realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(current) === current) throw error;
    }
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (followed.has(current)) throw Object.assign(new Error(`Circular store link: ${current}`), { code: 'ELOOP' });
      followed.add(current);
      current = path.resolve(path.dirname(current), readlinkSync(current));
    } else {
      missing.push(path.basename(current));
      current = path.dirname(current);
    }
  }
}
