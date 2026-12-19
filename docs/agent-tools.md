# Agent tools

How agents and integrations use the parts of `live_browser` that go beyond single Playwright MCP calls. The system these tools belong to is described in [overview.md](overview.md). 中文版见 [agent-tools.zh-CN.md](agent-tools.zh-CN.md).

## Repeatable browser checks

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

## Delegate a browser task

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

## Archive checks

For archive checks, the read-only RPC `browser.active_workspaces` takes `{}` and returns `{ workspaceIds: string[] }` for browsers running, starting or recovering on this daemon. It reads only in-memory status and skips stopping, archived and hibernating sessions. It never opens pages or restores saved browsers. At confirmation, pass `{ verify: [workspaceId] }` to include browsers that outlived a plugin restart for the selected workspaces.
