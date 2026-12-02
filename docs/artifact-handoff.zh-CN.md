# DAG 产物交接与任务运行预算

现在可以明确表达：“B 等 A 完成，并把 A 指定的产物复制为 B 的输入。”这不是共享工作目录。文件交接和显式 Git 提交集成是两种独立声明，均不自动修改源分支。

## 提交方式

```sh
node bin/orch.mjs --root "D:/project" goal examples/harness-artifact-goal.json
```

默认自动发现或启动后台调度器，不需要额外终端、URL 或令牌配置。仅显式 `--standalone` CLI 模式只排队，之后需要 `pump`。MCP / Cordis 使用同一个 `orch_submit_goal_dag` 工具，参数就是 JSON 文件的内容。

[Harness 示例](../examples/harness-artifact-goal.json) 需要先安装 adapter、配置真实角色执行器。示例从研究任务导出 `5_release`，在实施任务里导入为 `references/research`；Harness 仍要求有效检查和发布决定，文件交接不会跳过其验收协议。此示例不会在提交时立即完成，可能停在合法的人工检查点。此目录必须由该任务实际发布产生；如果模板里含旧 release，先选择没有旧任务数据的干净项目版本。

## 数据格式

```json
{
  "runnerId": "your-runner",
  "maxOperations": 120,
  "tasks": [
    {
      "id": "a",
      "prompt": "生成 output/report.md",
      "exports": [{ "name": "report", "path": "output/report.md" }]
    },
    {
      "id": "b",
      "prompt": "读取上游报告，再执行任务",
      "dependsOn": ["a"],
      "imports": [{ "from": "a", "artifact": "report", "to": "inputs/report.md" }]
    }
  ]
}
```

- `exports`：当前票据工作区内的明确文件或目录；不靠模型从聊天里猜产物位置。单任务也可以通过 `orch_submit_task` 的 `exports` 声明输出。
- `imports.from`：必须是 `dependsOn` 中的直接依赖，使用 goal-local ID。引擎一次性校验整个目标，错误不会留下半个 DAG。
- `imports.artifact`：必须对应上游声明的 export 名。
- `imports.to`：下游工作区内的相对目标路径。文件导出复制为这个文件；目录导出复制其目录结构到这个目录。
- 名称为小写 ASCII，支持数字、`_`、`-`，首字符为字母。路径用 `/`，可含中文，但不允许绝对路径、`..`、反斜线、`.git`、`.agent-orchestrator`、Windows 保留设备名和 ADS 等不可移植形式。
- 每个任务最多 32 个 import / export。一次发布和一次导入分别限制为 1000 个文件/目录条目、64 MiB 文件内容。每份 manifest 上限 2 MiB。默认不允许整仓库根目录 `.` 导出，也不自动复制没有声明的文件、Git 历史、删除操作或权限位。

## 生命周期与恢复语义

1. Runner 首次返回 `completed` 时，引擎先读取声明的输出，按 operationId 创建独立快照，再提交任务完成状态。同一次发布中，重叠的导出共用同一源路径的首次文件内容和目录列表，各自保存副本。
2. 快照包含 manifest、生产者 ticketId / operationId、条目类型、大小和逐文件 SHA-256。引擎在正式放置快照前把 manifest SHA-256 持久化到当前操作，完成后将其保存在发布记录里。
3. 上游交付绑定**首次成功完成**。后续 followup 可以继续工作，但不会偷偷改变已经供 DAG 使用的版本。需要更新下游输入时提交新目标/票据，而不是让正在执行的依赖图漂移。
4. 下游 start 在调用 Runner 前固定来源、验证快照、检查目标冲突并复制输入。全部预检通过后才写入文件，且只创建新文件或复用内容相同的现有文件。不同内容、文件/目录冲突、目标路径或父目录的大小写和 Unicode 规范化冲突、符号链接和 junction 都会阻塞。
5. 输入完成后持久化 `ticket.inputs`；每次 SPI 请求和角色执行请求都会附带相同的顶层 `inputs` 数组，包括生产者 ID、产物名、本地绝对路径和 publication 身份。角色可以直接读本地副本，无须去修改上游工作区。
6. 发布后但完成状态未提交时，重放同一 operationId 会校验并复用已有快照。快照与持久化哈希冲突时，引擎保留现场并等待恢复，依赖继续排队。恢复原内容后使用 `resume` 重放该操作。重放尚未提交结果的 start 时，即使 `ticket.inputs` 已落盘，也会重新校验固定的快照及目标文件。内容相同的文件可复用，缺失部分从快照补齐，内容冲突则阻塞。

