# OpenCode pack

Use Node 22+ and an OpenCode executable on PATH.

## V2 chat host

Merge [opencode.v2.snippet.jsonc](opencode.v2.snippet.jsonc) into the target project's `opencode.jsonc` and replace both absolute paths. Copy the [portable skill directory](../../skills/multi-task-orchestrator) into `.agents/skills/` or `.opencode/skills/`. In a project chat, ask OpenCode to dispatch work through Agent Orchestrator. OpenCode prefixes the tool names with the configured server name, so this template exposes `orch_orch_dispatch` and `orch_orch_wait_dispatch`. Configure [the role backends](../../docs/host-adapters.zh-CN.md#更换任务-runner-或角色执行端) separately. See [V2 MCP configuration](https://opencode.ai/docs/mcp-servers/) and [skill discovery](https://opencode.ai/docs/skills/).

An isolated Windows run with OpenCode 2.4.3 and this project-only template dispatched a `simple-v3-mock` ticket, waited for its outcome in the same headless chat turn, and read the completed outcome from the shared scheduler. The model responses came from a loopback fixture. In that release, a standalone `opencode mcp list` can report no configured servers even though OpenCode loads the tools for a chat turn.

If the host does not expose the MCP tools, give the project agent the equivalent command in its project instructions:

```text
Use Agent Orchestrator for requests to coordinate or continue delegated tasks.
Run node "/absolute/path/to/agent-orchestrator/bin/orch.mjs" --root "/absolute/path/to/source-checkout" --project-config "/absolute/path/to/orch.json" call <tool-name>.
Write exactly one JSON argument object to stdin. Follow the multi-task-orchestrator skill.
```

Omit `--project-config` when the project uses environment-based execution settings. The shell entry point uses the same scheduler and ticket IDs.

## V1 chat host and role executor

For role execution, use an OpenCode V1 release with `default_agent` support, such as V1.4.0. On Windows, `ORCH_OPENCODE` can point directly to `opencode.exe`.

1. Merge [opencode.snippet.jsonc](opencode.snippet.jsonc) into the source checkout's `opencode.jsonc`. Set the two absolute paths and replace the model IDs with two distinct entries from `opencode models`. If using a custom runner directory, add `--runners` to the server command.
2. Copy the files in [`.opencode/agents`](.opencode/agents) to the source checkout's `.opencode/agents/`. Copy the [portable skill directory](../../skills/multi-task-orchestrator) to `.opencode/skills/multi-task-orchestrator/`. Commit the role files before submitting tickets from a Git checkout so they appear in linked worktrees.
3. Start OpenCode in the source checkout, select `orch-lead`, and ask it to list runners. Submit a `simple-v3-mock` ticket to verify the connection. To run an implementation ticket, install the [Harness adapter](../../runners/agent-task-harness-2.2.2/README.md) in the source checkout.
4. Ask the lead to dispatch work from a single chat turn. It uses `orch_dispatch` and follows the request by ID. When a review is ready, inspect `orch_checkpoint` and choose whether to approve or reject that checkpoint.

The server runs each requested Harness role in its ticket directory via `opencode run`, using the exact model selected by the engine. The role process inherits `OPENCODE_CONFIG_CONTENT` with `mcp.orch.enabled` set to `false` to avoid recursive dispatch. Its `default_agent` is set to the selected role so an unavailable role fails instead of falling back to the lead or build agent. The adapter disables sharing in the child configuration and clears its automatic-sharing flag. The supplied role definitions return the adapter's JSON contract. The lead session uses MCP for task control.

The role bridge reads the JSON result from the final `step_finish` with reason `stop`. An incomplete stream or a step stopped by truncation leaves the result unconfirmed.

See the OpenCode references for the [V1 MCP configuration](https://opencode.ai/v1/docs/mcp-servers/), [agent files](https://opencode.ai/v1/docs/agents/) and [headless CLI](https://opencode.ai/v1/docs/cli/#run).

## One window or multiple lead sessions

The existing MCP snippet is enough. The first tool call starts the scheduler in the background and subsequent sessions discover it automatically. Do not open another terminal for `serve` or copy a token between windows. Closing one OpenCode session only closes its proxy; the scheduler and other sessions continue.

Configure execution/model settings in the snippet environment, or add `"--project-config", "/absolute/path/to/orch.json"` before `"mcp"` to share the project's [runner and execution settings](../../docs/host-adapters.zh-CN.md#更换任务-runner-或角色执行端) with other hosts. Later sessions with explicit conflicting settings fail instead of changing active tasks. To change settings or upgrade the scheduler code, run `node /path/to/bin/orch.mjs --root /path/to/source stop`, wait for it to finish draining, then use the tools again. Explicit `serve` / `--connect` remain available for advanced hosting. See the [one-window lifecycle guide](../../docs/local-service.zh-CN.md).

## Stop A without stopping B

The lead can use `orch_control_task` for explicit per-ticket pause/resume/cancel requests. These persist across windows and service restarts. Already dispatched operations must settle before stopping; no process-kill or rollback guarantee is made, and resume never supplies a human approval. Stable request IDs protect newer intent from stale retries. See [task controls](../../docs/task-controls.zh-CN.md).
