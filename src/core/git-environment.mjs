const gitLocationEnvironment = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_DIR', 'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE',
]);

/** Preserve the child's working directory as the source of Git repository identity. */
export function workspaceEnvironment(overrides) {
  const env = { ...process.env, ...overrides };
  // A Git hook can export repository paths that take precedence over cwd and -C.
  for (const key of Object.keys(env)) {
    if (gitLocationEnvironment.has(key.toUpperCase())) delete env[key];
  }
  return env;
}
