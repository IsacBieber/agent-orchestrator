import { createAutoHost } from './auto-host.mjs';
import { createHost } from './host-runtime.mjs';
import { createRemoteHost } from './local-service.mjs';
import { createTools, orchestrationInstructions } from './tool-contract.mjs';

/** Give a native host the same tool catalog and lifecycle as the stdio MCP server. */
export function createHostAdapter(options = {}) {
  let active;
  let closing;
  const open = () => {
    if (closing) throw new Error('Orchestrator adapter is closing');
    return active ??= Promise.resolve().then(() => {
      const url = options.url ?? process.env.ORCH_SERVICE_URL;
      if (url) return createRemoteHost({ url, token: options.token ?? process.env.ORCH_SERVICE_TOKEN });
      return options.standalone ? createHost(options) : createAutoHost(options);
    }).then(host => ({ host, tools: createTools(host) })).catch(error => {
      active = undefined;
      throw error;
    });
  };
  const tools = createTools({ call: async (name, args, context) => (await open()).tools.get(name).execute(args, context) });
  return {
    protocolVersion: 1,
    instructions: orchestrationInstructions,
    listTools: () => Array.from(tools.values(), ({ name, description, inputSchema }) =>
      ({ name, description, inputSchema: structuredClone(inputSchema) })),
    async call(name, args, context) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unknown orchestrator tool: ${name}`);
      return tool.execute(args, context);
    },
    close() {
      return closing ??= (async () => {
        const { host } = await active?.catch(() => undefined) ?? {};
        await host?.close();
      })();
    },
  };
}
