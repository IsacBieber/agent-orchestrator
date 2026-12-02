# 在同一窗口暂停、继续或取消一个任务

“先停 A，B 继续”不等于关掉调度器。CLI、MCP、Cordis 共用 `orch_control_task`，只控制明确指定的 ticket。

## 在 Agent 会话里说

- “先暂停 A，B 照常做。” → 用已记录的 A ticketId 调用 `action: pause`。
- “继续刚才暂停的 A。” → `action: resume`。
- “A 不要了，取消。” → `action: cancel`。

这是 lead Agent 对用户意图的工具映射，不是后台自行猜测任何一句话的归属。缺少唯一目标时要先查 inbox / status，不能为了省一次澄清就误停其他任务。控制不经过普通 followup 队列，不会变成新的执行任务。

```json
{
  "ticketId": "A 的真实 ticketId",
  "action": "pause",
  "reason": "先处理另一个任务",
  "requestId": "当前消息的稳定 ID"
}
```

`reason` 和 `requestId` 可省略。有消息标识时建议提供稳定 requestId：同一 ticket 内，重试相同请求只返回**当前状态**，不会把历史意图再次施加到后来更新的状态上；相同 ID 换 action / reason 会报错。即使首次请求没有改变状态，也会保存去重凭据。它不是执行器副作用的 exactly-once 保证。

## 三个动作的准确含义

| 动作 | 没有已派发 operation | 已有已派发 / 待恢复 operation |
| --- | --- | --- |
| pause | 立即阻止新 operation，保留队列、检查点和预算 | 返回暂停请求，等当前 operation 提交结果后停在边界 |
| resume | 解除调度暂停，自动模式继续可运行工作 | 若只是暂停请求，可以撤回暂停；不能撤回取消 |
| cancel | 立即成为 cancelled，保留工作目录，不再推进 | 先成为 cancelling，等当前 operation 提交结果后成为 cancelled |

operation 在发给 Runner 或模型前持久化。重启后，Runner SPI 操作与支持安全重放的角色操作沿用原 `operationId` 恢复后再结算已有控制。其他角色操作进入 `operation_unknown`。如已有取消请求，调度器记录该操作结果不明并完成本地取消。

如果 Runner 调用超时、被系统信号终止、输出超限、成功退出却返回无效回执，或主动报告无法确认结果，票据保留原操作。派工里程碑报告 `runner_result_unknown`。状态和收件箱对调用超时使用 `runnerTimeout`，对其他回执错误使用 `runnerResultUnknown`。调度器等待用户 `resume` 或 `cancel`，重启也会保留这个等待状态。恢复使用原 `operationId` 和请求，沿用已计的操作预算。取消会记录该操作结果未确认。

原 Runner 配置缺失或变更时，`cancel` 可以就地结束等待恢复的操作。`cancellation` 保留原 `operationId` 并记录 `settledAs: runner_binding_changed`。已排队的取消在重启后同样会结算。

- 不强杀模型进程或进程树，不回滚已发生的文件写入、提交、远端操作或业务发布。一次 operation 可以包含工作区准备、Runner 调用和宿主产物处理；取消不是逐条 OS 命令的中断器。
- 实际状态仍是 Runner 的 queued/running/needs_role/awaiting_human 等；暂停是独立的调度控制，不伪造 Runner 检查点。inbox 用 `control: pausing / paused / cancelling` 区分请求和生效，最终取消用 `status: cancelled`。
- 收到取消后不会再派发新 operation。Runner 的当前返回值、opaque token 和错误仍保留；`cancellation` 记录请求、生效时间和当前 operation 的 `settledAs`。即使 settledAs 是 completed，也不能宣称此前没有执行或没有副作用。
- 暂停后，当前操作若失败/handback，或前置任务阻断该任务，积压输入归档为 `heldInputs`，不绕过暂停去自动派生替代任务；失败状态仍按实际结果报告，另做任务需明确新建。
- 暂停保留后续消息与已排队的人类决定；追加消息本身不会偷偷恢复任务。暂停已完成的 ticket 可阻止它的未来 followup，但不撤回它原来的成功。
- 取消把未消费的跟进消息、活动跟进和待派发决定归档到 `cancelledInputs`，不会自动新建替代任务。重复取消不重复归档，不重新执行。
- 已完成且没有待处理工作的 ticket 不能被“取消”改写历史；失败/blocked/handback/cancelled 也不能被 resume 伪装成重试。需要重新做时另建明确的新任务。
- resume 不是 approve。Runner 还在 awaiting_human 时，仍需用户明确选择并调用 `orch_decide`。控制不重置模型隔离策略、operationCount 或 maxOperations。

## 依赖、产物和收件箱

首次成功前取消一个前置任务，会阻断它尚未开始的后继；独立任务照常运行。整目标仍按 first-terminal outcome 聚合：有未完成节点时 active，所有节点首次成功才是 completed，否则 failed，不能把有取消的目标说成完成。

已成功过的任务如果只是后来 followup 被取消，其首次 completed outcome、已经发布的不可变引用和已交给消费者的输入不变，不去追溯撤销已经跑过的 DAG。

paused 且有待处理工作在 inbox 的 attention 中；尚有 operation 的 pausing / cancelling 在 active 中；最终 cancelled 进入 done（表示结束，不表示成功）。inbox 只汇总被取消的跟进数量，完整输入归档在 status 里。

## 核对结果不明的操作

角色进程可能已经写入文件或调用外部接口，但调度器尚无可信结果。收件箱和派工里程碑会报告 `operation_unknown`，并给出 `operationId` 和当前 `recoveryId`。依赖该首次结果的任务继续等待，其他票据可以运行。

确认原执行已经停止、重试安全后，可以用 `orch_retry_role({ticketId, recoveryId, reason})` 授权一次重试，沿用原操作 ID 和预算。一次新的不确定结果会生成新 `recoveryId`。可以取消票据并保留不确定记录。普通 resume 仅解除暂停。

恢复时如果发现原角色执行端已改动，调度器保留原操作并通知主会话。恢复原执行端配置后，再按当前恢复 ID 授权重试。等待期间依赖任务仍等原操作结果。

## CLI

```sh
node bin/orch.mjs --root "D:/project" pause TICKET_ID "先处理别的" --request-id msg-pause-001
node bin/orch.mjs --root "D:/project" inbox
node bin/orch.mjs --root "D:/project" resume TICKET_ID --request-id msg-resume-002
node bin/orch.mjs --root "D:/project" cancel TICKET_ID "需求取消" --request-id msg-cancel-003
node bin/orch.mjs --root "D:/project" retry-role TICKET_ID RECOVERY_ID "已核对，原执行已停，允许重试"
```

普通模式由共用后台调度器处理，无须另开窗口。`--standalone` 仍是显式排队和手动 `pump` 模式。`stop` 关闭整个项目的调度器，结算已派发的操作，把队列留给下次启动。

## 持久化和升级

首次有效使用 task control 时，存储在同一次原子提交中升至至少 v2。角色派发和恢复状态使用 v4。Runner 接口继续使用 SPI 1.0。回退时按 [SPI 文档中的状态版本](SPI.md#durable-per-ticket-scheduling-controls)选择相应备份并核实外部副作用。

升级代码前先让运行中的后台服务 `stop`，待其退出后再调用工具，避免仍在旧内存代码里的服务不认识新工具。窗口退出、服务重启不会自动解除暂停或丢失取消请求。当前没有自动通知订阅、全进程树取消或付费模型调用计费；这些边界不要宣传成已经实现。
