import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from './atomic-file.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const maxFiles = 1000;
const maxBytes = 64 * 1024 * 1024;
// Enough for 1,000 maximum-length UTF-8 paths and their entry metadata.
const maxManifestBytes = 2 * 1024 * 1024;
const fail = message => Object.assign(new Error(message), { code: 'ARTIFACT_INVALID' });
const portablePathKey = value => value.normalize('NFC').toLowerCase();

/** Portable relative paths only: no traversal, runtime state, Windows aliases or ADS. */
export function artifactPath(value) {
  if (typeof value !== 'string' || !value || value.length > 240 || !value.isWellFormed() || value.split('/').some(part =>
    !part || part === '.' || part === '..' || /[\\\x00-\x1f:*?"<>|]/.test(part) || /[. ]$/.test(part) ||
    /^(\.git|\.agent-orchestrator)$/i.test(part) || /^(con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(\.|$)/i.test(part))) {
    throw fail(`Unsafe artifact path: ${value}`);
  }
  return value;
}

export function artifactName(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(value)) throw fail('Artifact name must be lowercase ASCII, starting with a letter');
  return value;
}

export function validateExports(exports = []) {
  if (!Array.isArray(exports) || exports.length > 32) throw fail('Exports must be an array with at most 32 entries');
  const names = new Set();
  return exports.map(item => {
    if (!item || Object.keys(item).some(key => !['name', 'path'].includes(key))) throw fail('Invalid export');
    const name = artifactName(item.name);
    if (names.has(name)) throw fail(`Duplicate export: ${name}`);
    names.add(name);
    return { name, path: artifactPath(item.path) };
  });
}

async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Check every existing path component; never follow a symlink or junction.
async function safeTarget(root, relative) {
  let current = root;
  if (!(await lstat(current)).isDirectory()) throw fail('Unsafe workspace root');
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const entry = await info(current);
    if (entry?.isSymbolicLink()) throw fail(`Symbolic links are not artifact inputs: ${relative}`);
  }
  return current;
}

async function readSizedFile(file, size, changed) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw fail(changed);
  const handle = await open(file, 'r');
  try {
    const entry = await handle.stat();
    if (!entry.isFile() || entry.size !== size) throw fail(changed);
    // Read at most the expected size plus one byte so growth cannot bypass the byte budget.
    const bytes = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw fail(changed);
    return bytes.subarray(0, size);
  } finally {
    await handle.close();
  }
}

async function collect(root, relative, budget, files, { prefix = '', capturedEntries } = {}) {
  const file = await safeTarget(root, relative);
  const entry = await lstat(file);
  if (++budget.entries > maxFiles) throw fail('Artifact entry limit exceeded');
  const captured = capturedEntries?.get(file);
  if (entry.isDirectory()) {
    if (captured && captured.kind !== 'directory') throw fail('Artifact changed during publication');
    files.push({ path: prefix, kind: 'directory' });
    const children = captured?.children ?? (await readdir(file)).sort();
    if (!captured) capturedEntries?.set(file, { kind: 'directory', children });
    for (const child of children) {
      const member = artifactPath(prefix ? `${prefix}/${child}` : child);
      await collect(root, `${relative}/${child}`, budget, files, { prefix: member, capturedEntries });
    }
  } else if (entry.isFile()) {
    if ((budget.bytes += entry.size) > maxBytes) throw fail('Artifact byte limit exceeded');
    let snapshot = captured;
    if (snapshot) {
      if (snapshot.kind !== 'file' || snapshot.bytes.length !== entry.size) throw fail('Artifact changed during publication');
    } else {
      const bytes = await readSizedFile(file, entry.size, 'Artifact changed during publication');
      snapshot = { kind: 'file', bytes, sha256: hash(bytes) };
      capturedEntries?.set(file, snapshot);
    }
    const { bytes, sha256 } = snapshot;
    files.push({ path: prefix, kind: 'file', size: bytes.length, sha256, ...(capturedEntries ? { bytes } : {}) });
  } else throw fail(`Unsupported artifact entry: ${relative}`);
}

async function readManifestBytes(destination) {
  const file = await safeTarget(destination, 'manifest.json');
  const entry = await lstat(file);
  if (!entry.isFile()) throw fail('Artifact manifest must be a regular file');
  if (entry.size > maxManifestBytes) throw fail('Manifest size limit exceeded');
  return readSizedFile(file, entry.size, 'Artifact manifest changed while reading');
}

async function loadPublication(publication) {
  const bytes = await readManifestBytes(publication.path);
  if (hash(bytes) !== publication.sha256) throw fail('Artifact manifest hash mismatch');
  const manifest = JSON.parse(bytes);
  if (manifest.ticketId !== publication.ticketId || manifest.operationId !== publication.operationId || manifest.version !== 1) throw fail('Artifact identity mismatch');
  return manifest;
}

