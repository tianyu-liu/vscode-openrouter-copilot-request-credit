# Verification status

## What is verified

**0.5.2, 2026-12-23:** Clean strict compilation, **643 integration tests**, and **seven native
model-group lifecycle and restart checks** passed on Linux VS Code Stable **1.151.1** (`xvfb-run`).
Coverage includes transactional connection switching with draft preservation, recoverable missing
or failed SecretStorage states, sanitized preset credential reads, live credential-identity patches
without full HTML replacement (clearing submitted password inputs on save while keeping unsent
edits), immediate `/key` display with non-blocking stale-guarded `/credits` updates, single-row
`Limiting` budget selection, duplicate/contradictory budget metadata handling, sub-cent formatting
(`<$0.01` / `-<$0.01`), incomplete OpenRouter+BYOK totals, strict `saveKey` message validation,
keyboard-accessible scrolling and focus restoration, automated localization parity across all 341
runtime keys and 21 manifest keys (0 missing, 0 orphaned, 0 placeholder mismatches), and
partial/truncated-build preview recovery. The clean packaged VSIX (`0.5.2`) contained 29 files
(140,237 bytes), including all 12 runtime JavaScript files matching `out/` byte-for-byte, with no
internal docs, tests, scripts, or private content. `npm audit` returned **0 vulnerabilities**.

The November 20, 2026 review build passed strict compilation, 628 integration tests, and seven
native model-group checks on Linux VS Code Stable 1.147.0. Separate checks covered
cross-process spend updates, recovery after killing a lock holder, default and named profile
isolation, and panel editing during background refreshes. The locked development dependency
tree returned zero findings in `npm audit`.

**0.5.2-test.3, 2026-11-25:** Strict compilation, **608 integration tests**, and seven native-group
lifecycle and reload checks passed on Linux VS Code Stable 1.147.0. Synthetic tests covered budget
constraints, uncapped and unknown states, credential identity during refresh and disabled states,
webview replay, and the read-only key storage diagnostic. A manual upgrade in the same Remote SSH
profile from 0.5.1 to test.3 preserved a newly saved key across installation and reload. No live
inference was tested in that upgrade.

**0.5.2-test.5, 2026-11-25:** UI and development-preview changes passed **609 integration tests**
and seven native-group checks on Linux VS Code Stable 1.147.0. Preview checks covered all six budget
scopes, Limiting and Shared badges, light and dark themes, desktop and 390px viewports, connection and
scenario controls, uncapped and unknown states, and no external requests. A TypeScript edit rebuilt and reloaded the
preview while preserving a draft and scroll position. The integrated browser reached the remote
preview with the workspace proxy settings. Independent review covered the scope labels and preview
restart handling. The packaged extension contained 29 files, including 12 runtime JavaScript files
matching the compiled output; the audit found no private content, internal docs, tests, scripts, or
local state in the package.

On 1.147.0, an isolated desktop profile first ran the packaged 0.5.0 baseline, saved a
synthetic credential and template, and recorded spend. Replacing its extracted extension with
the review build migrated the registry and spend to SQLite, retained the credential reference,
and streamed through the same route before and after restarting VS Code. The smoke intercepted
SecretStorage and OpenRouter requests and used the same extension version for both packages.

The versioned 0.5.1 candidate also passed an upgrade through the desktop installer's
`--install-extension` command in an isolated Linux 1.147.0 profile. The 0.5.0 input VSIX
was byte-identical to the Marketplace package. The candidate retained the synthetic key
reference and request template, carried spend forward, and streamed another request after restart.

**Direct-only 0.5.0, 2026-11-18:** strict compilation and **577 integration tests** passed on
Linux with VS Code Stable 1.146.0. The suite uses stubbed extension requests and credentials.
Coverage includes credential migration and recovery, named-connection routing, stale handles,
native group edits, panel isolation, and suppression of discovery and inference for saved proxy
connections. The retained adapters have separate internal test coverage.

The packaged privacy-hardened build passed a fresh-install smoke in a normal isolated Linux Stable
1.146.0 profile with synthetic credentials and intercepted requests. It made no OpenRouter requests
before a key was saved. The smoke checked model discovery and streaming, safe handling of an upstream
HTTP 418, suppression of authenticated preset lookups for disabled connections, and the absence of an
installed request-body dump.

