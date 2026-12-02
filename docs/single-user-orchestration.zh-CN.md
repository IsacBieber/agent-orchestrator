# 面向单人的多任务 Agent 编排：调研与落地设计

## 结论

**Orchestrator 管多个任务的生命周期，Harness 管一个任务的执行、证据与验收。** 聊天消息用请求 ID，任务用票据 ID，每一次已派发的操作用 operation ID。宿主将一句话转换成计划，调度器检查并一次提交，工作在独立工作区内推进。

```text
你：连续发消息 / 同时推进不同项目
                 ↓
宿主补丁（MCP / 原生工具插件 / JSON 子进程；理解意图）
                 ↓
Orchestrator 控制面
  同轮任务和跟进 → 持久回执 → Ticket / Goal DAG → 有界调度 → 收件箱和里程碑
                 ↓
Runner SPI（start / step / followup / decide / checkpoint，按需请求角色执行端）
                 ↓
单任务 Harness：冻结输入 → Gate → Work → Check → Review → Release
                 ↓
每个 Ticket 独立 worktree / 目录 + 可恢复的运行记录
```

每个执行端只需要自己的任务卡和上下文引用。可插拔的入口、Runner、角色执行端通过[接入契约](host-adapters.zh-CN.md)连接。

## 调研依据

### DeepSeek Super-agent 原型与 Harness

DeepSeek 的 `dsh-superagent` 公开原型监听一个 GitHub 仓库，也可接飞书。核对版本为 `8c32a9dc`。项目明确将公开版本定位为研究原型。 [官方公开原型](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)

