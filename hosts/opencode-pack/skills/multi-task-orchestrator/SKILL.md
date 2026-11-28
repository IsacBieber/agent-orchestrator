---
name: multi-task-orchestrator
description: Run isolated tasks or dependency graphs through the agent-orchestrator MCP server and handle human checkpoints.
---

# Multi-task orchestrator

1. Use `orch_list_runners` to pick a runner. Submit one job with `orch_submit_task`. Use `orch_submit_goal_dag` for multiple tasks, with unique local IDs and `dependsOn` for genuine prerequisites.
2. Record the ticket IDs or the goal ID. Use `orch_inbox` for the compact attention/active/queued/done overview, `orch_status` for detail, and `orch_pump` to resume a persisted run. Route extra instructions with `orch_route_message`: use `mode: new` plus `runnerId` for an independent task, or `mode: followup` plus the intended `ticketId` for a continuation. Do not assume every message in one conversation belongs to the same task. Supply a stable `messageId` and optional `subscriptionKey`; retry the identical request with the same ID after uncertain delivery. A followup queues input, not a decision or live interruption.
   A plain DAG edge orders execution only. For file handoff, declare producer exports and consumer imports (from a direct dependency), with an explicit local target. The host verifies snapshots and blocks conflicting destinations. For committed code from Git-aware runners, explicitly request publishCommit on producers and integrate on their direct dependent. The host serializes merges only in the consumer worktree, blocks conflicts, and starts verification afterward; it never silently updates the source branch. Read request.inputs in role execution, and do not overwrite producer snapshots. Task maxOperations budgets bound runaway workflows; inspect OPERATION_LIMIT before creating replacement work. The configured MCP entry automatically starts/discovers the shared scheduler. Do not tell users to launch a second terminal, copy a service token or run serve first. All writers must use that shared host; do not open its JSON store from another engine.
3. At `awaiting_human`, use `orch_checkpoint` to show the candidate, evidence and allowed decisions. Wait for the user to choose. Send their choice through `orch_decide`. Include their feedback with a rejection.
4. Report the terminal status and artifact or release path. Git integration is a separate action on the retained worktree.
