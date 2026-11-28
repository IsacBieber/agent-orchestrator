import { createHost, createTools } from '../mcp-server.mjs';
import { createRemoteHost } from '../local-service.mjs';
import { createAutoHost } from '../auto-host.mjs';

export const name = 'agent-orchestrator';
export const inject = ['tools'];

/** Register the service and expose the same operations available over MCP. */
export function apply(ctx, config = {}) {
  let activeHost;
  let activeTools;
  let closing = false;
  const getTools = () => {
    if (closing) throw new Error('Orchestrator plugin is closing');
    const url = config.url ?? process.env.ORCH_SERVICE_URL;
    activeHost ??= url ? Promise.resolve(createRemoteHost({ url, token: config.token ?? process.env.ORCH_SERVICE_TOKEN })) : config.standalone ? createHost(config) : createAutoHost(config);
    return activeTools ??= activeHost.then(createTools);
  };
  // Tool metadata is independent of the engine and can be registered synchronously.
  const definitions = createTools({});
  const service = {
    async call(toolName, args) {
      if (!definitions.has(toolName)) throw new Error(`Unknown orchestrator tool: ${toolName}`);
      return (await getTools()).get(toolName).execute(args);
    },
  };
  service.close = async () => {
    closing = true;
    if (activeHost) await (await activeHost).close();
  };
  ctx.effect?.(() => () => service.close());
  ctx.provide('agentOrchestrator', service);
  for (const { name, description, inputSchema } of definitions.values()) {
    ctx.tools.register({
      name, description, parameters: inputSchema,
      output: {
        schema: { type: 'object' },
        render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      async execute(args, execution) {
        execution?.signal?.throwIfAborted();
        return service.call(name, args);
      },
    });
  }
}