- 原型将外部事件规范化并去重，依据来源和授权决定是否送给 Router。Router 可新建任务、附到已有任务、忽略或停止。创建票据、授权范围和首个执行分派在同一个事务内提交，随后启动 worker。 [事件入口](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc/src/core/intake.ts#L19)、[Router 工具](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc/src/app/tools/main.ts#L88)、[票据事务](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc/src/core/tickets.ts#L32)
- 任务拥有固定的 worker 会话和目录，重试产生新分派。原型分别记录事件接收、投递到会话、会话消费及执行结果，按确定性状态生成面向人的关注列表。 [会话恢复](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc/src/app/sessions.ts#L138)、[投递去重](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc/src/app/delivery.ts#L26)、[关注分类](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc/src/core/stage.ts#L9)
- 更新的 Harness 上游（`841f76d3`）中，Agent Teams 提供共享任务板、依赖和版本检查，通信由普通 subagent 控制负责。团队成员共享 checkout，写入范围用于协调。Harness Workflow 提供单次调用中的 `agent`、`parallel`、`pipeline`。 [Agent Teams](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3/docs/subsystems/agent-team.md)、[Workflow](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/workflow/workflow/README.md)

本项目借鉴稳定身份、持久接收和面向人的状态投影。当前的 worker 由 Runner/执行端驱动。外部事件监听、永久 worker 聊天会话与渠道通知可以经宿主补丁提供。研究原型的 GitHub/飞书流程未接入本项目。

### Claude：Subagents / Agent Teams / 多 Agent Research

一手来源（本次直接读取网页）：

1. [Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams)
2. [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)
3. [Anthropic：How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
4. [Claude Code Dynamic Workflows](https://code.claude.com/docs/en/workflows)

Subagent 适合目标清晰并向主会话回传结果的分支。Team 适合持续交换发现、共享任务板和并发认领。动态工作流由模型写脚本、运行时执行并行或流水线，保存的结果可在条件满足时复用。针对本项目，把一次性意图理解留给宿主，把依赖约束和重放交给运行时。

对本项目有用的原则：

- 只并行真正独立的工作；同文件、强依赖修改优先串行或隔离。
- 派工携带清晰目标、边界、验收条件、必要上下文，而非整段主会话。
- 大产物保存在文件中，控制面传引用和摘要，减少重复传递与上下文污染。
- 定期 checkpoint，故障后从已提交状态续接，不从头重新消耗模型成本。
- 多 Agent 有明显 token / 协调开销；不把“Agent 更多”当作优化指标。

网页描述会随版本变化，本报告不把特定版本的队友恢复、嵌套或模型限制固化成自家 SPI 契约。

### Codex 和 OpenCode

Codex 的原生子代理使用独立线程，也提供 MCP、Skill 和显式线程接口。OpenCode 用角色文件和独立子会话委派，再由主会话取得结果。两者都适合从单一聊天入口启动任务，并展示子任务结果。宿主角色和会话接口具有版本差异，公共接入只需要标准工具注册。OpenCode 随仓库提供的执行器以 V1 CLI 为目标，V2 的 MCP 入口和执行端按其迁移说明另行配置和验证。 [Codex Subagents](https://developers.openai.com/codex/multi-agent/)、[Codex MCP](https://developers.openai.com/codex/mcp/)、[OpenCode Agents](https://opencode.ai/docs/agents/)、[OpenCode V2 迁移](https://opencode.ai/docs/migrate-v1/)

## 本地项目审计

### 已经做对的部分

- Orchestrator 已有持久 Ticket、Goal DAG、订阅路由、并发槽位、公平轮转。
- operationId 在调用前保存，重开引擎可沿原 operationId 重放。
- 每票据独立 worktree / 目录，runner SPI 隐藏单任务内部状态。
- role router 支持 Work 与 Reviewer 模型隔离；不由 Orchestrator 替 Check 宣告成功。
- CLI / MCP / Cordis 共享工具实现，不需要另写三套调度器。
- Structure/Harness 已有冻结输入、封存产物、证据、独立检查、决定绑定和不可变 release。

只读核对的本地 Structure `2_tools/harness.py` 与仓库的 2.2.2 fixture 哈希一致。当前 adapter 验证冻结输入、候选与证据的完整性，按需求核对通过证据，要求不同模型复核，最后按人工决定发布。Check 提供的命令和结果需要真实验证来支持。便携 Skill 的机器回执、逐项复核和外部操作批准属于另外的工作流契约。 [Structure 仓库](https://github.com/IsacBieber/Agent-Friendly-Repo-Structure)、[现有 Runner 说明](../runners/agent-task-harness-2.2.2/README.md)

### 既有消息入口和收件箱

| 能力 | 行为 |
|---|---|
| 显式新任务 | `mode: new`，不会因同会话而混入旧任务 |
| 显式补充 | `mode: followup` + ticketId / subscription；无有效目标就报错 |
| 兼容入口 | `mode: auto` 保留原有订阅路由 |
| 指定旧任务 | `ticketId` 优先于当前会话绑定，避免任务 B 抢走给 A 的补充 |
| 接收去重 | messageId + subscription scope，在同一次 store 更新中写回执和任务变更 |
| 重投冲突 | 同一消息 ID 携带不同请求时报错；不默默忽略用户的新内容 |
| 总览 | `inbox` / `orch_inbox`：需关注、执行中、排队、完成 |
| 并发控制 | 宿主参数、环境变量和 CLI 暴露已有引擎 maxConcurrency |
| 可追踪时间 | 新票据有创建时间，执行提交 / 接收补充时更新更新时间 |

新字段是 version-1 状态的增量扩展，旧状态无 messageReceipts / 时间戳也能读取。

注意：这不是 DSH 那种完整 queued→delivered 邮箱实现。这里的回执只证明 Orchestrator **接受并路由了输入**；followup 留在队列里直到 runner 可以处理。receipt 中的 ticketId 是最初接收对象，不保证是 handback 之后的最新替代票据。回执不是审计事件流，也还没有压缩/清理策略。

### 新版一轮派工和接入边界

| 能力 | 行为 |
| --- | --- |
| 接收计划 | `orch_dispatch` 一次保存这轮的新任务 DAG、精确旧票据补充和幂等回执。无效项使整批提交失败。 |
| 查询进度 | 按 `requestId` 查看自己的票据和补充处置。`orch_wait_dispatch` 以短时等待和游标返回人工关注、暂停、结束等里程碑。 |
| 处理变更 | 显式补充绑定原票据。原票据关闭时记录退回或保留，用户可据此明确安排新任务。 |
| 绑定验收 | 受新版派工管理的票据，审批需要提交人工实际看过的 `checkpointId`。新的候选有新的 ID。 |
| 宿主适配 | MCP、ESM 工具注册、JSON 子进程共用目录、参数 schema 和调度状态。Cordis 是薄补丁实例。 |
| 角色执行 | 本地配置可把不同允许的模型映射到不同执行端。重放按原模型、operation ID 和执行端绑定进行。 |

这三类补丁均独立配置，宿主补丁负责工具，Runner 补丁负责单任务流程，角色执行桥负责模型过程。工作区、依赖、审查状态由当前调度器持有。 [接入契约与例子](host-adapters.zh-CN.md)

### 明确没有解决的风险

1. **单机宿主所有权已补上，使用范围仍有限。** `createHost` 取得独占 OS lease，默认入口自动发现/后台启动常驻服务，让多个 CLI/MCP/Cordis 客户端共享引擎，无须第二个窗口或复制令牌，第二个本地宿主会拒绝启动。原始 store/engine 基础组件、多机共享存储、硬链接/命名空间隔离不在保护范围；详见[服务指南](local-service.zh-CN.md)。
2. **数据交接必须显式声明，Git 集成必须显式声明。** DAG 已支持按名称 exports/imports，哈希快照会复制到下游独立工作区；单纯 dependsOn 仍只表达先后。另有 publishCommit / integrate 将干净的固定 SHA 合并到下游独立 worktree，冲突中止并进入 attention；不会自动更新源分支，也不能把合并成功等同于集成验收。见[交接指南](artifact-handoff.zh-CN.md)。
3. **操作可重放不等于外部副作用 exactly-once。** 模型、发布 API、发送消息等仍需 executor 按 operationId 缓存、查询或业务幂等。未知是否执行成功时不能盲目重试。
4. **followup 在操作边界消费。** 暂停和取消在当前操作结算后生效。实时 steer 和进程树抢占需要执行端提供单独的能力。
5. **待处理事项可从收件箱和派工里程碑查询。** 等待由当前宿主回合发起，跨回合推送和服务端通知队列仍是可选后续能力。
6. **没有把“当前会话不需审批”偷换成全产品的自动批准。** Harness 的验收与发布规则原样保留；若未来做自动通过，应显式配置、绑定有效证据，不能无条件伪造 Human Decision。
7. **目前按 source root 组织 store / workspace。** 多项目的统一 UI 可先聚合多个本地宿主，不要假装一个票据已经能自由选择任意仓库。

## 推荐交互

用户说：

- “帮我修 A；另外调研 B” → 一次 `orch_dispatch` 中的两个独立任务。
- “刚才那个 A，再加一条验收要求” → `orch_dispatch` 的 `followups` 指向 A 的 ticketId。
- “看看目前哪些要处理” → inbox，先呈现 attention，再 active / queued。
- “A 做完后，根据产物做 C” → 建 DAG 的同时明确数据交接；用 exports/imports 指定文件，或 publishCommit/integrate 指定 Git 代码版本，不能只连一条边。

意图可以由宿主模型理解，但创建/续接、消息身份和状态转换必须由确定性代码落实。没有足够上下文时，不应随意把补充塞给“最近活跃 Agent”。同一会话绑定只是一条默认路由，不是任务所有权或权限边界。

## 落地状态与后续优先级

### P0：单宿主写入与持续服务（本次已落地单机版本）

已增加 OS 管理的独占 lease、带令牌的 loopback 常驻服务、CLI/MCP/Cordis 代理和宿主关闭生命周期；默认入口进一步自动发现/后台启动该服务，客户端退出不带停其他任务，支持 stop 收尾和崩溃后按需重启。serve/--connect 仅保留为高级用法。不依赖 PID 文件或强抢过期锁。真实子进程测试覆盖双进程竞争、强杀后重新取得所有权和原 operationId 恢复；多客户端测试覆盖消息接收去重。接收去重不代表外部副作用恰好一次。未安装开机自启、未提供手机跨网连接、未监管孤儿进程。见[服务指南](local-service.zh-CN.md)。

### P1：DAG 产物交接与显式 Git 集成门禁（已落地）

已区分控制依赖和产物依赖，实现 operation 绑定的首次完成快照、manifest/逐文件哈希、来源固定、下游安全复制和 SPI/角色 inputs。目录与 Git worktree 三阶段链路、篡改、冲突、路径逃逸、重启重放均有回归。另行实现了干净提交的 operation 绑定发布、按固定 SHA 串行合并到下游 worktree、冲突中止和来源追踪。测试覆盖双生产者验证、冲突不损坏源分支，以及 merge 完成但 journal 未提交时恢复。主分支发布、真实业务验证仍由显式流程控制，不能强推覆盖。

### P2：长任务控制、预算与回传

- 取消、重试、暂停需要持久状态与 executor 取消协议，不能只改一个 status 字段。
- 已实现持久 operation 次数预算，默认每票据 200 次；耗时、精确 token / 金额预算尚未实现。
- 派工等待已有基于最新状态的里程碑游标。跨回合通知、已读状态和可重放事件序列需要独立设计。
- 历史归档、receipt 保留策略、快照损坏恢复。

### 正确性边界与复现

| 环节 | 当前保证与边界 |
| --- | --- |
| 接收计划 | 票据、显式补充与接收回执在同一份状态提交。同 ID 同内容取回原回执，参数冲突会拒绝。明确的票据 ID 保护补充目标。 |
| 重启恢复 | 已派发的操作恢复时沿用原 `operationId`。外部动作是否只产生一次效果取决于执行端能否按该 ID 去重或查回结果。 |
| 验收与交接 | 决定绑定本轮检查点，产物按固定版本和哈希交接。Harness 核对需求覆盖和证据完整性。检查命令的实际执行仍依赖受信任的验证器。 |

本地故障注入让模拟执行端先记录一次副作用，再强制结束调度器进程。重启后，同一 `operationId` 在日志中出现两次。该实验覆盖进程崩溃窗口，复现只写临时文件。

调度器已对未确认结果的角色操作启用 `operation_unknown` 恢复门槛。经验证支持安全重放的执行端可配置 `replaySafe`。可幂等的外部接口使用 `operationId` 作为幂等键。有查询能力的接口在恢复时先对账。其他情况交给人工核对并按当前恢复 ID 明确授权一次重试。 [恢复操作说明](task-controls.zh-CN.md#核对结果不明的操作) · [AWS 幂等重试设计](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)

单任务验证应由受信任的进程记录命令、工作目录、退出码、日志哈希和被验收的候选版本。模型复核可以在这些记录上逐项判断需求是否满足。

### P3：可选团队协作

先让 Runner 内部使用 DSH / Claude 原生团队能力；只有真实出现跨任务持续协商需求时，再考虑 Orchestrator 级 peer mailbox。简单任务可以只用一个执行者，复杂任务仍复用 Harness 的 Work/Check 证据链。

## 验证范围

本地自动测试覆盖 Runner SPI、DAG、worktree、隔离的双执行端、原生宿主和子进程宿主目录一致、MCP 等待时仍可提交决定、Cordis 工具注册、重启重放、无效批次回滚、补充去重和抗过期审批。Harness 集成使用与本地 Structure 文件哈希相同的 2.2.2 fixture、真实 Python Runner 和隔离仓库，角色进程使用本地模拟。

没有用真实付费模型做端到端验证。已经测试同机双进程经 createHost 的所有权排斥与常驻服务接入，但不保证绕开该入口的原始 store 写入、多机共享文件系统或外部副作用恰好一次。产物交接已有自动回归；前端、自动更新主分支、进程树监管和真实付费模型验证仍未实现。

## 后续落地：单任务控制

已增加 `orch_control_task` 和 CLI pause/resume/cancel：调度控制持久化，已派发操作先提交结果，其他任务继续；取消不会把积压跟进自动提升成新任务，稳定 requestId 防止旧请求重试覆盖新意图。恢复不等于 Harness approve，也不重置预算。首次使用控制原子升级到 store version 2，旧宿主拒绝而不忽略控制；仍能读取既有 version-1 状态，SPI 保持 1.0。详见[任务控制](task-controls.zh-CN.md)。完整进程树取消、通知订阅和实际 token/费用预算仍未实现。
