import { rename } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

/** Preserve atomic replacement; tolerate short-lived Windows file-sharing/AV contention. */
export async function replaceFile(source, target, { renameFile = rename, wait = setTimeout, platform = process.platform } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await renameFile(source, target); }
    catch (error) {
      if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 6) throw error;
      await wait(10 * 2 ** attempt);
    }
  }
}
