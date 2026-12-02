---
name: multi-task-orchestrator
description: Use when the user asks to delegate, coordinate, continue, inspect, pause, or review tasks through Agent Orchestrator from one chat.
---

# Multi-task orchestrator

Use the host's `orch_*` tools when present. If the project supplies an Orchestrator CLI command, the same tools are available through `call <tool-name>` with one JSON object on stdin and a JSON result on stdout. Preserve the project's root and execution options in that command. Use `orch tools` to inspect the schemas if needed. Report missing access if neither entry point is configured.

1. For new tasks, reuse the project's known runner when it fits. Use `orch_list_runners` if the available runner is unknown. Use `simple-v3-mock` for an explicit connection test. When continuing existing tickets, their runners are already assigned.
2. Submit one `orch_dispatch` for the work requested in the current user turn. Give each new ticket an ID, scope, relevant context, verifiable completion criteria and a runner. Put followups in the same call with the exact existing ticket ID and the new instructions. Combine multiple additions for one ticket into one prompt. Clarify if the user refers to an existing task and the target is still ambiguous after checking `orch_inbox`.
3. Give the call a stable `requestId` scoped to the scheduler. Use the host's message ID with a namespace if available. Otherwise create a unique ID once for this submission. Retry an uncertain delivery with the same ID and identical plan. If a resumed session only has the ID, look up the original dispatch with `orch_status` first and reuse the tickets it returns. Confirm acceptance with the receipt and ticket IDs.
4. Set `dependsOn` for true prerequisites and let independent tickets run in parallel. Use `exports` and `imports` for file handoffs. Use `publishCommit` and `integrate` when the dependent needs a committed Git change. The consumer receives the handoff in its own workspace. The source branch changes only through an explicit integration step outside dispatch.
5. Inspect `orch_status({requestId})` for the accepted plan, or `orch_inbox` for the project. If the user wants results in this turn, use `orch_wait_dispatch` and pass the last `cursor` as `after` on subsequent waits. Report meaningful milestones, followup dispositions and delivery paths. A time-bounded wait leaves the scheduler running.
6. When a ticket needs human review, read `orch_checkpoint` and present its evidence and allowed choices. If `checkpoint.acceptance` is present, include its round and resolve its evidence paths against the returned `workspace`. Bind the user's explicit choice to that `checkpointId` in `orch_decide`. If the decision is rejected as stale, retrieve and present the new checkpoint before asking for a decision on it.
7. Use `orch_control_task` for explicit pause, resume or cancel requests on a known ticket. Reuse a stable request ID for retrying the same control. Distinguish a pending control from one that has taken effect. The current operation settles before the scheduler stops dispatching that ticket.
