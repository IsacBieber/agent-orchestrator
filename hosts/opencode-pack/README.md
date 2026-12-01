# OpenCode pack

This pack targets the OpenCode V1 CLI and its local MCP configuration. Use Node 22+ and an OpenCode executable on PATH. On Windows, `ORCH_OPENCODE` can point directly to `opencode.exe`.

1. Merge [opencode.snippet.jsonc](opencode.snippet.jsonc) into the source checkout's `opencode.jsonc`. Set the two absolute paths and replace the model IDs with two distinct entries from `opencode models`. If using a custom runner directory, add `--runners` to the server command.
2. Copy the files in [`.opencode/agents`](.opencode/agents) to the source checkout's `.opencode/agents/`. Copy [the skill directory](skills/multi-task-orchestrator) to `.opencode/skills/multi-task-orchestrator/`. Commit the role files before submitting tickets from a Git checkout so they appear in linked worktrees.
3. Start OpenCode in the source checkout, select `orch-lead`, and ask it to list runners. Submit a `simple-v3-mock` ticket to verify the connection. To run an implementation ticket, install the [Harness adapter](../../runners/agent-task-harness-2.2.2/README.md) in the source checkout.
4. View `orch_status` and `orch_checkpoint` when the ticket pauses. Choose whether to approve or reject the candidate.

The server runs each requested Harness role in its ticket directory via `opencode run`, using the exact model selected by the engine. The supplied role definitions return the adapter's JSON contract. The lead session uses MCP for task control.

See the OpenCode references for the [V1 MCP configuration](https://opencode.ai/v1/docs/mcp-servers/), [agent files](https://opencode.ai/v1/docs/agents/) and [headless CLI](https://opencode.ai/v1/docs/cli/#run).

## One window or multiple lead sessions

The existing MCP snippet is enough. The first tool call starts the scheduler in the background and subsequent sessions discover it automatically. Do not open another terminal for `serve` or copy a token between windows. Closing one OpenCode session only closes its proxy; the scheduler and other sessions continue.

Configure execution/model settings in the snippet environment as before. Later sessions with explicit conflicting settings fail instead of changing active tasks. To change settings or upgrade the scheduler code, run `node /path/to/bin/orch.mjs --root /path/to/source stop`, wait for it to finish draining, then use the tools again. Explicit `serve` / `--connect` remain available for advanced hosting. See the [one-window lifecycle guide](../../docs/local-service.zh-CN.md).

## Stop A without stopping B

The lead can use `orch_control_task` for explicit per-ticket pause/resume/cancel requests. These persist across windows and service restarts. Already dispatched operations must settle before stopping; no process-kill or rollback guarantee is made, and resume never supplies a human approval. Stable request IDs protect newer intent from stale retries. See [task controls](../../docs/task-controls.zh-CN.md).
