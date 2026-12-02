# Codex host pack

1. Replace the two absolute paths in [config.snippet.toml](config.snippet.toml) and merge the table into the target project's `.codex/config.toml`. If the Codex process cannot resolve `node` on its PATH, set `command` to the absolute path to Node.
2. Copy the [portable skill directory](../../skills/multi-task-orchestrator) into `.agents/skills/` in that project. Start a new Codex chat in the project and ask it to orchestrate a task, or invoke `$multi-task-orchestrator` explicitly.
3. For real work, add `"--project-config", "/absolute/path/to/orch.json"` before `"mcp"` to share the project's [runner and execution settings](../../docs/host-adapters.zh-CN.md#更换任务-runner-或角色执行端) with other hosts. The chat submits the plan to the project scheduler. Any configured executor can handle the work.

The sample uses Codex's [project-scoped stdio MCP configuration](https://developers.openai.com/codex/mcp/) and [repository skill discovery](https://developers.openai.com/codex/skills/).
