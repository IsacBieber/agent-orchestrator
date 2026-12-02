# Agent Orchestrator

Run multiple agent tasks from one chat using a persistent ticket store, per-ticket workspaces, and pluggable single-task runners. The engine schedules task dependencies and enforces role and model policies. Host adapters submit plans through a shared tool catalog. Each runner manages its own files and advances through the [SingleTaskRunner SPI 1.0](docs/SPI.md) over JSON stdio.

Requires Node.js 22+. Git provides worktrees for repository tickets. The Harness adapter requires Python 3.9+ and a source checkout containing Harness 2.2.2. No npm or pip dependencies are required.

## One-window startup

Configure the [Codex host pack](hosts/codex-pack/README.md), [OpenCode MCP pack](hosts/opencode-pack/README.md), [DSH Cordis bundle](hosts/dsh-bundle/README.md), or [a thin adapter for another host](docs/host-adapters.zh-CN.md). Then send work in your normal Agent window. The first tool call starts a private background scheduler for the project. Other windows discover it automatically and work continues when a client closes.

For an MCP client, register `node /path/to/bin/orch.mjs --root /path/to/project mcp` as its stdio command. Native plugins can use `createHostAdapter` from `agent-orchestrator/host`. Other local hosts can discover tools with `orch tools` and call them with UTF-8 JSON on stdin via `orch call <tool-name>`. Use the [portable skill](skills/multi-task-orchestrator/SKILL.md) as the lead's workflow. Configure a runner and its execution backend for real work.

## CLI quickstart

```sh
node bin/orch.mjs --root /path/to/project submit --runner simple-v3-mock "Echo this task"
node bin/orch.mjs --root /path/to/project inbox
node bin/orch.mjs --root /path/to/project status
# Optional: wait until currently runnable tasks finish or pause.
node bin/orch.mjs --root /path/to/project pump
# Gracefully stop the background scheduler when desired.
node bin/orch.mjs --root /path/to/project stop
```

Default CLI commands automatically discover/start the same scheduler and new work advances automatically. Use `--store` for an explicit store file, repeat `--runners` for discovery locations, or configure `ORCH_ROOT`, `ORCH_STORE`, `ORCH_RUNNERS` (OS path-list separator), models and role execution. Execution settings explicitly supplied by a later client must match the running scheduler; they never silently reconfigure active tasks. Stop the scheduler before changing settings or upgrading its code, then the next call starts it again.

Discovery credentials live outside the project under `~/.agent-orchestrator/services/` (override with `ORCH_SERVICE_DIRECTORY` pointing to a private directory). They are loopback-only, instance-verified and user-private, not a public API. A crashed scheduler restarts on the next call without breaking the OS lease. Calls with uncertain delivery are **not** automatically resent; use message IDs for safe ingress retries. See the [one-window/lifecycle guide (中文)](docs/local-service.zh-CN.md).

### Advanced hosting

`serve` remains available for an explicitly foreground service; it prints `{url,token}`. `--connect URL` / `ORCH_SERVICE_URL` plus `ORCH_SERVICE_TOKEN` select a specific instance. These are advanced options, not normal prerequisites. Use `--standalone` for the old exclusive in-process CLI behavior (`submit` only queues; `pump` executes). Raw embedded `createHost` also remains exclusive and requires `await host.close()`; use `roleCommand` or OpenCode rather than an in-memory executor function for background sharing. No OS daemon or boot autostart is installed.

## Single-user message inbox

The orchestrator coordinates tickets. Agent Task Harness drives one ticket through execution, verification, and human review. The [research and architecture guide (中文)](docs/single-user-orchestration.zh-CN.md) describes the design.

Use `orch_dispatch` for one chat turn with new tickets, dependency edges, explicit followups, or any combination. A stable `requestId` deduplicates delivery of the entire plan and lets another host read its status. Use `orch_wait_dispatch` when the lead should wait for milestones in the current turn. Use the `checkpointId` returned by `orch_checkpoint` to bind an explicit approval or rejection to the reviewed revision. See [the host guide](docs/host-adapters.zh-CN.md) for the JSON contract and examples.

