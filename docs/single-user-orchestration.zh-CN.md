# 面向单人的多任务 Agent 编排：调研与落地设计

## 结论

不重写成通用多租户平台，也不把每条消息都转换成一个 Agent Team。

保留两层：**Orchestrator 管多个任务的生命周期；Harness 管一个任务的执行、证据与验收。** 聊天消息、任务、Agent 实例是三种不同的身份。用户只有一个，不代表只有一个任务；一个任务也不要求只有一个 Agent。

```text
你：连续发消息 / 同时推进不同项目
                 ↓
宿主入口（CLI / MCP / DeepSeek Cordis；理解意图、提供稳定消息 ID）
                 ↓
Orchestrator 控制面
  显式路由 + 消息接收回执 → Ticket / Goal DAG → 有界调度 → 任务收件箱
                 ↓
Runner SPI（start / step / role / followup / decide / checkpoint）
                 ↓
单任务 Harness：冻结输入 → Gate → Work → Check → Review → Release
                 ↓
每个 Ticket 独立 worktree / 目录 + 可恢复的运行记录
```

这里的“消息中心”是可靠的任务入口与状态汇总，不是让所有 Agent 共享完整聊天记录、随意互发消息的聊天室。

## 调研依据

### DeepSeek Harness：本机源码与文档

来源：`D:/EGG/deepseek-harness`，remote 为 `https://github.com/deepseek-ai/deepseek-harness.git`，本次查看 commit `183f08e`。这是**本地快照结论，不声称是远端最新版**。用户提到的 “super agent” 名称不够确定；本次实际核对的是 subagent 和实验性 Agent Teams，不将两者冒称为同一产品功能。

