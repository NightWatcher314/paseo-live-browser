# Live Browser

Live Browser 在 Paseo daemon 所在的机器上按登录配置运行无头 Chrome / Chromium，把实时页面推到 Paseo 桌面端、网页端、iOS 和 Android。Claude Code、Codex 等工作区 Agent 通过 `live_browser` MCP 服务器操作它；你能看到每一步，点一下就能接管。一个 Agent / 手动开关显示当前由谁控制，你接管之后，Agent 只能看到截图和页面文字。

各工作区独立管理标签页和下载，默认共用一个主机级登录 Profile，在一个工作区登录过的网站其他工作区也能用；也可以改用隔离或命名的 Profile。界面支持英文、简体中文和用户自定义的语言。

## 新增功能

- 通过 Paseo 自己的连接推送实时画面（CDP screencast，WebP 编码，回退 JPEG），带标签页、地址栏、输入栏、设备预设、阅读页面、页面诊断和操作记录。
- 默认按各观看端的传输和解码情况自动调整画质与帧率，静止后恢复高清，面板隐藏后暂停推流。
- 可放在工作区标签、右侧栏（Explorer）、命令中心、`/live-browser [网址]`，另有所有工作区浏览器的总览。
- 自动挂载：交互式工作区 Agent 都会获得 `live_browser`，但只有第一次调用浏览器工具时才启动浏览器，也只有这时才打开工作区标签。浏览器已停止的旧标签在 Paseo 加载时自动关闭。
- 滚动后空闲 3 秒、普通点击后空闲 5 秒自动交还。点「保持手动」锁定，编辑和已识别的登录表单会保持手动。
- Playwright MCP 之外的 Agent 工具：`browser_batch`（一次最多 30 步）、精简快照（`interactiveOnly`、`filter`）、`browser_read_page`、`browser_diagnostics`、`browser_profile`（切换、fork 或隔离登录 Profile）和 `browser_downloads`（把下载文件拷进工作区）。
- 直接在页面上打字，包括使用输入法；发往某个页面、而该页面随后已经变化的输入会被丢弃，从不补发。网页对话框由面板或 Agent 应答。
- 点一下就在新标签页打开工作区服务，或你的某个 Agent 开的端口；Agent 停止后仍被占用的端口显示为琥珀色。
- 新标签页打开可配置的主页（默认 Google，清空则为空白页）。
- 归档工作区会停止它的浏览器，并保留它的 Profile；已经不在的工作区留下的浏览器可以停止或删除。

## 准备工作

插件在 Linux daemon 主机上测试，要求 Paseo 0.11.1 或更高版本；工作区标签和自动挂载 Agent 用到较新的插件接口（在 Paseo 0.20 上测试）。插件自身从不安装软件。主机需要准备一次：

- 在插件目录中运行 `node scripts/setup-runtime.mjs`（`paseo plugin ls --json` 会显示这个目录）。它用 `npm ci` 把锁定版本的 `runtime-deps/` 依赖树（Playwright MCP 0.0.82、Readability、jsdom、Turndown）安装到 `~/.local/share/paseo-live-browser` 或 `PASEO_LIVE_BROWSER_RUNTIME` 指定的目录，并禁用安装脚本。
- 准备浏览器：默认使用系统 Chrome（可在「设置 → 插件 → Live Browser → 运行与 Agent」中改为 Playwright 完整版 Chromium 或 `chromium-headless-shell`），或用 `PASEO_LIVE_BROWSER_EXECUTABLE` 指定可执行文件。
- 运行时目录中可选的 `lib/` 和 `fonts.conf` 用来补充缺少的库和字体；中文网页需要中文字体。

## 语言

内置英文和简体中文。除非在「设置 → 插件 → Live Browser → 语言」中选定一种语言，否则使用设备语言；缺少翻译时用英文代替。在 `~/.paseo/plugin-data/live-browser/locales/` 中放一份翻译好的附带模板副本，就能添加一种语言。网页和已保存的 Agent 回复保留各自原来的语言。

## 浏览器 Agent

