import { createHostAdapter } from '../adapter.mjs';

export const name = 'agent-orchestrator';
export const inject = ['tools'];

/** Register the service and expose the same operations available over MCP. */
export function apply(ctx, config = {}) {
  const service = createHostAdapter(config);
  ctx.effect?.(() => () => service.close());
  ctx.provide('agentOrchestrator', service);
  for (const { name, description, inputSchema } of service.listTools()) {
    ctx.tools.register({
      name, description, parameters: inputSchema,
      output: {
        schema: { type: 'object' },
        render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      async execute(args, execution) {
        const signal = execution?.signal;
        signal?.throwIfAborted();
        return service.call(name, args, name === 'orch_wait_dispatch' ? { signal } : undefined);
      },
    });
  }
}
