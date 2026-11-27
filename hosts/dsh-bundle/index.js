import { createHost, createTools } from '../mcp-server.mjs';

export const name = 'agent-orchestrator';
export const inject = ['tools'];

/** Register the service and expose the same operations available over MCP. */
export function apply(ctx, config = {}) {
  let activeTools;
  const getTools = () => activeTools ??= createHost(config).then(createTools);
  // Tool metadata is independent of the engine and can be registered synchronously.
  const definitions = createTools({});
  const service = {
    async call(toolName, args) {
      if (!definitions.has(toolName)) throw new Error(`Unknown orchestrator tool: ${toolName}`);
      return (await getTools()).get(toolName).execute(args);
    },
  };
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
