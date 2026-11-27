# DeepSeek Harness Cordis bundle

This bundle targets DSH `>=0.2.1-rc.3 <0.3.0`. It provides the `agentOrchestrator` service and registers the same eight `orch_*` tools as the stdio host.

Keep the orchestrator checkout available and link the local bundle into the chosen profile. The linked entry point imports the common host from that checkout.

```sh
dsh plugin --profile web add link:/absolute/path/to/agent-orchestrator/hosts/dsh-bundle
```

Set `ORCH_ROOT` to the source checkout before starting the profile. Optionally set `ORCH_STORE` and `ORCH_RUNNERS` to use a custom store and runner manifests. Use `orch_list_runners` and submit a `simple-v3-mock` ticket to check the configuration.

Harness execution uses the configured host role executor. Set `ORCH_ROLE_COMMAND` to a JSON array containing an executable and arguments, and set `ORCH_MODELS` to at least two distinct model IDs. The subprocess reads one JSON role request on stdin and writes one JSON result on stdout. It runs in the ticket workspace and is responsible for using the requested model and making repeat execution safe by `operationId`. The same bundle can dispatch the OpenCode V1 executor via `ORCH_OPENCODE`.

For an embedded integration, call `ctx.get('agentOrchestrator').call(toolName, args)`. The bundle resolves its host lazily on the first tool call.

See the [DSH bundle installation guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md).
