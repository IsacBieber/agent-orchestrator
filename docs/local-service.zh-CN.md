# 单机常驻调度服务

适用场景：你从多个终端、MCP 会话或 DeepSeek 窗口提交任务，但只允许一个进程拥有同一份任务存储与调度器。当前是**前台常驻服务**，不是已经安装的 Windows 服务，也不会自动配置开机启动。

## 1. 在一个终端启动

在 orchestrator 仓库目录运行（将 root 换成真正要工作的项目）：

```sh
node bin/orch.mjs --root "D:/path/to/project" --max-concurrency 2 serve
```

首行输出类似：

```json
{"url":"http://127.0.0.1:53172","token":"<本次随机生成的长令牌>"}
```

保留这个终端。服务启动后会自动恢复已有可运行票据；新任务和决定也会自动调度，不需要手动 pump。root、store、runner、模型与 executor 都在这个服务进程配置，客户端不能逐次修改它们。

需要固定连接地址时使用 `--port 43170`；若端口被占用，启动失败，不会偷偷换端口或开始执行排队任务。

默认使用内置 runner。`simple-v3-mock` 只做回声演示；真实任务仍需安装 Harness adapter，并在服务启动时配置 `ORCH_RUNNERS`、`ORCH_MODELS` 和 `ORCH_ROLE_COMMAND` / `ORCH_OPENCODE`，参见主 README。

## 2. 从任意其他终端连接

推荐用环境变量存令牌，避免把令牌反复写进命令历史 / 进程参数。例如 PowerShell：

```powershell
$env:ORCH_SERVICE_URL = 'http://127.0.0.1:53172'
$env:ORCH_SERVICE_TOKEN = '<上一步输出的完整令牌>'
node bin/orch.mjs message --mode new --runner simple-v3-mock --message-id mobile-001 '任务 A'
node bin/orch.mjs message --mode new --runner simple-v3-mock --message-id mobile-002 '任务 B'
node bin/orch.mjs inbox
node bin/orch.mjs message --mode followup --ticket '<任务 A 的 ticketId>' --message-id mobile-003 '给 A 的补充要求'
```

也可以显式使用 `--connect http://127.0.0.1:53172 --token <令牌>`。远程模式不打开本地 store、不创建工作区、不发现本地 runners，所有命令通过同一套 `orch_*` 工具转交服务。

客户端不应同时传 `--root` / `--store` / 模型等服务侧选项；这会报错而不是静默忽略。停止使用远程模式时，清除 `ORCH_SERVICE_URL`。`serve` 也不能同时设置这个变量。

稳定地址不等于稳定令牌。默认每次重启生成新令牌，客户端需更新；也可在**启动服务前**设置至少 32 字符、无空白的 `ORCH_SERVICE_TOKEN` 固定令牌。不要把它提交到 Git 或贴进共享日志。

## 3. 多个 MCP 会话共用服务

每个客户端的 stdio MCP 命令都可使用：

```sh
node /absolute/path/to/agent-orchestrator/bin/orch.mjs --connect http://127.0.0.1:53172 mcp
```

在 MCP 配置的环境变量里提供 `ORCH_SERVICE_TOKEN`。这些 stdio 进程仅作代理，关闭其中一个不会停止常驻服务。宿主客户端只需知道工具契约，不需知道服务端 store 路径。

DeepSeek Cordis 插件也支持 `ORCH_SERVICE_URL` / `ORCH_SERVICE_TOKEN`，或配置 `{ "url": "http://127.0.0.1:53172", "token": "..." }`。插件卸载时释放自己的本地宿主；代理模式只断开自己，不关闭共享服务。

## 4. 所有权与关闭

- `createHost`（CLI、本地 MCP、本地 Cordis 都走此入口）按规范化的 store 路径取得独占 lease；另一个宿主会得到 `STORE_BUSY`，不会启动第二个调度器。想并发操作请连接已有服务，而不是绕过检查。
- Windows 使用内核命名管道，Linux 使用 abstract Unix socket；所有者退出后由 OS 自动回收，不保存 PID 锁文件、不依赖 PID 重用判断，也不通过超时强抢仍在工作的宿主。其他平台使用确定性的 loopback 端口，端口冲突会保守地拒绝启动，不自动换端口。
- 能规范化目录中的符号链接与普通路径别名，但不支持硬链接指向同一 store、多机共享文件系统、跨容器 / 跨 OS 命名空间共同写入、运行中替换路径映射。不要移动活跃存储目录。
- 原始 `AtomicFileStore` / `OrchestratorEngine` 仍是嵌入式基础组件，不会自行取得整机 lease；自定义宿主应通过 `createHost`，不能直接构造第二个引擎来绕开所有权。
- `Ctrl+C` / `SIGTERM` 正常关闭服务时停止接收新连接，等待已接受的请求和可运行任务结束或暂停，再释放 lease。不会伪造取消完成；长任务可能需要较长时间。强制终止没有这个等待保障。
- 独立 CLI 的 submit/message 仍只排队；关闭 CLI 不会擅自执行队列。嵌入式调用者必须 `await host.close()`；关闭后的引擎 API 和 store 写入会拒绝使用，store 读取仍可用。
- Windows 快照替换遇到短暂文件占用时进行有界重试，始终保留原子 rename，不通过先删除原文件来“修复”。持续权限错误仍明确失败。

## 5. 接收可靠性不等于副作用恰好一次

HTTP 客户端断开或超时，不代表服务没有接受任务。重要消息应使用 `orch_route_message` / CLI `message` 并携带稳定 `messageId`，网络结果不确定时重投**完全相同的请求**。`submit_task` / `decide` 没有新增通用请求幂等键，不应盲目重试。

operationId 仍在执行前持久化，恢复时使用原 ID。但是，强杀宿主时外部 runner / 模型进程可能尚未结束；lease 只保护宿主所有权，不能终止孤儿进程或保证外部副作用恰好一次。遇到真实发布、发消息等副作用，executor 必须使用 operationId 做业务幂等或查询确认。当前没有跨平台进程树监管，不能据此宣称任意崩溃都可无风险重试。

## 6. 安全与接口范围

- 仅绑定 `127.0.0.1`，代理也只允许 HTTP IPv4 loopback URL，不允许公网地址、重定向或 URL 中的用户名密码。
- 所有 API（含 `/health`）都要求 Bearer token；令牌摘要进行恒定时间比较。
- 拒绝带 Origin 的浏览器请求、不提供宽松 CORS。HTTP JSON 请求体上限 1 MiB，有请求头和接收超时。
- JSON API：`POST /tools/call`，请求为 `{"name":"orch_inbox","arguments":{}}`；成功返回 `{"result":...}`，失败返回非 2xx 的 `{"error":"..."}`。
- 这是本机可信用户工具，不是多租户鉴权边界或公网 API。不要做端口转发，也不要把令牌提供给不可信调用者。当前不直接提供手机跨网络接入、Web UI 或自动发现服务文件。

## 验证

`node --test tests/**/*.test.mjs` 包含真实双进程竞争、强制结束后重新取得所有权、原 operationId 恢复、多客户端去重、服务重启回执、MCP/Cordis 代理、关闭时保持所有权、启动失败不执行队列、认证与请求限制等回归。当前实机运行环境为 Windows；其他 OS 的代码路径未在本次实机验证。
