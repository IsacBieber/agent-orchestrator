import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readUtf8Json } from '../read-json.mjs';
import { SpiRunnerClient, SPI_VERSION } from './spi-client.mjs';

const MANIFEST = 'runner.manifest.json';
const runnerId = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

async function manifestsUnder(location) {
  if (!(await stat(location)).isDirectory()) {
    if (path.basename(location) !== MANIFEST) throw new Error(`Expected ${MANIFEST}: ${location}`);
    return [location];
  }
  const files = [];
  const entries = await readdir(location, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(location, entry.name);
    if (entry.isDirectory()) files.push(...await manifestsUnder(entryPath));
    else if (entry.isFile() && entry.name === MANIFEST) files.push(entryPath);
  }
  return files;
}

async function readManifest(file) {
  let manifest;
  try {
    manifest = await readUtf8Json(file);
  } catch (cause) {
    throw new Error(`Cannot read runner manifest: ${file}`, { cause });
  }
  const { id, spiVersion, command, args = [], cwd = '.' } = manifest ?? {};
  if (!nonempty(id) || !runnerId.test(id) || spiVersion !== SPI_VERSION || !nonempty(command) ||
      !Array.isArray(args) || args.some(arg => typeof arg !== 'string') || !nonempty(cwd)) {
    throw new Error(`Invalid runner manifest: ${file}`);
  }
  const directory = path.dirname(file);
  return Object.freeze({
    id,
    spiVersion,
    command: /[\\/]/.test(command) ? path.resolve(directory, command) : command,
    args: Object.freeze([...args]),
    cwd: path.resolve(directory, cwd),
    manifestPath: file,
  });
}

/** Discover runner manifests and construct subprocess clients by runner ID. */
export class RunnerRegistry {
  #runners = new Map();

  /** Scan the supplied directories or manifests. Duplicate runner IDs are rejected. */
  static async discover(locations) {
    const registry = new RunnerRegistry();
    const roots = Array.isArray(locations) ? locations : [locations];
    const files = new Map();
    for (const root of roots) {
      for (const file of await manifestsUnder(path.resolve(root))) {
        const resolved = await realpath(file);
        if (!files.has(resolved)) files.set(resolved, file);
      }
    }
    for (const file of [...files.values()].sort()) {
      const manifest = await readManifest(file);
      if (registry.has(manifest.id)) throw new Error(`Duplicate runner ID: ${manifest.id}`);
      const { spiVersion, command, args, cwd } = manifest;
      const binding = createHash('sha256').update(JSON.stringify([spiVersion, command, args, cwd])).digest('hex');
      registry.#runners.set(manifest.id, { manifest, binding });
    }
    return registry;
  }

  has(id) {
    return this.#runners.has(id);
  }

  list() {
    return Array.from(this.#runners.values(), ({ manifest }) => manifest);
  }

  binding(id) {
    return this.#runners.get(id)?.binding;
  }

  client(id, options) {
    const manifest = this.#runners.get(id)?.manifest;
    if (!manifest) throw new Error(`Unknown runner: ${id}`);
    return new SpiRunnerClient(manifest, options);
  }
}
