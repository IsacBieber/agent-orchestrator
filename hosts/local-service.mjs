import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { createHost, createTools } from './mcp-server.mjs';

const maxBody = 1024 * 1024;
const digest = text => createHash('sha256').update(text).digest();

/** Authenticated loopback-only service. It owns the engine; clients never open its store. */
export async function startLocalService({ port = 0, token = randomBytes(32).toString('hex'), ...options } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Port must be an integer from 0 to 65535');
  if (typeof token !== 'string' || token.length < 32 || /\s/.test(token)) throw new TypeError('Service token must have at least 32 characters and no whitespace');
  const host = await createHost({ ...options, autoPump: true });
  const tools = createTools(host);
  const auth = digest(`Bearer ${token}`);
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      if (res.destroyed) return;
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
      send(200, { status: 'ready' });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/tools/call') {
      req.resume();
      send(404, { error: 'Not found' });
      return;
    }
    if (!req.headers['content-type']?.startsWith('application/json')) {
      req.resume();
      send(415, { error: 'Expected application/json' });
      return;
    }
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) {
          send(413, { error: 'Request body too large' });
          req.resume();
          return;
        }
        chunks.push(chunk);
      }
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const tool = tools.get(request?.name);
      if (!tool) throw new Error('Unknown tool');
      const result = await tool.execute(request.arguments);
      send(200, { result });
    } catch (error) { send(400, { error: error.message }); }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
    });
    // Also resume work persisted by a previous process, even when no new input arrives.
    await host.engine.pump();
  } catch (error) {
    server.close();
    await host.close({ drain: false });
    throw error;
  }
  let closing;
  return {
    url: `http://127.0.0.1:${server.address().port}`, token,
    close() {
      return closing ??= (async () => {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await host.close();
      })();
    },
  };
}

/** A remote host has the same tool definitions but no engine, workspace or store. */
export function createRemoteHost({ url, token }) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new Error('Service URL must be http://127.0.0.1:PORT without a path or credentials');
  }
  if (typeof token !== 'string' || !token) throw new Error('Set ORCH_SERVICE_TOKEN or --token to connect');
  return {
    async call(name, args) {
      const response = await fetch(new URL('/tools/call', endpoint), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(660_000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, arguments: args }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `Service returned ${response.status}`);
      return body.result;
    },
    async close() {},
  };
}
