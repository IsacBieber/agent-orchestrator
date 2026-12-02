import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { parseJson, stringifyJson } from '../src/read-json.mjs';
import { createHost } from './host-runtime.mjs';
import { serviceSettings, writeDescriptor, removeDescriptor } from './service-discovery.mjs';
import { createTools } from './tool-contract.mjs';

const maxBody = 1024 * 1024;
const digest = text => createHash('sha256').update(text).digest();
const headerToken = value => typeof value === 'string' && !/[\s\x00-\x1f\x7f\u0100-\uffff]/.test(value);

/** Authenticated loopback-only service. It owns the engine; clients never open its store. */
export async function startLocalService({ port = 0, token = randomBytes(32).toString('hex'), projectConfig, ...options } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Port must be an integer from 0 to 65535');
  if (!headerToken(token) || token.length < 32) {
    throw new TypeError('Service token must have at least 32 characters valid in an HTTP authorization header');
  }
  const settings = await serviceSettings({ ...options, projectConfig });
  const host = await createHost({ ...options, ...settings.launch, autoPump: true });
  const instanceId = randomUUID();
  const stopping = new AbortController();
  const uploads = new Set();
  let descriptor;
  let publishing;
  let ready = false;
  let closing;
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const tools = createTools(host);
  const auth = digest(`Bearer ${token}`);
  const server = http.createServer(async (req, res) => {
    if (!req.complete) {
      uploads.add(req);
      req.once('close', () => uploads.delete(req));
    }
    const send = (status, body) => {
      if (res.destroyed) return;
      if (closing) res.setHeader('Connection', 'close');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    // No browser access / permissive CORS. Authentication is required even for reads.
    if (req.headers.origin || !timingSafeEqual(auth, digest(req.headers.authorization ?? ''))) {
      req.resume();
      send(401, { error: 'Unauthorized' });
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      const status = closing ? 'stopping' : ready ? 'ready' : 'starting';
      send(200, { status, instanceId });
      return;
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      req.resume();
      res.setHeader('Connection', 'close');
      send(202, { stopping: true });
      void close().catch(() => {});
      return;
    }
    if (closing) { req.resume(); send(503, { error: 'Service is stopping' }); return; }
    if (!ready) { req.resume(); send(503, { error: 'Service is starting' }); return; }
    if (req.method !== 'POST' || req.url !== '/tools/call') {
      req.resume();
      send(404, { error: 'Not found' });
      return;
    }
    const mediaType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      req.resume();
      send(415, { error: 'Expected application/json' });
      return;
    }
    const rejectOversized = () => {
      res.setHeader('Connection', 'close');
      send(413, { error: 'Request body too large' });
      req.resume();
    };
    if (Number(req.headers['content-length']) > maxBody) {
      rejectOversized();
      return;
    }
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBody) {
          rejectOversized();
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (!isUtf8(body)) throw new TypeError('Request body must be UTF-8');
      const request = parseJson(body.toString('utf8'));
      const tool = tools.get(request?.name);
      if (!tool) throw new Error('Unknown tool');
      const waiting = tool.name === 'orch_wait_dispatch' ? new AbortController() : undefined;
      if (waiting) {
        if (res.destroyed) return;
        res.once('close', () => waiting.abort());
      }
      const signal = waiting && AbortSignal.any([waiting.signal, stopping.signal]);
      const result = await tool.execute(request.arguments, { signal });
      send(200, { result });
    } catch (error) {
      send(error === stopping.signal.reason || error.code === 'SCHEDULER_STOPPING' ? 503 : 400, { error: error.message });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
    });
    descriptor = { version: 1, status: 'ready', url: `http://127.0.0.1:${server.address().port}`,
      token, instanceId, pid: process.pid, hashes: settings.hashes };
    publishing = writeDescriptor(settings.file, descriptor);
    await publishing;
    // Also resume work persisted by a previous process, even when no new input arrives.
    if (!closing) await host.engine.pump();
    ready = !closing;
  } catch (error) {
    if (closing) await closing;
    else {
      server.close();
      try { await removeDescriptor(settings.file, instanceId); }
      finally { await host.close({ drain: false }); }
    }
    throw error;
  }
  if (closing) {
    await closing;
    throw new Error('Scheduler stopped during startup');
  }
  function close() {
    return closing ??= (async () => {
      stopping.abort(new Error('Service is stopping'));
      const schedulerStopped = host.engine.stop({ allowManualPump: false });
      try {
        try {
          await publishing;
          await writeDescriptor(settings.file, { ...descriptor, status: 'stopping' });
        }
        finally {
          await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            for (const req of uploads) if (!req.complete) req.destroy();
          });
        }
      } finally {
        try {
          await schedulerStopped;
          // A replacement may publish its descriptor as soon as it acquires the store.
          await host.close({ drain: false, beforeRelease: () => removeDescriptor(settings.file, instanceId) });
        } finally { finish(); }
      }
    })();
  }
  return { url: descriptor.url, token, instanceId, closed, close };

}

/** A remote host has the same tool definitions but no engine, workspace or store. */
export function createRemoteHost({ url, token }) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new Error('Service URL must be http://127.0.0.1:PORT without a path or credentials');
  }
  if (typeof token !== 'string' || !token) throw new Error('Set ORCH_SERVICE_TOKEN or --token to connect');
  if (!headerToken(token)) throw new TypeError('Service token contains characters invalid in an HTTP authorization header');
  return {
    async call(name, args, { signal } = {}) {
      const timeout = AbortSignal.timeout(660_000);
      const response = await fetch(new URL('/tools/call', endpoint), {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: stringifyJson({ name, arguments: args }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Service returned ${response.status}`);
      return body.result;
    },
    async close() {},
  };
}
