import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** An explicitly selected local file shares runner and executor settings across hosts. */
export async function expandProjectConfig({ projectConfig, ...options }) {
  if (projectConfig === undefined) return options;
  const root = options.root ?? process.env.ORCH_ROOT ?? process.cwd();
  const file = path.resolve(root, projectConfig);
  const config = JSON.parse(await readFile(file, 'utf8'));
  const isPath = value => typeof value === 'string' && value.trim().length > 0;
  if (!config || Array.isArray(config) || typeof config !== 'object' ||
      Object.keys(config).some(key => !['runners', 'roleBackends'].includes(key)) ||
      (config.runners !== undefined && (!Array.isArray(config.runners) || !config.runners.length ||
        !config.runners.every(isPath))) ||
      (config.roleBackends !== undefined && !isPath(config.roleBackends))) {
    throw new TypeError('Project config accepts runners (a nonempty array of paths) and roleBackends (a file path)');
  }
  const directory = path.dirname(file);
  return {
    ...options,
    runners: options.runners ?? config.runners?.map(runner => path.resolve(directory, runner)),
    roleBackends: options.roleBackends ?? (config.roleBackends && path.resolve(directory, config.roleBackends)),
  };
}
