import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const nonempty = value => typeof value === 'string' && value.length > 0 && value === value.trim();

/** Read the trusted local model-to-process table once at host startup. */
export async function readRoleBackends(config, root) {
  if (config === undefined) return undefined;
  const file = typeof config === 'string' ? path.resolve(root, config) : undefined;
  const rows = file ? JSON.parse(await readFile(file, 'utf8')) : config;
  const directory = file ? path.dirname(file) : root;
  if (!Array.isArray(rows) || !rows.length) throw new TypeError('Role backends must be a nonempty array');
  const ids = new Set();
  const configuredModels = new Set();
  return rows.map(row => {
    const { id, command, models, args = [], replaySafe = false } = row ?? {};
    if (!nonempty(id) || !nonempty(command) || !Array.isArray(models) || !models.length || !models.every(nonempty) ||
        !Array.isArray(args) || !args.every(arg => typeof arg === 'string') ||
        typeof replaySafe !== 'boolean' || Object.keys(row).some(key => !['id', 'command', 'models', 'args', 'replaySafe'].includes(key))) {
      throw new TypeError('Each role backend requires an id, a command, a nonempty model list, optional string args and a boolean replaySafe');
    }
    if (ids.has(id)) throw new Error(`Duplicate role backend: ${id}`);
    ids.add(id);
    for (const model of models) {
      if (configuredModels.has(model)) throw new Error(`Model ${model} belongs to more than one role backend entry`);
      configuredModels.add(model);
    }
    const executable = /[\\/]/.test(command) ? path.resolve(directory, command) : command;
    return { id, command: executable, args: [...args], models: [...models], ...(replaySafe ? { replaySafe } : {}) };
  });
}

export function indexRoleBackends(backends) {
  const byModel = new Map();
  for (const backend of backends) {
    const identity = createHash('sha256').update(JSON.stringify([backend.id, backend.command, backend.args])).digest('hex');
    for (const model of backend.models) byModel.set(model, { ...backend, identity });
  }
  return byModel;
}
