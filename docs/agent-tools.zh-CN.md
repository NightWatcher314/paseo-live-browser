# Agent 工具

Agent 和外部集成如何使用 `live_browser` 中超出单次 Playwright MCP 调用的部分。这些工具所属的系统见 [overview.zh-CN.md](overview.zh-CN.md)。English: [agent-tools.md](agent-tools.md).

## 批量检查页面

`browser_batch` 在当前标签页上按顺序执行最多 30 步。例如打开预览，等页面出现就绪提示，再一次取回正文和截图。

```json
{
  "steps": [
    {"tool": "browser_click", "arguments": {"target": {"role": "button", "name": "预览"}}},
    {"tool": "browser_wait_for", "arguments": {"text": "预览已就绪"}},
    {"tool": "browser_read_page", "arguments": {"mode": "visible", "selector": "main", "maxChars": 1200}},
    {"tool": "browser_take_screenshot", "arguments": {"scale": "css"}}
  ],
  "returnLastScreenshot": true
}
```

- `browser_click.target` 支持快照引用、唯一选择器或精确的角色与无障碍名称。重名时会报错。后续步骤取决于动态选项时，用 `browser_find` 或带过滤条件的 `finalSnapshot` 查看控件。
- 批次支持 `browser_resize` 和 `browser_emulate_media`。多尺寸检查前，用 `browser_tabs({action:"list"})` 记录原始宽高，末尾恢复。要直接返回最后一张截图，该截图步骤须省略 `filename`，截图后仍可恢复尺寸和主题。
- `browser_tabs` 和 `browser_batch` 默认精简输出。传 `output:"full"` 可分别查看完整会话或中间动作文本。每步保留从 0 开始的索引、工具和状态。超过 4,000 字符的文本会标注截断。正文读取单独按 `maxChars` 限制，保留可解析的 JSON。
- 默认在出错时停止。`stopOnError:false` 允许普通工具报错后继续。接管会中断等待并取消后续步骤。中断回执仅报告步骤进度，未确认结果的步骤需复核。重试前先核对已完成的操作和尺寸、主题恢复情况。

## 委派浏览器任务

主会话可用 `live_browser.browser_task` 委派需要判断的多步操作。先在 **Paseo → 设置 → 主机 → Agent profiles** 创建名为 `browser` 的配置，指定模型和权限。插件优先匹配 ID 为 `browser` 的配置，其次按同名查找。缺少配置时会提示，不会改用列表首项。委派使用进程内浏览器运行时和 Paseo 后台 Agent，已在 0.21.3 验证。

```json
{
  "task": "在当前计价页切换月付和年付，分别截图并报告两个价格。不要订阅。",
  "maxScreenshots": 2
}
```

子 Agent 使用同一工作区的标签页和登录状态。委派时请写清目标页面、范围和完成条件。子 Agent 按选定 profile 的权限运行，插件会要求它只用 Live Browser，但客户端可能还提供其他工具。结束后 Paseo 自动归档子 Agent 并保留历史。面板里关联的 Agent 不变。

- 主会话收到简短结果和最多 `maxScreenshots` 张内嵌截图。默认 1 张，可设为 0–3 张，0 表示只要文字。只回传子 Agent 在任务中截取的图片，保留最近的不同截图，每张不超过 200 万个 Base64 字符。
- 单次等待超过 40 秒会返回 `running` 和 `taskId`。在同一个连接里再次调用 `browser_task`，只传 `{"taskId":"…"}` 继续等待，或加上 `"cancel":true` 停止。完成后结果保留两分钟。整段任务的 `timeoutSeconds` 默认 180 秒，可设为 10–480 秒。
- 一个工作区同时只能委派一项任务。临时接管时，委派任务的下一次工具调用最多等待 15 秒。交还后须先查看页面，已执行的操作不会重放。锁定手动会停止委派任务。委派结束后可直接使用原有浏览器工具。子 Agent 无法再次调用 `browser_task`。

委派任务期间如何交还控制（`browser_resume`），见 [README.zh-CN.md 的「界面」一节](../README.zh-CN.md#界面)。

## 归档检查

归档前可调用只读 RPC `browser.active_workspaces`。传入 `{}`，返回 `{ workspaceIds: string[] }`，仅包含本机正在运行、启动或恢复浏览器的工作区。查询只读内存，跳过正在停止、已归档和已休眠的会话，不访问网页，也不恢复浏览器。确认归档时可传入 `{ verify: [工作区 ID] }`，对所选工作区额外检查插件重启后仍在运行的浏览器进程。
