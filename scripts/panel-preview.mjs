// Dev-only: render the extension's control panel in a normal browser so the UI
// can be inspected, reviewed, and iterated on without installing the VSIX or
// reloading the VS Code extension host.
//
//   npm run preview         # compile, watch and serve http://127.0.0.1:8765
//   npm run preview:serve   # serve only (pair with `npm run watch`)
//
// The server re-reads out/panel.js on every request and the page reloads
// when the compiled JavaScript changes. Fixtures contain no real credentials.
//
// The `vscode` module is stubbed (a recursive proxy) so out/panel.js can be
// required in Node, the webview CSP is stripped, and a small theme shim
// supplies the --vscode-* variables the panel reads.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const outDir = path.join(root, 'out');
const require = createRequire(import.meta.url);
const bootId = randomUUID();

const port = Number(process.env.PANEL_PREVIEW_PORT || process.argv[2] || 8765);

const CJS_MODULE = require('node:module');

function anyValue() {
    const fn = function () {
        return anyValue();
    };
    return new Proxy(fn, {
        get(_target, prop) {
            if (prop === 'then' || prop === Symbol.toPrimitive || prop === 'inspect') {
                return undefined;
            }
            return anyValue();
        },
        apply() {
            return anyValue();
        },
        construct() {
            return anyValue();
        },
    });
}

const vscodeStub = new Proxy({ env: { language: 'en' } }, { get: (target, key) => target[key] ?? anyValue() });

const THEME_SHIM = `
<style>
    :root {
        --vscode-font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
        --vscode-font-size: 13px;
        --vscode-editor-font-family: ui-monospace, Consolas, "Courier New", monospace;
        --vscode-foreground: #1f1f1f;
        --vscode-descriptionForeground: #6a6a6a;
        --vscode-panel-border: #d0d0d0;
        --vscode-focusBorder: #0078d4;
        --vscode-input-background: #ffffff;
        --vscode-input-foreground: #1f1f1f;
        --vscode-input-border: #c8c8c8;
        --vscode-input-placeholderForeground: #777777;
        --vscode-dropdown-background: #ffffff;
        --vscode-dropdown-foreground: #1f1f1f;
        --vscode-dropdown-border: #c8c8c8;
        --vscode-button-background: #0078d4;
        --vscode-button-border: transparent;
        --vscode-button-foreground: #ffffff;
        --vscode-button-hoverBackground: #0066b4;
        --vscode-button-secondaryBackground: #e5e5e5;
        --vscode-button-secondaryForeground: #333333;
        --vscode-button-secondaryHoverBackground: #d8d8d8;
        --vscode-toolbar-hoverBackground: #eeeeee;
        --vscode-errorForeground: #c42b1c;
        --vscode-charts-green: #16825d;
        --vscode-editor-selectionBackground: rgba(135, 206, 250, 0.25);
        --vscode-inputValidation-errorBackground: rgba(255, 0, 0, 0.1);
        --vscode-inputValidation-errorBorder: rgba(255, 0, 0, 0.4);
    }
    body { background: #ffffff; }
    html[data-preview-theme="dark"] {
        --vscode-foreground: #cccccc; --vscode-descriptionForeground: #aaa;
        --vscode-panel-border: #555; --vscode-focusBorder: #007fd4;
        --vscode-input-background: #3c3c3c; --vscode-input-foreground: #eee; --vscode-input-border: #666;
        --vscode-input-placeholderForeground: #aaa;
        --vscode-dropdown-background: #3c3c3c; --vscode-dropdown-foreground: #eee; --vscode-dropdown-border: #666;
        --vscode-button-secondaryBackground: #454545; --vscode-button-secondaryForeground: #eee;
        --vscode-button-secondaryHoverBackground: #555; --vscode-toolbar-hoverBackground: #444;
        --vscode-errorForeground: #f48771; --vscode-charts-green: #89d185;
    }
    html[data-preview-theme="dark"] body { background: #1e1e1e; }
</style>`;