function requireDistinctPaths(files) {
  const keys = new Set(files.map(entry => portablePathKey(entry.path)));
  if (keys.size !== files.length) throw fail('Artifact paths collide on case-insensitive or normalization-insensitive filesystems');
}

/** Publish an operation-bound snapshot before exposing a completed dependency. */
export async function publishArtifacts(workspace, { ticketId, operationId, exports }, { expectedSha, prepare } = {}) {
  exports = validateExports(exports);
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(operationId)) throw fail('Invalid publication operation ID');
  const base = await safeTarget(workspace, '.agent-orchestrator');
  await mkdir(base, { recursive: true });
  const exportBase = await safeTarget(base, 'exports');
  await mkdir(exportBase, { recursive: true });
  const destination = await safeTarget(exportBase, operationId);
  const fingerprint = bytes => {
    const sha256 = hash(bytes);
    if (expectedSha !== undefined && sha256 !== expectedSha) throw fail('Prepared artifact publication hash mismatch');
    return sha256;
  };
  if (await info(destination)) {
    const bytes = await readManifestBytes(destination);
    const sha256 = fingerprint(bytes);
    const manifest = JSON.parse(bytes);
    if (manifest?.version !== 1 || manifest.ticketId !== ticketId || manifest.operationId !== operationId ||
      JSON.stringify(manifest.exports) !== JSON.stringify(exports)) throw fail('Publication replay identity mismatch');
    const budget = { entries: 0, bytes: 0 };
    const artifacts = [];
    for (const { name } of exports) {
      const files = [];
      await collect(destination, `files/${name}`, budget, files);
      requireDistinctPaths(files);
      artifacts.push({ name, files });
    }
    if (JSON.stringify(artifacts) !== JSON.stringify(manifest.artifacts)) throw fail('Artifact manifest does not match the published files');
    await prepare?.(sha256);
    return { path: destination, sha256, ticketId, operationId };
  }
  const stage = await mkdtemp(path.toNamespacedPath(path.join(exportBase, '.stage-')));
  try {
    const budget = { entries: 0, bytes: 0 };
    const capturedEntries = new Map();
    const artifacts = [];
    for (const spec of exports) {
      const files = [];
      await collect(workspace, spec.path, budget, files, { capturedEntries });
      requireDistinctPaths(files);
      for (const entry of files) {
        const target = path.join(stage, 'files', spec.name, entry.path);
        if (entry.kind === 'directory') await mkdir(target, { recursive: true });
        else {
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, entry.bytes, { flag: 'wx' });
        }
      }
      artifacts.push({ name: spec.name, files: files.map(({ bytes, ...entry }) => entry) });
    }
    const bytes = Buffer.from(JSON.stringify({ version: 1, ticketId, operationId, exports, artifacts }));
    if (bytes.length > maxManifestBytes) throw fail('Manifest size limit exceeded');
    const sha256 = fingerprint(bytes);
    await writeFile(path.join(stage, 'manifest.json'), bytes, { flag: 'wx' });
    await prepare?.(sha256);
    await replaceFile(stage, destination);
    return { path: destination, sha256, ticketId, operationId };
  } finally { await rm(stage, { force: true, recursive: true }); }
}

async function verifyPublication(publication, manifest, selectedBytes) {
  for (const artifact of manifest.artifacts) {
    artifactName(artifact.name);
    for (const entry of artifact.files) {
      if (entry.path) artifactPath(entry.path);
      const target = await safeTarget(publication.path, `files/${artifact.name}${entry.path ? '/' + entry.path : ''}`);
      const stat = await lstat(target);
      if (entry.kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw fail('Artifact entry kind mismatch');
      if (entry.kind === 'file') {
        const mismatch = 'Artifact content hash mismatch';
        if (stat.size !== entry.size) throw fail(mismatch);
        const bytes = await readSizedFile(target, entry.size, mismatch);
        if (hash(bytes) !== entry.sha256) throw fail(mismatch);
        if (selectedBytes.has(entry)) selectedBytes.set(entry, bytes);
      }
    }
  }
}

async function importTarget(workspace, entry) {
  const target = await safeTarget(workspace, entry.relative);
  const existing = await info(target);
  const changed = `Import would overwrite existing content: ${entry.relative}`;
  if (existing && (entry.kind === 'directory' ? !existing.isDirectory() :
    !existing.isFile() || existing.size !== entry.size || hash(await readSizedFile(target, entry.size, changed)) !== entry.sha256)) {
    throw fail(changed);
  }
  return { target, existing };
}

async function installImport(temp, target) {
  try { await link(temp, target); }
  catch (error) {
    if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(error.code)) throw error;
    // Keep the exclusive create on filesystems that cannot link a staged file.
    await copyFile(temp, target, constants.COPYFILE_EXCL);
  }
}