```sh
node bin/orch.mjs --root /path/to/project dispatch plan.json
node bin/orch.mjs --root /path/to/project status --request-id chat-turn-17
```

The `message` command and `orch_route_message` remain available for single-message routing with subscriptions.

```sh
# Two independent tasks in the same conversation (use the real runner ID for real work).
node bin/orch.mjs message --mode new --runner simple-v3-mock --subscription personal --message-id msg-001 "Task A"
node bin/orch.mjs message --mode new --runner simple-v3-mock --subscription personal --message-id msg-002 "Task B"
# Continue A explicitly, even though the conversation now points to B.
node bin/orch.mjs message --mode followup --ticket <task-a-id> --message-id msg-003 "Extra requirement for A"
node bin/orch.mjs pump
node bin/orch.mjs inbox
```

`message` queues input and the shared scheduler advances it automatically. Only explicit `--standalone` CLI mode needs `pump` to execute queued work. `simple-v3-mock` only echoes inputs, not real coding work.

- `mode: new` always creates an independent ticket and requires `runnerId`. A supplied subscription is rebound to the new ticket.
- `mode: followup` requires an existing open ticket selected by `ticketId` or `subscriptionKey`. Unknown or closed targets fail, rather than silently creating work. Completed tickets accept followups; failed/blocked/handback tickets do not.
- `mode: auto` preserves the old subscription routing behavior. Without a subscription or explicit ticket, each message creates a task and needs a runner. Hosts should choose an explicit mode when they know the user's intent; the engine does not guess it with an LLM.
- An explicit `ticketId` takes precedence over a subscription. When both are supplied, the subscription is rebound to that ticket. New tasks cannot specify `ticketId`.
- An explicit `ticketId` or `mode: followup` pins the message to its accepted ticket. If the ticket closes before the message can finish, any queued or returned input stays there for inspection. Automatic subscription routing can still create a replacement ticket on handback.
- Optional `messageId` deduplicates `routeMessage` retries in the same subscription scope (or one unscoped namespace). Reuse returns the original routing receipt even after subscription rebinding/restart; changed input with the same ID is rejected. This is ingress deduplication, **not** exactly-once external execution. Keep the entire original request stable when retrying. Receipts currently remain in the store indefinitely.
- Followups are queued until the runner can consume them, not injected into a running role. They preserve the ticket's runner and mandate; changing a task boundary should use a new task. A followup is not a human decision.
- `inbox` / `orch_inbox` groups small ticket summaries into `attention`, `active`, `queued`, and `done`, including dependency IDs and pending followup counts. It omits opaque tokens and large role payloads; use `status` and `checkpoint` for details. It does not mark notifications as read or push them to a UI.

Set `ORCH_MAX_CONCURRENCY` (default `2`), pass `--max-concurrency N`, or supply `maxConcurrency` to `createHost` to bound simultaneous runner/role operations. This is an operation limit, not a limit on the number of queued or paused tasks. Node/Python tests use mocks and local role executors, not paid live models.

## Explicit artifact handoff between DAG tasks

Declare `exports: [{ name, path }]` on a producer and `imports: [{ from, artifact, to }]` on its dependent. The host snapshots completed outputs, pins their identities, verifies hashes and materializes copies in the dependent's own workspace before calling its runner. Missing outputs fail the producer; tampering or destination conflicts block the consumer instead of overwriting data. Control-only `dependsOn` edges still do not copy files or Git commits.

Submit a JSON DAG with `node bin/orch.mjs goal goal.json` (or use `--connect URL goal goal.json` for the shared service). See the [handoff guide (中文)](docs/artifact-handoff.zh-CN.md) and [Harness goal example](examples/harness-artifact-goal.json). For Git-aware runners, `publishCommit: true` plus a dependent `integrate: ["producer-id"]` explicitly merges pinned clean commits in the consumer worktree before its runner starts verification. Merge conflicts block that consumer and abort the active merge; the source checkout stays untouched. This never implicitly updates the source branch.

