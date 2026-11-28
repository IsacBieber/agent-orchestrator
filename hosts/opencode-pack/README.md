# OpenCode pack

This pack targets the OpenCode V1 CLI and its local MCP configuration. Use Node 22+ and an OpenCode executable on PATH. On Windows, `ORCH_OPENCODE` can point directly to `opencode.exe`.

1. Merge [opencode.snippet.jsonc](opencode.snippet.jsonc) into the source checkout's `opencode.jsonc`. Set the two absolute paths and replace the model IDs with two distinct entries from `opencode models`. If using a custom runner directory, add `--runners` to the server command.
2. Copy the files in [`.opencode/agents`](.opencode/agents) to the source checkout's `.opencode/agents/`. Copy [the skill directory](skills/multi-task-orchestrator) to `.opencode/skills/multi-task-orchestrator/`. Commit the role files before submitting tickets from a Git checkout so they appear in linked worktrees.
3. Start OpenCode in the source checkout, select `orch-lead`, and ask it to list runners. Submit a `simple-v3-mock` ticket to verify the connection. To run an implementation ticket, install the [Harness adapter](../../runners/agent-task-harness-2.2.2/README.md) in the source checkout.
4. View `orch_status` and `orch_checkpoint` when the ticket pauses. Choose whether to approve or reject the candidate.

The server runs each requested Harness role in its ticket directory via `opencode run`, using the exact model selected by the engine. The supplied role definitions return the adapter's JSON contract. The lead session uses MCP for task control.

See the OpenCode references for the [V1 MCP configuration](https://opencode.ai/v1/docs/mcp-servers/), [agent files](https://opencode.ai/v1/docs/agents/) and [headless CLI](https://opencode.ai/v1/docs/cli/#run).

## Multiple lead sessions

Start one `orch serve` with the source root, runners and execution/model settings. Configure each lead's MCP command as `node /path/to/bin/orch.mjs --connect http://127.0.0.1:PORT mcp`, with `ORCH_SERVICE_TOKEN` in that MCP process environment. Do not pass `--root` or executor flags to a remote proxy: configure them on the service. This lets several lead sessions share the same inbox and scheduler without competing store writers. See the [local service guide](../../docs/local-service.zh-CN.md).
