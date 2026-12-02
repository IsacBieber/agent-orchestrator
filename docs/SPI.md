# SingleTaskRunner SPI 1.0

The orchestrator owns tickets, goal dependencies, workspace allocation, subscriptions, notices, and model policy. A runner owns the execution state of one ticket. The executable may use any implementation language or state format.

## Discovery

Each runner publishes a UTF-8 `runner.manifest.json` with the following fields.

```json
{
  "id": "example-runner",
  "spiVersion": "1.0",
  "command": "node",
  "args": ["./runner.mjs"],
  "cwd": "."
}
```

| Field | Meaning |
| --- | --- |
| `id` | Unique runner identifier. Starts with an ASCII letter or digit and may also contain periods, underscores, and hyphens. |
| `spiVersion` | Required protocol version, exactly `"1.0"`. |
| `command` | Required executable. A bare name uses PATH. A path containing a slash or backslash is absolute or relative to the manifest directory. |
| `args` | Optional leading string arguments, defaulting to `[]`. Relative paths passed as arguments follow the child process's working directory. |
| `cwd` | Optional working directory, absolute or relative to the manifest. Defaults to the manifest directory. |

`RunnerRegistry.discover(locations)` accepts a directory, a manifest path, or an array of both. Discovery scans directories recursively without following nested symbolic links. When multiple paths lead to the same manifest file, the first path determines how its relative fields resolve. Invalid manifests and duplicate runner IDs from distinct files fail discovery. `registry.list()` lists manifests in discovery order and `registry.client(id, options)` creates a client. Discovery reads metadata and callers can use `probe` to check executable compatibility.

## Transport

For each call, execute `command [...args] <subcommand>` as a new process. Arguments pass directly to the executable without shell evaluation. On Windows, use a native executable or an interpreter such as `node.exe` with the script in `args`.

Write one UTF-8 JSON object followed by a newline to stdin and close the stream. On success, the runner exits with code zero and writes exactly one UTF-8 JSON object to stdout. Send diagnostics to stderr. Nonzero exits, invalid UTF-8, malformed JSON, and invalid response shapes fail the call. The client defaults to a 60-second timeout and a 1 MiB limit per output stream. The host can override both through `timeoutMs` and `maxBuffer` (bytes). Both output streams must close before the deadline, including when descendants inherit them. Reaching either limit forcibly terminates the direct runner process if it is still running.

The host rejects JSON wire numbers that overflow its finite number range. Embedded task and decision inputs and role results also reject non-finite numbers. Use strings for opaque tokens whose numeric values require more range or precision than JavaScript numbers provide.

Except for `probe`, requests from the engine include these fields:

| Field | Meaning |
| --- | --- |
| `ticketId` | Host-generated ticket identifier. |
| `operationId` | Unique identifier for the logical operation. A persisted operation keeps its ID when replayed after a host restart. |
| `workspace` | Absolute path to the ticket's workspace. |
| `mandate` | Host-supplied JSON for the scope or constraints of the ticket. Defaults to `null`. |
| `integration` | Optional prepared Git integration metadata: operationId, baseCommit, merged commit and pinned producer sources. Verification still belongs to the consumer runner. |
| `inputs` | Optional pinned artifact input references: producer `from`, `artifact` name, local absolute `path`, and `publication` identity. Present only for tasks with materialized imports. Stable across replay; use the consumer copy, not the producer snapshot, for execution. |
| `opaqueToken` | Runner-owned JSON value returned by the last transition, including `null`. Omitted for `start`. |

Persist or otherwise make runner state recoverable across invocations. An advancing command replayed with the same ticket and operation IDs must return the original transition without repeating its side effects. The orchestrator persists the operation before dispatch and commits its result afterward. A runner can use the supplied workspace for local state.

If an advancing Runner call times out, is terminated by a reported OS signal, exceeds an output limit, or exits successfully with an invalid response, the scheduler retains the original operation and reports `runner_result_unknown` in dispatch milestones. A runner can also request this recovery by exiting with code `75` and starting stderr with `ORCH_RUNNER_RESULT_UNKNOWN:` followed by a diagnostic. Use this when the runner cannot confirm a transition and supports replay with the original operation ID. The ticket and inbox show `runnerTimeout` for client timeouts and `runnerResultUnknown` for the other response failures. Dependents wait for the first outcome. An explicit `controlTask` resume replays the same request without spending another operation. Cancellation records the unresolved operation and its ID.

On its first dispatch, a ticket records the runner's configured SPI version, command, arguments and working directory as a fingerprint. If the runner ID later resolves to different settings, the scheduler reports `runner_binding_changed` and preserves the pending operation. Restore the original binding and restart the scheduler to continue under the same operation ID. Install incompatible runner implementations under a new ID. A fingerprint covers manifest settings, so replacing code in place with identical settings requires a new runner ID for an incompatible upgrade. Older tickets without a saved binding record it on their next dispatch.

## Subcommands

