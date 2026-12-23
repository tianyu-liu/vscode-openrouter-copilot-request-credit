# AGENTS.md — instructions for AI assistants working on this extension

> This file is for AI coding assistants (Kilo, Claude Code, Cursor, Cline,
> Continue.dev, Aider, etc.) working in this repository. It is **not** for
> human readers; see `README.md` for that.
>
> This file is synced/shared, so it intentionally contains **no**
> organization-specific content.

## What this is

A small **VS Code extension** that registers the **"OpenRouter: RC"** provider vendor in
**Copilot Chat**, with a native model group for each named direct OpenRouter connection.
The package/vendor identifiers stay unchanged. Connection names and permanent internal IDs are separate.

Direct OpenRouter requests bypass Copilot's CAPI proxy so the extension can send OpenRouter's
`provider` routing object, `session_id`, and other request-body options. Credit tracking from the retired
`tianyu-liu.openrouter-key-credit-check` extension remains fully merged and is scoped to each direct
OpenRouter connection.

**Core flow (paste-apply):** add a connection and an optional credential in **Settings**, then use the named connection
tab to paste request JSON, inspect usage, and configure its request. For OpenRouter, build the JSON at
the [OpenRouter Request Builder](https://openrouter.ai/request-builder). Shared Settings holds the
refresh interval, status-bar budget display mode, prompt safeguard, and output reserve. Each connection
controls whether its queried server budget appears beside the OpenRouter status-bar icon. Direct
OpenRouter connections do not use local estimates or local spending-limit/reset/BYOK controls; saved
legacy fields remain preserved for dormant `gateway` and `openai-compatible` records. Copilot's selected model group
controls request routing.

The transport supports tools, image input, SSE streaming, cancellation, and thinking traces. Direct
connections expose the full OpenRouter catalog with an optional account-availability filter. Saved
`gateway` and `openai-compatible` records, credentials, and scoped data are preserved. The release panel and
router keep those connections inactive. Proxy transport remains covered by internal tests. See
[Request pipeline](docs/agent/request-pipeline.md).

## Repo naming and origin

- Repository (kept): `tianyu-liu/vscode-openrouter-copilot-request-credit` — the GitHub
  name may stay different from the extension id. Display names:
  **"OpenRouter for Copilot with Custom Request & Credit Check"** (extension) and
  **"OpenRouter: RC"** (model picker).
- Machine identifiers: package name /
  provider vendor id `openrouter-copilot-request-credit`, command ids
  `openrouterCopilot.*`, config namespace `openrouterCopilot.*`. Four former global connection settings
  are now deprecated: `hideUnavailableModels` still has an editable per-connection equivalent in the
  panel, while `creditLimit`, `creditResetPeriod`, and `creditIncludeByok` are retained only as
  compatibility inputs for dormant proxy records (direct OpenRouter connections use server budgets).
  Migration moves the old `openrouterApiKey` into an isolated SecretStorage slot.
- The standalone `openrouter-key-credit-check` extension (status bar + usage dashboard) was absorbed
  into this repository and is **fully merged** — do not split it back out; its
  `openrouterCreditCheck.*` namespace was folded into `openrouterCopilot.credit*`.
- The extension has no platform-specific code and must stay platform-agnostic.

## Commands

```bash
npm install          # first time (commit package-lock.json)
npm run compile      # tsc build + typecheck (strict) → out/
npm run watch        # tsc --watch during development
npm test             # compile + launch the VS Code integration test runner (mocha)
npm run preview      # compile, watch and serve the control panel at http://127.0.0.1:8765
npm run preview:serve # serve only (pair with `npm run watch`); live-reloads on rebuild
npm run package      # vsce package → openrouter-copilot-request-credit-<ver>.vsix (no marketplace publish; install from VSIX)
```

Marketplace releases use the [GitHub Actions publishing workflow](docs/agent/publishing.md).

No lint setup exists for this TypeScript project; `tsc --strict` is the gate.
Run `npm run compile` (and `npm test` when behavior changed) before committing.

Target the latest VS Code Stable release for development, reviews, and release verification.
Run the integration and native model-group suites on that release and record the version tested.
`engines.vscode` declares the minimum version that can install the extension. Raise it when a
required API changes that minimum. Keep API types on a compatible range in the manifest.

**Panel preview (dev UI).** `scripts/panel-preview.mjs` (excluded from the VSIX) renders the panel
and the picker's model cards in a normal browser, so their markup/styles can be debugged, reviewed,
and iterated on **without installing the VSIX or reloading the VS Code extension host**. It stubs
the `vscode` module with a recursive proxy so `out/panel.js` can be `require`d in plain Node, strips
the webview CSP, injects a `--vscode-*` theme shim and an `acquireVsCodeApi` stub (so tabs and
controls work), and serves synthetic fixtures. The preview-only toolbar selects the connection,
budget scenario, theme, and a desktop or 390px iframe viewport. Actions do not save; non-password
drafts, active tab, and scroll position survive rebuild reloads in the browser session. URL parameters
`connection=personal|work`, `scenario=multiple|all|defaults|uncapped|unknown`, `theme=light|dark`,
`width=desktop|narrow`, and `tab=connection|settings` provide deep links; `toolbar=0` hides the toolbar.
`/model-info` renders representative model picker cards. The watcher rebuilds TypeScript and the page
reloads on compiled JavaScript or fixture changes. `preview:serve` leaves compilation to another process;
restart it after editing the preview script. Override port 8765 with `PANEL_PREVIEW_PORT` or an argument.
For Remote SSH, the server binds only to remote loopback. To view `http://127.0.0.1:8765` in
VS Code's integrated browser over Remote SSH, optionally enable `workbench.browser.enableRemoteProxy`
and set `workbench.browser.dataStorage` to `"default"` in your user settings.
For an external browser, use VS Code's Ports view to forward the port and open its forwarded URL.
The workspace labels port 8765; customize port attributes as needed for other preview ports.

**Request-dump debug hook.** The **Run Extension (dev host, request dump)** launch configuration sets
`OPENROUTER_RC_DEBUG=1`. The Extension Development Host writes `openrouter-requests.jsonl` under that
extension host's VS Code extension log directory (`context.logUri`). Installed builds ignore the flag.
The log contains the serialized `/chat/completions` body, including prompt text, tool content, and
images supplied to the model. Keep it private. Each body is recorded before transmission and after
prompt sanitization. A guardrail retry with a new body gets its own entry.

For settings and attribution evidence, the profile's `connections.sqlite` in the extension's global
storage contains `connectionRegistry.v1` and scoped keys under `connections.<id>.*`. These include
`sessionCosts`, workspace-keyed `parentSessions`, `requestTemplate`, and `contextCaps`. Credentials
stay in SecretStorage. The registry contains slot references. Older builds kept the registry and
scoped records in VS Code global state. See [Storage and migration](docs/agent/architecture.md#storage-and-migration).

## Architecture

- [extension.ts](src/extension.ts) — activation, the registry/router registration, per-connection credit refresh, status bar,
  panel selection, native group lifecycle, commands, and shared-setting listeners.
- [connections.ts](src/connections.ts) — connection definitions, validation, isolated state/credentials, recoverable migration,
  and mutation revisions. Details: [architecture.md](docs/agent/architecture.md).
- [connectionCredentials.ts](src/connectionCredentials.ts) — shared OpenRouter-key syntax rejection for proxy form,
  storage, and request boundaries.
- [connectionProvider.ts](src/connectionProvider.ts) — the registered `LanguageModelChatProvider`; dispatches native groups by
  connection ID, scopes model IDs, and rejects stale model revisions.
- [nativeGroups.ts](src/nativeGroups.ts) — explicit native group add/rename/remove and initial migration through the active
  client's profile. Details: [architecture.md](docs/agent/architecture.md).
- [panel.ts](src/panel.ts) — the single webview with shared **Settings** and one tab per named connection.
- [provider.ts](src/provider.ts) — per-connection child provider: discovery, request building/streaming, caches,
  usage, spend ledger, and parent attribution. Details: [Provider internals](docs/agent/provider.md).
- [modelInfo.ts](src/modelInfo.ts) — pure model-card/tooltip rendering, reasoning and context-cap picker schemas, context-budget math. Details: [Context window sizing](docs/agent/context-window.md) and [architecture.md](docs/agent/architecture.md).
- [storage.ts](src/storage.ts) — bounded legacy-compatible key helpers; production uses the registry's isolated
  SecretStorage facade. [logic.ts](src/logic.ts) — pure credit/cost math; [src/test/](src/test/) — mocha integration suite.
  Details: [architecture.md](docs/agent/architecture.md).

## Detailed docs

- [Provider internals](docs/agent/provider.md) — catalog/picker, request build and streaming, P10 usage, P12/P12b/P13/P13b/P14 spend, P15 `session_id`, P17/P18, API contract, test seams. Read before changing request/response behavior.
- [Session identity](docs/agent/session-identity.md) — P11 across reloads plus the utility flows. Read before touching `session_id` or attribution.
- [Context window sizing](docs/agent/context-window.md) — P16 reserve/budget math, the Context size picker menu, and compaction.
- [Request pipeline](docs/agent/request-pipeline.md) — paste-apply semantics, enforced behaviors, canonical templates.
- [Harness boundary](docs/agent/harness-boundary.md) — the single funnel and agent-host BYOK visibility; full evidence in [docs/copilot-harness-modes.md](docs/copilot-harness-modes.md).
- [Verification status](docs/agent/verification.md) — what is verified, the closed live pilot, residual gaps.
- [Next harness handoff](docs/agent/next-harness-handoff.md) — current implementation, evidence boundaries, and prioritized probes.
- [Upstream limitations](docs/agent/upstream-limitations.md) — no-client-side-fix issues for the README.

## Conventions

- **No redundant comments**; keep explanatory doc comments where they document
  non-obvious contracts (`logic.ts` keeps its ported comments).
- TypeScript strict (`tsconfig.json`), PEP-8-style clarity, 120-char lines.
- Keep the human-facing `README.md` plain and short; it doubles as the hand-out
  ("install from VSIX, open the panel, paste key and template").
- Commit `package-lock.json`; never commit `node_modules/`, `out/`, `.vscode-test/`,
  or `*.vsix` (already gitignored).
- **Never commit secrets.** Keys live in VS Code SecretStorage, one isolated credential per connection;
  there is no key material in repository files or settings.
- Commit and push are the user's call in this repo.
- Tests must never hit the network or the real keychain (see `extension.test.ts`
  fetch stub). Keep `logic.ts` free of `vscode` imports.
- Before changing VS Code API usage, check `node_modules/@types/vscode/index.d.ts` and the API contract in [Provider internals](docs/agent/provider.md) (the running host is usually newer; runtime-only capabilities are probed defensively).
