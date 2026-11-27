---
name: multi-task-orchestrator
description: Run isolated tasks or dependency graphs through the agent-orchestrator MCP server and handle human checkpoints.
---

# Multi-task orchestrator

1. Use `orch_list_runners` to pick a runner. Submit one job with `orch_submit_task`. Use `orch_submit_goal_dag` for multiple tasks, with unique local IDs and `dependsOn` for genuine prerequisites.
2. Record the ticket IDs or the goal ID. Use `orch_pump` to resume a persisted run, and `orch_status` to inspect progress. Supply a stable `subscriptionKey` to direct extra instructions through `orch_route_message`.
3. At `awaiting_human`, use `orch_checkpoint` to show the candidate, evidence and allowed decisions. Wait for the user to choose. Send their choice through `orch_decide`. Include their feedback with a rejection.
4. Report the terminal status and artifact or release path. Git integration is a separate action on the retained worktree.