function stampedLiveReload(stamp) {
    return `
<script>
    (function () {
        var seen = ${JSON.stringify(stamp)};
        setInterval(function () {
            fetch('/__mtime')
                .then(function (r) { return r.ok ? r.text() : null; })
                .then(function (t) {
                    if (t !== null && seen !== t) { location.reload(); }
                })
                .catch(function () {});
        }, 800);
    })();
</script>`;
}

const renderHarness = (connectionId) => `
<script>
    const previewUrl = new URL(location.href);
    document.documentElement.dataset.previewTheme = previewUrl.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.previewWidth = previewUrl.searchParams.get('width') === 'narrow' ? 'narrow' : 'desktop';
    const previewConnection = ${JSON.stringify(connectionId)};
    const previewSnapshotKey = 'panelPreviewFields:' + previewConnection;
    window.acquireVsCodeApi = () => ({
        getState: () => {
            const state = JSON.parse(sessionStorage.getItem('panelPreviewState') || '{}');
            delete state.pendingConnectionId;
            delete state.requestedConnectionId;
            const requested = previewUrl.searchParams.get('tab');
            const previous = sessionStorage.getItem('panelPreviewRequestedTab');
            if (requested && requested !== previous) {
                state.activeTab = requested === 'settings' ? 'tab-settings' : 'tab-connection-' + encodeURIComponent(previewConnection);
            }
            sessionStorage.setItem('panelPreviewRequestedTab', requested || '');
            if (!state.activeTab) state.activeTab = 'tab-connection-' + encodeURIComponent(previewConnection);
            return state;
        },
        setState: (s) => sessionStorage.setItem('panelPreviewState', JSON.stringify(s)),
        postMessage: (m) => {
            if (m.type === 'selectConnection') {
                const url = new URL(location.href);
                url.searchParams.set('connection', m.connectionId);
                url.pathname = '/';
                window.top.location.href = url;
            } else if (m.type === 'updateConnection' && m.keySaveId) {
                window.postMessage({
                    type: 'keySaveResult', connectionId: m.connectionId, keySaveId: m.keySaveId, saved: false,
                }, location.origin);
            } else if (m.type === 'selectPreset') {
                window.postMessage({
                    type: 'presetSelectionResult', connectionId: m.connectionId,
                    presetMutationId: m.presetMutationId, value: m.value,
                }, location.origin);
            } else if (m.type !== 'panelReady') {
                console.log('Preview action', m.type);
            }
        },
    });
    addEventListener('pagehide', () => {
        const fields = {};
        const selector = '.wrap input[id]:not(#key):not([type=password]), .wrap textarea[id], .wrap select[id]:not(#connectionSelect)';
        document.querySelectorAll(selector)
            .forEach(el => { fields[el.id] = el.type === 'checkbox' ? el.checked : el.value; });
        const scrolls = [];
        document.querySelectorAll('.wrap *').forEach((el, index) => {
            if (el.scrollLeft || el.scrollTop) scrolls.push([index, el.scrollLeft, el.scrollTop]);
        });
        sessionStorage.setItem(previewSnapshotKey, JSON.stringify({ fields, scrolls, x: scrollX, y: scrollY }));
    });
    addEventListener('DOMContentLoaded', () => {
        const snapshot = JSON.parse(sessionStorage.getItem(previewSnapshotKey) || '{}');
        for (const [id, value] of Object.entries(snapshot.fields || {})) {
            if (id === 'connectionSelect' || id === 'key') continue;
            const el = document.getElementById(id);
            if (!el || el.type === 'password') continue;
            if (el.type === 'checkbox') el.checked = value; else el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        requestAnimationFrame(() => {
            const elements = document.querySelectorAll('.wrap *');
            for (const [index, x, y] of snapshot.scrolls || []) if (elements[index]) {
                elements[index].scrollLeft = x; elements[index].scrollTop = y;
            }
            if (typeof snapshot.y === 'number') scrollTo(snapshot.x || 0, snapshot.y);
        });
    });
</script>`;