为 Paseo 添加名为 `browser` 的 Agent profile 并指定模型后，工作区主 Agent 可以用 `browser_task` 委派多步检查。临时子 Agent 使用该 profile 的权限和当前工作区的浏览器，向主会话返回结果和关键截图。临时接管时任务可等待，交还后先重新查看页面。锁定手动会停止任务。Paseo 在任务结束后归档子 Agent 并保留历史。详见[委派浏览器任务](docs/agent-tools.zh-CN.md#委派浏览器任务)。

开启「自动挂载到工作区主 Agent」（默认开启）时，每个交互式工作区 Agent 打开时都会获得 `live_browser` MCP 服务器；子 Agent 只在开启「同时挂载到子 Agent」时获得。Agent 调用浏览器工具之前，bridge 自己应答 MCP 的探测和列表请求，不会启动浏览器。另外，「⋯ → 连接浏览器 Agent」会用你选择的 Agent Profile 创建一个专用 Agent 并发送一条简短的准备消息；已关闭的浏览器 Agent 会被复用。

`live_browser` 是经插件 bridge 转接的 Playwright MCP，这个 bridge：

- 提供一份固定的 Playwright MCP 0.0.82 工具清单，不含 `browser_run_code_unsafe`（在主机上运行 Node.js 代码）。
- 在你接管后拒绝写操作，也拒绝读取页面结构、网络请求和控制台记录，所以你输入的密码绝不会传到 Agent；它从不关闭浏览器。
- 从不显示请求头或请求正文（提交的密码、令牌），只显示响应；标签页的请求列表会保留你控制期间发出的请求，直到 Agent 在这个标签页导航。
- 让导航经过面板的地址规则，只上传工作区目录中的普通文件。
- 在插件进程内运行 Playwright MCP，只能接触这个工作区的标签页和目录；保存的文件留在工作区目录或 `artifacts/` 中，只有 daemon 用户可读。

Agent 读到的内容，包括每个打开的标签页的完整地址，都会进入它的模型会话。页面快照会显示表单框中输入的内容，密码也包括在内，所以请先提交登录表单，再交还给 Agent。

## 主机上的数据

每个 daemon 的浏览器数据保存在 `$PASEO_HOME/plugin-data/live-browser/browser/` 或 `PASEO_LIVE_BROWSER_DATA` 指定的目录下，每个工作区一个子目录，这些都是 daemon 用户自己的真实目录，权限设为 0700。数据目录里还有 bridge 脚本和 `gate.sock`，Agent 通过这个 socket 访问插件。旧版本共用的 `~/.local/share/paseo-live-browser/visual/` 会迁到第一个启动新版本的 daemon 下。

- `profile/`：Cookie、登录状态、历史和缓存。
- `state.json`：用于恢复的模式、尺寸、设置和标签页地址；地址不含账号密码、片段，也不含名字看起来是一次性的参数（启发式判断）。
- `session.json`：连接信息，以及只对这个浏览器有效、每次启动都更换的令牌；崩溃后留下的旧文件会被忽略并删除。
- `downloads/`：这个工作区的网页下载的每个文件，保留到 Agent 用 `browser_downloads` 清空为止，只在 Agent 要求时拷进工作区。
- `artifacts/`：Agent 工具保存的文件；Agent 会话连接期间，还有每个标签页的控制台输出（`console-*.log`），也可能有网页下载的文件。以上文件超过 48 小时或超出 256 MB 时都会删除。

Chromium 在数据目录下的 `.profiles/<名称>/chromium/` 保存共享登录状态。首次使用时，插件会尝试从旧快照导入 Cookie。依赖本地存储或 IndexedDB 的网站可能需要重新登录。插件的 AES-GCM 设置只适用于快照，请妥善保管整个原生配置目录。

下载先落到临时的 `playwright-artifacts-*` 目录，浏览器停止时删除。操作记录在内存中保留 12 次操作，不含输入的文字和查询参数。

为了列出 Agent 开的端口，插件会在「服务与端口」或标签页面板打开时读取 /proc：daemon 用户的监听套接字、进程名和套接字链接；对占用端口的进程，只从它的环境变量中读取 PASEO_AGENT_ID 和 PASEO_AGENT_CWD。

插件会读取 daemon 的工作区列表和 Agent Profile，并在 `~/.paseo/plugin-data/live-browser/` 中保存语言状态、翻译模板和你添加的翻译。画面、标题和地址只发给你的 Paseo 客户端；错误信息会去掉网页地址。

## 网络与进程

- Chromium 以 daemon 用户身份无头运行，能访问主机可以访问的任何 HTTP 或 HTTPS 地址，包括 `localhost` 和私有网络。
- 拒绝：其他协议、地址中嵌入的密码，以及链路本地和云服务器元数据地址（169.254.0.0/16、fe80::/10、`fd00:ec2::254`、`100.100.100.200`、`metadata.google.internal`）；网页脚本、跳转和 iframe 也一样，但不包括通过 DNS 解析到这些地址的其他域名。
- Chromium 沿用 daemon 的代理环境变量，或使用不含账号密码的 `PASEO_LIVE_BROWSER_PROXY`，并且只继承基本的环境变量。
- 进程：每个在用的登录 Profile 一个 Chromium，由使用它的工作区共用（隔离登录模式下每个工作区一个），另外每个 Agent 会话一个 Node.js bridge。Playwright MCP 在插件进程内运行；只有运行时缺少进程内入口时，每个 bridge 才自己启动一个 Playwright MCP，空闲 5 分钟后停止。
- 主机支持时开启 Chromium 沙箱，否则页面诊断会给出警告；`PASEO_LIVE_BROWSER_SANDBOX` 可强制开启（`1`）或关闭（`0`）。
- 崩溃后浏览器会重启（5 分钟内最多 3 次），并重新打开保存的页面，不会重复点击或提交。

## 限制

- Chromium 在 127.0.0.1 上的调试端口没有认证：本机任何账号只要连上它，就能拿到这个 Profile 的 Cookie 和登录状态，在已登录的网站上运行脚本，并绕过手动接管。任何命令行都不会显示这个地址，但 `/proc/net/tcp` 会向所有账号显示这个端口（`hidepid` 不隐藏套接字）；带认证的管道连接推迟到以后再做。请使用不与他人共用的主机。
- 在 Linux 上测试（x86-64，支持 ARM64）。代码里有 macOS 和 Windows 的路径（Chrome 位置，用命名管道代替 socket），尚未测试；Agent 端口列表只在 Linux 上可用。找不到浏览器时请设置 `PASEO_LIVE_BROWSER_EXECUTABLE`。
- 面板里没有下载列表（Agent 用 `browser_downloads`），没有音频、视频和完整的键盘映射；粘贴只支持纯文本，而且只能单向。
- 每当页面或其中的 iframe 加载新文档，输入都会停止。
- 单点登录、验证码和屏蔽服务器访问的网站需要逐站确认。崩溃可能丢失尚未保存的 Cookie 和尚未提交的表单。

## 更多 Paseo 插件

同作者的其他 Paseo 插件，可与 Live Browser 搭配使用：

- **[Tree Sidebar](https://github.com/NightWatcher314/paseo-tree-sidebar)** — 多代理树形侧边栏，将子代理、后台任务和跨 worktree 会话按血缘嵌套展示，支持内联搜索筛选、置顶与折叠。
- **[Custom Title](https://github.com/NightWatcher314/paseo-custom-title)** — 跨所有工作区（含非 Git 目录）自定义全局标题生成提示词，复用 Paseo 元数据生成模型。
- **[Reply Quote](https://github.com/NightWatcher314/paseo-reply-quote)** — 在桌面端/Web 端通过划词条、在 iOS/Android 通过引用弹层与对话大纲，引用任意一段 Agent 回复到输入框。
- **[Usage Bridge](https://github.com/NightWatcher314/paseo-usage-bridge)** — 将任意可执行脚本接入 Paseo 用量面板，统一监控中转站、第三方服务商或自定义 API 的配额、窗口与余额。
- **[Paseo Loader](https://github.com/NightWatcher314/paseo-loader)** — 将 Paseo 生成回复时的默认点阵替换为旋转符号、轮播状态词与脉冲三点，支持自定义词库与主题配色。