A separate upgrade and restart smoke from 0.4.1 passed on Linux Stable 1.145.2 with an earlier 0.5.0
build. It used synthetic credentials and checked key, template, credit settings, context preferences,
and spend migration, native group adoption, and routing.

Windows/WSL upgrades, live OpenRouter inference on 0.5.0, and remote Copilot SDK behavior remain
unverified. See the [handoff](next-harness-handoff.md) for reproduction entry points.

## Historical evidence

**0.5.0-test.3, 2026-11-10:** 562 tests passed on Linux with VS Code 1.145.2 for the earlier
two-mode build. Proxy form validation, authoritative discovery, credential isolation, and removal
of custom allowance APIs were checked at that stage. Those checks describe the development build
and retained adapters. The 0.5.0 release keeps saved non-direct connections inactive.

An earlier normal isolated VS Code 1.143.1 host used the production manifest and copied compiled
modules with fake credentials and requests. It exercised native rename, restart persistence,
duplicate upstream model IDs, and generic streaming through a real `vscode.lm` handle. See
[native grouping evidence](native-model-groups.md) for the scope of those checks.

A bounded live test on 2026-10-28 used an earlier compiled registry/router in an isolated host
with in-memory credentials. It covered a proxy tool call and continuation, plus one direct
request to the same upstream model. The three requests were capped at 128 output tokens each.
TLS verification stayed active, using a public CA with Node fetch in that profile.
The test checked credential and origin isolation, streaming usage, and separate connection
accounting for that build.

**Live pilot, closed 2026-10-04** — Windows checkout, installed VSIX plus an `F5` dev host with a real
key. Evidence was the request dump and the account API, deliberately not the extension's own numbers:

- **Context-usage ring (P10 display)** shows `used / max tokens`, non-zero, agreeing with its
  percentage (the figure is essentially the 86 tool definitions).
- **Session spend (P12)** — one collapsible entry per chat, one route row per provider/model, a
  tool-using turn's total covering all of its rounds (455 calls inside a single entry), per-route
  cache rates distinct from the session blend, no window-wide total, no cost text in the transcript,
  and entries surviving a window reload.
- **Session continuity (P11)** — one `session_id` spanning a reload (39 → 44 dump lines), no orphan
  or bare-UUID line, and a new chat as its own session.
- **Reasoning echo (P1)** — the echo count tracks the request's own `reasoning` field across 59
  requests with 100% correlation, and tool-bearing turns carrying a prior trace never 400.
- **Thinking trace** renders as a collapsible reasoning part.
- **Anthropic `cache_control` (P6)** — top-level `{"type":"ephemeral"}` on all 8 bodies of one
  Anthropic chat, **0** nested markers, and the route honored it: Amazon Bedrock reported
  `cached 583017 / 679570 = 85.8%`.
- **Image input** — an attached image reaches the wire as a structured `image_url` part (and an image
  tool result as a following user message) while the P17 guardrail strips only prompt text; the model
  answered the image.
- **Status bar + dashboard** — the credit balance and the usage dashboard render, and the figures were
  cross-checked against the account's `GET /api/v1/keys`: the All-time OpenRouter cell matched the
  server's per-key `usage` exactly, and the key reports no `limit`, matching the panel's
  "Local-set limit" mode.

### Accepted residual gaps

Recorded so nobody re-opens them as unknowns; none is worth another pilot round:

- A full VS Code **restart** was not exercised (a window reload was) — same storage path and code.
- The **`Unattributed (no chat id)`** entry needs an agent-host/SDK session before it can appear.
- A **WSL-host run** was not part of this pilot; the Windows host was, and the code is
  platform-agnostic with the suite as the check.
- Live **429/backoff** and **mid-stream cancellation** were never observed by hand — both are covered
  by the canned-SSE suite.
- OpenRouter's weekly figure being **trailing** 7 days while monthly is the **calendar** month means
  Weekly can legitimately exceed Monthly early in a month; that is upstream semantics, not an
  arithmetic error in `logic.ts`.
