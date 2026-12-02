import { isUtf8 } from 'node:buffer';
import { workspaceEnvironment } from '../core/git-environment.mjs';
import { execFileUntilDeadline } from '../process-output.mjs';
import { parseJson, stringifyJson } from '../read-json.mjs';
import { ROLES } from '../routing/role-router.mjs';

/** Supported SingleTaskRunner wire version. */
export const SPI_VERSION = '1.0';

const transitions = new Set(['running', 'needs_role', 'awaiting_human', 'completed', 'failed', 'handback']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validate(command, response) {
  if (!object(response)) return false;
  if (command === 'probe') return response.spiVersion === SPI_VERSION;
  if (command === 'checkpoint') return Object.hasOwn(response, 'checkpoint');
  if (!transitions.has(response.status) || !Object.hasOwn(response, 'opaqueToken')) return false;
  if (response.status === 'needs_role' && !ROLES.includes(response.role)) return false;
  if (response.status === 'failed' && typeof response.error !== 'string') return false;
  if (response.status === 'handback') {
    const { handback } = response;
    if (!object(handback) || typeof handback.reason !== 'string' || !handback.reason.trim() ||
        (Object.hasOwn(handback, 'prompt') &&
          (typeof handback.prompt !== 'string' || !handback.prompt.trim()))) return false;
  }
  return response.notices === undefined || (Array.isArray(response.notices) &&
    response.notices.every(notice => object(notice) && typeof notice.message === 'string' &&
      (notice.code === undefined || typeof notice.code === 'string') &&
      (notice.quiet === undefined || typeof notice.quiet === 'boolean')));
}

/** Invoke each SingleTaskRunner command in a separate process with JSON over stdio. */
export class SpiRunnerClient {
  #manifest;
  #timeoutMs;
  #maxBuffer;

  constructor(manifest, { timeoutMs = 60_000, maxBuffer = 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
        !Number.isSafeInteger(maxBuffer) || maxBuffer < 1) {
      throw new RangeError('Invalid runner timeout or output limit');
    }
    this.#manifest = manifest;
    this.#timeoutMs = timeoutMs;
    this.#maxBuffer = maxBuffer;
  }

  probe(request = {}) { return this.#invoke('probe', request); }
  start(request) { return this.#invoke('start', request); }
  followup(request) { return this.#invoke('followup', request); }
  step(request) { return this.#invoke('step', request); }
  checkpoint(request) { return this.#invoke('checkpoint', request); }
  decide(request) { return this.#invoke('decide', request); }

  async #invoke(command, request) {
    if (!object(request)) throw new TypeError(`Runner ${command} request must be an object`);
    const input = stringifyJson(request) + '\n';
    const manifest = this.#manifest;
    const label = `Runner ${manifest.id} ${command}`;
    const output = await new Promise((resolve, reject) => {
      const child = execFileUntilDeadline(manifest.command, [...manifest.args, command], {
        cwd: manifest.cwd,
        env: workspaceEnvironment(),
        encoding: 'buffer',
        windowsHide: true,
        shell: false,
        timeout: this.#timeoutMs,
        maxBuffer: this.#maxBuffer,
      }, (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.toString('utf8').trim().slice(0, 2048);
          const code = error.code === 'PROCESS_TIMEOUT' ? 'timeout' : error.code ?? error.signal;
          const failure = new Error(`${label} exited unsuccessfully (${code})${detail ? `: ${detail}` : ''}`, { cause: error });
          if (code === 'timeout') failure.code = 'RUNNER_TIMEOUT';
          else if (error.signal || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
              (code === 75 && detail.startsWith('ORCH_RUNNER_RESULT_UNKNOWN:'))) {
            failure.code = 'RUNNER_RESULT_UNKNOWN';
          }
          reject(failure);
        } else {
          resolve(stdout);
        }
      });
      child.stdin.on('error', error => {
        if (!['EPIPE', 'ERR_STREAM_DESTROYED'].includes(error.code)) reject(error);
      });
      child.stdin.end(input, 'utf8');
    });

    const invalidResponse = (detail, cause) => Object.assign(new Error(`${label} returned ${detail}`, { cause }),
      { code: 'RUNNER_RESULT_UNKNOWN' });
    if (!isUtf8(output)) throw invalidResponse('invalid UTF-8');
    let response;
    try {
      response = parseJson(output.toString('utf8'));
    } catch (cause) {
      throw invalidResponse('invalid JSON', cause);
    }
    if (!validate(command, response)) throw invalidResponse('an invalid SPI response');
    return response;
  }
}
