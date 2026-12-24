# Live Browser

Read [docs/overview.md](docs/overview.md) first: it describes what the system consists of and how the parts connect.

## Documents

- `README.md` and `README.zh-CN.md` are entry pages: what the plugin is, how to install and start it, where to read more. Behavior detail goes into `docs/`.
- `OVERVIEW.md` and `OVERVIEW.zh-CN.md` are the plugin listing page shipped with the plugin. Keep them user-facing.
- When a change alters what the system is made of, how it is deployed or released, or behavior a reader relies on, update `docs/overview.md` or the relevant topic document (`docs/agent-tools.md`), and its Chinese translation, in the same change.
- Keep translated pairs in step: `README.md` / `README.zh-CN.md`, `OVERVIEW.md` / `OVERVIEW.zh-CN.md`, `docs/overview.md` / `docs/overview.zh-CN.md`, `docs/agent-tools.md` / `docs/agent-tools.zh-CN.md`.
- `README.zh-CN.md` follows upstream's `server-browser/README.md` (zhjiang22/paseo-plugins). Do not restructure the upstream text; put fork additions in `docs/`.
- Design principles live in `docs/principles.md`. Write them only after the owner confirms them.
- This is a public repository: no personal paths, host names, account names or credentials.

## Verification

```bash
npm ci
npm run typecheck
npm test               # needs the host runtime from scripts/setup-runtime.mjs
npm run build:bridge   # after changing server/bridge/; npm test checks the bundle
npm run build:chunks   # after changing ui-chunk.client.tsx or client/
npm run test:ui        # Playwright against the synthetic preview
```