| Command | Additional request fields | Response |
| --- | --- | --- |
| `probe` | Empty object `{}` suffices. | `{"spiVersion":"1.0"}`. Additional metadata is allowed. |
| `start` | `prompt`, a nonempty string with the initial task. | Transition. |
| `followup` | `prompt`, a nonempty string from a subscribed conversation. | Transition, including `handback` if the request should become a new ticket. |
| `step` | Optional `roleResult` with `role`, `model`, and JSON `output`. Sent once after the host executes a requested role. | Transition. |
| `checkpoint` | Common fields only. Must read the requested committed token even if a newer operation has started. | `{"checkpoint": <JSON value>}`. This command must leave runner state unchanged. |
| `decide` | `decision`, a host-provided JSON object whose schema is defined by the runner. | Transition. |

## Transitions

Every transition contains `status` and an explicit `opaqueToken`. The engine saves the token and sends it back as a JSON value without interpreting it.

| Status | Additional response fields and behavior |
| --- | --- |
| `running` | The host schedules another `step`. Return promptly so unrelated tickets can use the available slots. |
| `needs_role` | Required `role`, one of `explore`, `planner`, `gate`, `work`, `check`, or `reviewer`. Optional JSON `input` defaults to `null`. The host selects a model, executes the role, and resumes with `step` and its `roleResult`. |
| `awaiting_human` | The host pauses the ticket and releases its slot. A caller can request `checkpoint` and submit a decision. |
| `completed` | The current task or followup is complete. |
| `failed` | Required `error` string explains the failure. |
| `handback` | Required `handback` object with a nonempty `reason` and optional nonempty `prompt`. Ends execution on the current ticket. Automatic subscription routing creates a separate ticket using `handback.prompt` or the original followup prompt. Explicitly targeted messages stay attached to the original ticket. |

Any transition may include JSON `output`, an `error` string, and an array of `notices`. A `decide` that rejects malformed input before applying it can return `awaiting_human` with an explanation in `error` and the review evidence in `output`. Fetch the current checkpoint before submitting the corrected decision. Each notice includes a `message` string and can include a `code` string and `quiet` boolean. Notices are persisted and quiet by default. Supply `"quiet": false` for a visible notice.

A response requesting review can carry a structured token and role input.

```json
{
  "status": "needs_role",
  "opaqueToken": {"state": "waiting-for-review"},
  "role": "reviewer",
  "input": {"focus": "Verify that the acceptance criteria are met."}
}
```

## Host integration

- Construct `OrchestratorEngine` with an `AtomicFileStore`, a discovered `RunnerRegistry`, a workspace manager, a `RoleRouter`, and an async `roleExecutor`. The executor receives the common request fields, plus `role`, `model`, and `input`. Return JSON output. Supply `roleReplaySafe(model)` only for executors that can deduplicate or recover a result by `operationId`. An interrupted role without that assurance enters `operation_unknown`. Use the recovery ID to explicitly authorize one safe retry. Executor errors can use `code: "ROLE_NOT_STARTED"` when the adapter knows it never started the operation.
- `AtomicFileStore` resolves directory and file links when opened. Embedded writers in one process use the same commit queue when they point to the same state file. Use the shared scheduler when writing from multiple processes.
- `submitTask({ prompt, runnerId, mandate?, subscriptionKey? })` returns a queued ticket. `submitGoalDag({ runnerId?, mandate?, tasks })` accepts tasks with unique goal-local IDs, prompts, optional overrides, and optional `dependsOn` lists of local IDs. It returns a goal with a `ticketIds` map. A dependent starts after every prerequisite's first terminal outcome is `completed`. Failed and handed-back prerequisites propagate a `blocked` outcome.
- `routeMessage({ prompt, subscriptionKey?, runnerId?, mandate? })` creates a ticket for an unbound conversation or queues a followup for a bound ticket. The existing ticket's runner and mandate govern followup execution. Overrides supplied with a message apply if that message becomes a new ticket. In automatic subscription routing, handback atomically records `ticket.handback.promotedTicketId` and rebinds the subscription if it still points to the source. New messages with an explicit `ticketId` or `mode: followup` stay attached to their accepted ticket. Use `subscribe(key, ticketId)` to bind an existing ticket.
- `pump()` returns the number of operations dispatched as soon as they launch, with a default limit of two in flight. Background advancement is enabled by default and can be disabled with `autoPump: false`. Call `pump()` or `waitForIdle()` after reopening a store to resume pending work. `waitForIdle()` drains runnable work and returns if the remaining tickets require input or dependency resolution.
- Use `getTicket(id)` and `getGoal(id)` to inspect state. `getCheckpoint(ticketId)` reads the runner checkpoint for the committed token. `submitDecision(ticketId, decision)` queues one decision for a ticket awaiting human input. When a decision and a followup are both pending on a paused ticket, the decision goes first. Use `store.listNotices({ includeQuiet: true })` to include quiet notices.
- `RoleRouter` accepts an ordered `models` pool and optional `policies` by role. Each policy can specify `allowedModels`, `preferredModels`, `avoidSameModelAs`, and `strict`. An exclusion is checked against the latest assigned model of either role when the other role is routed. The default reviewer policy separates it from work. When possible, routing keeps a joint assignment available for unassigned roles connected by strict separation rules. Strict conflicts yield a violation. A relaxed conflict can yield a warning and an allowed fallback.
- Use one active engine per store file. The store serializes updates within a process and commits each snapshot by renaming a synced temporary file. Operation IDs support replay after interruption. The raw engine/store components require external coordination between processes. `createHost` provides an OS-owned store lease; the local service allows multiple remote clients to share that host. Windows preserves distinct store paths in case-sensitive NTFS directories.
- `createWorkspaceManager(root)` selects Git worktrees for Git checkouts and isolated snapshots for other directories. Git worktrees start at the source HEAD on first creation. Runner and role operations require the assigned ticket branch to stay checked out. The caller commits changes in the worktree and explicitly requests `merge(id)` and `remove(id)`. Removal retains the branch. Directory snapshots copy regular files and directories while skipping `.git` metadata, the root `.agent-orchestrator` directory, the workspace base, and symbolic links. Metadata names are matched regardless of letter case. Directory changes can be integrated by the caller. Workspaces are retained after ticket completion.
- Directory snapshot creation and removal resolve workspace-base aliases before using them. The base cannot resolve to the source directory or any of its ancestors. New snapshots record the resolved path and filesystem identity, so runner calls detect both redirected aliases and a replacement directory at the same path.
- New directory snapshots created by a host skip its configured state file and discovery descriptors in its configured service directory, including temporary writes and descriptors for other projects. Other project files in those directories are still copied.
- Before calling a Runner or a role in a Git worktree, the engine checks that its `.git` link points to administrative metadata in the source repository and links back to that worktree. New worktrees also record their filesystem identity. A damaged link, a worktree from another repository, or a replacement at the same path blocks the operation. Dependents waiting for the task's first success are blocked as well.

