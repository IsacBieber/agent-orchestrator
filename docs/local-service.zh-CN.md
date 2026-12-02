# 一个窗口使用 Orchestrator

## 默认用法：直接在当前 Agent 窗口发任务

**不需要再开一个终端跑 `serve`，不需要抄 URL 或 token。**

- OpenCode：按 [pack 配置](../hosts/opencode-pack/README.md)设置 MCP 和角色执行端。V2 在项目会话直接发任务，V1 使用随 pack 提供的 `orch-lead` 角色。
- DeepSeek Harness：安装 [Cordis bundle](../hosts/dsh-bundle/README.md)，配置项目路径和角色执行器后，在同一会话里调用工具。
- 其他 MCP 客户端：把 `node /path/to/bin/orch.mjs --root /path/to/project mcp` 配成 stdio server。客户端自己启动它，无须用户手动先开服务。

这些入口会在第一次工具调用时自动发现项目的调度器；没有就后台启动一个。多个窗口、CLI 和插件通过同一个调度器工作，只有它打开 store。前台 MCP 的 stdout 仍然只有 JSON-RPC，不会混入后台地址或日志。

底层仍有独立进程，因为关闭某个聊天窗口不能把其他窗口的任务带停；**进程独立不等于要求用户开第二个窗口管理它**。

## 命令行也是一个窗口

```sh
node bin/orch.mjs --root "D:/project" submit --runner simple-v3-mock "任务 A"
node bin/orch.mjs --root "D:/project" message --mode new --runner simple-v3-mock --message-id msg-002 "任务 B"
node bin/orch.mjs --root "D:/project" inbox
```

默认会自动执行，不需要另外 `pump`。命令返回表示任务已接受，不表示任务已经完成；查看 inbox / status。`pump` 仍可用于等待当前可运行工作收尾。示例 mock 只回显，不会替你实现真实代码。

`--root` 是源项目，`--store` 可指定状态文件。角色模型、命令和并发配置仍要真实配置，后台启动不会凭空提供模型账号或绕过 Harness 验收。已有 `ORCH_ROOT`、`ORCH_RUNNERS`、`ORCH_MODELS` 继续生效。角色执行选择 `ORCH_ROLE_COMMAND`、`ORCH_OPENCODE` 或模型到执行端的 `roleBackends` 配置。

内置宿主首次写入调度状态时，会记录 `--root` 指定项目和工作区源目录的真实路径。同一个 Git 仓库中的不同项目目录也各用自己的状态文件，Git 工作树仍覆盖整个仓库。v9 旧状态只记录工作区源目录，升级后第一次写入时会补记项目路径。请用原来的 `--root` 打开旧状态。

## 后台生命周期

- 首个调用自动启动，其他调用自动连接。发现已认证且仍在启动的调度器时，客户端等待它就绪。并发启动由同一个 OS lease 仲裁。
- 关闭 CLI、MCP 或卸载插件只关闭客户端。任务可在后台继续，其他窗口不受影响。取消最后一个等待的调用后，客户端可直接关闭，无须等后台服务启动完成。
- 后台进程意外退出后，下一次工具调用会重新启动并恢复已有状态。相同 operationId 可重放，但外部副作用仍需 Runner / executor 幂等。
- 不会在传输失败后自动重发一个已经提交的工具调用，因为服务可能已经接受它。消息入口应提供稳定 messageId，再按原请求重投。
- 当前运行配置不被后来连接的窗口静默覆盖。显式提供不同 runners / models / executor / 并发等参数会报配置冲突；没提供的设置则沿用已运行服务。使用 OpenCode 执行角色时，显式设置的 `OPENCODE_CONFIG_CONTENT` 也参与配置比对。
- 改执行配置或升级宿主代码时，执行 `node bin/orch.mjs --root "D:/project" stop`。返回 `running: true, stopping: true` 表示服务已在关闭。已派发的操作会继续结算，排队的操作留给重启后的调度器。再次运行 `stop` 返回 `running: false` 后，下一次工具调用会用新配置启动。
- `stop` 也能关闭本项目已发布发现信息、仍在启动的服务。重启电脑后，再次打开客户端并调用工具时才会启动调度器。

