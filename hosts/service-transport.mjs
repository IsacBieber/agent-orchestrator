import http from 'node:http';
import { buffer } from 'node:stream/consumers';
import { decodeUtf8, parseJson } from '../src/read-json.mjs';

// The authenticated local service always uses a direct connection.
const agent = new http.Agent({ keepAlive: true, proxyEnv: {} });
export const headerToken = value => typeof value === 'string' && !/[\s\x00-\x1f\x7f\u0100-\uffff]/.test(value);

export function createServiceRequest({ url, token }) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new Error('Service URL must be http://127.0.0.1:PORT without a path or credentials');
  }
  if (typeof token !== 'string' || !token) throw new Error('Set ORCH_SERVICE_TOKEN or --token to connect');
  if (!headerToken(token)) throw new TypeError('Service token contains characters invalid in an HTTP authorization header');

  return async (path, { method = 'GET', signal, body } = {}) => {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    try {
      return await new Promise((resolve, reject) => {
        const req = http.request(endpoint, { agent, path, method, headers, signal }, response => {
          const status = response.statusCode;
          buffer(response).then(bytes => resolve({ status, ok: status >= 200 && status < 300,
            json: () => parseJson(decodeUtf8(bytes, 'scheduler response')) }), reject);
        });
        req.once('error', reject);
        req.end(body);
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  };
}
