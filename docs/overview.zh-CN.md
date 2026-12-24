# Live Browser：系统概览

本文说明仓库现在由哪些部分组成，以及它们如何协作。插件市场的介绍页是 [OVERVIEW.zh-CN.md](../OVERVIEW.zh-CN.md)；安装和日常使用见 [README.zh-CN.md](../README.zh-CN.md)。English: [overview.md](overview.md).

## 是什么

Live Browser 是一个 [Paseo](https://paseo.sh) 插件（ID `live-browser`）。它在 Paseo daemon 所在的机器上运行无头 Chrome 或 Chromium，并把实时页面显示在 Paseo 客户端（桌面端、网页端、iOS、Android）里。

每个浏览器由两类使用者共用：

- 工作区里的 **Agent**（Claude Code、Codex 以及任何支持 MCP 服务器的 provider）通过 `live_browser` MCP 服务器操作它。
- **人**在 Paseo 面板里观看页面，接管后点击、输入或登录，再交还控制权。

## 与上游的关系

本插件 fork 自 Server Browser，即 [zhjiang22/paseo-plugins](https://github.com/zhjiang22/paseo-plugins) 的 `server-browser/` 目录。

- 本仓库把那个目录放在根目录。历史是该目录的历史，但提交 ID 已重写，所以两个仓库没有共同提交，`git merge` 不适用。上游的改动以补丁形式从 `server-browser/` 应用到仓库根目录。
- fork 改了标识符：插件 ID `live-browser`、MCP 服务器 `live_browser`、环境变量前缀 `PASEO_LIVE_BROWSER_`、设置 ID `live-browser-runtime`。
- `README.zh-CN.md` 沿用上游 `server-browser/README.md` 的结构和大部分文字。`README.md`（英文）、`OVERVIEW*.md` 和 `docs/` 下的全部内容属于本 fork。
- 有些文件是上游插件集合共享源码的副本，文件头注释里有说明：`client/kit.tsx`、`shared/i18n.ts`、`server/i18n-server.ts`、`server/i18n-audit.ts`。本仓库没有同步命令，上游对它们的改动靠手工移植。
- fork 新增的内容列在 [CHANGELOG.md](../CHANGELOG.md)；署名见 [NOTICE](../NOTICE)。

## 组成部分

Paseo 从插件目录加载两个入口文件。插件没有自己的运行时 npm 依赖，只导入 Paseo 宿主提供的库。

| 路径 | 职责 |
| --- | --- |
| `paseo-plugin.json` | 插件清单：ID、名称、描述、图标、展示图、要求的 Paseo 版本、zh-CN 介绍文字。 |
| `index.server.ts` | 服务端入口。注册设置、RPC 处理器、订阅和生命周期钩子，并在 Agent 打开时注入 `live_browser` MCP 服务器。 |
| `index.client.tsx` | 客户端入口（常驻的小桩）。注册页面、侧栏项、工作区面板（工作区标签和 Explorer）、设置页、命令中心条目和 `/live-browser` 斜杠命令。首次使用时加载 UI chunk。 |
| `ui-chunk.client.tsx`、`client/` | 界面：浏览器视图、画面画布、输入队列、所有浏览器的总览、标签栏、端口列表、设置页和语言页。打包进 UI chunk。 |
| `shared/` | 两端共用的约定：RPC 和订阅定义（`browser.*`）、设置 schema、设备预设、文案目录（`shared/locales/`）。 |
| `server/browser-manager.ts` | `BrowserManager`：工作区会话、配置和控制闸门的登记处，把下面各模块接起来。 |
| `server/lifecycle.ts`、`server/profile-runtimes.ts`、`server/chromium-executable.ts`、`server/runtime.ts` | 启动、停止、崩溃恢复、按需恢复、空闲休眠和并发上限；每个登录 Profile 一个 Chromium 进程；查找 Chromium 可执行文件；Chromium 的启动参数和环境变量。 |
| `server/pages.ts`、`server/dialogs.ts`、`server/dialog-watch.ts`、`server/screencast.ts`、`server/frame.ts`、`server/stream-pacing.ts`、`server/frame-outbox.ts` | 按 CDP target 跟踪标签页、网页对话框、截图，以及按观看端调速的 CDP 实时画面。 |
| `server/control-mode.ts`、`server/handoff.ts`、`server/manual-actions.ts`、`server/manual-target.ts` | 谁在控制（Agent 或手动）、临时接管、面板的操作和实时输入，以及检查输入是否仍指向产生它的那个页面。 |
| `server/gate.ts`、`server/control-routes.ts`、`server/agent-calls.ts`、`server/inprocess-mcp.ts`、`server/mcp-steps.ts` | 控制 socket 及其路由、Agent 调用的工具策略和租约、只看得到一个工作区标签页的进程内 Playwright MCP 后端，以及 `browser_batch`。 |
| `server/bridge/`、`server/bridge-source.ts`、`server/generated/bridge.txt` | 每个 Agent 运行的 MCP bridge：TypeScript 源码、把它写进数据目录的加载器，以及提交进仓库的打包产物。 |
| `server/browser-task.ts`、`server/browser-task-tools.ts` | 把 `browser_task` 委派给临时子 Agent，以及 `browser_resume`。 |
| `server/profiles.ts`、`server/profile-storage.ts`、`server/downloads.ts`、`server/artifacts.ts`、`server/session-store.ts`、`server/private-files.ts` | 登录 Profile 和 `browser_profile`、快照导入与加密、下载、artifacts 清理、每个工作区的状态文件、私有目录检查。 |
| `server/navigation.ts` | 面板、Agent 和恢复的标签页共用的地址规则。 |
| `server/reading.ts`、`server/diagnostics.ts` | `browser_read_page`（在 worker 线程里提取正文）和 `browser_diagnostics`。 |
| `server/agent-ports.ts`、`server/proc-ports.ts` | Agent 开的端口，在 Linux 上从 `/proc` 读取。 |
| `server/service.ts`、`server/overview.ts`、`server/orphans.ts` | daemon 的工作区和 Agent 目录、跨工作区总览，以及已不存在的工作区留下的东西。 |
| `server/client-chunks.ts`、`server/ui-chunk.ts`、`server/generated/ui-chunk.txt`、`shared/generated/` | 通过 RPC 把提交进仓库的 UI chunk 发给客户端，附哈希清单。 |
| `runtime-deps/` | 主机运行时的锁定依赖树（`@playwright/mcp`、Readability、jsdom、Turndown）。 |
| `scripts/` | `setup-runtime.mjs`（安装并检查主机运行时）、`build-bridge.mjs`、`build-client-chunks.mjs`、`preview.mjs`。 |
| `preview/` | 使用虚构数据的界面预览，不需要 daemon。 |
| `tests/` | 单元和集成测试（`*.test.ts`）、界面测试（`ui.spec.ts`）以及检查真实 daemon 的脚本（`live-*.mjs`）。 |
| `assets/` | 图标、头图和截图，含 zh-CN 版本。 |

## 主要流程

### Agent 获得浏览器

1. Agent 打开时，`index.server.ts` 里的 `agent.open.before` 钩子给它加一个名为 `live_browser` 的 MCP 服务器：一条 stdio 命令，用 daemon 的 Node.js 以懒启动模式为该工作区运行 bridge 脚本。钩子跳过历史和后台打开、没有工作区的 Agent、不支持 MCP 的 provider，以及插件自己创建的 Agent。其余情况由「自动挂载到工作区主 Agent」和「同时挂载到子 Agent」两个设置决定。
2. 懒启动模式下，bridge 用一份静态工具目录自己应答 MCP 初始化和列表请求，不启动浏览器。
3. 第一次调用工具时，bridge 通过控制 socket 请插件启动该工作区的浏览器。插件为这个工作区写入带新令牌的 `session.json`。
4. 服务端推送 `browser.agent_activity` 事件。订阅了它的客户端按「Agent 使用时自动打开工作区标签」设置打开工作区标签或 Explorer 面板。

### 一次 Agent 工具调用

1. bridge 带着 `session.json` 里的工作区令牌把调用发到控制 socket（`gate.sock`）。令牌只对自己工作区的浏览器有效。
2. `server/control-routes.ts` 检查令牌、会话状态以及浏览器是否被委派任务占用，并等待临时接管结束。
3. `server/agent-calls.ts` 执行策略：固定的工具清单；手动模式下拒绝写操作，也拒绝可能带出输入内容的读取（页面结构、网络、控制台）；从不返回请求头和请求正文；上传的文件必须是工作区目录里的普通文件；导航经过 `server/navigation.ts`。每次调用持有一个租约，不续期就失效。
4. 调用在插件进程里、只看得到该工作区标签页的 Playwright MCP 后端上执行（`server/inprocess-mcp.ts`）。插件从主机运行时目录加载 Playwright MCP。运行时提供不了进程内后端时，bridge 改为从同一运行时目录以子进程方式启动 Playwright MCP。

Agent 依赖的工具行为见 [agent-tools.zh-CN.md](agent-tools.zh-CN.md)。

### 人观看并接管

1. 客户端订阅 `browser.frame_stream`。服务端对当前标签页运行 CDP screencast 并推送画面（WebP，回退 JPEG）。每个观看端通过 `browser.frame_feedback` 确认收到的画面；`server/stream-pacing.ts` 按观看端调整帧率、画质和编码大小，`server/frame-outbox.ts` 只保留最新一张未发出的画面。不支持订阅的客户端轮询 `browser.frame`。
2. 点击、按键、文字和滚动经 `browser.input` 发送；按钮和设置经 `browser.action` 发送。每次输入都注明产生它的页面上下文。标签页、文档、视口或控制者已经变化的输入会被服务端丢弃。
3. `server/control-mode.ts` 保存控制模式。Agent 模式下的滚动或点击会开始一次临时接管，空闲几秒后交还。编辑、识别到登录表单或选择手动会让控制权留在人手里。
4. 手动模式下 Agent 仍可截图、读取页面正文和做页面诊断。

### 委派

`browser_task` 通过 Paseo SDK 在同一工作区创建一个临时的后台子 Agent，使用名为 `browser` 的 Agent profile。子 Agent 有自己的、绑定到该任务的 bridge 进程，操作同样的标签页和登录状态。一个工作区的浏览器同一时间只归一个任务所有。`browser_resume` 只有在服务端核对调用方 Agent 最新一条用户消息晚于最后一次手动操作后，才把控制权交还给 Agent。

### 浏览器生命周期

- 使用同一登录 Profile 的工作区共用一个 Chromium 进程，各自管理标签页和下载。使用 `isolated` Profile 或 fork 的工作区在共用的 Chromium 里得到一个用完即弃的 context。主机设置「新工作区登录模式」为隔离时，每个工作区有自己的持久 Profile 目录和自己的 Chromium。
- 空闲超过空闲超时（默认 25 分钟）的浏览器会休眠。运行中的浏览器多于并发上限（默认 6）时，最久未使用的空闲浏览器会休眠。有观看端、有进行中的 Agent 调用或手动操作的浏览器不受影响。
- daemon 重启或插件重载后，保存的浏览器保持休眠，直到有观看端打开面板或 Agent 调用工具。
- Chromium 崩溃后，会话按 1、3、8 秒的间隔重启，5 分钟内最多 3 次，并重新打开保存的标签页。
- 归档工作区会停止它的浏览器并保留数据。工作区重新出现在 daemon 的列表里时，浏览器可以再次启动。已不存在的工作区留下的东西会列出来，可以停止或删除（`server/orphans.ts`）。

## 数据与配置

| 内容 | 位置 | 归属 |
| --- | --- | --- |
| 主机运行时：Playwright、Playwright MCP、正文提取库，可选 `lib/` 和 `fonts.conf` | `~/.local/share/paseo-live-browser`，或 `PASEO_LIVE_BROWSER_RUNTIME` | 运维者，通过 `scripts/setup-runtime.mjs`。插件只读取它。 |
| 一个 daemon 的浏览器数据 | `$PASEO_HOME/plugin-data/live-browser/browser/`，或 `PASEO_LIVE_BROWSER_DATA` | 插件。目录 0700、文件 0600，属于 daemon 用户。 |
| bridge 脚本和控制 socket | 数据目录里的 `mcp-bridge.mjs` 和 `gate.sock`（Windows 上是命名管道） | 插件；每次启动时重写。一个数据目录只由一个插件实例使用。 |
| 共享登录 Profile | 数据目录里的 `.profiles/<名称>/chromium/` | Chromium。私人浏览器数据。 |
| 每个工作区的文件 | `<数据目录>/<工作区 ID>/`：`state.json`、`session.json`、`agent.json`、`artifacts/`、`downloads/`，隔离登录模式下还有 `profile/` | 插件、Playwright MCP（`artifacts/`）和 Chromium（`profile/`）。 |
| 主机设置 | Paseo 设置 `live-browser-runtime`（主机范围），定义在 `shared/fork-settings.ts` | 用户，在「设置 → 插件 → Live Browser → 运行与 Agent」中设置。 |
| 语言选择和用户翻译 | `$PASEO_HOME/plugin-data/live-browser/locales/` | 用户；插件会重写其中的 `templates/`。 |
| daemon 进程的环境变量 | `PASEO_LIVE_BROWSER_*` | 运维者。见 [README.zh-CN.md](../README.zh-CN.md#运行时准备)。 |

主机设置及其默认值：自动挂载到工作区主 Agent（开）、同时挂载到子 Agent（关）、自动打开标签（后台工作区标签）、浏览器内核（系统 Chrome）、主页（`https://www.google.com`）、新工作区登录模式（共享）、空闲超时（25 分钟；0 表示关闭）、最大并发浏览器数（6；0 表示不限）。

## 运行位置

- 服务端运行在 daemon 主机上的 Paseo daemon 进程里。Chromium 和每个 Agent 的 bridge 进程以 daemon 用户身份运行在同一台主机上。
- 客户端运行在每个 Paseo 客户端里。它通过客户端已有的 Paseo 连接接收画面、发送输入；插件不为客户端开放网络端口。
- Chromium 的调试端口监听 `127.0.0.1` 上的随机端口，没有认证。Agent 只通过控制 socket 访问插件。
- daemon 主机在 Linux 上测试（x86-64，支持 ARM64）。代码里还有 macOS 和 Windows 的路径：按平台区分的系统 Chrome 位置和 Playwright 目录名，Windows 上用命名管道代替 Unix socket、用 PowerShell 检查进程（`server/windows-process.ts`）。这些路径没有测试。Agent 端口列表读取 `/proc`，运行时的 `lib/` 加入 `LD_LIBRARY_PATH`，所以这两项只在 Linux 上可用。

## 构建、发布与验证

- **安装时不构建。** Paseo 直接加载 TypeScript 入口文件。仓库里提交了两个打包产物，源码改动后必须重新生成：
  - `npm run build:bridge` 把 `server/bridge/` 打包成 `server/generated/bridge.txt`。
  - `npm run build:chunks` 把 `ui-chunk.client.tsx` 和 `client/` 打包成 `server/generated/ui-chunk.txt`，并写入 `shared/generated/ui-chunk-manifest.ts`。
  两个脚本都接受 `--check`，报告产物是否过期。
- **发布。** 一次发布是一个 `release: Live Browser <版本>` 提交，它提升 `package.json`、`package-lock.json`、服务端代码里的版本字符串（bridge 的 server info 和进程内 MCP 的 client info，并重新生成 bridge 产物）和 `CHANGELOG.md` 中的版本，随后打标签 `v<版本>`。用户从 Git 仓库（`paseo plugin add git:NightWatcher314/paseo-live-browser`）或 Paseo 插件市场安装。
- **验证。** 仓库没有 CI 配置，检查在本地运行：
  - `npm run typecheck`
  - `npm test`：单元测试，以及针对真实 Chromium 和 Playwright MCP 的集成测试。需要主机运行时，使用临时 Profile。
  - `npm run test:ui`：用 Playwright 在桌面和手机尺寸下测试虚构数据的界面预览。
  - `npm run test:agent`、`test:ux`、`test:agent-tabs`、`test:typing`：针对真实 daemon 的脚本。不属于 `npm test`，需要通过 `BROWSER_TEST_*` 变量显式指定工作区。