现有 Runner 可忽略新增 `inputs` 字段，协议仍为 SPI 1.0。自定义 Runner 应接受可选扩展字段，并在工作角色请求中保留所需输入。内置宿主会直接把 `inputs` 送到角色执行器，OpenCode bridge 的 JSON 请求也包含它。

## 失败行为

| 情况 | 结果 |
|---|---|
| 未声明的上游产物、非法路径、非直接依赖 | 提交整个目标失败，无部分票据 |
| Runner 声称完成，但导出文件不存在/过大/有符号链接 | 生产者 `failed`，后续依赖 `blocked` |
| 快照/manifest 哈希不符 | 消费者 `blocked`，不运行其 Runner/角色 |
| 目标已有不同内容 | 消费者 `blocked`，不覆盖现有文件 |
| 同一 operation 重放、同一输入内容已存在 | 验证后复用，不重复改写 |

这些错误出现在 inbox 的 attention 分组，详情在 status.error / notices；不会伪造一个成功结果。发生 I/O 故障时，文件写入可能已完成一部分，工作区保留用于检查；预检不是文件系统事务。不存在冲突和损坏的操作重放可以继续，但被标为 blocked 的任务不会自动无限重试。

## 安全与能力边界

- 快照是**逻辑不可变且按哈希验证**，不是 OS 层不可修改。生产者和消费者使用独立文件副本；后续修改不会通过链接回写上游。
- 这是可信单机执行环境，不是抵御恶意并发文件系统写入的沙箱。路径检查拒绝可见链接，但没有基于内核句柄的 TOCTOU 防护；执行器仍须遵守工作区和单任务封存规则。
- Runner 的 `start` 应将导入文件当作只读输入，避免自身改写导致同一操作恢复时冲突。`start` 的结果提交后，后续角色可修改自己的副本。发布快照的校验仍需配合业务验收。
- 文件 imports 不会隐式 cherry-pick、合并分支、应用删除或修改源 checkout。需要集成代码时，另行使用下文的 publishCommit / integrate 门禁；不能用覆盖文件代替集成验证。
- 此机制不把任意 JSON output 当作可信 filesystem reference；publication 只由引擎生成，不接受 Runner 自报的 publication 字段。

## 防无限运行预算

所有新票据默认最多 **200 次 operation**。start、step、role、followup、decide 都占一次；checkpoint/状态读取不占，artifact 校验属于对应 operation。每个新 operation 在派发前持久化计数，崩溃后同一 operationId 重放不再扣一次。

可通过：

- 服务启动：`--max-operations 400` / `ORCH_MAX_OPERATIONS=400`；
- `createHost({ maxOperations: 400 })`；
- goal 的 `maxOperations`，或单个 task 的同名字段覆盖。

达到上限后，票据进入 `blocked`，产生可见 `OPERATION_LIMIT` notice，不再执行下一次操作；未完成的下游阻塞，独立任务仍能继续。inbox 中 `operations` / `maxOperations` 可查看使用量。旧状态没有计数的历史操作不会追溯计费；已经持久化、但尚未提交结果的操作允许重放，即使当前额度已满。

这是宿主操作次数预算，不是精确 token / 金额预算，也不会中途强杀一次长期运行的自定义角色。内置进程执行器仍有各自超时。增加预算不能代替修复重复返工；blocked 任务请检查错误，再以合适的需求和预算创建新的工作，而不是原地盲重试。

## 显式 Git 提交集成门禁

文件复制以外，现在还支持 **已提交代码 → 下游独立 worktree 合并 → 下游 Runner 验证**。

```json
{
  "runnerId": "your-git-aware-runner",
  "tasks": [
    { "id": "api", "prompt": "实现 API，验收后提交代码", "publishCommit": true },
    { "id": "client", "prompt": "实现客户端，验收后提交代码", "publishCommit": true },
    {
      "id": "verify",
      "prompt": "验证 request.integration 中的集成版本，运行完整测试与独立审查",
      "dependsOn": ["api", "client"],
      "integrate": ["api", "client"]
    }
  ]
}
```

