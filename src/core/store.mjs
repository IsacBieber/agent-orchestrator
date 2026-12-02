import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { isTemporaryReplacement, replaceFile } from './atomic-file.mjs';
import { resolveStoreFile } from './store-path.mjs';

const writes = new Map();
const commitListeners = new Map();
const storeTemporaryPrefix = '.state-';
export const isStoreTemporaryName = name => isTemporaryReplacement(name, storeTemporaryPrefix);

function emptyState() {
  return { version: 1, turn: 0, tickets: {}, goals: {}, subscriptions: {}, notices: [] };
}

/** Single-process JSON store with atomic snapshots and serialized updates per file. */
export class AtomicFileStore {
  #file;
  #assertWritable;
  #sourceRoot;
  #projectRoot;

  constructor(file, { assertWritable = () => {}, sourceRoot, projectRoot, canonicalPath = false } = {}) {
    this.#file = canonicalPath ? path.resolve(file) : resolveStoreFile(file);
    this.#assertWritable = assertWritable;
    this.#sourceRoot = sourceRoot;
    this.#projectRoot = projectRoot;
  }

  #key() {
    return process.platform === 'win32' ? this.#file.toLowerCase() : this.#file;
  }

  /** Wait for already queued writes; reads remain available after a host closes. */
  async flush() {
    await writes.get(this.#key());
  }

  /** Read the latest committed snapshot. */
  async read() {
    let content;
    try {
      content = await readFile(this.#file);
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw error;
    }
    if (!isUtf8(content)) throw new Error('Scheduler state contains invalid UTF-8');
    const state = JSON.parse(content.toString('utf8'));
    if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].includes(state?.version)) throw new Error('Unsupported store version');
    const differentProject = this.#projectRoot && state.projectRoot !== undefined && this.#projectRoot !== state.projectRoot;
    const differentSource = this.#sourceRoot && state.sourceRoot !== undefined && this.#sourceRoot !== state.sourceRoot;
    if (differentProject || differentSource) {
      const owner = differentProject ? state.projectRoot : state.sourceRoot;
      throw Object.assign(new Error(`Store belongs to a different source project: ${owner}`), { code: 'STORE_SOURCE_CHANGED' });
    }
    return state;
  }

  /** Observe committed JSON snapshots from writers in this process. */
  subscribeToCommits(listener) {
    const key = this.#key();
    const listeners = commitListeners.get(key) ?? new Set();
    commitListeners.set(key, listeners);
    const subscription = (content, file) => {
      // Windows writers share a conservative queue for case aliases. Verify which file committed.
      if (file === this.#file || realpathSync.native(file) === realpathSync.native(this.#file)) listener(content);
    };
    listeners.add(subscription);
    return () => {
      if (listeners.delete(subscription) && listeners.size === 0) commitListeners.delete(key);
    };
  }

  /** Commit the changes made by a synchronous mutator and return its result. */
  update(mutator) {
    const key = this.#key();
    const pending = (writes.get(key) ?? Promise.resolve()).then(async () => {
      this.#assertWritable();
      const state = await this.read();
      const before = JSON.stringify(state);
      const result = mutator(state);
      if (typeof result?.then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new TypeError('Store mutator must be synchronous');
      }
      let after = JSON.stringify(state);
      if (after !== before) {
        const bindSource = this.#sourceRoot && state.sourceRoot === undefined;
        const bindProject = this.#projectRoot && state.projectRoot === undefined;
        if (bindSource || bindProject) {
          if (bindSource) state.sourceRoot = this.#sourceRoot;
          if (bindProject) state.projectRoot = this.#projectRoot;
          state.version = Math.max(state.version, bindProject ? 10 : 9);
          after = JSON.stringify(state);
        }
        await this.#write(after);
        for (const notify of [...(commitListeners.get(key) ?? [])]) {
          // Observers cannot turn an already committed write into a failed transaction.
          try { notify(after, this.#file); } catch {}
        }
      }
      return result;
    });
    const tail = pending.catch(() => {});
    writes.set(key, tail);
    void tail.then(() => {
      if (writes.get(key) === tail) writes.delete(key);
    });
    return pending;
  }

  /** Read notices, omitting quiet entries unless explicitly requested. */
  async listNotices({ ticketId, includeQuiet = false } = {}) {
    const { notices } = await this.read();
    return notices.filter(notice =>
      (ticketId === undefined || notice.ticketId === ticketId) &&
      (includeQuiet || notice.quiet === false));
  }

  async #write(content) {
    const dir = path.dirname(this.#file);
    await mkdir(dir, { recursive: true });
    const temp = path.join(dir, `${storeTemporaryPrefix}${randomUUID()}.tmp`);
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(content, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      await replaceFile(temp, this.#file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