## Artifact and operation-budget extensions

Goal tasks can declare `exports: [{ name, path }]` and `imports: [{ from, artifact, to }]`. Imports must refer to declared exports of direct dependencies, using goal-local IDs. The engine publishes snapshots before a first completed outcome and materializes verified copies before the consumer start call. Publication identities are engine-owned, never taken from runner response fields. Workspaces remain isolated. File imports imply no Git merge. A separate producer `publishCommit: true` and consumer `integrate: [dependencyId]` prepare clean pinned commits in the consumer worktree before start; conflicts block execution. Neither mechanism changes the source checkout. See [artifact handoff](artifact-handoff.zh-CN.md) for limits, version pinning and recovery semantics.

`maxOperations` is an optional task/goal budget; the engine default is 200. New operations increment persisted `operationCount` before execution; persisted-operation replays do not increment it. Exceeding the budget blocks the ticket and emits an `OPERATION_LIMIT` notice. Ticket status keeps any active followup or decision still waiting to be sent to the Runner in `heldInputs`. This is host-side scheduling policy, not an additional runner transition or a token budget.

## Default client startup

CLI, stdio MCP and Cordis entry points automatically discover or launch a user-private detached scheduler. They do not require a separate `serve` terminal or manually copied credentials. Client disconnect does not shut down shared execution. `orch stop` requests a graceful drain; the next tool call restarts as needed. Explicit `serve`/`--connect` and `--standalone` remain advanced options. This changes default entry-point lifecycle, not the runner wire contract or raw embedded `createHost` API. See [startup and lifecycle](local-service.zh-CN.md).

## Durable per-ticket scheduling controls

`engine.controlTask({ ticketId, action: "pause" | "resume" | "cancel", reason?, requestId? })` is also exposed as `orch_control_task` through all hosts. Controls are host metadata, not new runner subcommands or request fields; persisted operations replay with exactly their original requests and IDs. New operations do not start while paused. Already dispatched operations settle before a pause/cancellation becomes effective, preserving the latest returned token/result. Resume never injects a decision or resets model separation / operation budgets.

Cancellation before the first completed outcome yields host status/outcome `cancelled` and blocks queued dependents. It archives queued followups/decisions instead of promoting them. Cancelling later followups preserves the original completed outcome and prior publications. Final cancellation metadata records the settling operation ID, kind and result status; it is not a rollback of that operation's effects. Stable request IDs are scoped to a ticket, deduplicate controls durably, and return current ticket state on replay without reapplying older intent. Reusing an ID with different action/reason fails atomically.

The host reads store versions 1–11. Task controls require at least v2. One-turn dispatch requires v3, role recovery and executor bindings require v4, pinned followups through `routeMessage` require v5, runner binding requires v6, Runner timeout recovery requires v7, and recovery from invalid or oversized Runner responses requires v8. A store binds to its physical workspace source in v9. The built-in host also binds it to the configured project root on its first state change in v10, including when multiple projects share a Git root. A prepared artifact publication upgrades the store to v11 so the scheduler can verify the pinned manifest on replay. Use a scheduler that supports the stored version. SPI 1.0 continues to work with existing runners. See [task controls](task-controls.zh-CN.md) and the [host adapter guide](host-adapters.zh-CN.md).
