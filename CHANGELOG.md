# Changelog

## 0.5.2

- Display queried OpenRouter key budgets grouped by Workspace, Member, and API key with a **Limiting** marker for the active server constraint, without combining amounts across connections. Explicitly uncapped keys show the OpenRouter account balance in Remaining mode; missing or contradictory budget metadata is shown as unknown.
- Retire local spending-limit, reset-period, and BYOK estimate controls for direct OpenRouter connections while keeping saved values intact for dormant proxy records.
- Show validated `/key` budget updates immediately while fetching the optional `/credits` account balance separately.
- Keep saved-key identity visible for disabled connections, distinguish pending lookups and storage errors from missing keys, and preserve unsaved request JSON drafts and panel state cleanly across connection switches and failed selections.
- Add a read-only **OpenRouter: Diagnose saved key** command that reports storage status and counts without exposing key content or connection identifiers.
- Add a one-command development panel preview (`npm run preview`) with live rebuilds, fixture controls, and preserved drafts and scroll position.
- Document VS Code's February 2027 Local harness removal timeline and Copilot harness BYOK behavior in the READMEs.

## 0.5.1

- Keep connection edits, key changes, and spend totals consistent across VS Code windows. After
  replacing a key or re-enabling a connection, select its model again in Copilot.
- Preserve unsaved panel edits during credit refreshes and connection switches. **Repair model
  group** restores a missing or renamed group and preserves comments in the profile configuration.
- Stop resending inference requests after a lost response. Report incomplete tool calls as errors
  and preserve the order of text, images, and tool results.
- Correct long-context pricing, default context budgets, reasoning defaults, and preset discovery.
  Show unavailable usage as `n/a` and keep chat attribution within its originating workspace.
- On first use, migrate connections, request templates, and spend history to a local database for
  each VS Code profile. API keys stay in SecretStorage. Version 0.5.0 cannot read the migrated records.

## 0.5.0

- Add named OpenRouter connections with separate keys, request settings, model groups, and spend history.
  Choose a model group in Copilot Chat to select the key.
- Import the existing key, request settings, context choices, and spend history into **OpenRouter: RC**.
  Open **OpenRouter: Manage provider** after updating to set up or adopt the model group in your VS Code profile.
- Manage connections in **Settings**. Use each connection's tab for request JSON, presets, credit usage,
  and session spend. **Output reserve** includes a **Reset to defaults** action.
- Use consistent button styles and shorter help text throughout the panel.
- Show budget amounts beside the OpenRouter icon in the status bar, with names in the tooltip. Choose which
  connections appear and select **Remaining** (default) or **Usage** in shared settings.
- Send requests directly to the fixed OpenRouter API and block redirects and stale connection selections.
  Saved proxy test connections are kept inactive.
- Limit opt-in request-body logs to the Extension Development Host's log directory.
- Keep raw upstream response text out of error messages and skip preset lookups for disabled connections.

## 0.4.1

Localization release:

- **In-UI localization:** the panel, status bar, model picker cards, and error messages now use VS Code's `l10n` API, with `l10n/bundle.l10n.ja.json` and `l10n/bundle.l10n.zh-cn.json`; English remains the source language and the fallback.
- **Manifest localization:** display name, description, command titles, and setting descriptions are localized through `package.nls.json` plus `package.nls.ja.json` and `package.nls.zh-cn.json`.
- **Translated READMEs:** added [README.ja.md](README.ja.md) and [README.zh-CN.md](README.zh-CN.md), with a language switcher on every README.
- **Fix:** the panel's mode line ("No limit — …", "Local-set limit — …", "Key limit — …") is now translated; it stayed English even when a bundle was loaded.

## 0.4.0

Highlights since 0.3.x:

- **Presets in the model picker:** presets that pin a model appear as `@preset/<slug>` entries, and the panel's Presets dropdown applies an account preset to every request.
- **Context size menu:** models with a long-context price step get a native picker menu of fixed prompt budgets (one per price step plus the whole window), with small-size advisories and a default near 256K.
- **Hide models this key cannot use:** the picker intersects the catalog with the account's available-model list (on by default) and falls back to the full catalog when the query fails.
- **Output reserve settings:** a target percent plus lower and upper token limits control the reply budget held back when OpenRouter publishes no real max-completion cap.
- **Base64 prompt safeguard:** long base64-like runs in request text (messages, reasoning, tool-call arguments) are stripped before sending (image attachments are never touched), with one automatic retry if a guardrail blocks the request.
- **Session spend panel:** one collapsible entry per chat with a row per provider/model route and a cache-read rate per route, plus an `Unattributed (no chat id)` entry for spend that has no chat to charge.
- **Session labels:** panel entries show the Copilot chat title when VS Code has one and the session's last-update time.
- **Reasoning passthrough:** reasoning traces render in chat and prior turns' reasoning is echoed back on assistant messages, so thinking-mode requests that carry tools keep working.

### Fixes

- A turn that produced only a tool call no longer ends with a stray empty text part.
- Models priced at an explicit zero no longer report a misleading credit figure.
- The Thinking Effort selector now pre-selects the off choice for models whose catalog marks reasoning off by default.
- Image attachments now contribute to the token estimate (pixel-area based, with a bounded fallback) instead of counting as zero.
- Upgrading from the retired margin-based context setup restores the pre-margin saved caps and clears the old state; the removed `contextSafetyMarginPercent` and `contextWindowPolicy` settings no longer apply, and a stepped model without a saved Context size uses the default near 256K.
