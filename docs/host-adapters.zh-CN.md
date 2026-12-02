# 接入任意 Agent 宿主和执行端

主会话负责理解用户这一轮的意图，调度器负责持久路由、依赖、运行状态和回执，Runner 负责单个任务的流程和验收。一个配置好的项目可以从多个宿主窗口使用同一个调度器。更换聊天宿主或角色执行端时，依赖、收件箱和验收继续走同一套接口。

## 宿主补丁

| 宿主能提供的能力 | 接入方式 |
| --- | --- |
| 本地 stdio MCP | 注册命令 `node /path/to/agent-orchestrator/bin/orch.mjs --root /path/to/source mcp`。宿主读取 MCP 工具及服务说明。 |
| Node 或兼容 ESM 的原生插件 | `createHostAdapter` 提供工具名、描述、参数 schema、调用和关闭方法。接到本宿主的工具注册即可。 |
| 能运行本地子进程 | `node …/bin/orch.mjs tools` 输出版本、工具目录和主会话提示。用 `node …/bin/orch.mjs --root /path/to/source call <tool-name>` 将一个 JSON 参数对象写入 stdin，从 stdout 读取 JSON 响应。执行失败返回非零退出码和 stderr。 |

三种方式使用相同的工具目录和项目配置。注册工具或列目录时保持空闲，首次有效调用才会连接项目的调度器。可以把[通用 Skill](../skills/multi-task-orchestrator/SKILL.md)放到宿主自己的技能目录，或者将目录里的 `instructions` 加到主会话提示中。

