import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalStorePath } from '../src/core/store-lease.mjs';
import { isTemporaryReplacement, replaceFile } from '../src/core/atomic-file.mjs';
import { assertRoleExecutorChoice, readRoleBackends } from './role-backends.mjs';
import { expandProjectConfig } from './project-config.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const defaults = fileURLToPath(new URL('../runners/', import.meta.url));
const envKeys = { runners: 'ORCH_RUNNERS', models: 'ORCH_MODELS', roleCommand: 'ORCH_ROLE_COMMAND', roleBackends: 'ORCH_ROLE_BACKENDS',
  opencode: 'ORCH_OPENCODE', maxConcurrency: 'ORCH_MAX_CONCURRENCY', maxOperations: 'ORCH_MAX_OPERATIONS' };

export function isServiceDescriptorName(name) {
  const descriptor = /^[a-f0-9]{64}\.json/.exec(name)?.[0];
  return descriptor !== undefined && (name === descriptor || isTemporaryReplacement(name, `${descriptor}.`));
}

export async function serviceSettings(options = {}, { identityOnly = false } = {}) {
  const root = await realpath(path.resolve(options.root ?? process.env.ORCH_ROOT ?? process.cwd()));
  const store = await canonicalStorePath(options.store ?? process.env.ORCH_STORE ?? path.join(root, '.agent-orchestrator/store.json'));
  const directory = path.resolve(options.serviceDirectory ?? process.env.ORCH_SERVICE_DIRECTORY ?? path.join(os.homedir(), '.agent-orchestrator/services'));
  const file = path.join(directory, `${hash(store)}.json`);
  if (identityOnly) return { file, hashes: { root: hash(root), store: hash(store) }, explicit: ['root', 'store'], launch: { root, store } };
  options = await expandProjectConfig({ ...options, root });
  const runners = options.runners ?? process.env.ORCH_RUNNERS?.split(path.delimiter) ?? defaults;
  const launch = {
    root, store, runners: (Array.isArray(runners) ? runners : [runners]).map(item => path.resolve(item)),
    models: options.models ?? process.env.ORCH_MODELS?.split(',').map(item => item.trim()),
    policies: options.policies,
    roleCommand: options.roleCommand !== undefined ? options.roleCommand : (process.env.ORCH_ROLE_COMMAND ? JSON.parse(process.env.ORCH_ROLE_COMMAND) : undefined),
    roleBackends: await readRoleBackends(options.roleBackends ?? process.env.ORCH_ROLE_BACKENDS, root),
    opencode: options.opencode ?? process.env.ORCH_OPENCODE,
    maxConcurrency: options.maxConcurrency !== undefined ? options.maxConcurrency : Number(process.env.ORCH_MAX_CONCURRENCY ?? 2),
    maxOperations: options.maxOperations !== undefined ? options.maxOperations : Number(process.env.ORCH_MAX_OPERATIONS ?? 200),
  };
  assertRoleExecutorChoice({ ...launch, roleExecutor: options.roleExecutor });
  for (const key of ['maxConcurrency', 'maxOperations']) {
    if (!Number.isSafeInteger(launch[key]) || launch[key] < 1) throw new RangeError(`${key} must be a positive integer`);
  }
  if (launch.opencode && /[/\\]/.test(launch.opencode)) launch.opencode = path.resolve(launch.opencode);
  if (launch.opencode && !launch.roleCommand && !launch.roleBackends) {
    launch.openCodeConfigContent = options.openCodeConfigContent === undefined
      ? process.env.OPENCODE_CONFIG_CONTENT ?? null : options.openCodeConfigContent;
  }
  const hashes = Object.fromEntries(Object.entries(launch).map(([key, value]) => [key, hash(value ?? null)]));
  const explicit = ['root', 'store', ...Object.keys(envKeys).filter(key => options[key] !== undefined || process.env[envKeys[key]] !== undefined)];
  if (options.policies !== undefined) explicit.push('policies');
  if (Object.hasOwn(hashes, 'openCodeConfigContent') && (options.openCodeConfigContent !== undefined ||
      process.env.OPENCODE_CONFIG_CONTENT !== undefined)) explicit.push('openCodeConfigContent');
  return { file, hashes, explicit, launch: { ...launch, serviceDirectory: directory } };
}

export async function readDescriptor(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    return value?.version === 1 ? value : undefined;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function writeDescriptor(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await replaceFile(temp, file);
  } finally { await rm(temp, { force: true }); }
}

export async function removeDescriptor(file, instanceId) {
  if ((await readDescriptor(file))?.instanceId === instanceId) await rm(file, { force: true });
}
