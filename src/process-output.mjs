import { execFile } from 'node:child_process';

/** Collect complete output within the deadline, including EOF on inherited pipes. */
export function execFileUntilDeadline(command, args, { timeout, ...options }, callback) {
  let timedOut = false;
  const child = execFile(command, args, { ...options, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
    clearTimeout(timer);
    if (timedOut) error = Object.assign(new Error('Process timed out', { cause: error }), { code: 'PROCESS_TIMEOUT' });
    callback(error, stdout, stderr);
  });
  // execFile can report a zero exit after its own timer closes inherited output streams.
  const timer = setTimeout(() => {
    timedOut = true;
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.kill('SIGKILL');
  }, timeout);
  return child;
}