`your-git-aware-runner` 是接口示意，须替换为本地实际配置的、能提交代码的 Runner；**不是内置可直接调用的 ID**。普通 Harness 示例仍优先走发布文件交接，不会因为配置了 publishCommit 就替你提交尚未验收的文件。

- `publishCommit: true` 要求首次完成时工作区已提交且干净；未跟踪的业务文件也不能遗漏。仅 `.agent-orchestrator` 运行时目录排除在检查之外。发布时用仓库的 `refs/agent-orchestrator/publications/` 引用保留确切的 HEAD SHA。即使票据分支随后被改写，Git 清理也会保留该提交，发布 journal 中断后可由原引用恢复。
- Windows 上，工作树创建向 Git 传递相对路径（同盘时）。工作区管理器为自己的 Git 调用启用长路径支持，设置仅在命令进程内生效。
- 编排器发起的 Git 命令、Runner 与外部角色进程都继承 `GIT_NO_REPLACE_OBJECTS=1`，读取发布 SHA 对应的原始对象。替换引用保留在仓库中。
- `integrate` 只接受同一 DAG 中声明了 `publishCommit: true` 的直接依赖。`dependsOn` 仍然必须显式填写；两个列表不互相猜测，也不触发远端 fetch。
- 所有 Git 集成通过 workspace manager 串行执行。目标是消费票据自己的 worktree，以创建时的 source HEAD 为底，再按声明顺序执行 `merge --no-ff --no-edit --no-overwrite-ignore <SHA>`。集成 journal 固定 baseCommit、来源与 operationId；已包含的提交在重放时不重复合并。集成以及显式合并到源工作区前，都会检查传入变更与现有 Git 忽略文件是否冲突。两边的改动可能触发目录重命名时，还会预览 Git 生成的目标路径。这个预览需要 Git 2.38 或更新版本。
- 生成合并提交时使用临时命令级身份 `Agent Orchestrator <orchestrator@localhost>`，关闭本次提交签名；不修改用户 git config。Git hooks 仍可能执行，不保证其外部副作用恰好一次。
- 成功后 `ticket.integration` / SPI 和角色请求中的 `integration` 记录 operationId、baseCommit、集成 HEAD、生产者 ticketId 和精确 SHA。Runner 直到集成准备成功才启动；**Git 能合并不代表测试通过**，验证与发布仍由消费任务的 Harness / Runner 执行。
- 冲突时中止当前 merge，保留此前成功集成的提交，消费者进入 `blocked` / attention，错误包含冲突文件。不会 hard reset、force checkout、改动 source HEAD 或删除生产者分支。如果中止失败，保留工作区并报告错误，不能冒称清理成功。
- Git 进程或宿主在 merge 中途退出并留下 MERGE_HEAD 等状态时，恢复会阻塞并保留现场。合并提交已生成但 journal 结果尚未落盘时，恢复从固定的 baseCommit 沿第一父提交核对每次合并的来源和顺序。匹配的合并可以复用，额外的提交会阻塞恢复并保留现场。
- 即使 `git status --porcelain` 为空，尚未结束的合并、cherry-pick、revert 或 rebase 也会阻塞新的 Git 交付。
- 调度器为 Git 工作区命令显式选择仓库和 worktree。Git 命令、Runner 与角色子进程都清除父进程传入的仓库定位变量，避免从其他仓库的 Git hook 启动时选错工作区。
- 集成已记录、但 `start` 还在等待重放时，Git worktree 的 HEAD 必须仍包含固定的集成提交。HEAD 在此提交基础上继续前进可以恢复。HEAD 已偏离这条历史时，消费者进入 `blocked` 并保留现场。
- 文件 `imports` 与 `integrate` 可同时使用：先集成提交，再检查并复制文件输入。目录型非 Git 工作区不支持发布/集成 Git commit，会明确失败而非降级成文件覆盖。
- 主工作区最终集成仍是显式发布动作。此门禁准备并验证隔离候选，不替用户自动更新正在使用的主分支。
