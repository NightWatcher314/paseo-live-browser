# Live Browser

Live Browser runs a headless Chrome or Chromium for each login profile on the Paseo daemon's machine and streams the live page to Paseo on desktop, web, iOS and Android. Workspace agents such as Claude Code and Codex operate it through the `live_browser` MCP server; you watch every step and take over with one tap. An Agent / Manual switch shows who is in control, and after you take over the agent only sees screenshots and page text.

Workspaces using the same profile share a browser but keep separate tabs and downloads. By default workspaces share one host-level login profile, so a site you log in to once works in every workspace; isolated and named profiles are available. The interface supports English, Simplified Chinese and user-defined languages.

## What it adds

- A live view streamed over Paseo's own connection (CDP screencast in WebP, JPEG fallback), with tabs, address bar, typing tray, device presets, reader, diagnostics and activity list.
- Each viewer adapts independently to network and decoding delays. A still page gets a clear frame and hidden panels stop streaming.
- Placement in a workspace tab, the right sidebar (Explorer), the Command Center, `/live-browser [url]`, and an overview of every workspace browser.
- Automatic attachment: interactive workspace agents get `live_browser`, but the browser starts only on the first browser tool call, and only then does the workspace tab open. Leftover tabs whose browser has stopped are closed when Paseo loads.
- Scrolling takes control for 3 idle seconds and an ordinary click for 5. Choose **Stay manual** to stay in control. Editing and detected login forms keep control with you.
- Agent tools beyond Playwright MCP: `browser_batch` (up to 30 steps per call), compact snapshots (`interactiveOnly`, `filter`), `browser_read_page`, `browser_diagnostics`, `browser_profile` (switch, fork or isolate the login profile) and `browser_downloads` (copy downloads into the workspace).
- Typing straight onto the page, input methods included; input meant for a page that has since changed is dropped, never replayed. The panel or the agent answers web dialogs.
- One tap opens a workspace service, or a port one of your agents opened, in a new tab; a port held after its agent stopped shows amber.
- New tabs open a configurable homepage (Google by default, blank if cleared).
- Archiving a workspace stops its browser and keeps its profile; leftovers of missing workspaces can be stopped or deleted.

## Setup

The plugin is tested on Linux daemon hosts and needs Paseo 0.11.1 or later; workspace tabs and automatic agent attachment use newer plugin APIs (tested on Paseo 0.20). It never installs software itself. Prepare the host once:

