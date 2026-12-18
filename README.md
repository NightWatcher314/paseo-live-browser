<p align="center"><img src="assets/icon.png" width="96" alt="Live Browser icon"></p>

<h1 align="center">Live Browser</h1>

<p align="center"><strong>A shared, live Chromium browser for <a href="https://paseo.sh">Paseo</a> AI coding agents.</strong><br>Your agents drive a real browser on the daemon host; you watch and take over from your phone or computer.</p>

<p align="center"><a href="README.zh-CN.md">中文说明</a> · <a href="#install">Install</a> · <a href="#how-it-works">How it works</a> · <a href="#faq">FAQ</a></p>

![Live Browser: an agent and a person sharing one browser in Paseo](assets/hero.png)

**Live Browser** (`live-browser`) is a [Paseo](https://paseo.sh) plugin that runs a headless Chrome or Chromium per login profile on the machine where the Paseo daemon runs, and streams the live page into Paseo on desktop, web, iOS and Android. Claude Code, Codex and other agents in the workspace operate it through a `live_browser` MCP server built on Playwright MCP. You see every step as it happens, and one tap hands control to you: click, type, log in, then hand it back.

Use it for agent-driven web testing, checking a dev server an agent just started, filling in admin consoles, or logging in to a site once so the agent can keep working with your session — without exposing a remote desktop, VNC or a Chrome debugging port.

## At a glance

| | |
| --- | --- |
| Plugin ID | `live-browser` |
| MCP server for agents | `live_browser` (Playwright MCP 0.0.82 behind a policy bridge) |
| Clients | Paseo desktop, web, iOS, Android |
| Daemon host | Linux (x86-64 tested, ARM64 supported) |
| Browser engine | System Chrome (default), Playwright Chromium or headless shell |
| Requirements | Paseo `>= 0.11.1`; workspace tabs and automatic agent attachment use newer Paseo plugin APIs (tested on 0.20) |
| Languages | English, Simplified Chinese, plus your own translations |
| License | MIT |

## Features

- **Live view everywhere.** The page streams over Paseo's own connection (CDP screencast, WebP with JPEG fallback, 2x on Retina screens). Nothing extra is exposed to the network.
- **Automatic quality.** Each viewer starts at a 24 FPS cap. As delivery or decoding slows, Live Browser reduces motion quality, encoded dimensions and frame rate without changing page layout. Only the newest unsent picture is kept. After about 280 ms of stillness a clear image replaces the motion frame. Hidden panels stop streaming. The View menu shows the current motion cap, feedback delay and recent image traffic. Smooth, Balanced and Sharp remain available as manual choices.
- **Explicit handover.** An **Agent / Manual** switch shows who is in control. Scrolling gives you control for 3 seconds and a normal click for 5. Further clicks and scrolling restart the countdown. Choose **Stay manual** to stay in control. Selecting **Manual**, editing a field, or a detected sign-in form keeps control with you. While manual, the agent cannot write or read page structure, network or console. Finish entering sensitive data and submit or clear the fields before returning control.
- **Agents get the browser only when they use it.** Every interactive workspace agent gets the `live_browser` MCP server. The browser starts on the first tool call, and only then does a browser tab open in that workspace.
- **Separate tabs, shared logins.** Workspaces using the same profile share a browser but keep separate tabs and downloads. By default they share a host-level login profile, so you sign in once. Agents can switch to a named profile, fork a read-only snapshot, or use an isolated one with `browser_profile`.
- **Built for agents.** `browser_batch` runs up to 30 steps in one call, `browser_snapshot` accepts `interactiveOnly` and `filter` for compact snapshots, `browser_read_page` returns article text, `browser_diagnostics` explains login and network failures, and `browser_downloads` copies downloads into the workspace.
- **Dev servers in one tap.** Open a workspace service, or a port one of your agents opened, in a new tab.
- **Fits the Paseo layout.** Workspace tab, right sidebar (Explorer), Command Center, `/live-browser [url]`, and a full-screen overview of every workspace browser.
- **Tidy by default.** Tabs open only when an agent really uses the browser. Leftover tabs whose browser has stopped close when Paseo loads. A browser left on its homepage is not restarted after a daemon restart.

## Screenshots

| Overview of all workspace browsers | Agent in control |
| --- | --- |
| ![Overview](assets/screenshot-overview.png) | ![Browser view](assets/screenshot-browser.png) |

| Phone overview | Phone, manual control |
| --- | --- |
| <img src="assets/screenshot-phone-overview.png" width="300" alt="Phone overview"> | <img src="assets/screenshot-phone-manual.png" width="300" alt="Phone manual control"> |

## Install

```bash
paseo plugin add git:NightWatcher314/paseo-live-browser
```

Or install **Live Browser** from the [Paseo plugin gallery](https://paseo.sh/plugins).

Then prepare the browser runtime once on the daemon host, from the plugin folder (`paseo plugin ls --json` shows its path):

```bash
node scripts/setup-runtime.mjs          # install the locked runtime, then check it
node scripts/setup-runtime.mjs --check  # check only
```

The script installs a locked dependency tree (`@playwright/mcp`, Readability, jsdom, Turndown) into `~/.local/share/paseo-live-browser` with `npm ci --ignore-scripts`. It does not download a browser. Live Browser uses system Chrome when it finds one; otherwise install Playwright's Chromium or point `PASEO_LIVE_BROWSER_EXECUTABLE` at a binary. Pages in Chinese, Japanese or Korean need CJK fonts on the host.

Open **⋯ → Diagnostics** in the browser view to confirm Chromium, agent tools, fonts and proxy are ready.

## How it works

1. The plugin's server side starts Chrome on demand for each shared profile and hibernates idle sessions. Native profiles live under `$PASEO_HOME/plugin-data/live-browser/browser/.profiles/<name>/chromium/`, so each daemon keeps its own.
2. Paseo clients receive frames and send input through plugin RPC and subscriptions, over the connection you already use for Paseo.
3. Agents talk to `live_browser`, a small bridge in front of Playwright MCP. The bridge allows a fixed list of tools, applies manual takeover, refuses request headers and bodies, keeps uploads inside the workspace folder, and routes navigation through the same address rules as the panel.
4. Until an agent calls a browser tool, the bridge answers MCP discovery and listing itself, so starting an agent never starts a browser.

Workspace tabs and Explorer panels always control their own workspace. After you unarchive a workspace, the panel waits for it to reappear. If its browser has stopped, select **Start browser**. To switch workspaces, choose **All browsers** and select a browser on the standalone Live Browser screen.

For archive checks, the read-only RPC `browser.active_workspaces` takes `{}` and returns `{ workspaceIds: string[] }` for browsers running, starting or recovering on this daemon. It reads only in-memory status and skips stopping, archived and hibernating sessions. It never opens pages or restores saved browsers. At confirmation, pass `{ verify: [workspaceId] }` to include browsers that outlived a plugin restart for the selected workspaces.

### Repeatable browser checks

Use `browser_batch` for up to 30 known steps on the active tab. This example opens a preview, waits for the result and returns both the text and the screenshot in one response.

```json
{
  "steps": [
    {"tool": "browser_click", "arguments": {"target": {"role": "button", "name": "Preview"}}},
    {"tool": "browser_wait_for", "arguments": {"text": "Preview ready"}},
    {"tool": "browser_read_page", "arguments": {"mode": "visible", "selector": "main", "maxChars": 1200}},
    {"tool": "browser_take_screenshot", "arguments": {"scale": "css"}}
  ],
  "returnLastScreenshot": true
}
```

- `browser_click.target` accepts a snapshot ref, a unique selector or an exact accessible role and name. Ambiguous matches fail. For dynamic choices, inspect the current controls with `browser_find` or a filtered `finalSnapshot`.
- `browser_resize` and `browser_emulate_media` work inside batches. To compare layouts, record the starting size from `browser_tabs({action:"list"})`, check each size and restore it at the end. Leave `filename` off the last screenshot to return it inline. Later steps can still reset the viewport or theme.
- Both `browser_tabs` and `browser_batch` default to compact replies. Pass `output:"full"` for the complete session or intermediate action text. Batch steps report a zero-based index, tool and status. Text over 4,000 characters is marked as truncated. The reader keeps its own `maxChars` limit and returns intact JSON.
- A failed step stops the batch by default. `stopOnError:false` lets later steps run after ordinary tool errors. Taking control cancels pending steps. Interrupted batches report step status and omit page output. Review any uncertain step. Check what already ran before retrying, including any planned restore steps.

### Delegate a browser task

For a multi-step check that requires judgment, the main workspace agent can call `live_browser.browser_task`. In **Paseo → Settings → Host → Agent profiles**, create a profile named `browser` and choose its model and permissions. The plugin uses the profile with ID `browser` first, then one named `browser`. It never falls back to the first profile. Delegation uses the in-process browser runtime and Paseo background agents (tested on 0.21.3).

```json
{
  "task": "On the active pricing tab, compare monthly and annual billing. Report the two prices and capture each view. Do not subscribe.",
  "maxScreenshots": 2
}
```

Select **Agent** to return control immediately. A main agent with delegation enabled can call `browser_resume` after a new explicit chat handoff such as “resume browser”. The server verifies the latest user message and its time against the last manual action. If verification fails, use the panel.

The child uses the same tabs and login state. It gets the task and the profile instructions, so include the target, constraints and expected result. It runs with the selected profile's permissions. The plugin asks it to use only Live Browser tools. Its provider may also offer other tools. Paseo archives the child after the run and retains its history. The panel's linked agent stays unchanged.

- The main agent receives a short answer and up to `maxScreenshots` inline screenshots (default 1, range 0–3). Use 0 for text only. Only screenshots taken by the child are included. The bridge keeps the most recent distinct images up to 2 million base64 characters each.
- After 40 seconds the tool can return `running` and a `taskId`. Call `browser_task` again on the same connection with just `{"taskId":"…"}` to collect the result, or add `"cancel":true` to stop. A completed result expires after two minutes. `timeoutSeconds` limits the whole run (default 180, range 10–480).
- One task owns the workspace browser at a time. A temporary takeover lets the worker wait for control and inspect the page again. Locking manual control ends the task. Completed actions persist. Direct browser tools remain available between tasks. The worker cannot delegate another browser task.

## Settings

**Settings → Plugins → Live Browser → Runtime & agents**

| Setting | Default | What it does |
| --- | --- | --- |
| Attach to workspace main agents | On | Adds the lazy `live_browser` MCP server to interactive workspace agents |
| Also attach to subagents | Off | Lets subagents use the browser too |
| Auto-open workspace tab on agent use | Workspace tab (background) | Or the right sidebar, or off |
| Browser engine | System Chrome | Or Playwright full Chromium, or headless shell |
| Default homepage / new tab URL | `https://www.google.com` | Leave blank for an empty page |
| New workspace login mode | Shared | Or isolated per workspace |

Environment variables for the daemon process:

| Variable | Purpose |
| --- | --- |
| `PASEO_LIVE_BROWSER_RUNTIME` | Runtime directory (default `~/.local/share/paseo-live-browser`) |
| `PASEO_LIVE_BROWSER_DATA` | Browser data of this daemon (default `$PASEO_HOME/plugin-data/live-browser/browser`) |
| `PASEO_LIVE_BROWSER_EXECUTABLE` | Chrome or Chromium binary to use |
| `PASEO_LIVE_BROWSER_PROXY` | Proxy for the browser only (no credentials) |
| `PASEO_LIVE_BROWSER_SANDBOX` | `1` forces Chromium's sandbox on, `0` off; automatic when unset |
| `PASEO_LIVE_BROWSER_PROFILE_ENCRYPT` | `0` stores shared profile snapshots unencrypted (AES-GCM by default) |

## Privacy and security

- Frames, titles and addresses go only to your Paseo clients. Whatever the agent reads, including open tab addresses, goes into its model conversation.
- Profiles, cookies and logins stay on the daemon host in directories readable only by the daemon user (0700). The plugin’s AES-GCM encryption covers snapshots only. Treat native Chromium profiles as sensitive data.
- The browser can reach anything the host can, including `localhost` and private networks. Link-local and cloud metadata addresses are refused.
- Agents reach the plugin through a Unix socket in the data directory that only the daemon user can open. Chromium's debugging port listens on 127.0.0.1 without authentication. Use a host you do not share with untrusted local users.

The full data, network and process list is in [OVERVIEW.md](OVERVIEW.md).

## FAQ

**How is this different from Paseo's built-in browser?**
Paseo's built-in browser runs inside the desktop app on your computer. Live Browser runs on the daemon host, so it keeps running when your laptop sleeps, works from your phone, and reaches the same `localhost` your agents' dev servers listen on.

**Does every agent start a Chrome process?**
No. Agents get the MCP server, but Chrome starts only on the first browser tool call, and the workspace tab appears only then.

**Can I log in once and let agents reuse it?**
Yes. Take over, log in, hand back. With the default shared profile, other workspaces get the login too.

**Does it work with Claude Code and Codex?**
Any Paseo agent provider that supports MCP servers can use `live_browser`.

## More Paseo plugins

Companion plugins from the same author that pair well with Live Browser:

- **[Tree Sidebar](https://github.com/NightWatcher314/paseo-tree-sidebar)** — Agent tree sidebar that nests sub-agents, background tasks, and linked git worktrees under their parent session, with inline search, filtering, pins, and folding.
- **[Custom Title](https://github.com/NightWatcher314/paseo-custom-title)** — Customize global workspace title prompts across all workspaces (including non-Git directories), reusing Paseo's Metadata Generation model.
- **[Reply Quote](https://github.com/NightWatcher314/paseo-reply-quote)** — Quote any part of an agent's reply into the composer, with a selection bar on desktop/web and a quote sheet with turn outline on iOS and Android.
- **[Usage Bridge](https://github.com/NightWatcher314/paseo-usage-bridge)** — Bridge any executable script into Paseo Usage to track quotas, rolling windows, and balances from relays or custom APIs.
- **[Paseo Loader](https://github.com/NightWatcher314/paseo-loader)** — Replace Paseo's working dot loader with a spinning symbol, cycling status words, and pulsing dots.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build:bridge   # after changing server/bridge/; npm test checks the bundle
node scripts/preview.mjs --serve   # synthetic UI preview at http://127.0.0.1:4196
```

## Credits

Live Browser is a fork of Server Browser from [zhjiang22/paseo-plugins](https://github.com/zhjiang22/paseo-plugins) by Zhihan JIANG and contributors, with live streaming, workspace tabs, automatic agent attachment, shared profiles and the changes listed in [CHANGELOG.md](CHANGELOG.md). Port discovery is adapted from [paseo-port-forward](https://github.com/alessandrocornacchia/paseo-port-forward). See [NOTICE](NOTICE).

MIT licensed.