function renderShell(options, search) {
    const select = (name, label, values) => `<label>${label} <select name="${name}">${values.map(([value, text]) =>
        `<option value="${value}"${options[name] === value ? ' selected' : ''}>${text}</option>`).join('')}</select></label>`;
    const toolbar = options.toolbar === '0' ? '' : `<aside id="preview-toolbar" aria-label="Preview controls">
        <strong>Preview only</strong>
        ${select('connection', 'Connection', [['personal', 'OpenRouter: RC'], ['work', 'OpenRouter: RC1']])}
        ${select('scenario', 'Budget', [['multiple', 'Member and key guardrails'], ['all', 'All levels'],
            ['defaults', 'Workspace key default'], ['uncapped', 'Uncapped'], ['unknown', 'Unknown']])}
        ${select('theme', 'Theme', [['light', 'Light'], ['dark', 'Dark']])}
        ${select('width', 'Width', [['desktop', 'Desktop'], ['narrow', 'Narrow (390px)']])}
        <span class="preview-note">Synthetic data; actions do not save.</span>
        <a href="/model-info">Model info</a></aside>`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Panel preview</title><style>
        * { box-sizing: border-box; } body { margin: 0; height: 100vh; display: flex; flex-direction: column;
            font: 13px system-ui, sans-serif; background: #777; }
        #preview-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 8px;
            background: #f2f2f2; color: #222; } #preview-toolbar label { display: flex; gap: 4px; align-items: center; }
        .preview-note { color: #555; } iframe { display: block; flex: 1; min-height: 0; border: 0; background: white;
            width: ${options.width === 'narrow' ? 'min(390px, 100%)' : '100%'}; margin: 0 auto; }
        </style></head><body>${toolbar}<iframe title="Extension panel preview" src="/panel${escapeHtml(search)}"></iframe>
        <script>document.querySelectorAll('#preview-toolbar select').forEach(select => select.addEventListener('change', () => {
            const url = new URL(location.href); url.searchParams.set(select.name, select.value); location.href = url;
        }));</script></body></html>`;
}

function injectPreviewHarness(html, connectionId, stamp) {
    return html
        .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
        .replace('<head>', `<head>${THEME_SHIM}${renderHarness(connectionId)}${stampedLiveReload(stamp)}`);
}

function buildFixtures(selectedConnectionId = 'personal', scenario = 'multiple') {
    const settings = { creditLimit: 10, creditResetPeriod: 'daily', creditIncludeByok: true,
        hideUnavailableModels: true };
    const connections = [
        { id: 'personal', name: 'OpenRouter: RC', kind: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1',
            enabled: true, revision: 1, settings },
        { id: 'work', name: 'OpenRouter: RC1', kind: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1',
            enabled: true, revision: 1, settings: { ...settings, creditLimit: 50 } },
    ];
    const keyBudget = { scope: 'api_key', guardrail_id: 'preview-key', budget_id: null,
        limit_usd: 20, spend_usd: 0.42, remaining_usd: 19.58, reset_interval: 'daily',
        resets_at: '2026-11-26T00:00:00Z', include_byok: false };
    const memberBudget = { scope: 'member', guardrail_id: 'preview-member', budget_id: null,
        limit_usd: 50, spend_usd: 42.5, remaining_usd: 7.5, reset_interval: 'weekly',
        resets_at: '2026-11-30T00:00:00Z', include_byok: true };
    const workspaceDaily = { scope: 'workspace', guardrail_id: null, budget_id: 'preview-workspace-day',
        limit_usd: 75, spend_usd: 12.5, remaining_usd: 62.5, reset_interval: 'daily',
        resets_at: '2026-11-26T00:00:00Z', include_byok: true };
    const workspaceMonthly = { scope: 'workspace', guardrail_id: null, budget_id: 'preview-workspace-month',
        limit_usd: 300, spend_usd: 90, remaining_usd: 210, reset_interval: 'monthly',
        resets_at: '2026-12-01T00:00:00Z', include_byok: true };
    const keyLimit = { scope: 'key_limit', guardrail_id: null, budget_id: null,
        limit_usd: 30, spend_usd: 12.34, remaining_usd: 17.66, reset_interval: null,
        resets_at: null, include_byok: false };
    const budgets = {
        all: [memberBudget, keyBudget, workspaceDaily, workspaceMonthly, keyLimit],
        multiple: [{ ...memberBudget, scope: 'workspace_default_member' }, keyBudget],
        defaults: [{ ...keyBudget, scope: 'workspace_default_key' }],
        uncapped: [],
    }[scenario];
    const info = {
        label: 'sk-or-v1-preview',
        limit: scenario === 'all' ? keyLimit.limit_usd : null,
        limit_reset: null,
        limit_remaining: scenario === 'all' ? keyLimit.remaining_usd : null,
        usage: 12.34,
        usage_daily: 0.42,
        usage_weekly: 3.1,
        usage_monthly: 9.9,
        is_free_tier: false,
        byok_usage: 1.2,
        byok_usage_daily: 0.1,
        byok_usage_weekly: 0.5,
        byok_usage_monthly: 1.2,
        budgets,
        effective_budget: budgets?.reduce((lowest, budget) =>
            !lowest || budget.remaining_usd < lowest.remaining_usd ? budget : lowest, null),
    };
    const accountCredits = scenario === 'multiple' ? undefined : { total_credits: 250, total_usage: 122.55 };
    const template = { preset: 'fast' };
    const presets = [
        { slug: 'fast', name: 'Fast', model: 'openai/gpt-5.6' },
        { slug: 'cheap', name: 'Cheap' },
        { slug: 'unavailable', name: 'Unavailable', lookupSkipped: true },
    ];
    const presetConfig = { model: 'openai/gpt-5.6', provider: { order: ['deepinfra'] } };
    const routes = [
        {
            provider: 'Amazon Bedrock',
            model: 'anthropic/claude-sonnet-4.5',
            byok: false,
            paid: 0.0123,
            openRouter: 0.0123,
            upstream: 0,
            promptTokens: 679570,
            completionTokens: 1200,
            cachedTokens: 583017,
            calls: 8,
            updatedAt: 1759570000000,
        },
        {
            provider: 'Fireworks',
            model: 'deepseek/deepseek-v4-pro',
            byok: true,
            paid: 0.0000134,
            openRouter: 0,
            upstream: 0.0000134,
            promptTokens: 4200,
            completionTokens: 350,
            cachedTokens: 0,
            calls: 2,
            updatedAt: 1759569900000,
        },
    ];
    const sessions = [
        {
            sessionId: 'copilot-chat:abcd-1234-efgh-5678',
            title: 'Refactor the parser',
            byok: false,
            paid: 0.0123134,
            openRouter: 0.0123,
            upstream: 0.0000134,
            promptTokens: 683770,
            completionTokens: 1550,
            cachedTokens: 583017,
            calls: 10,
            routes,
            updatedAt: 1759570000000,
        },
        {
            sessionId: 'unattributed',
            byok: true,
            paid: 0.0002201,
            openRouter: 0,
            upstream: 0.0002201,
            promptTokens: 12000,
            completionTokens: 900,
            cachedTokens: 4000,
            calls: 3,
            routes: [
                {
                    provider: 'Agent host (client BYOK)',
                    model: 'openai/gpt-5.6',
                    byok: true,
                    paid: 0.0002201,
                    openRouter: 0,
                    upstream: 0.0002201,
                    promptTokens: 12000,
                    completionTokens: 900,
                    cachedTokens: 4000,
                    calls: 3,
                    updatedAt: 1759569800000,
                },
            ],
            updatedAt: 1759569800000,
        },
    ];
    return {
        connections,
        selectedConnectionId,
        info,
        limit: selectedConnectionId === 'work' ? 50 : 10,
        resetPeriod: 'daily',
        includeByok: true,
        refreshIntervalMinutes: 5,
        fetchedAt: new Date('2026-11-25T12:00:00Z'),
        maskedKey: 'sk-or-v1-preview...1234',
        accountCredits,
        template,
        presets,
        presetConfig,
        sessions,
        settings: {
            sanitizeBase64Content: true,
            hideUnavailableModels: true,
            outputReservePercent: 25,
            outputReserveMinTokens: 32768,
            outputReserveMaxTokens: 131072,
        },
    };
}

function freshRequire(relative) {
    for (const key of Object.keys(require.cache)) {
        if (key.startsWith(outDir)) {
            delete require.cache[key];
        }
    }
    const originalLoad = CJS_MODULE._load;
    CJS_MODULE._load = function (request, ...rest) {
        return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, ...rest);
    };
    try {
        return require(path.join(outDir, relative));
    } finally {
        CJS_MODULE._load = originalLoad;
    }
}

// A representative catalog exercising buildModelInfo's branches: tiered pricing,
// synthetic vs real output caps, mandatory/optional/no reasoning, free and
// unlisted pricing, and a plain model. Edit to review other cases.
function buildModelFixtures() {
    return [
        {
            id: 'anthropic/claude-sonnet-4.5',
            name: 'Anthropic: Claude Sonnet 4.5',
            context_length: 200000,
            architecture: { input_modalities: ['text', 'image'] },
            supported_parameters: ['tools'],
            pricing: {
                prompt: '0.000003',
                completion: '0.000015',
                input_cache_read: '0.0000003',
                input_cache_write: '0.00000375',
                internal_reasoning: '0.000015',
            },
            top_provider: { context_length: 200000, max_completion_tokens: 64000 },
            reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'medium', mandatory: false },
        },
        {
            id: 'openai/gpt-5.6',
            name: 'OpenAI: GPT-5.6',
            context_length: 1050000,
            architecture: { input_modalities: ['text', 'image'] },
            supported_parameters: ['tools'],
            pricing: {
                prompt: '0.00000125',
                completion: '0.00001',
                input_cache_read: '0.000000125',
                overrides: [
                    { min_prompt_tokens: 272000, prompt: '0.0000025', completion: '0.000015', input_cache_read: '0.00000025' },
                ],
            },
            top_provider: { context_length: 1050000, max_completion_tokens: 943718 },
            reasoning: { supported_efforts: null, default_effort: 'medium', mandatory: false },
        },
        {
            id: 'deepseek/deepseek-v4.1-flash',
            name: 'DeepSeek: V4.1 Flash',
            context_length: 1048576,
            architecture: { input_modalities: ['text'] },
            supported_parameters: ['tools'],
            pricing: { prompt: '0.0000001', completion: '0.0000004', input_cache_read: '0.00000002' },
            top_provider: { context_length: 1048576, max_completion_tokens: 943718 },
            reasoning: { supported_efforts: null, default_enabled: true, mandatory: false },
        },
        {
            id: 'qwen/qwen3.7-flash',
            name: 'Qwen: Qwen3.7 Flash',
            context_length: 1000000,
            architecture: { input_modalities: ['text'] },
            supported_parameters: ['tools'],
            pricing: {
                prompt: '0.00000005',
                completion: '0.0000002',
                overrides: [
                    { min_prompt_tokens: 32000, prompt: '0.00000008', completion: '0.0000003' },
                    { min_prompt_tokens: 256000, prompt: '0.00000014', completion: '0.0000005' },
                ],
            },
            top_provider: { context_length: 1000000, max_completion_tokens: 900000 },
        },
        {
            id: 'meta-llama/llama-4-free',
            name: 'Meta: Llama 4 (free)',
            context_length: 131072,
            architecture: { input_modalities: ['text'] },
            supported_parameters: [],
            pricing: { prompt: '0', completion: '0' },
            top_provider: { context_length: 131072 },
        },
        {
            id: 'anthropic/claude-opus-reasoner',
            name: 'Anthropic: Claude Opus Reasoner',
            context_length: 200000,
            architecture: { input_modalities: ['text', 'image'] },
            supported_parameters: ['tools'],
            pricing: { prompt: '0.000005', completion: '0.000025' },
            top_provider: { context_length: 200000, max_completion_tokens: 32000 },
            reasoning: { mandatory: true, supported_efforts: ['low', 'medium', 'high'] },
        },
        {
            id: 'vendor/unlisted-model',
            name: 'Vendor: Unlisted Model',
            architecture: { input_modalities: ['text'] },
        },
    ];
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function inlineMarkdown(text) {
    return escapeHtml(text)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/`([^`]+)`/g, '<code>$1</code>');
}

// Minimal renderer for the picker tooltip's markdown subset (**bold**, `code`,
// GFM tables, "- " lists, blank-line-separated blocks). Close enough to VS
// Code's rendering to review wording and layout; not a general implementation.
function renderMarkdownTable(tableLines) {
    const cells = (line) =>
        line
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());
    const header = cells(tableLines[0]);
    const body = tableLines.slice(2).map((line) => cells(line));
    const head = `<tr>${header.map((c) => `<th>${inlineMarkdown(c)}</th>`).join('')}</tr>`;
    const rows = body
        .map((row) => `<tr>${row.map((c) => `<td>${inlineMarkdown(c)}</td>`).join('')}</tr>`)
        .join('');
    return `<table><thead>${head}</thead><tbody>${rows}</tbody></table>`;
}

function markdownToHtml(markdown) {
    const lines = markdown.split('\n');
    const blocks = [];
    let list = false;
    const closeList = () => {
        if (list) {
            blocks.push('</ul>');
            list = false;
        }
    };
    let index = 0;
    while (index < lines.length) {
        const line = lines[index];
        const isTableLine = /^\s*\|.*\|\s*$/.test(line);
        if (isTableLine) {
            closeList();
            const tableLines = [];
            while (index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index])) {
                tableLines.push(lines[index]);
                index++;
            }
            blocks.push(renderMarkdownTable(tableLines));
            continue;
        }
        if (/^\s*-\s+/.test(line)) {
            if (!list) {
                blocks.push('<ul>');
                list = true;
            }
            blocks.push(`<li>${inlineMarkdown(line.replace(/^\s*-\s+/, ''))}</li>`);
            index++;
            continue;
        }
        closeList();
        if (line.trim() !== '') {
            blocks.push(`<p>${inlineMarkdown(line)}</p>`);
        }
        index++;
    }
    closeList();
    return blocks.join('\n');
}

