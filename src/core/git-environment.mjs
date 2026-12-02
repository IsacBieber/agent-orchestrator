const gitLocationEnvironment = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_DIR', 'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE',
]);

/** Give workspace processes the same Git repository and literal object view. */
export function workspaceEnvironment(overrides) {
  const env = { ...process.env, ...overrides };
  // A Git hook can export repository paths that take precedence over cwd and -C.
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (gitLocationEnvironment.has(name) || name === 'GIT_NO_REPLACE_OBJECTS') delete env[key];
  }
  // A published SHA identifies the original commit and tree even when refs/replace exists.
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}