async function checkExistingName(target, directoryNames, stat) {
  const directory = path.dirname(target);
  let names = directoryNames.get(directory);
  if (!names) {
    const entries = await readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    names = new Map();
    for (const name of entries) {
      const key = portablePathKey(name);
      names.set(key, names.has(key) ? null : name);
    }
    directoryNames.set(directory, names);
  }
  const requested = path.basename(target);
  const existing = names.get(portablePathKey(requested));
  if (existing === undefined || existing === requested) return;
  if (existing !== null && stat && existing.normalize('NFC') === requested.normalize('NFC')) return;
  throw fail(`Import path case or Unicode spelling conflicts with an existing entry: ${target}`);
}

/** Verified copy-on-input. Never overwrite differing files or modify the producer workspace. */
export async function materializeImports(workspace, sources) {
  const plan = new Map();
  const inputs = [];
  const publications = new Map();
  const budget = { entries: 0, bytes: 0 };
  for (const source of sources) {
    if (!source.publication) throw fail(`Dependency ${source.from} has no published artifacts`);
    const identity = JSON.stringify(source.publication);
    if (!publications.has(identity)) {
      publications.set(identity, { publication: source.publication, manifest: await loadPublication(source.publication) });
    }
    const { manifest } = publications.get(identity);
    const artifact = manifest.artifacts.find(item => item.name === source.artifact);
    if (!artifact) throw fail(`Unknown published artifact: ${source.artifact}`);
    for (const entry of artifact.files) {
      const relative = artifactPath(source.to + (entry.path ? '/' + entry.path : ''));
      const key = portablePathKey(relative);
      const previous = plan.get(key);
      if (previous && (previous.kind !== entry.kind || previous.sha256 !== entry.sha256 || previous.relative !== relative)) throw fail(`Conflicting imports: ${relative}`);
      if (++budget.entries > maxFiles || (budget.bytes += entry.size ?? 0) > maxBytes) throw fail('Import size limit exceeded');
      plan.set(key, { ...entry, relative, sourceEntry: entry });
    }
    inputs.push({ from: source.from, artifact: source.artifact, path: path.join(workspace, source.to), publication: source.publication });
  }
  // Retain only the byte-budgeted selection, and verify every file in each publication.
  const selectedBytes = new Map();
  for (const entry of plan.values()) {
    if (entry.kind === 'file') selectedBytes.set(entry.sourceEntry, null);
  }
  for (const { publication, manifest } of publications.values()) {
    await verifyPublication(publication, manifest, selectedBytes);
  }
  // Complete preflight before writing any imported file.
  const parentPaths = new Map();
  const directoryNames = new Map();
  for (const entry of plan.values()) {
    const parts = entry.relative.split('/');
    for (let count = 1; count < parts.length; count++) {
      const ancestor = parts.slice(0, count).join('/');
      const key = portablePathKey(ancestor);
      const planned = plan.get(key);
      if (planned?.kind === 'file') throw fail(`Import parent is a file: ${ancestor}`);
      const previous = parentPaths.get(key) ?? planned?.relative;
      if (previous !== undefined && previous !== ancestor) throw fail(`Conflicting import directories: ${previous} and ${ancestor}`);
      if (parentPaths.has(key)) continue;
      parentPaths.set(key, ancestor);
      const parent = await safeTarget(workspace, ancestor);
      const stat = await info(parent);
      await checkExistingName(parent, directoryNames, stat);
      if (stat && !stat.isDirectory()) throw fail(`Import parent is not a directory: ${ancestor}`);
    }
    const { target, existing } = await importTarget(workspace, entry);
    await checkExistingName(target, directoryNames, existing);
  }
  for (const entry of plan.values()) {
    const { target, existing } = await importTarget(workspace, entry);
    if (entry.kind === 'directory') await mkdir(target, { recursive: true });
    else if (!existing) {
      await mkdir(path.dirname(target), { recursive: true });
      const temp = path.join(path.dirname(target), `.input-${randomUUID()}.tmp`);
      try {
        await writeFile(temp, selectedBytes.get(entry.sourceEntry), { flag: 'wx' });
        try { await installImport(temp, target); }
        catch (error) {
          if (error.code !== 'EEXIST' || !(await importTarget(workspace, entry)).existing) throw error;
        }
      } finally { await rm(temp, { force: true }); }
    }
  }
  return inputs;
}
