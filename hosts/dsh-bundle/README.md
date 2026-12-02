# DeepSeek Harness Cordis bundle

This bundle targets DSH `>=0.2.1-rc.3 <0.3.0`. It provides the `agentOrchestrator` service and registers the same `orch_*` tool catalog as the stdio host through the [native host adapter](../../docs/host-adapters.zh-CN.md).

Keep the orchestrator checkout available. From the source project, start a profile with the [local source overlay](source.overlay.yml). This works with the npm launcher and loads the plugin for that launch.

```sh
dsh --profile web --patch /absolute/path/to/agent-orchestrator/hosts/dsh-bundle/source.overlay.yml
```

With a launcher that supports profile plugin management, link the same implementation as a bundle. Use the profile supported by that launcher and choose either the bundle or the overlay for that profile.

```sh
dsh plugin --profile web add link:/absolute/path/to/agent-orchestrator/hosts/dsh-bundle
```

Start from the source checkout or set `ORCH_ROOT` to select it. Optionally set `ORCH_STORE` and `ORCH_RUNNERS` for a custom store and runner manifests, or set `projectConfig` in the plugin configuration to reuse a [shared project configuration](../../docs/host-adapters.zh-CN.md#更换任务-runner-或角色执行端). Use `orch_list_runners` to check the configuration.

Harness execution uses the configured host role executor. Set `ORCH_ROLE_COMMAND` to a JSON array containing an executable and arguments, and set `ORCH_MODELS` to at least two distinct model IDs. The subprocess reads one JSON role request on stdin and writes one JSON result on stdout. It runs in the ticket workspace and is responsible for using the requested model and making repeat execution safe by `operationId`. The same bundle can dispatch the OpenCode V1 executor via `ORCH_OPENCODE`.

For an embedded integration, call `ctx.get('agentOrchestrator').call(toolName, args)`. The bundle resolves its host lazily on the first tool call. Use the [portable skill](../../skills/multi-task-orchestrator/SKILL.md) in the lead's profile to submit one `orch_dispatch` per user turn and present review milestones.

See the [DSH CLI guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md) and [bundle installation guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md).

## Automatic shared scheduler

No separate service terminal is needed. On the first tool call the bundle starts or discovers the project's background scheduler, shared automatically with other DSH/OpenCode/CLI windows. Unloading the plugin only closes that client; it does not stop other sessions or their tasks. For graceful shutdown use `node /path/to/bin/orch.mjs --root /path/to/project stop`.

Explicit `ORCH_SERVICE_URL` / `ORCH_SERVICE_TOKEN` or bundle config `{ "url": "http://127.0.0.1:PORT", "token": "..." }` remain available for advanced hosting. `{ standalone: true }` retains exclusive in-process embedding (required for an in-memory `roleExecutor` function); close that local host explicitly after use. See the [one-window lifecycle guide](../../docs/local-service.zh-CN.md).

## Per-ticket controls

`orch_control_task` accepts `{ ticketId, action: "pause" | "resume" | "cancel", reason?, requestId? }`. It affects only that ticket, persists across client/service restarts and does not bypass Harness decisions. A dispatched operation settles first; cancellation is not process killing or rollback. Use stable request IDs to keep stale retries from overriding newer intent. See [task controls](../../docs/task-controls.zh-CN.md).