function renderModelInfoHtml(stamp) {
    const { buildModelInfo, defaultContextCap } = freshRequire('modelInfo.js');
    const cards = buildModelFixtures()
        .map((entry) => {
            const cap = defaultContextCap(entry);
            const info = buildModelInfo(entry, typeof cap === 'number' ? { overrideTokens: cap } : {});
            return `<section class="card">
                <h2>${escapeHtml(entry.name ?? entry.id)} <span class="id">${escapeHtml(entry.id)}</span></h2>
                <p class="detail">picker detail: <code>${escapeHtml(info.detail ?? '(none)')}</code></p>
                <div class="tooltip">${markdownToHtml(info.tooltip)}</div>
                <p class="meta">maxInputTokens=${info.maxInputTokens} &middot; maxOutputTokens=${info.maxOutputTokens}</p>
            </section>`;
        })
        .join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Model picker info preview</title>
<style>
    :root { --vscode-font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
            --vscode-editor-font-family: ui-monospace, Consolas, monospace; }
    body { font-family: var(--vscode-font-family); background: #fff; color: #1f1f1f;
           margin: 0; padding: 24px; }
    h1 { font-size: 18px; margin: 0 0 4px; }
    .lead { color: #6a6a6a; margin: 0 0 18px; }
    .card { border: 1px solid #d0d0d0; border-radius: 6px; padding: 12px 16px; margin-bottom: 16px;
            max-width: 760px; }
    .card h2 { font-size: 14px; margin: 0 0 6px; }
    .id { font-family: var(--vscode-editor-font-family); font-weight: 400; font-size: 12px;
          color: #6a6a6a; }
    .detail, .meta { font-family: var(--vscode-editor-font-family); font-size: 12px; color: #6a6a6a;
                     margin: 0 0 8px; }
    .tooltip { border-top: 1px solid #eee; padding-top: 8px; font-size: 12px; line-height: 1.5; }
    .tooltip p { margin: 0 0 8px; }
    .tooltip ul { margin: 0 0 8px; padding-left: 20px; }
    .tooltip table { border-collapse: collapse; margin: 0 0 8px; font-family: var(--vscode-editor-font-family); }
    .tooltip th, .tooltip td { border: 1px solid #e0e0e0; padding: 2px 8px; text-align: right; }
    .tooltip th:first-child, .tooltip td:first-child { text-align: left; }
    .tooltip th { font-weight: 600; color: #6a6a6a; }
    code { font-family: var(--vscode-editor-font-family); background: #f3f3f3; padding: 0 3px;
           border-radius: 3px; }
</style>
</head>
<body>
<h1>Model picker info preview</h1>
<p class="lead">Renders <code>buildModelInfo</code> for representative catalog entries. This is the
tooltip the model picker shows; <code>picker detail</code> is the one-line detail.</p>
${cards}
${stampedLiveReload(stamp)}
</body>
</html>`;
}

function renderHtml(selectedConnectionId, scenario, stamp) {
    const { renderPanelHtml } = freshRequire('panel.js');
    const html = renderPanelHtml(buildFixtures(selectedConnectionId, scenario));
    return injectPreviewHarness(html, selectedConnectionId, stamp);
}

// Both preview entry points and their local runtime dependencies must be ready.
const requiredOutputs = [
    'panel.js', 'logic.js', 'modelInfo.js', 'provider.js', 'connections.js',
    'connectionCredentials.js', 'profileStorage.js', 'storage.js', 'i18n.js',
];

function outMtime() {
    let latest = 0;
    const missing = new Set(requiredOutputs);
    for (const file of fs.readdirSync(outDir)) {
        if (file.endsWith('.js')) {
            const stat = fs.statSync(path.join(outDir, file));
            if (stat.isFile() && stat.size > 0) missing.delete(file);
            latest = Math.max(latest, stat.mtimeMs);
        }
    }
    if (missing.size) return undefined;
    for (const file of [path.join(root, 'l10n/bundle.l10n.ja.json'), path.join(root, 'l10n/bundle.l10n.zh-cn.json')]) {
        try { latest = Math.max(latest, fs.statSync(file).mtimeMs); } catch { /* File may be replaced by an editor. */ }
    }
    return `${bootId}:${latest}`;
}

function unavailable(res, polling) {
    res.writeHead(503, {
        'content-type': polling ? 'text/plain' : 'text/html; charset=utf-8',
        'cache-control': 'no-store',
    });
    res.end(polling ? '' : `<!doctype html><title>Building preview</title>
        <p>Waiting for the preview build…</p>${stampedLiveReload(null)}`);
}

export function handlePreviewRequest(req, res) {
    let polling = false;
    try {
        const url = new URL(req.url, 'http://127.0.0.1');
        polling = url.pathname === '/__mtime';
        const stamp = outMtime();
        if (!stamp) return unavailable(res, polling);
        if (polling) {
            res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
            res.end(stamp);
            return;
        }
        const value = (name, allowed, fallback) => allowed.includes(url.searchParams.get(name))
            ? url.searchParams.get(name) : fallback;
        const options = {
            connection: value('connection', ['personal', 'work'], 'personal'),
            scenario: value('scenario', ['multiple', 'all', 'defaults', 'uncapped', 'unknown'], 'multiple'),
            theme: value('theme', ['light', 'dark'], 'light'),
            width: value('width', ['desktop', 'narrow'], 'desktop'),
            toolbar: url.searchParams.get('toolbar'),
        };
        const html = url.pathname === '/model-info' ? renderModelInfoHtml(stamp)
            : url.pathname === '/panel' ? renderHtml(options.connection, options.scenario, stamp)
                : renderShell(options, url.search);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
    } catch (error) {
        if (error instanceof SyntaxError || error?.code === 'ENOENT' || error?.code === 'MODULE_NOT_FOUND') {
            return unavailable(res, polling);
        }
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(String((error && error.stack) || error));
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    http.createServer(handlePreviewRequest).listen(port, '127.0.0.1', () => {
        console.log(`Panel preview:  http://127.0.0.1:${port}/`);
        console.log(`Model info:     http://127.0.0.1:${port}/model-info`);
        console.log('Live-reloads when out/*.js changes.');
    });
}