## 只停一个任务

“先停 A，B 继续”使用 `orch_control_task`，或 CLI 的 `pause / resume / cancel TICKET_ID`，而不是 stop 整个服务。控制持久化；已派发操作先收尾，inbox 区分 pausing / paused / cancelling 和最终 cancelled；不强杀模型进程、不绕过 Harness 决定。详见[任务控制](task-controls.zh-CN.md)。

## 自动发现与安全

发现文件默认位于用户主目录的 `.agent-orchestrator/services/<store-hash>.json`，不放在项目仓库。`ORCH_SERVICE_DIRECTORY` 可为受控环境指定另外的**私有**目录；所有共享客户端与服务应使用同一目录。发现身份基于规范化后的 store 路径，包含随机实例 ID、loopback 地址、token、PID 和配置哈希；PID 只作诊断，不用于自动杀进程或抢锁。

- 文件使用原子替换，Unix 下以 `0600` 创建，目录以 `0700` 创建；Windows 沿用用户目录的 ACL，不能把发现目录放进共享可读位置。
- 服务只监听 `127.0.0.1`，每次请求都要 Bearer token。发现、工具调用和关闭均通过 loopback 直连。服务拒绝 Origin，且未开启 CORS。
- 客户端先验证实例身份，再调用工具。旧进程遗留的发现文件不会被当作锁；只有新进程实际拿到 OS lease 后才会替换它。
- 发现文件含凭据，不要提交到 Git、分享给其他用户或放在公共同步目录。它不是抵御同用户恶意程序的沙箱。
- 自动模式不支持跨进程传递 JS `roleExecutor` 函数。嵌入程序可继续用 `createHost({ roleExecutor })`；共享后台模式要用真实 roleCommand 或 OpenCode 进程执行器。

## 高级：手动托管或调试

仍保留下面这些能力，但它们不是普通使用的前置步骤。

### 前台服务 / 显式远端连接

```sh
node bin/orch.mjs --root "D:/project" --max-concurrency 2 serve
```

打印 `{url,token}`，按 Ctrl+C 优雅停止。同项目的默认客户端也能自动发现这个手动服务。需要明确指定实例时才使用 `--connect URL` / `ORCH_SERVICE_URL` 和 `ORCH_SERVICE_TOKEN`，此时执行配置放在服务端，不要从代理重新传 root / models 等参数。

服务的 `GET /health`、`POST /tools/call`、`POST /shutdown` 均需要认证。工具请求使用 UTF-8 JSON，限制 1 MiB。无效编码会返回错误，任务不会入队。服务开始停止时会断开未传完的工具请求，结束正在等待进展的 `orch_wait_dispatch`，并中止 `orch_pump` 对整条队列的等待。重启后可用原来的请求 ID 继续查询。

### 独占单进程模式

```sh
node bin/orch.mjs --standalone --root "D:/project" submit --runner simple-v3-mock "只排队"
node bin/orch.mjs --standalone --root "D:/project" pump
```

这是旧的本地队列/调试行为，不启动后台服务。它仍要求独占 store，不能与该 store 的后台调度器同时写。Cordis 嵌入调试可用 `{ standalone: true }`；原始 `createHost` API 仍不自动启动后台进程，使用后必须 await close。

## 所有权与验证范围

store 路径使用真实父目录/文件路径。文件符号链接与它指向的 store 共用所有权，首次写入会写到目标文件并保留链接。Windows 还会规范化大小写。Windows 用命名管道、Linux 用抽象 Unix socket，其他平台用确定性 loopback 端口；冲突一律关闭失败，不换锁或强制接管。保护限于同机同 OS 命名空间里的这些宿主入口；原始 store 写入、硬链接、多机共享目录不在范围内。

自动测试覆盖真实独立客户端竞争、MCP/Cordis 自动共用、客户端退出后任务继续、强杀后恢复、配置冲突、启动失败不留所有权，以及既有消息去重/产物交接/合并冲突。当前实际验证平台为 Windows；没有调用付费模型。没有完整进程树监管，强杀父进程仍可能遗留子进程；“自动重启”不等于外部副作用恰好一次。