- [Agent Teams 文档](https://github.com/deepseek-ai/deepseek-harness/blob/183f08e/docs/subsystems/agent-team.zh.md)：Lead 持久 roster、共享 DAG、带 revision 的 compare-and-set 更新、持久 mailbox。
- [Subagent 文档](https://github.com/deepseek-ai/deepseek-harness/blob/183f08e/docs/subsystems/subagent.zh.md)：可插拔提供方、单次执行与可继续会话分开、不支持的能力明确拒绝，不能静默降级。
- mailbox 先持久化 queued message，目标持久化 pending inbox / 用户消息后再确认送达；目标保留 source identity 去重。**接收、投递、执行完成是不同事实。**
- 任务 writeScopes 是提示性范围，不是文件锁。共享 checkout 的冲突问题不能只靠任务板解决。

适合借鉴：稳定身份、持久接收回执、明确的能力边界、恢复后续接。当前项目已有 Cordis 插件入口，应复用而不是再复制一个 DSH Agent Teams 系统。

### Claude：Subagents / Agent Teams / 多 Agent Research

一手来源（本次直接读取网页）：

1. [Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams)
2. [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)
3. [Anthropic：How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)

关键区别：Subagent 适合目标清晰、完成后向主 Agent 汇报的侧任务；Team 适合独立上下文之间持续交换发现、认领共享任务的协作。Research 的 orchestrator-worker 模式尤其适合宽度优先的独立研究，不代表紧耦合代码修改也能等比例受益。

对本项目有用的原则：

- 只并行真正独立的工作；同文件、强依赖修改优先串行或隔离。
- 派工携带清晰目标、边界、验收条件、必要上下文，而非整段主会话。
- 大产物保存在文件中，控制面传引用和摘要，减少重复传递与上下文污染。
- 定期 checkpoint，故障后从已提交状态续接，不从头重新消耗模型成本。
- 多 Agent 有明显 token / 协调开销；不把“Agent 更多”当作优化指标。

网页描述会随版本变化，本报告不把特定版本的队友恢复、嵌套或模型限制固化成自家 SPI 契约。

## 本地项目审计

### 已经做对的部分

- Orchestrator 已有持久 Ticket、Goal DAG、订阅路由、并发槽位、公平轮转。
- operationId 在调用前保存，重开引擎可沿原 operationId 重放。
- 每票据独立 worktree / 目录，runner SPI 隐藏单任务内部状态。
- role router 支持 Work 与 Reviewer 模型隔离；不由 Orchestrator 替 Check 宣告成功。
- CLI / MCP / Cordis 共享工具实现，不需要另写三套调度器。
- Structure/Harness 已有冻结输入、封存产物、证据、独立检查、决定绑定和不可变 release。

另一个本地 Structure 仓库存在未提交改动，本次只读调研，未修改或覆盖。

### 本次已落地：可靠消息入口和收件箱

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

### 明确没有解决的风险

1. **单机宿主所有权已补上，使用范围仍有限。** `createHost` 取得独占 OS lease，默认入口自动发现/后台启动常驻服务，让多个 CLI/MCP/Cordis 客户端共享引擎，无须第二个窗口或复制令牌，第二个本地宿主会拒绝启动。原始 store/engine 基础组件、多机共享存储、硬链接/命名空间隔离不在保护范围；详见[服务指南](local-service.zh-CN.md)。
2. **数据交接必须显式声明，Git 集成必须显式声明。** DAG 已支持按名称 exports/imports，哈希快照会复制到下游独立工作区；单纯 dependsOn 仍只表达先后。另有 publishCommit / integrate 将干净的固定 SHA 合并到下游独立 worktree，冲突中止并进入 attention；不会自动更新源分支，也不能把合并成功等同于集成验收。见[交接指南](artifact-handoff.zh-CN.md)。
3. **操作可重放不等于外部副作用 exactly-once。** 模型、发布 API、发送消息等仍需 executor 按 operationId 缓存、查询或业务幂等。未知是否执行成功时不能盲目重试。
4. **followup 不是实时 steer。** 运行中角色不会被本次输入中途打断，Runner 到可接受阶段后才消费；没有提供取消和抢占 API。
5. **收件箱是只读投影。** 未增加实时通知、已读游标、Web UI，也未把任何模型的自报进度当作完成凭证。
6. **没有把“当前会话不需审批”偷换成全产品的自动批准。** Harness 的验收与发布规则原样保留；若未来做自动通过，应显式配置、绑定有效证据，不能无条件伪造 Human Decision。
7. **目前按 source root 组织 store / workspace。** 多项目的统一 UI 可先聚合多个本地宿主，不要假装一个票据已经能自由选择任意仓库。

## 推荐交互

用户说：

- “帮我修 A；另外调研 B” → 两个 `new` Ticket，独立执行。
- “刚才那个 A，再加一条验收要求” → 明确 A 的 ticketId，`followup`。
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
- 通知事件序号 + 客户端已读游标；只在需关注、完成、失败时打扰，其他进度默认安静。
- 历史归档、receipt 保留策略、快照损坏恢复。

### P3：可选团队协作

先让 Runner 内部使用 DSH / Claude 原生团队能力；只有真实出现跨任务持续协商需求时，再考虑 Orchestrator 级 peer mailbox。简单任务可以只用一个执行者，复杂任务仍复用 Harness 的 Work/Check 证据链。

## 验证范围

自动测试覆盖：既有 Runner SPI / DAG / worktree / 模型隔离 / MCP / Cordis / Harness 集成，以及新增的新旧任务路由、并发重投去重、重启后回执、补充不重复、无效请求原子失败、旧状态兼容收件箱和 CLI 并发配置。

没有用真实付费模型做端到端验证。已经测试同机双进程经 createHost 的所有权排斥与常驻服务接入，但不保证绕开该入口的原始 store 写入、多机共享文件系统或外部副作用恰好一次。产物交接已有自动回归；前端、自动更新主分支、进程树监管和真实付费模型验证仍未实现。

## 后续落地：单任务控制

已增加 `orch_control_task` 和 CLI pause/resume/cancel：调度控制持久化，已派发操作先提交结果，其他任务继续；取消不会把积压跟进自动提升成新任务，稳定 requestId 防止旧请求重试覆盖新意图。恢复不等于 Harness approve，也不重置预算。首次使用控制原子升级到 store version 2，旧宿主拒绝而不忽略控制；仍能读取既有 version-1 状态，SPI 保持 1.0。详见[任务控制](task-controls.zh-CN.md)。完整进程树取消、通知订阅和实际 token/费用预算仍未实现。