New tickets have a persistent **200-operation default budget** to stop runaway loops. Configure `ORCH_MAX_OPERATIONS`, `--max-operations`, the host option, or a task/goal's `maxOperations`. Replay of a persisted operation does not spend another slot; exhausting the limit blocks that ticket without stopping unrelated work. Inbox summaries include usage. This is not a token/currency budget or an in-flight cancellation mechanism.

## Agent Task Harness drop-in

Copy [the adapter's manifest and script](runners/agent-task-harness-2.2.2/) into [IsacBieber/Agent-Friendly-Repo-Structure](https://github.com/IsacBieber/Agent-Friendly-Repo-Structure), with the manifest at checkout root and the script beside `2_tools/harness.py`. Commit them and discover the new manifest using `--runners /path/to/source/runner.manifest.json`. See the [runner guide](runners/agent-task-harness-2.2.2/README.md) for the role output contract and repository setup.

Use a [local backend table](docs/host-adapters.zh-CN.md#更换任务-runner-或角色执行端) to route different models to different role executors. Single-executor setups can still use `ORCH_MODELS` with `ORCH_ROLE_COMMAND` or `ORCH_OPENCODE` (OpenCode V1). A custom program consumes a JSON role request and returns JSON. For embedded hosts, pass `roleExecutor` to `createHost`. Keep role side effects replay-safe by `operationId`.

After the runner requests human input, use `checkpoint` to inspect the review. Use `decide <ticket-id> approve --checkpoint-id <id>` for a PASS review, or `decide <ticket-id> reject "feedback" --checkpoint-id <id>` to open a new input revision. The shared scheduler processes the decision automatically (`--standalone` requires another pump). An approval creates the release in its worktree. Commit the reviewed output and merge the ticket branch into the source checkout when ready.

## Pause, resume or cancel one task

In your Agent window, ask to pause A while B continues; the lead uses `orch_control_task({ ticketId, action: "pause" | "resume" | "cancel", reason?, requestId? })`. CLI equivalents are `pause TICKET_ID [reason]`, `resume TICKET_ID` and `cancel TICKET_ID [reason]`, optionally with `--request-id ID`.

Controls are durable and do not stop unrelated tickets. Queued work stops immediately; a dispatched operation must settle (or replay under its original ID after a crash) before pause/cancellation becomes effective. Inbox distinguishes `pausing`, `paused`, `cancelling` and final `cancelled`; it never claims the model process was instantly killed. Resume does not approve a Harness checkpoint or reset budgets. Cancelled queued inputs are archived, never silently promoted to replacement jobs. Stable request IDs prevent stale retries from overriding later user intent.

The scheduler reads stores v1–v4. Controls require at least v2, one-turn dispatch requires at least v3, and persisted role recovery uses v4. Use the matching scheduler after an upgrade. Runner SPI remains 1.0. See the [task-controls guide (中文)](docs/task-controls.zh-CN.md).

## Host quickstarts

- **Codex.** Merge the project-scoped MCP table and add the portable skill. See the [Codex host pack](hosts/codex-pack/README.md).
- **OpenCode.** Use the matching V1 or V2 MCP configuration. The V1 pack also includes executable role definitions. See the [OpenCode pack](hosts/opencode-pack/README.md).
- **DeepSeek Harness.** Link the [Cordis bundle](hosts/dsh-bundle/README.md) to the target profile, set `ORCH_ROOT`, and call `orch_list_runners` in that profile.
- **Other Agent hosts.** Use the [MCP, native module, or subprocess adapter](docs/host-adapters.zh-CN.md) to register the shared tools for dispatch, status, review and control.

## Verification

```sh
node --test tests/**/*.test.mjs
python -m unittest discover -s tests/runners -p "test_*.py"
```