- Run `node scripts/setup-runtime.mjs` in the plugin folder (`paseo plugin ls --json` shows it). It installs the locked `runtime-deps/` tree (Playwright MCP 0.0.82, Readability, jsdom, Turndown) into `~/.local/share/paseo-live-browser` or `PASEO_LIVE_BROWSER_RUNTIME` with `npm ci`, install scripts disabled.
- Provide a browser: system Chrome is used by default (Settings → Plugins → Live Browser → Runtime & agents can switch to Playwright's full Chromium or `chromium-headless-shell`), or set a binary in `PASEO_LIVE_BROWSER_EXECUTABLE`.
- The runtime's optional `lib/` and `fonts.conf` supply missing libraries and fonts; Chinese pages need Chinese fonts.

## Languages

English and Simplified Chinese are built in. The device language is used unless Settings → Plugins → Live Browser → Language picks one; English stands in for a missing translation. A translated copy of the bundled template in `~/.paseo/plugin-data/live-browser/locales/` adds a language. Web pages and saved agent replies keep their own language.

## Browser Agent

For a self-contained multi-step check, a workspace main agent can call `browser_task`. Set up a Paseo Agent profile named `browser` with an explicit model. A temporary child uses that profile's permissions and the workspace browser. The caller receives its answer and selected screenshots. A temporary takeover lets the worker wait and recheck the page. Locking manual control stops the task. Paseo archives the child and retains its history. See [delegating a browser task](docs/agent-tools.md#delegate-a-browser-task).

With **Attach to workspace main agents** on (the default), every interactive workspace agent gets the `live_browser` MCP server when it opens; subagents get it only if **Also attach to subagents** is on. Until the agent calls a browser tool, the bridge answers MCP discovery and listing itself and no browser starts. Separately, **⋯ → Connect browser Agent** creates a dedicated Agent with your chosen profile and sends a short setup message; a closed browser Agent is reused.

`live_browser` is Playwright MCP behind the plugin's bridge, which:

- offers a fixed list of Playwright MCP 0.0.82 tools, without `browser_run_code_unsafe` (Node.js code on the host).
- after you take over, refuses writes and page structure, network and console reads, so typed passwords never reach the Agent; it never closes the browser.
- never shows request headers or bodies (submitted passwords, tokens), only responses; a tab's request list keeps what you sent while in control until the Agent navigates it.
- sends navigation through the panel's address rules and uploads only regular files inside the workspace folder.
- runs Playwright MCP inside the plugin process, limited to the workspace's tabs and folder; saved files stay there or in `artifacts/`, readable only by the daemon user.

What the Agent reads, including every open tab's full address, enters its model conversation. Page snapshots show what is typed into form fields, passwords included, so submit login forms before handing back.

## Data on the host

Each daemon keeps its browser data in `$PASEO_HOME/plugin-data/live-browser/browser/` or under `PASEO_LIVE_BROWSER_DATA`, with one folder per workspace, all real directories of the daemon user set to 0700. The data directory also holds the bridge script and `gate.sock`, the control socket agents reach the plugin through. Data that earlier versions shared in `~/.local/share/paseo-live-browser/visual/` moves to the first daemon that starts the new version.

- `profile/`: cookies, logins, history and cache.
- `state.json`: mode, size, settings and tab addresses for restoring, without credentials, fragments or parameters whose names look one-time (a heuristic).
- `session.json`: connection details and a per-start token for this browser only; a crash leftover is ignored and removed.
- `downloads/`: every file the workspace's pages download, kept until an agent clears it with `browser_downloads`, and copied into the workspace only when an agent asks.
- `artifacts/`: files Agent tools save and, while an Agent session is attached, every tab's console output (`console-*.log`) and possibly page downloads, all deleted after 48 hours or beyond 256 MB.

Chromium stores shared logins in `.profiles/<name>/chromium/` under the data directory. On first use, Live Browser tries to import cookies from the old snapshot. Sites that rely on local storage or IndexedDB may require another sign-in. The plugin’s AES-GCM setting applies only to snapshots. Protect the entire native profile directory as private browser data.

Downloads arrive first in a temporary `playwright-artifacts-*` folder, deleted when the browser stops. The activity list keeps 12 actions in memory, without typed text or queries.

To list agents' ports, the plugin reads /proc while the services or tabs sheet is open: the daemon user's listening sockets, process names and socket links, and from a port holder's environment only PASEO_AGENT_ID and PASEO_AGENT_CWD.

The plugin reads the daemon's workspace list and agent profiles, and keeps its language state, translation templates and the translations you add in `~/.paseo/plugin-data/live-browser/`. Frames, titles and addresses go only to your Paseo clients; error messages lose page addresses.

## Network and processes

- Chromium runs headless as the daemon user and reaches any HTTP or HTTPS address the host can, including `localhost` and private networks.
- Refused: other schemes, embedded passwords, and link-local and cloud metadata addresses (169.254.0.0/16, fe80::/10, `fd00:ec2::254`, `100.100.100.200`, `metadata.google.internal`), for page scripts, redirects and frames too, but not other names DNS resolves to them.
- Chromium follows the daemon's proxy variables, or `PASEO_LIVE_BROWSER_PROXY` without credentials, and inherits only basic environment variables.
- Processes: one Chromium per login profile in use, shared by the workspaces on it (one per workspace in isolated login mode), plus a Node.js bridge per Agent session. Playwright MCP runs inside the plugin process; only if the runtime lacks that entry does each bridge start its own Playwright MCP, stopped after 5 idle minutes.
- Chromium's sandbox is on where the host supports it, else diagnostics warn; `PASEO_LIVE_BROWSER_SANDBOX` forces it on (`1`) or off (`0`).
- After a crash the browser restarts (at most 3 times in 5 minutes) and reopens saved pages without repeating clicks or submissions.

## Limits

- Chromium's debugging port on 127.0.0.1 has no authentication: any local account that connects gets the profile's cookies and logins, runs scripts on logged-in sites and bypasses manual takeover. No command line shows the address, but `/proc/net/tcp` shows the port to every account (`hidepid` does not hide sockets); an authenticated pipe is deferred. Use a host you do not share.
- Tested on Linux (x86-64; ARM64 supported). The code has macOS and Windows paths (Chrome locations, a named pipe instead of the socket) that are untested, and the agent ports list needs Linux. Set `PASEO_LIVE_BROWSER_EXECUTABLE` when no browser is found.
- No download list in the panel (agents use `browser_downloads`), no audio, video or full keyboard mapping; paste is plain text, one way only.
- Typing stops whenever a frame loads a new document.
- Single sign-on, captchas and server-blocking sites need checking per site. A crash can lose unsaved cookies and unsent forms.

## More Paseo plugins

Companion plugins from the same author that pair well with Live Browser:

- **[Tree Sidebar](https://github.com/NightWatcher314/paseo-tree-sidebar)** — Agent tree sidebar that nests sub-agents, background tasks, and linked git worktrees under their parent session, with inline search, filtering, pins, and folding.
- **[Custom Title](https://github.com/NightWatcher314/paseo-custom-title)** — Customize global workspace title prompts across all workspaces (including non-Git directories), reusing Paseo's Metadata Generation model.
- **[Reply Quote](https://github.com/NightWatcher314/paseo-reply-quote)** — Quote any part of an agent's reply into the composer, with a selection bar on desktop/web and a quote sheet with turn outline on iOS and Android.
- **[Usage Bridge](https://github.com/NightWatcher314/paseo-usage-bridge)** — Bridge any executable script into Paseo Usage to track quotas, rolling windows, and balances from relays or custom APIs.
- **[Paseo Loader](https://github.com/NightWatcher314/paseo-loader)** — Replace Paseo's working dot loader with a spinning symbol, cycling status words, and pulsing dots.
