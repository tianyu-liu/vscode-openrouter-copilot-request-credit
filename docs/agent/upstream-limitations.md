# Known upstream limitations (no client-side fix; for the README when publishing)

- **Local harness retirement & remote Copilot harness (checked 2026-12-23, VS Code 1.151.1)**:
  VS Code's legacy **Local harness** is scheduled for removal in **February 2027**
  ([Move from the Local to the Copilot harness](https://code.visualstudio.com/docs/agents/run/move-to-copilot)).
  While VS Code 1.150+ added remote agent-host support for built-in direct HTTPS endpoints
  (`chat.agentHost.byokModels.directEndpoints.enabled`), extension-contributed
  `LanguageModelChatProvider` providers such as this one are still omitted in remote Copilot-harness
  windows (WSL, SSH, Dev Containers; microsoft/vscode#348630, #332085, #325738, #333016). Even in a
  local desktop window, the Copilot harness requires `chat.agentHost.byokModels.enabled`, omits chat
  IDs for `session_id` attribution, and the Agents window refuses code extensions (`main`) by default.
  See [Agent-host BYOK visibility](harness-boundary.md).
- **Gemini via OpenRouter**: prompt caching is broken (0% hits through the OpenAI→Gemini
  translation layer, microsoft/vscode#332772), and Gemini 3.1 agent mode 400s on a stripped
  `thought_signature` (microsoft/vscode#296713). Avoid Gemini in agent mode via OpenRouter.
- **Qwen**: this extension only emits the top-level (Anthropic) `cache_control` form (P6),
  which OpenRouter honors for Anthropic/Vertex/Azure/Bedrock — not Alibaba;Qwen still needs
  per-block markers this extension doesn't send, so budget full input price for a Qwen route
  (or use a client that emits them: pi/omp/Kilo/OpenClaw).
- **Stream cancellation** stops billing only on providers OpenRouter lists as supporting it
  (DeepSeek and DeepInfra do; Google/Bedrock/Groq and others do not).
- WSL reports of "Request blocked by content filter" are an OpenRouter-side filter/rate-limit
  pattern (github/orgs/community#199784), not WSL-caused.
