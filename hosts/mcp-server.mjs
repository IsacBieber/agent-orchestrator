import { isUtf8 } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseJson } from '../src/read-json.mjs';
import { createTools, orchestrationInstructions } from './tool-contract.mjs';

export { createHost } from './host-runtime.mjs';
export { createTools } from './tool-contract.mjs';

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const maxMessageBytes = 1024 * 1024;

async function* messageLines(input) {
  let pending = Buffer.alloc(0);
  let size = 0;
  const append = (bytes, start, end) => {
    const length = size + end - start;
    if (length > pending.length) {
      const capacity = Math.min(maxMessageBytes, Math.max(length, pending.length * 2, 4096));
      const next = Buffer.allocUnsafe(capacity);
      pending.copy(next, 0, 0, size);
      pending = next;
    }
    bytes.copy(pending, size, start, end);
  };
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let end = bytes.indexOf(0x0a); end !== -1; end = bytes.indexOf(0x0a, start)) {
      const length = size + end - start;
      let line;
      if (length <= maxMessageBytes) {
        if (size) append(bytes, start, end);
        line = size ? pending.subarray(0, length) : bytes.subarray(start, end);
      }
      size = 0;
      start = end + 1;
      yield line;
    }
    if (start < bytes.length) {
      const length = size + bytes.length - start;
      if (length <= maxMessageBytes) append(bytes, start, bytes.length);
      size = Math.min(maxMessageBytes + 1, length);
    }
  }
  if (size) yield size <= maxMessageBytes ? pending.subarray(0, size) : undefined;
}

/** Serve one MCP connection over UTF-8 newline-delimited JSON-RPC. */
export async function serveMcp(host, { input = process.stdin, output = process.stdout } = {}) {
  const tools = createTools(host);
  const pendingCalls = new Map();
  let writeError;
  let phase = 'new';
  let protocolVersion;
  const stopWaiting = () => {
    for (const { wait } of pendingCalls.values()) wait?.abort();
  };
  const onOutputError = error => {
    if (writeError) return;
    writeError = error;
    stopWaiting();
    input.destroy?.();
  };
  const send = (id, body) => new Promise((resolve, reject) => {
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n', 'utf8',
      error => {
        if (error) {
          onOutputError(error);
          reject(error);
        } else resolve();
      });
  });
  const fail = (id, code, message) => send(id, { error: { code, message } });
  output.on('error', onOutputError);
  try {
    for await (const bytes of messageLines(input)) {
      if (writeError) break;
      if (bytes === undefined) {
        await fail(null, -32600, 'Message exceeds the 1 MiB input limit');
        continue;
      }
      if (!isUtf8(bytes)) {
        await fail(null, -32700, 'Invalid UTF-8');
        continue;
      }
      const line = bytes.toString('utf8');
      if (!line.trim()) continue;
      let request;
      try {
        request = parseJson(line);
      } catch {
        await fail(null, -32700, 'Parse error');
        continue;
      }
      const id = request?.id;
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id))) {
        await fail(null, -32600, 'Invalid Request');
        continue;
      }
      const { method, params } = request;
      if (id === undefined) {
        if (method === 'notifications/initialized' && phase === 'initializing') phase = 'ready';
        else if (method === 'notifications/cancelled') pendingCalls.get(params?.requestId)?.wait?.abort();
        continue;
      }
      if (pendingCalls.has(id)) {
        await fail(null, -32600, 'Request ID is already in use');
        continue;
      }
      if (method === 'initialize') {
        if (phase !== 'new' || typeof params?.protocolVersion !== 'string') {
          await fail(id, -32602, 'Invalid initialize request');
          continue;
        }
        phase = 'initializing';
        protocolVersion = protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : protocolVersions[0];
        await send(id, { result: {
          protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'agent-orchestrator', version: '0.1.0' },
          instructions: orchestrationInstructions,
        } });
      } else if (method === 'ping') {
        await send(id, { result: {} });
      } else if (phase !== 'ready') {
        await fail(id, -32002, 'Server is awaiting initialization');
      } else if (method === 'tools/list') {
        const descriptions = [...tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
        await send(id, { result: { tools: descriptions } });
      } else if (method === 'tools/call') {
        const tool = tools.get(params?.name);
        if (!tool || (params.arguments !== undefined && !object(params.arguments))) {
          await fail(id, -32602, 'Unknown tool or invalid arguments');
          continue;
        }
        const wait = tool.name === 'orch_wait_dispatch' ? new AbortController() : undefined;
        const respond = async () => {
          let result;
          try {
            const value = await tool.execute(params.arguments, { signal: wait?.signal });
            result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
            if (protocolVersion >= '2025-06-18') result.structuredContent = value;
          } catch (error) {
            result = { content: [{ type: 'text', text: error.message }], isError: true };
          }
          if (!writeError && !wait?.signal.aborted) await send(id, { result });
        };
        const canWaitInBackground = wait !== undefined || tool.name === 'orch_checkpoint' ||
          (tool.name === 'orch_pump' && params.arguments?.wait === true);
        if (canWaitInBackground) {
          // Keep the connection responsive to controls while long operations settle.
          const pending = respond().catch(onOutputError).finally(() => pendingCalls.delete(id));
          pendingCalls.set(id, { pending, wait });
        } else await respond();
      } else {
        await fail(id, -32601, 'Method not found');
      }
    }
  } catch (error) {
    throw writeError ?? error;
  } finally {
    // MCP clients close stdin to shut down. Release observers and settle durable calls.
    stopWaiting();
    await Promise.all(Array.from(pendingCalls.values(), ({ pending }) => pending));
    output.off('error', onOutputError);
  }
  if (writeError) throw writeError;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Do not top-level-await a dynamic import that itself imports this tool implementation.
  void (async () => {
    const { createAutoHost } = await import('./auto-host.mjs');
    const host = await createAutoHost();
    try { await serveMcp(host); } finally { await host.close(); }
  })().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