stdio MCP 的每条 UTF-8 JSON-RPC 消息上限为 1 MiB。超限的一整行会被丢弃，连接会继续处理下一条消息。
请求 ID 使用字符串或 JavaScript 安全整数。复用仍在等待的 ID 会返回请求错误，原请求的取消通知继续按原 ID 生效。[MCP 消息规范](https://modelcontextprotocol.io/specification/2025-11-25/basic#messages)

原生插件接口的最小示例。`registerTool` 由目标宿主提供，字段名和 JSON 结果封装按它的 SDK 转换。

```js
import { createHostAdapter } from 'agent-orchestrator/host';

const port = createHostAdapter({ root: '/path/to/source' });
for (const tool of port.listTools()) {
  registerTool({ ...tool, execute: args => port.call(tool.name, args) });
}
// Supply port.instructions as session guidance where the host supports it.
onUnload(() => port.close());
```

这里的 `protocolVersion: 1` 是工具目录和原生端口的版本。MCP 会按协议握手，Runner 使用另一份 [SPI 1.0](SPI.md)。`port.close()` 会结束该客户端等待派工进展的请求，票据仍由调度器管理。DeepSeek Harness 的 [原生适配](../hosts/dsh-bundle/README.md)可通过本地 overlay 或 profile bundle 加载。[Codex 项目配置](../hosts/codex-pack/README.md)和 [OpenCode V1/V2 配置](../hosts/opencode-pack/README.md)提供 stdio 模板。其他支持 stdio MCP 的宿主可以复用同一条 server 命令。

## 从一句话到稳定回执

用户可以在同一窗口说「编排 A 和 B，同时给任务 C 加一项验收要求」。宿主为 A、B 生成有明确范围和验收条件的任务卡，为 C 找到准确的票据 ID，再一次调用 `orch_dispatch`。

```json
{
  "requestId": "example-host:chat-42:turn-17",
  "runnerId": "configured-runner",
  "tasks": [
    { "id": "a", "prompt": "分析 A，并记录可复现的验证条件。" },
    { "id": "b", "prompt": "独立完成 B，并验证其边界条件。" }
  ],
  "followups": [
    { "ticketId": "replace-with-c-ticket-id", "prompt": "增加空输入的验收项。" }
  ]
}
```

- `requestId` 在项目调度器内唯一。同一 ID 与同一参数返回最初回执。同一 ID 携带不同内容会报错。提交了部分无效内容时，整批恢复到提交前的状态。
- 如果接续的窗口只拿得到原消息 ID，先用 `orch_status({requestId})` 找原派工。查到后继续跟踪已有票据。明确查不到时再提交计划，遇到连接错误则先恢复连接。
- `tasks` 可包含 `dependsOn`、`imports`、`exports`、`integrate` 等原有 DAG 字段。纯补充的请求可以只传 `followups`。每条补充绑定一个明确的票据，同一请求对同一票据的多条要求写在同一个 `prompt` 内。
- 用 `orch_status({requestId})` 读取这一批任务及补充的处置结果。补充可从 `queued` 进入 `in_progress`，随后记录完成、失败、取消、退回或保留。目标票据因其他原因关闭时，待处理的显式补充保留在该票据上。
- 活跃回合可调用 `orch_wait_dispatch({requestId, after, timeoutMs})`。用最新的 `cursor` 作为 `after` 避免重复播报。每次最多等待 15 秒，调度器在相关状态落盘后报告可行动的验收、暂停、任务结束或整批结束。`settled` 表示这一批已有处置结果，查看各任务的 `outcome` 和各补充的 `status` 确认成功。状态快照与游标可在新宿主窗口用同一个 `requestId` 恢复。
- MCP 客户端可发送 `notifications/cancelled` 来结束正在等待的 `orch_wait_dispatch` 请求。已派发的任务仍按原计划执行。
- 调度器因落盘等故障停止派工时，尚未结束的请求会在 `orch_wait_dispatch` 和 `orch_status` 中返回 `schedulerError`。等待立即结束，回执保留最后一次成功保存的进度。调度器恢复后用相同的 `requestId` 查询。
- `runner_binding_changed` 表示票据的 Runner 配置与原始执行绑定不符。原操作和验收状态会保留。恢复原 Runner 配置并重启调度器后，沿用原票据和 `operationId` 继续。也可以取消票据，保留中断操作的记录。
- `runner_result_unknown` 表示 Runner 调用超时、输出超限、回执无效或主动报告结果无法确认，操作可能已经执行。票据在收件箱的 attention 中等待处理。通过 `orch_control_task` 的 `resume` 用原 `operationId` 恢复，或用 `cancel` 放弃后续执行。
- 如果 `orch_decide` 返回前连接中断，使用同一个 `checkpointId` 和相同决策重投，调度器会返回票据当前状态。更改决策内容前，先获取当前检查点。
- 有人工验收时，用 `orch_checkpoint` 获取证据、票据的 `workspace` 和 `checkpointId`。Harness 返回的证据路径相对于该工作区。用户明确决定后，将该 ID 一起交给 `orch_decide`。新版派工创建或补充过的票据要求绑定检查点，过期的决定会被拒绝。`waiting_for_prior_review` 表示这条补充排在另一轮复核之后，所显示的检查点属于前序工作。

接收回执证明结构化计划已保存。实际处理进度由调度器和 Runner 的状态提供。补充在可消费的操作边界执行。宿主在回合内可以等待里程碑，离开回合后可用状态查询恢复。

CLI 可用 `dispatch <dispatch.json>` 提交同一份数据，随后用 `status --request-id <id>` 或 `call orch_wait_dispatch` 查询。

## 更换任务 Runner 或角色执行端

多个宿主可显式引用同一份项目配置。把 `--project-config /path/to/orch.json` 加到各 stdio 或 CLI 命令里。原生插件传入 `createHostAdapter({root, projectConfig: '/path/to/orch.json'})`，DSH 可在 bundle 配置中传同名字段。相对的配置文件路径从 source root 查找，文件内的路径从配置文件所在目录查找。

```json
{
  "runners": ["./runner.manifest.json"],
  "roleBackends": "./role-backends.json"
}
```

让所有用于首启的宿主都引用它，调度器从哪个窗口启动都使用同一份 Runner 和执行端清单。只有显式选择的本地配置会被加载。

要接一套会自己驱动任务状态的 Harness，实现 [SingleTaskRunner SPI](SPI.md) 并提供 `runner.manifest.json`。配置 `--runners` 即可发现，派工按 `runnerId` 选择。现有 [Agent Task Harness 2.2.2 适配器](../runners/agent-task-harness-2.2.2/README.md)接入已封存的需求、检查、复核与人工发布。

要接一套只执行某个角色的 Agent CLI/SDK，写一个小的 stdio 桥接程序。它在票据工作区内接收一份 UTF-8 JSON，按 `role`、`model`、`input` 和 `mandate` 执行，向 stdout 输出一个 UTF-8 JSON 结果。把日志放 stderr，并按 `operationId` 管理重试。接入通用命令 `ORCH_ROLE_COMMAND`，或者在同一个调度器里用 `--role-backends FILE` / `ORCH_ROLE_BACKENDS` 分别配置多个执行端。

```json
[
  {
    "id": "implementation-agent",
    "command": "node",
    "args": ["/path/to/implementation-bridge.mjs"],
    "models": ["provider-a/work-model"]
  },
  {
    "id": "review-agent",
    "command": "python",
    "args": ["/path/to/review_bridge.py"],
    "models": ["provider-b/review-model"]
  }
]
```

表内一个模型 ID 对应一个执行端。默认按表顺序选模型，可用 `ORCH_MODELS` 指定子集和优先顺序。同一调度器使用一种执行配置。执行端文件相对 source root 查找，带目录的 `command` 相对配置文件解析，子进程 `args` 按原值传递。执行中的角色操作会固定模型和执行命令身份。已记录的绑定改变时，调度器拒绝执行并保留原因。业务层重放仍由桥接程序处理。

角色结果未落盘就中断时，默认进入 `operation_unknown`。模型或桥接退出后给不出可信结果时也进入该状态。只有具备按 `operationId` 去重或恢复结果能力的执行端，才可在自己的条目上配置 `"replaySafe": true`。调度器只自动重放派发时和恢复时都声明支持安全重放的操作。其余情况由主会话报告 `uncertainRole`，用户核对后可用 `orch_retry_role` 或取消。 [恢复操作说明](task-controls.zh-CN.md#核对结果不明的操作)

升级已在使用的项目时，用原有 `stop` 命令完成调度器切换。历史 store v1–v3 可以直接读。首次接受 `orch_dispatch` 后存储至少为 v3，有已派发角色操作或记录其恢复状态时升为 v4。Runner SPI 仍为 1.0。
