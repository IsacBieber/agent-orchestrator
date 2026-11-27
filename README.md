# Agent Orchestrator

Run multiple agent tasks with a persistent ticket store, per-ticket workspaces, and pluggable single-task runners. The engine schedules task dependencies, routes subscribed conversations and enforces role and model policies. Each runner manages its own files and advances through the [SingleTaskRunner SPI 1.0](docs/SPI.md) over JSON stdio. The CLI, MCP server and Cordis bundle use the same orchestration operations.

Requires Node.js 22+. Git provides worktrees for repository tickets. The Harness adapter requires Python 3.9+ and a source checkout containing Harness 2.2.2. No npm or pip dependencies are required.

## CLI quickstart

```sh
node bin/orch.mjs runners
node bin/orch.mjs submit --runner simple-v3-mock "Echo this task"
node bin/orch.mjs pump
node bin/orch.mjs status
node bin/orch.mjs checkpoint <ticket-id>
```

`submit` and `decide` queue work. `pump` drains runnable tickets and returns when they finish or pause. Use `--root` to select a source checkout, `--store` for an explicit store file, and repeat `--runners` to add discovery locations. When omitted, discovery uses the bundled runners. Hosts accept `ORCH_ROOT`, `ORCH_STORE`, and `ORCH_RUNNERS` as defaults (`ORCH_RUNNERS` uses the OS path-list separator). Run one active host process per store file.

## Agent Task Harness drop-in

Copy [the adapter's manifest and script](runners/agent-task-harness-2.2.2/) into [IsacBieber/Agent-Friendly-Repo-Structure](https://github.com/IsacBieber/Agent-Friendly-Repo-Structure), with the manifest at checkout root and the script beside `2_tools/harness.py`. Commit them and discover the new manifest using `--runners /path/to/source/runner.manifest.json`. See the [runner guide](runners/agent-task-harness-2.2.2/README.md) for the role output contract and repository setup.

Configure role execution with `ORCH_MODELS` (two or more comma-separated model IDs) and either `ORCH_ROLE_COMMAND` (a JSON array with a program and arguments) or `ORCH_OPENCODE` (an OpenCode V1 executable). A custom program consumes a JSON role request and returns JSON. For embedded hosts, pass `roleExecutor` to `createHost`. Keep role side effects replay-safe by `operationId`.

After the runner requests human input, use `checkpoint` to inspect the review. Use `decide <ticket-id> approve` for a PASS review, or `decide <ticket-id> reject "feedback"` to open a new input revision. Pump again to process the decision. An approval creates the release in its worktree. Commit the reviewed output and merge the ticket branch into the source checkout when ready.

## Host quickstarts

- **OpenCode V1.** Merge the local MCP snippet, copy the agents and skill into the source project, and select `orch-lead`. See the [OpenCode pack](hosts/opencode-pack/README.md).
- **DeepSeek Harness.** Link the [Cordis bundle](hosts/dsh-bundle/README.md) to the target profile, set `ORCH_ROOT`, and call `orch_list_runners` in that profile.
- **Other MCP clients.** Launch `node bin/orch.mjs --root /path/to/source mcp` as a stdio command. The server lists eight tools for runner discovery, task and goal submission, conversation routing, status, checkpoint, decisions and pumping.

## Verification

```sh
node --test tests/**/*.test.mjs
python -m unittest discover -s tests/runners -p "test_*.py"
```
