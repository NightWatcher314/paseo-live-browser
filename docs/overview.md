# Live Browser: system overview

This document describes what the repository consists of today and how its parts work together. The plugin listing page is [OVERVIEW.md](../OVERVIEW.md); installation and everyday use are in [README.md](../README.md). 中文版见 [overview.zh-CN.md](overview.zh-CN.md).

## What it is

Live Browser is a [Paseo](https://paseo.sh) plugin (ID `live-browser`). It runs headless Chrome or Chromium on the machine where the Paseo daemon runs and shows the live page inside Paseo clients (desktop, web, iOS, Android).

Two kinds of users share each browser:

- **Agents** in a workspace (Claude Code, Codex, any provider that supports MCP servers) operate it through the `live_browser` MCP server.
- **People** watch the page in a Paseo panel, take control to click, type or log in, and hand control back.

## Relation to upstream

The plugin is a fork of Server Browser, the `server-browser/` directory of [zhjiang22/paseo-plugins](https://github.com/zhjiang22/paseo-plugins).

- This repository holds that directory at its root. Its history is the directory's history with rewritten commit IDs, so the two repositories share no commit and `git merge` does not apply. An upstream change arrives as a patch from `server-browser/` onto the repository root.
- The fork renamed the identifiers: plugin ID `live-browser`, MCP server `live_browser`, environment prefix `PASEO_LIVE_BROWSER_`, settings ID `live-browser-runtime`.
- `README.zh-CN.md` follows the structure and most of the text of upstream's `server-browser/README.md`. `README.md` (English), the `OVERVIEW*.md` pages and everything under `docs/` belong to this fork.
- Some files are copies of sources shared across the upstream plugin collection, as their header comments state: `client/kit.tsx`, `shared/i18n.ts`, `server/i18n-server.ts`, `server/i18n-audit.ts`. This repository has no sync command; upstream changes to them are ported by hand.
- Fork additions are listed in [CHANGELOG.md](../CHANGELOG.md); attribution is in [NOTICE](../NOTICE).

## Parts

Paseo loads the two entry files from the plugin folder. The plugin has no runtime npm dependencies of its own; it imports only the libraries the Paseo host provides.

| Path | Responsibility |
| --- | --- |
| `paseo-plugin.json` | Plugin manifest: ID, name, description, icon, gallery media, required Paseo version, zh-CN listing text. |
| `index.server.ts` | Server entry. Registers settings, RPC handlers, subscriptions and lifecycle hooks, and injects the `live_browser` MCP server into agents as they open. |
| `index.client.tsx` | Client entry (resident stub). Registers the screen, sidebar item, workspace panel (workspace tab and Explorer), settings screens, Command Center items and the `/live-browser` slash command. Loads the UI chunk on first use. |
| `ui-chunk.client.tsx`, `client/` | The UI: browser view, frame canvas, input queue, overview of all browsers, tab strip, ports list, settings and language screens. Bundled into the UI chunk. |
| `shared/` | Contracts used by both sides: RPC and subscription definitions (`browser.*`), settings schema, device presets, text catalogs (`shared/locales/`). |
| `server/browser-manager.ts` | `BrowserManager`: the registry of workspace sessions, configuration and the control gate. It wires the modules below. |
| `server/lifecycle.ts`, `server/profile-runtimes.ts`, `server/chromium-executable.ts`, `server/runtime.ts` | Start, stop, crash recovery, restore, idle hibernation and the concurrency cap; one Chromium process per login Profile; locating the Chromium binary; Chromium arguments and environment. |
| `server/pages.ts`, `server/dialogs.ts`, `server/dialog-watch.ts`, `server/screencast.ts`, `server/frame.ts`, `server/stream-pacing.ts`, `server/frame-outbox.ts` | Tab tracking by CDP target, page dialogs, screenshots and the live CDP screencast with per-viewer pacing. |
| `server/control-mode.ts`, `server/handoff.ts`, `server/manual-actions.ts`, `server/manual-target.ts` | Who is in control (Agent or Manual), temporary handover, the panel's actions and live input, and the check that input still targets the page it was made on. |
| `server/gate.ts`, `server/control-routes.ts`, `server/agent-calls.ts`, `server/inprocess-mcp.ts`, `server/mcp-steps.ts` | The control socket, its routes, the tool policy and leases for agent calls, the in-process Playwright MCP backend scoped to one workspace's tabs, and `browser_batch`. |
| `server/bridge/`, `server/bridge-source.ts`, `server/generated/bridge.txt` | The MCP bridge each agent runs: TypeScript source, the loader that writes it to the data directory, and the committed bundle. |
| `server/browser-task.ts`, `server/browser-task-tools.ts` | `browser_task` delegation to a temporary child agent, and `browser_resume`. |
| `server/profiles.ts`, `server/profile-storage.ts`, `server/downloads.ts`, `server/artifacts.ts`, `server/session-store.ts`, `server/private-files.ts` | Login Profiles and `browser_profile`, snapshot import and encryption, downloads, artifact cleanup, per-workspace state files, private-directory checks. |
| `server/navigation.ts` | The address rules shared by the panel, agents and restored tabs. |
| `server/reading.ts`, `server/diagnostics.ts` | `browser_read_page` (article extraction in a worker thread) and `browser_diagnostics`. |
| `server/agent-ports.ts`, `server/proc-ports.ts` | Ports that agents opened, read from `/proc` on Linux. |
| `server/service.ts`, `server/overview.ts`, `server/orphans.ts` | The daemon's workspace and agent directories, the cross-workspace overview, and leftovers of workspaces that are gone. |
| `server/client-chunks.ts`, `server/ui-chunk.ts`, `server/generated/ui-chunk.txt`, `shared/generated/` | Serving the committed UI chunk to clients over RPC, with its hash manifest. |
| `runtime-deps/` | The locked dependency tree of the host runtime (`@playwright/mcp`, Readability, jsdom, Turndown). |
| `scripts/` | `setup-runtime.mjs` (install and check the host runtime), `build-bridge.mjs`, `build-client-chunks.mjs`, `preview.mjs`. |
| `preview/` | A synthetic UI preview with fictional fixtures; needs no daemon. |
| `tests/` | Unit and integration tests (`*.test.ts`), the UI test (`ui.spec.ts`) and scripts that check a real daemon (`live-*.mjs`). |
| `assets/` | Icon, hero image and screenshots, with zh-CN variants. |

## Main flows

### An agent gets the browser

1. When an agent opens, the `agent.open.before` hook in `index.server.ts` adds an MCP server named `live_browser` to it: a stdio command that runs the bridge script with the daemon's Node.js, in lazy mode, for that workspace. The hook skips history and background opens, agents without a workspace, providers without MCP support, and agents the plugin created itself. The **Attach to workspace main agents** and **Also attach to subagents** settings decide the rest.
2. In lazy mode the bridge answers MCP initialization and listing itself from a static tool catalog. No browser starts.
3. On the first tool call the bridge asks the plugin, over the control socket, to start the workspace's browser. The plugin writes `session.json` for that workspace with a fresh token.
4. The server pushes a `browser.agent_activity` event. Clients that subscribe open the workspace tab or the Explorer panel, according to the **Auto-open workspace tab on agent use** setting.

### An agent tool call

1. The bridge sends the call to the control socket (`gate.sock`) with the workspace token from `session.json`. A token works only for its own workspace's browser.
2. `server/control-routes.ts` checks the token, the session state and whether a delegated task owns the browser, and waits for a temporary handover to finish.
3. `server/agent-calls.ts` applies the policy: a fixed list of tools; in Manual mode writes and the reads that can carry typed data (page structure, network, console) are refused; request headers and bodies are never returned; uploads must be regular files inside the workspace folder; navigation goes through `server/navigation.ts`. Each call holds a lease that expires if it is not renewed.
4. The call runs in the plugin process on a Playwright MCP backend that sees only that workspace's tabs (`server/inprocess-mcp.ts`). The plugin loads Playwright MCP from the host runtime directory. When the runtime cannot provide the in-process backend, the bridge starts Playwright MCP as a child process from the same runtime directory instead.

Tool behavior that agents rely on is described in [agent-tools.md](agent-tools.md).

### A person watches and takes over

1. The client subscribes to `browser.frame_stream`. The server runs a CDP screencast of the active tab and pushes frames (WebP, or JPEG as a fallback). Each viewer acknowledges frames through `browser.frame_feedback`; `server/stream-pacing.ts` adjusts frame rate, quality and encoded size per viewer, and `server/frame-outbox.ts` keeps only the newest unsent frame. A client without subscriptions polls `browser.frame`.
2. Clicks, keys, text and scrolling travel through `browser.input`; buttons and settings through `browser.action`. Every input names the page context it was made on. The server drops input whose tab, document, viewport or controller changed.
3. `server/control-mode.ts` holds the mode. A scroll or click in Agent mode starts a temporary handover that returns control after a few idle seconds. Editing, a detected sign-in form or choosing Manual keeps control with the person.
4. In Manual mode an agent can still take screenshots, read page text and run diagnostics.

### Delegation

`browser_task` creates a temporary background child agent in the same workspace through the Paseo SDK, using the Agent profile named `browser`. The child gets its own bridge process bound to the task and works on the same tabs and logins. One task owns a workspace's browser at a time. `browser_resume` returns control to the Agent only after the server verifies the latest user message of the calling agent against the time of the last manual action.

### Browser lifecycle

- Workspaces that use the same login Profile share one Chromium process and keep separate tabs and downloads. A workspace on the `isolated` Profile, or on a fork, gets a throwaway context inside the shared Chromium. With the host setting **New workspace login mode** set to isolated, each workspace gets its own persistent profile directory and its own Chromium.
- A browser idle for longer than the idle timeout (25 minutes by default) hibernates. When more browsers run than the concurrency cap (6 by default), the least recently used idle ones hibernate. Browsers with viewers, running agent calls or manual operations are exempt.
- After a daemon restart or plugin reload, saved browsers stay hibernated until a viewer opens the panel or an agent calls a tool.
- After a Chromium crash the session restarts with delays of 1, 3 and 8 seconds, at most 3 times in 5 minutes, and reopens the saved tabs.
- Archiving a workspace stops its browser and keeps its data. A workspace that reappears in the daemon's list gets its browser back. Leftovers of missing workspaces are listed for stopping or deletion (`server/orphans.ts`).

## Data and configuration

| What | Where | Owner |
| --- | --- | --- |
| Host runtime: Playwright, Playwright MCP, reader libraries, optional `lib/` and `fonts.conf` | `~/.local/share/paseo-live-browser`, or `PASEO_LIVE_BROWSER_RUNTIME` | The operator, through `scripts/setup-runtime.mjs`. The plugin only reads it. |
| Browser data of one daemon | `$PASEO_HOME/plugin-data/live-browser/browser/`, or `PASEO_LIVE_BROWSER_DATA` | The plugin. Directories are 0700, files 0600, owned by the daemon user. |
| Bridge script and control socket | `mcp-bridge.mjs` and `gate.sock` in the data directory (a named pipe on Windows) | The plugin; rewritten at start. One plugin instance serves a data directory. |
| Shared login Profiles | `.profiles/<name>/chromium/` in the data directory | Chromium. Private browser data. |
| Per-workspace files | `<data>/<workspace ID>/`: `state.json`, `session.json`, `agent.json`, `artifacts/`, `downloads/`, and `profile/` in isolated login mode | The plugin, Playwright MCP (`artifacts/`) and Chromium (`profile/`). |
| Host settings | Paseo settings `live-browser-runtime` (host scope), defined in `shared/fork-settings.ts` | The user, in **Settings → Plugins → Live Browser → Runtime & agents**. |
| Language choice and user translations | `$PASEO_HOME/plugin-data/live-browser/locales/` | The user; the plugin rewrites `templates/` there. |
| Environment variables of the daemon process | `PASEO_LIVE_BROWSER_*` | The operator. See [README.md](../README.md#settings). |

Host settings and their defaults: attach to workspace main agents (on), attach to subagents (off), auto-open tab (background workspace tab), browser engine (system Chrome), homepage (`https://www.google.com`), new workspace login mode (shared), idle timeout (25 minutes; 0 turns it off), maximum concurrent browsers (6; 0 means no cap).

## Where it runs

- The server side runs inside the Paseo daemon process on the daemon host. Chromium and the per-agent bridge processes run on the same host as the daemon user.
- The client side runs inside every Paseo client. It receives frames and sends input over the client's existing Paseo connection; the plugin opens no network port for clients.
- Chromium's debugging port listens on `127.0.0.1` with a random port and has no authentication. Agents reach the plugin only through the control socket.
- Daemon hosts are tested on Linux (x86-64; ARM64 supported). The code also has macOS and Windows paths: system Chrome locations and Playwright build names per platform, a named pipe instead of the Unix socket and PowerShell process checks on Windows (`server/windows-process.ts`). These are untested. The agent ports list reads `/proc` and the runtime's `lib/` joins `LD_LIBRARY_PATH`, so both work on Linux only.

## Build, release and verification

- **No install-time build.** Paseo loads the TypeScript entry files directly. Two bundles are committed and must be rebuilt after their sources change:
  - `npm run build:bridge` bundles `server/bridge/` into `server/generated/bridge.txt`.
  - `npm run build:chunks` bundles `ui-chunk.client.tsx` and `client/` into `server/generated/ui-chunk.txt` and writes `shared/generated/ui-chunk-manifest.ts`.
  Both scripts accept `--check` to report a stale bundle.
- **Release.** A release is a commit `release: Live Browser <version>` that raises the version in `package.json`, `package-lock.json`, the version strings in server code (the bridge's server info and the in-process MCP client info, with the rebuilt bridge bundle) and `CHANGELOG.md`, followed by a tag `v<version>`. Users install from the Git repository (`paseo plugin add git:NightWatcher314/paseo-live-browser`) or from the Paseo plugin gallery.
- **Verification.** The repository has no CI configuration; checks run locally:
  - `npm run typecheck`
  - `npm test`: unit tests and integration tests against a real Chromium and Playwright MCP. They need the host runtime and use temporary profiles.
  - `npm run test:ui`: Playwright against the synthetic preview at desktop and phone sizes.
  - `npm run test:agent`, `test:ux`, `test:agent-tabs`, `test:typing`: scripts against a real daemon. They are not part of `npm test` and require explicit workspace settings through `BROWSER_TEST_*` variables.
