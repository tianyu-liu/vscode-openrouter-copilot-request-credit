import * as assert from "assert";
import * as vscode from "vscode";
import { promises as fsp } from "fs";
import * as os from "os";
import * as path from "path";
import {
    chatSessionsDir,
    buildKeyStorageDiagnostics,
    createPanelDeps,
    configureCreditRefreshForTesting,
    doRefresh,
    getStatusText,
    pasteTemplateFromClipboard,
    readSessionTitleFromDisk,
    refresh,
    sendPanelRefresh,
    stopRefreshTimerForTesting,
} from "../../extension";
import { handlePanelMessage, renderPanel } from "../../panel";
import { OUTPUT_RESERVE_PERCENT_MAX, OUTPUT_RESERVE_PERCENT_MIN } from "../../modelInfo";
import { setSecretStorageForTesting } from "../../storage";
import { ConnectionChatProvider } from "../../connectionProvider";
import { ConnectionRegistry } from "../../connections";
import { maskKey } from "../../logic";

const EXTENSION_ID = "tianyu-liu.openrouter-copilot-request-credit";
const KEY_STORAGE = "openrouterApiKey";

const KEY_DATA = {
    label: "sk-or-v1-test...test",
    budgets: [],
    effective_budget: null,
    limit: null,
    limit_reset: null,
    limit_remaining: null,
    usage: 1.23,
    usage_daily: 0.5,
    usage_weekly: 2,
    usage_monthly: 3,
    is_free_tier: false,
};

const CREDITS_DATA = { total_credits: 100, total_usage: 10 };

suite('key storage diagnostic report', () => {
    test('reports only the fixed runtime and storage fields', async () => {
        const storage = {
            connectionCount: 1, selectedConnectionPresent: true, hasCredentialReference: false,
            referencedRead: 'not-attempted', enumeration: 'available',
            legacyAliasPresent: { current: false, old: true }, storedConnectionSlotCount: 2,
        };
        const store = { inspectCredentialStorage: async () => storage } as unknown as ConnectionRegistry;
        const context = { extensionMode: vscode.ExtensionMode.Development, extension: { packageJSON: { version: 'test' } } };
        const environment = { remoteName: 'private-host-name', uiKind: vscode.UIKind.Desktop };
        const report = await buildKeyStorageDiagnostics(store, undefined, context as never, environment as never);
        assert.deepStrictEqual(report, {
            extensionVersion: 'test', extensionMode: 'development', remote: true, uiKind: 'desktop', ...storage,
        });
        assert.ok(!JSON.stringify(report).includes('private-host-name'));
    });
});

function statusWithIcon(text: string): string {
    const kind = vscode.window.activeColorTheme.kind;
    const light = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
    return `$(openrouter-rc-${light ? 'ink' : 'cloud'}) ${text}`;
}

function stubProvider(secrets: vscode.SecretStorage) {
    return {
        setTemplate: async () => ({ ok: true }),
        clearTemplate: async () => { },
        setKey: async (value: string) => {
            await secrets.store(KEY_STORAGE, value);
        },
        clearKey: async () => {
            await secrets.delete(KEY_STORAGE);
        },
    };
}

let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
let fetchMode: "auto" | "manual" = "auto";
let creditsShouldFail = false;
const pending: Array<{ url: string; resolve: (r: Response) => void; reject: (e: Error) => void }> = [];

function canned(body: unknown, ok = true): Response {
    return new Response(JSON.stringify(body), { status: ok ? 200 : 404 });
}

function route(url: string): Response {
    if (url.includes("/api/v1/credits")) {
        if (creditsShouldFail) throw new Error("credits fetch failed");
        return canned({ data: CREDITS_DATA });
    }
    if (url.includes("/api/v1/key")) {
        return canned({ data: KEY_DATA });
    }
    return canned({ error: { message: "not found" } }, false);
}

function installFetchStub(): void {
    globalThis.fetch = ((input: unknown, init?: RequestInit) => {
        const url = String(input);
        fetchCalls.push({ url, init });
        if (fetchMode === "manual") {
            return new Promise<Response>((resolve, reject) => {
                pending.push({ url, resolve, reject });
            });
        }
        try {
            return Promise.resolve(route(url));
        } catch (err) {
            return Promise.reject(err as Error);
        }
    }) as typeof fetch;
}

async function settle(): Promise<void> {
    for (let i = 0; i < 200; i++) {
        const queued = pending.splice(0);
        for (const p of queued) {
            try {
                p.resolve(route(p.url));
            } catch (err) {
                p.reject(err as Error);
            }
        }
        await new Promise((r) => setTimeout(r, 10));
        if (pending.length === 0) {
            await new Promise((r) => setTimeout(r, 10));
            return;
        }
    }
    throw new Error("fetch did not settle");
}

async function waitForPending(count = 1): Promise<void> {
    for (let i = 0; i < 200 && pending.length < count; i++) {
        await new Promise((r) => setTimeout(r, 10));
    }
    assert.strictEqual(pending.length, count, `expected ${count} pending fetch(es)`);
}

function fakeSecrets(stored?: string): vscode.SecretStorage {
    let value = stored;
    return {
        get: async () => value,
        store: async (_key: string, v: string) => {
            value = v;
        },
        delete: async () => {
            value = undefined;
        },
    } as unknown as vscode.SecretStorage;
}

function installFetchSuite(): void {
    installFetchStub();
}

function teardownFetchSuite(): void {
    stopRefreshTimerForTesting();
    globalThis.fetch = ((input: unknown) => {
        throw new Error(`test run fetched after teardown: ${String(input)}`);
    }) as typeof fetch;
}

suite("extension manifest", () => {
    test("contributes the provider and its commands", async () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, `Extension '${EXTENSION_ID}' should be present`);
        const contributes = (ext!.packageJSON as any).contributes ?? {};
        const commands = (contributes.commands ?? []).map((c: { command: string }) => c.command);
        assert.ok(commands.includes("openrouterCopilot.manage"), "manage command contributed");
        assert.ok(commands.includes("openrouterCopilot.pasteTemplate"), "pasteTemplate command contributed");
        assert.ok(commands.includes("openrouterCopilot.clearTemplate"), "clearTemplate command contributed");
        assert.ok(commands.includes("openrouterCopilot.diagnoseKeyStorage"), "diagnoseKeyStorage command contributed");
        const providers = contributes.languageModelChatProviders ?? [];
        assert.strictEqual(
            providers[0]?.vendor,
            "openrouter-copilot-request-credit",
            "Chat provider registered with the expected vendor id"
        );
    });

    test("Configuration defaults are present", () => {
        const cfg = vscode.workspace.getConfiguration("openrouterCopilot");
        assert.strictEqual(cfg.get<string>("statusBarBudgetDisplay"), "remaining");
        assert.strictEqual(cfg.get<number>("creditLimit"), 0);
        assert.strictEqual(cfg.get<number>("creditRefreshIntervalMinutes"), 5);
        assert.strictEqual(cfg.get<string>("creditResetPeriod"), "daily");
        assert.strictEqual(cfg.get<boolean>("creditIncludeByok"), true);
        assert.strictEqual(cfg.get<boolean>("hideUnavailableModels"), true);
        assert.strictEqual(cfg.get<number>("outputReservePercent"), 12.5);
        assert.strictEqual(cfg.get<number>("outputReserveMinTokens"), 16384);
        assert.strictEqual(cfg.get<number>("outputReserveMaxTokens"), 262144);
    });

    test("Manifest constraints match the documented ranges", () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, `Extension '${EXTENSION_ID}' should be present`);
        const props = (ext!.packageJSON as any).contributes.configuration.reduce(
            (acc: Record<string, unknown>, block: { properties: Record<string, unknown> }) => {
                return { ...acc, ...block.properties };
            },
            {}
        );
        assert.strictEqual((props["openrouterCopilot.creditLimit"] as any).minimum, 0);
        assert.strictEqual((props["openrouterCopilot.creditRefreshIntervalMinutes"] as any).minimum, 1);
        assert.strictEqual((props["openrouterCopilot.creditRefreshIntervalMinutes"] as any).maximum, 1440);
        assert.strictEqual((props["openrouterCopilot.outputReserveMinTokens"] as any).minimum, 1);
        assert.strictEqual((props["openrouterCopilot.outputReserveMaxTokens"] as any).minimum, 1);
        assert.strictEqual((props["openrouterCopilot.outputReservePercent"] as any).minimum, OUTPUT_RESERVE_PERCENT_MIN);
        assert.strictEqual((props["openrouterCopilot.outputReservePercent"] as any).maximum, OUTPUT_RESERVE_PERCENT_MAX);
        const display = props["openrouterCopilot.statusBarBudgetDisplay"];
        assert.strictEqual(display.default, "remaining");
        assert.deepStrictEqual(display.enum, ["remaining", "usage"]);
        for (const key of [
            "openrouterCopilot.statusBarBudgetDisplay",
            "openrouterCopilot.creditLimit",
            "openrouterCopilot.creditResetPeriod",
            "openrouterCopilot.creditIncludeByok",
            "openrouterCopilot.creditRefreshIntervalMinutes",
            "openrouterCopilot.sanitizeBase64Content",
            "openrouterCopilot.hideUnavailableModels",
            "openrouterCopilot.outputReservePercent",
            "openrouterCopilot.outputReserveMinTokens",
            "openrouterCopilot.outputReserveMaxTokens",
        ]) {
            assert.strictEqual((props[key] as any).scope, "application", `${key} must be application-scoped`);
        }
    });
});

suite("extension behavior without a key", () => {
    suiteSetup(() => {
        installFetchSuite();
        setSecretStorageForTesting(fakeSecrets());
    });

    suiteTeardown(() => {
        setSecretStorageForTesting(undefined);
        teardownFetchSuite();
    });

    test("activate completes without a key", async () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, `Extension '${EXTENSION_ID}' should be present`);
        if (ext && !ext.isActive) {
            await ext.activate();
        }
        assert.ok(ext!.isActive, "extension should be active");
        stopRefreshTimerForTesting();
    });
});

suite("network isolation (stubbed fetch)", () => {
    suiteSetup(installFetchSuite);
    suiteTeardown(teardownFetchSuite);

    test("every API request is https and stays on openrouter.ai", async () => {
        await settle();
        const before = fetchCalls.length;
        await doRefresh(fakeSecrets("sk-isolation"));
        await settle();
        assert.ok(fetchCalls.length > before, "refresh made requests");
        for (const call of fetchCalls) {
            assert.ok(
                call.url.startsWith("https://openrouter.ai/api/v1/"),
                `request went to an unexpected host: ${call.url}`
            );
        }
    });

    test("a refresh with no stored key makes no network calls", async () => {
        await settle();
        const before = fetchCalls.length;
        await doRefresh(fakeSecrets(undefined));
        assert.strictEqual(fetchCalls.length, before, "no fetch without a key");
        assert.ok((getStatusText() ?? "").includes("No key"));
    });

    test("status icon follows theme changes without refreshing the balance", async () => {
        await settle();
        await doRefresh(fakeSecrets("sk-theme"));
        await settle();
        const balance = getStatusText()!.replace(/^\$\([^)]+\) /, "");
        const accountCalls = (): number => fetchCalls.filter((call) => /\/api\/v1\/(key|credits)$/.test(call.url)).length;
        const calls = accountCalls();
        const cfg = vscode.workspace.getConfiguration("workbench");
        const original = cfg.inspect<string>("colorTheme")?.globalValue;
        try {
            for (const [theme, icon] of [
                ["Default Light Modern", "ink"],
                ["Default Dark Modern", "cloud"],
                ["Default High Contrast Light", "ink"],
                ["Default High Contrast", "cloud"],
            ]) {
                await cfg.update("colorTheme", theme, vscode.ConfigurationTarget.Global);
                const expected = `$(openrouter-rc-${icon}) ${balance}`;
                for (let i = 0; i < 250 && getStatusText() !== expected; i++) {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                assert.strictEqual(getStatusText(), expected, theme);
            }
            assert.strictEqual(accountCalls(), calls, "theme changes should not fetch account data");
        } finally {
            await cfg.update("colorTheme", original, vscode.ConfigurationTarget.Global);
        }
    });

    test("single-flight: concurrent refreshes share each endpoint request", async () => {
        await settle();
        await new Promise((r) => setTimeout(r, 100));
        fetchCalls = [];
        fetchMode = "manual";
        try {
            const secrets = fakeSecrets("sk-single");
            const p1 = refresh(secrets);
            const p2 = refresh(secrets);
            assert.strictEqual(p1, p2);
            await waitForPending(1);
            assert.strictEqual(fetchCalls.length, 1, "only one request starts for two concurrent callers");
            await settle();
            await Promise.all([p1, p2]);
            assert.deepStrictEqual(fetchCalls.map(call => new URL(call.url).pathname), ["/api/v1/key", "/api/v1/credits"]);
        } finally {
            fetchMode = "auto";
            await settle();
        }
    });

    test("credits failure is non-fatal and the stale balance is cleared", async () => {
        await settle();
        await new Promise((r) => setTimeout(r, 150));
        const cfg = vscode.workspace.getConfiguration("openrouterCopilot");
        const secrets = fakeSecrets("sk-credits");
        await cfg.update("creditLimit", 0, vscode.ConfigurationTarget.Global);
        try {
            await settle();
            await new Promise((r) => setTimeout(r, 150));
            await doRefresh(secrets);
            await settle();
            assert.strictEqual(getStatusText(), statusWithIcon("$90.00"));
            creditsShouldFail = true;
            assert.deepStrictEqual(await doRefresh(secrets), KEY_DATA);
            assert.strictEqual(getStatusText(), statusWithIcon("n/a"));
        } finally {
            creditsShouldFail = false;
            await cfg.update("creditLimit", 0, vscode.ConfigurationTarget.Global);
            await settle();
        }
    });

    test("clearKey invalidates an in-flight refresh (stale data is discarded)", async () => {
        await settle();
        await new Promise((r) => setTimeout(r, 100));
        fetchCalls = [];
        fetchMode = "manual";
        try {
            const secrets = fakeSecrets("sk-stale");
            const run = doRefresh(secrets);
            await waitForPending(1);
            const deps = createPanelDeps(secrets, stubProvider(secrets));
            await handlePanelMessage({ type: "clearKey" }, deps);
            assert.ok((getStatusText() ?? "").includes("No key"));
            await settle();
            await run;
            assert.ok(
                (getStatusText() ?? "").includes("No key"),
                "stale run must not resurrect the cleared key"
            );
        } finally {
            fetchMode = "auto";
            await settle();
        }
    });

    test("saveKey stores the trimmed key and refreshes with the Authorization header", async () => {
        await settle();
        await new Promise((r) => setTimeout(r, 100));
        fetchCalls = [];
        const cfg = vscode.workspace.getConfiguration("openrouterCopilot");
        const secrets = fakeSecrets(undefined);
        await cfg.update("creditLimit", 10, vscode.ConfigurationTarget.Global);
        try {
            await settle();
            const deps = createPanelDeps(secrets, stubProvider(secrets));
            await handlePanelMessage({ type: "saveKey", value: "  sk-or-v1-abc123  " }, deps);
            assert.strictEqual(await secrets.get(KEY_STORAGE), "sk-or-v1-abc123");
            const keyCall = fetchCalls.find((c) => c.url.includes("/api/v1/key"));
            assert.ok(keyCall, "a key fetch happened");
            const headers = (keyCall!.init?.headers ?? {}) as Record<string, string>;
            assert.strictEqual(headers.Authorization, "Bearer sk-or-v1-abc123");
            await settle();
            assert.strictEqual(getStatusText(), statusWithIcon("$90.00"));
        } finally {
            await cfg.update("creditLimit", 0, vscode.ConfigurationTarget.Global);
            await settle();
        }
    });
});

suite("pasteTemplateFromClipboard", () => {
    test("passes a non-empty clipboard body through setTemplate", async () => {
        const seen: string[] = [];
        const result = await pasteTemplateFromClipboard(
            async () => '  {"temperature": 0.2}  ',
            { setTemplate: async (raw) => { seen.push(raw); return { ok: true }; } }
        );
        assert.deepStrictEqual(result, { applied: true });
        assert.deepStrictEqual(seen, ['  {"temperature": 0.2}  ']);
    });

    test("a validation failure reports the provider error", async () => {
        const result = await pasteTemplateFromClipboard(
            async () => "not json",
            { setTemplate: async () => ({ ok: false, error: "Unexpected token" }) }
        );
        assert.deepStrictEqual(result, { applied: false, error: "Unexpected token" });
    });

    test("empty or unreadable clipboards never touch the template", async () => {
        let calls = 0;
        const prov = { setTemplate: async () => { calls++; return { ok: true }; } };
        assert.deepStrictEqual(await pasteTemplateFromClipboard(async () => "   ", prov), { applied: false });
        assert.deepStrictEqual(
            await pasteTemplateFromClipboard(async () => { throw new Error("clipboard unavailable"); }, prov),
            { applied: false }
        );
        assert.strictEqual(calls, 0);
    });
});

suite("panel refresh delivery", () => {
    test("live updates retain the layout and send only changed content to the current document", async () => {
        const initial = renderPanel({});
        const refreshed = renderPanel({ fetchedAt: new Date("2026-09-22T01:30:05Z"), errorMessage: "Refresh failed" });
        assert.notStrictEqual(initial.documentId, refreshed.documentId);
        assert.strictEqual(initial.layout, refreshed.layout);
        assert.notStrictEqual(initial.layout, renderPanel({ refreshIntervalMinutes: 10 }).layout);
        const messages: unknown[] = [];
        const webview = { postMessage: async (message: unknown) => { messages.push(message); return true; } };
        await sendPanelRefresh(webview, initial.documentId, initial.live, initial.live);
        await sendPanelRefresh(webview, initial.documentId, initial.live, refreshed.live);
        assert.deepStrictEqual(messages, [{
            type: "panelRefresh", documentId: initial.documentId,
            content: { errorBanner: refreshed.live.errorBanner, creditUpdated: refreshed.live.creditUpdated },
        }]);
    });
});

suite("chat session titles", () => {
    const storage = vscode.Uri.from({
        scheme: "file",
        path: "/c:/Users/test/AppData/Roaming/Code/User/workspaceStorage/hash/tianyu-liu.openrouter-copilot-request-credit",
    });

    test("chatSessionsDir resolves the sibling chatSessions folder", () => {
        const dir = chatSessionsDir(storage);
        assert.ok(dir, "a dir is derived");
        assert.ok(dir!.path.endsWith("/workspaceStorage/hash/chatSessions"), dir!.path);
    });

    test("chatSessionsDir is undefined without workspace storage", () => {
        assert.strictEqual(chatSessionsDir(undefined), undefined);
    });

    test("reads the chat title from a session file head", async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "chatsess-"));
        try {
            const file = path.join(dir, "abc.jsonl");
            await fsp.writeFile(
                file,
                [
                    '{"kind":0,"v":{"sessionId":"abc"}}',
                    '{"kind":1,"k":["customTitle"],"v":"Named chat"}',
                    '{"kind":2,"k":["requests"],"v":[]}',
                ].join("\n")
            );
            assert.strictEqual(await readSessionTitleFromDisk(vscode.Uri.file(file)), "Named chat");
        } finally {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });

    test("a missing session file yields undefined rather than throwing", async () => {
        const missing = vscode.Uri.file(path.join(os.tmpdir(), "openrouter-no-such-session-xyz.jsonl"));
        assert.strictEqual(await readSessionTitleFromDisk(missing), undefined);
    });
});

suite('named connection budget refresh', () => {
    async function fixture(timeoutMs = 10000) {
        const values = new Map<string, unknown>();
        const credentials = new Map<string, string>();
        const changes = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
        const state: vscode.Memento = {
            keys: () => [...values.keys()],
            get: ((key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback) as vscode.Memento['get'],
            update: async (key, value) => { values.set(key, value); },
        };
        const secrets: vscode.SecretStorage = {
            keys: async () => [...credentials.keys()], get: async key => credentials.get(key),
            store: async (key, value) => { credentials.set(key, value); changes.fire({ key }); },
            delete: async key => { credentials.delete(key); changes.fire({ key }); }, onDidChange: changes.event,
        };
        const store = new ConnectionRegistry(state, secrets, undefined, undefined, timeoutMs);
        await store.initialize();
        const a = await store.add({ name: 'Budget A', kind: 'openrouter' }, 'key-A');
        const b = await store.add({ name: 'Budget B', kind: 'openrouter' }, 'key-B-selection-secret');
        await store.stateFor(a.id).update('requestTemplate', { temperature: 0.1 });
        await store.stateFor(b.id).update('requestTemplate', { temperature: 0.2 });
        return { store, a, b, secrets, changes, state };
    }

    test('failed preset discovery and selection writes preserve the original document and provider', async () => {
        const { store, a, b, secrets, changes, state } = await fixture();
        const webview = { html: '', postMessage: async () => true };
        const update = state.update;
        const writes: unknown[] = [];
        state.update = async (key, value) => {
            await update(key, value);
            writes.push(value);
            if (value === b.id) throw new Error('Selection write failed');
        };
        let failPresets = true;
        const children = new Map([a, b].map(({ id }) => [id, {
            getTemplate: async () => store.stateFor(id).get('requestTemplate'),
            getPresets: async () => {
                if (failPresets && id === b.id) throw new Error('Preset discovery failed');
                return [];
            },
        }]));
        const harness = configureCreditRefreshForTesting(store, secrets, {
            selectedConnectionId: a.id, extensionState: state, panel: { webview } as never,
            router: { getProvider: (id: string) => children.get(id), getSessionCosts: () => [] } as never,
        });
        try {
            await harness.render();
            const original = webview.html;
            const read = store.readKey;
            store.readKey = async () => { throw new Error('private registry details'); };
            await assert.rejects(harness.select(b.id), /Unable to inspect key storage/);
            store.readKey = read;
            assert.strictEqual(harness.selectedId(), a.id);
            assert.strictEqual(webview.html, original);
            await assert.rejects(harness.select(b.id), /Preset discovery failed/);
            assert.strictEqual(webview.html, original);
            failPresets = false;
            await assert.rejects(harness.select(b.id), /Selection write failed/);
            assert.deepStrictEqual(writes.slice(-2), [b.id, a.id]);
            assert.strictEqual(state.get('selectedConnectionId'), a.id);
            assert.strictEqual(webview.html, original);
            assert.strictEqual(harness.selectedId(), a.id);
            assert.strictEqual(harness.selectedProvider(), children.get(a.id));
            await harness.render();
            assert.strictEqual(harness.panelLive()?.templateBase, JSON.stringify({ temperature: 0.1 }, null, 2));
            assert.strictEqual(webview.html, original);
        } finally {
            harness.dispose(); store.dispose(); changes.dispose();
        }
    });

    test('preset discovery shares the refresh and selection key and sanitizes independent reads', async () => {
        const { store, a, b, secrets, changes } = await fixture();
        const router = new ConnectionChatProvider(store);
        const notifications: string[] = [];
        const messages: unknown[] = [];
        const webview = {
            html: '', postMessage: async (message: unknown) => { messages.push(message); return true; },
        };
        const harness = configureCreditRefreshForTesting(store, secrets, {
            selectedConnectionId: a.id, panel: { webview } as never, router,
            notifyError: message => notifications.push(message),
        });
        const read = secrets.get;
        let reads = 0;
        secrets.get = async key => {
            if (++reads > 1) throw new Error('private backend details');
            return read(key);
        };
        installFetchSuite();
        try {
            await store.stateFor(a.id).update('requestTemplate', { preset: 'example' });
            await harness.render();
            const initial = webview.html;
            const before = fetchCalls.length;
            await doRefresh(secrets, a.id);
            await settle();
            assert.strictEqual(reads, 1);
            assert.strictEqual(webview.html, initial);
            const calls = fetchCalls.slice(before).map(call => call.url);
            assert.ok(calls.some(url => url.includes('/presets?')));
            assert.ok(calls.some(url => url.endsWith('/presets/example')));
            assert.deepStrictEqual(notifications, []);
            const child = router.getProvider(b.id)!;
            const readKey = store.readKey;
            store.readKey = async () => { throw new Error('private backend details'); };
            for (const attempt of [() => child.getPresets(), () => child.getPresetConfig('example')]) {
                await assert.rejects(attempt(), (error: Error) => {
                    assert.match(error.message, /SecretStorage.*Refresh to retry/);
                    assert.doesNotMatch(error.message, /private backend details/);
                    return true;
                });
            }
            store.readKey = readKey;
            reads = 0;
            await harness.select(b.id);
            await settle();
            assert.strictEqual(reads, 1);
            await doRefresh(secrets, b.id);
            await settle();
            assert.strictEqual(reads, 2);
            assert.match(String(harness.panelLive()?.errorBanner), /SecretStorage/);
            assert.deepStrictEqual(notifications, []);
            const visible = JSON.stringify([webview.html, harness.panelLive(), messages]);
            assert.doesNotMatch(visible, /private backend details|key-B-selection-secret/);
        } finally {
            harness.dispose(); router.dispose(); store.dispose(); changes.dispose();
            teardownFetchSuite();
        }
    });

    test('a connection without a credential reference resolves in place without a storage error', async () => {
        const { store, a, secrets, changes } = await fixture();
        await store.clearKey(a.id);
        const router = new ConnectionChatProvider(store);
        const webview = { html: '', postMessage: async () => true };
        const harness = configureCreditRefreshForTesting(store, secrets, {
            selectedConnectionId: a.id, panel: { webview } as never, router,
        });
        installFetchSuite();
        try {
            const before = fetchCalls.length;
            await harness.render();
            const pending = webview.html;
            await doRefresh(secrets, a.id);
            await harness.render();
            assert.strictEqual(webview.html, pending);
            assert.strictEqual(harness.snapshot(a.id).identity?.credentialStatus, 'missing');
            assert.strictEqual(harness.panelLive()?.errorBanner, '');
            assert.match(String(harness.panelLive()?.creditUsage), /Save an API key in Settings/);
            assert.doesNotMatch(String(harness.panelLive()?.savedKeyState), /clearKey/);
            assert.strictEqual(fetchCalls.length, before);
        } finally {
            harness.dispose(); router.dispose(); store.dispose(); changes.dispose();
            teardownFetchSuite();
        }
    });

    for (const failure of ['rejection', 'timeout', 'missing slot'] as const) {
        test(`selection remains editable after a credential ${failure}`, async () => {
            const { store, a, b, secrets, changes, state } = await fixture(15);
            const router = new ConnectionChatProvider(store);
            const webview = { html: '', postMessage: async () => true };
            const harness = configureCreditRefreshForTesting(store, secrets, {
                selectedConnectionId: a.id, extensionState: state, panel: { webview } as never, router,
            });
            let reads = 0;
            const read = secrets.get;
            secrets.get = async () => {
                reads++;
                if (failure === 'timeout') return new Promise<string>(() => {});
                if (failure === 'rejection') throw new Error('private backend details');
                return undefined;
            };
            installFetchSuite();
            try {
                await harness.render();
                const before = fetchCalls.length;
                await harness.select(b.id);
                await harness.render();
                assert.strictEqual(reads, 1);
                assert.strictEqual(fetchCalls.length, before);
                assert.strictEqual(harness.selectedId(), b.id);
                assert.strictEqual(state.get('selectedConnectionId'), b.id);
                assert.strictEqual(harness.selectedProvider(), router.getProvider(b.id));
                assert.strictEqual(harness.snapshot(b.id).identity?.credentialStatus, 'failed');
                assert.strictEqual(harness.panelLive()?.templateBase, JSON.stringify({ temperature: 0.2 }, null, 2));
                assert.match(webview.html, /Unable to read the saved key.*SecretStorage.*Refresh to retry/);
                assert.doesNotMatch(webview.html, /private backend details|>No key saved</);
                const controls = ['connectionForm', 'key', 'saveConnection', 'clearKey', 'refresh', 'deleteConnection'];
                for (const id of controls) {
                    assert.ok(webview.html.includes(`id="${id}"`), id);
                }
                secrets.get = read;
                const failed = webview.html;
                await doRefresh(secrets, b.id);
                await settle();
                assert.strictEqual(harness.panelLive()?.errorBanner, '');
                assert.strictEqual(harness.snapshot(b.id).identity?.credentialStatus, 'present');
                assert.strictEqual(webview.html, failed);
            } finally {
                harness.dispose(); router.dispose(); store.dispose(); changes.dispose();
                teardownFetchSuite();
            }
        });

        test(`credential ${failure} renders a retryable error after one read, including when disabled`, async () => {
            const { store, a, secrets, changes } = await fixture(15);
            let reads = 0;
            let presetReads = 0;
            const webview = { html: '', postMessage: async () => true };
            const child = {
                getTemplate: async () => store.stateFor(a.id).get('requestTemplate'),
                getPresets: async () => { presetReads++; return []; },
            };
            const harness = configureCreditRefreshForTesting(store, secrets, {
                selectedConnectionId: a.id, panel: { webview } as never,
                router: { getProvider: () => child, getSessionCosts: () => [] } as never,
            });
            const read = secrets.get;
            const failingRead = async () => {
                reads++;
                if (failure === 'timeout') return new Promise<string>(() => {});
                if (failure === 'rejection') throw new Error('private backend details');
                return undefined;
            };
            installFetchSuite();
            try {
                secrets.get = failingRead;
                const before = fetchCalls.length;
                await harness.render();
                assert.match(String(harness.panelLive()?.creditUsage), /Checking saved key/);
                const initial = webview.html;
                const checkFailure = async (expectedReads: number) => {
                    assert.strictEqual(await refresh(secrets, a.id), undefined);
                    assert.match(String(harness.panelLive()?.errorBanner), /SecretStorage.*Refresh to retry/);
                    await harness.render();
                    assert.strictEqual(reads, expectedReads);
                    assert.strictEqual(harness.snapshot(a.id).identity?.credentialStatus, 'failed');
                    assert.doesNotMatch(String(harness.panelLive()?.creditUsage), /Save an API key/);
                    assert.doesNotMatch(webview.html, /private backend details|Save an API key in Settings/);
                };
                await checkFailure(1);
                assert.strictEqual(webview.html, initial, 'a failed lookup must keep the pending document');
                assert.strictEqual(presetReads, 0);
                assert.strictEqual(fetchCalls.length, before);
                secrets.get = read;
                assert.deepStrictEqual(await doRefresh(secrets, a.id), KEY_DATA);
                await settle();
                assert.strictEqual(harness.panelLive()?.errorBanner, '');
                secrets.get = failingRead;
                await checkFailure(2);
                assert.strictEqual(harness.snapshot(a.id).identity?.maskedKey, maskKey('key-A'));
                const calls = fetchCalls.length;
                await store.update(a.id, { enabled: false });
                await checkFailure(3);
                assert.strictEqual(fetchCalls.length, calls);
            } finally {
                harness.dispose(); store.dispose(); changes.dispose();
                teardownFetchSuite();
            }
        });
    }

    test('publishes /key before /credits and ignores a late balance on the same revision', async () => {
        const { store, a, secrets, changes } = await fixture();
        const webview = { html: '', postMessage: async () => true };
        const child = { getTemplate: async () => undefined, getPresets: async () => [] };
        const harness = configureCreditRefreshForTesting(store, secrets, {
            selectedConnectionId: a.id, panel: { webview } as never,
            router: { getProvider: () => child, getSessionCosts: () => [] } as never,
        });
        installFetchSuite();
        fetchMode = 'manual';
        try {
            await harness.render();
            const run = refresh(secrets, a.id);
            await waitForPending();
            pending.shift()!.resolve(canned({ data: KEY_DATA }));
            await waitForPending();
            assert.ok(pending[0].url.endsWith('/credits'));
            assert.match(String(harness.panelLive()?.creditUsage), /\$1\.23/);
            assert.strictEqual(harness.snapshot(a.id).accountCredits, undefined);
            assert.deepStrictEqual(await run, KEY_DATA);
            const oldBalance = pending.shift()!;
            const oldSignal = fetchCalls.at(-1)?.init?.signal;
            const next = refresh(secrets, a.id);
            assert.ok(oldSignal?.aborted);
            await waitForPending();
            pending.shift()!.resolve(canned({ data: { ...KEY_DATA, usage: 8 } }));
            await waitForPending();
            pending.shift()!.resolve(canned({ data: CREDITS_DATA }));
            await next;
            await settle();
            assert.match(getStatusText()!, /\$90\.00/);
            oldBalance.resolve(canned({ data: { total_credits: 999, total_usage: 0 } }));
            await settle();
            assert.deepStrictEqual(harness.snapshot(a.id).accountCredits, CREDITS_DATA);
            assert.match(String(harness.panelLive()?.creditUsage), /\$8\.00[\s\S]*\$90\.00/);
            assert.doesNotMatch(getStatusText()!, /999/);
        } finally {
            harness.dispose(); store.dispose(); changes.dispose();
            fetchMode = 'auto';
            await settle();
            teardownFetchSuite();
        }
    });

    test('isolates overlapping refreshes, invalidates revisions, and preserves panel drafts', async () => {
        const { store, a, b, secrets, changes } = await fixture();
        let secretGate: Promise<void> | undefined;
        const read = secrets.get;
        secrets.get = async key => { await secretGate; return read(key); };
        const requests: Array<{ key: string; url: string; resolve: (response: Response) => void }> = [];
        const messages: Array<{ type: string; content?: Record<string, unknown> }> = [];
        let html = '';
        let htmlWrites = 0;
        const webview = {
            get html() { return html; },
            set html(value: string) { html = value; htmlWrites++; },
            postMessage: async (message: { type: string; content?: Record<string, unknown> }) => {
                messages.push(message); return true;
            },
        };
        let presetsGate: Promise<void> | undefined;
        let releasePresets: (() => void) | undefined;
        let loadingPresets = false;
        const child = (id: string) => ({
            getTemplate: async () => store.stateFor(id).get('requestTemplate'),
            getPresets: async () => { loadingPresets = true; await presetsGate; return []; },
            getPresetConfig: async () => undefined,
        });
        const harness = configureCreditRefreshForTesting(store, secrets, {
            selectedConnectionId: a.id, panel: { webview } as never,
            router: { getProvider: child, getSessionCosts: () => [] } as never,
        });
        const native = (remaining: number) => {
            const budget = { scope: 'member', guardrail_id: null, budget_id: null, limit_usd: 20,
                spend_usd: 20 - remaining, remaining_usd: remaining, reset_interval: 'daily',
                resets_at: '2026-11-30T00:00:00Z', include_byok: true };
            return { ...KEY_DATA, budgets: [budget], effective_budget: budget };
        };
        const wait = async (count: number) => {
            for (let i = 0; i < 200 && requests.length < count; i++) await new Promise(r => setTimeout(r, 5));
            assert.strictEqual(requests.length, count);
        };
        const resolve = (key: string, body: unknown, resource = 'key') => {
            const index = requests.findIndex(request => request.key === key && request.url.endsWith(`/${resource}`));
            assert.notStrictEqual(index, -1, `/${resource} request for ${key}`);
            requests.splice(index, 1)[0].resolve(canned(body));
        };
        globalThis.fetch = ((input: unknown, init?: RequestInit) => new Promise<Response>(resolve => {
            requests.push({ key: String((init?.headers as Record<string, string>).Authorization), url: String(input), resolve });
        })) as typeof fetch;
        try {
            await harness.render();
            const firstA = refresh(secrets, a.id);
            assert.strictEqual(refresh(secrets, a.id), firstA);
            const firstB = refresh(secrets, b.id);
            await wait(2);
            assert.ok(requests.every(request => request.url.endsWith('/key')));
            let releaseSelectionSecret!: () => void;
            let releaseSelectionPresets!: () => void;
            secretGate = new Promise<void>(resolveGate => { releaseSelectionSecret = resolveGate; });
            presetsGate = new Promise<void>(resolveGate => { releaseSelectionPresets = resolveGate; });
            messages.length = 0;
            const outgoing = html;
            const writes = htmlWrites;
            const selection = harness.select(b.id);
            const checkOutgoing = async () => {
                messages.length = 0;
                await harness.replay();
                assert.strictEqual(html, outgoing);
                assert.strictEqual(htmlWrites, writes, 'no provisional document with an empty request baseline');
                assert.strictEqual(harness.selectedId(), a.id);
                const patch = messages.find(message => message.type === 'panelRefresh')?.content;
                assert.strictEqual(patch?.templateBase, JSON.stringify({ temperature: 0.1 }, null, 2));
            };
            await checkOutgoing();
            secretGate = undefined;
            releaseSelectionSecret();
            for (let i = 0; i < 100 && !loadingPresets; i++) await new Promise(r => setTimeout(r, 5));
            assert.ok(loadingPresets);
            await checkOutgoing();
            presetsGate = undefined;
            releaseSelectionPresets();
            await selection;
            assert.strictEqual(htmlWrites, writes + 1);
            assert.strictEqual(harness.selectedId(), b.id);
            assert.strictEqual(harness.panelLive()?.templateBase, JSON.stringify({ temperature: 0.2 }, null, 2));
            assert.ok(html.includes(maskKey('key-B-selection-secret')));
            const creditsB = { total_credits: 200, total_usage: 25 };
            resolve('Bearer key-B-selection-secret', { data: native(7) });
            await wait(2);
            assert.deepStrictEqual(await firstB, native(7));
            assert.match(String(harness.panelLive()?.creditUsage), /\$7\.00/);
            assert.match(getStatusText()!, /7\.00/);
            assert.strictEqual(harness.snapshot(b.id).accountCredits, undefined);
            resolve('Bearer key-B-selection-secret', { data: creditsB }, 'credits');
            resolve('Bearer key-A', { data: native(3) });
            await wait(1);
            resolve('Bearer key-A', { data: CREDITS_DATA }, 'credits');
            await firstA;
            await settle();
            assert.strictEqual(harness.snapshot(a.id).info?.effective_budget &&
                (harness.snapshot(a.id).info!.effective_budget as { remaining_usd: number }).remaining_usd, 3);
            assert.deepStrictEqual(harness.snapshot(a.id).accountCredits, CREDITS_DATA);
            assert.deepStrictEqual(harness.snapshot(b.id).accountCredits, creditsB);
            const selectedUsage = String(harness.panelLive()?.creditUsage);
            assert.match(selectedUsage, /7\.00/);
            assert.match(selectedUsage, /OpenRouter account balance[\s\S]*\$175\.00/);
            assert.doesNotMatch(selectedUsage, /\$90\.00/);
            const cappedStatus = getStatusText()!;
            assert.match(cappedStatus, /3\.00.*7\.00/);
            assert.doesNotMatch(cappedStatus, /90\.00|175\.00|200\.00/);

            const old = doRefresh(secrets, b.id);
            await wait(1);
            resolve('Bearer key-B-selection-secret', { data: native(19) });
            await wait(1);
            assert.ok(requests[0].url.endsWith('/credits'));
            assert.deepStrictEqual(await old, native(19));
            assert.match(String(harness.panelLive()?.creditUsage), /\$19\.00/);
            assert.doesNotMatch(String(harness.panelLive()?.creditUsage), /\$175\.00/);
            const writesBefore = htmlWrites;
            messages.length = 0;
            presetsGate = new Promise<void>(resolveGate => { releasePresets = resolveGate; });
            let releaseSecret!: () => void;
            secretGate = new Promise<void>(resolveGate => { releaseSecret = resolveGate; });
            await store.storeKey(b.id, 'key-B-new');
            assert.strictEqual(harness.snapshot(b.id).info, undefined);
            assert.strictEqual(harness.snapshot(b.id).accountCredits, undefined);
            assert.strictEqual(harness.snapshot(b.id).fetchedAt, undefined);
            assert.strictEqual(htmlWrites, writesBefore, 'same connection keeps form document and drafts');
            const patch = messages.find(message => message.type === 'panelRefresh')?.content;
            assert.match(String(patch?.creditUsage), /Checking saved key/);
            assert.doesNotMatch(String(patch?.creditUsage), /Save an API key/);
            assert.deepStrictEqual(Object.keys(patch ?? {}).sort(),
                ['creditUpdated', 'creditUsage', 'keyHelp', 'maskedKey', 'savedKeyState']);
            messages.length = 0;
            await harness.replay();
            assert.ok(messages.some(message => message.content?.maskedKey === ''),
                'reopened original document replays pending identity until the key read completes');
            messages.length = 0;
            secretGate = undefined;
            releaseSecret();
            await wait(2);
            const updated = refresh(secrets, b.id);
            resolve('Bearer key-B-new', { data: native(4) });
            await wait(2);
            const newCredits = { total_credits: 300, total_usage: 75 };
            resolve('Bearer key-B-new', { data: newCredits }, 'credits');
            for (let i = 0; i < 100 && !harness.snapshot(b.id).info; i++) await new Promise(r => setTimeout(r, 5));
            for (let i = 0; i < 100 && !messages.some(message => message.content?.maskedKey); i++) {
                await new Promise(r => setTimeout(r, 5));
            }
            assert.ok(messages.some(message => message.content?.maskedKey === maskKey('key-B-new')),
                'key identity resolves before presets complete');
            messages.length = 0;
            await harness.replay();
            assert.ok(messages.some(message => message.content?.maskedKey === maskKey('key-B-new')),
                'reopened original document replays the resolved identity while presets are pending');
            releasePresets!();
            presetsGate = undefined;
            resolve('Bearer key-B-selection-secret', { data: { total_credits: 999, total_usage: 1 } }, 'credits');
            await updated;
            await settle();
            assert.strictEqual(htmlWrites, writesBefore, 'resolved credentials retain the document');
            assert.match(String(harness.panelLive()?.creditUsage), /4\.00/);
            assert.doesNotMatch(String(harness.panelLive()?.creditUsage), /19\.00/);
            assert.strictEqual((harness.snapshot(b.id).info!.effective_budget as { remaining_usd: number }).remaining_usd, 4);
            assert.deepStrictEqual(harness.snapshot(b.id).accountCredits, newCredits);

            const denied = doRefresh(secrets, b.id);
            await wait(1);
            resolve('Bearer key-B-new', { data: native(2) });
            await wait(1);
            assert.ok(requests[0].url.endsWith('/credits'));
            requests.shift()!.resolve(new Response(null, { status: 403 }));
            assert.deepStrictEqual(await denied, native(2));
            assert.strictEqual(harness.snapshot(b.id).error, undefined);
            assert.strictEqual(harness.snapshot(b.id).accountCredits, undefined);
            assert.doesNotMatch(String(harness.panelLive()?.creditUsage), /\$225\.00/);
            assert.match(getStatusText()!, /3\.00.*2\.00/);

            messages.length = 0;
            const failed = doRefresh(secrets, b.id);
            await wait(1);
            resolve('Bearer key-B-new', { data: [] });
            await failed;
            assert.ok(harness.snapshot(b.id).error);
            assert.strictEqual(harness.snapshot(b.id).info, undefined);
            assert.strictEqual(harness.snapshot(b.id).fetchedAt, undefined);
            assert.ok(!messages.some(message => message.content?.maskedKey === ''),
                'same-key refresh failure does not clear saved-key identity');

            await store.clearKey(b.id);
            assert.strictEqual(harness.snapshot(b.id).info, undefined);
            await store.storeKey(b.id, 'key-B-final');
            await wait(1);
            resolve('Bearer key-B-final', { data: [] });
            for (let i = 0; i < 100 && !harness.snapshot(b.id).error; i++) await new Promise(r => setTimeout(r, 5));
            assert.ok(harness.snapshot(b.id).error, 'malformed data envelope fails');
            assert.strictEqual(harness.snapshot(b.id).fetchedAt, undefined);
            const disabledRun = doRefresh(secrets, b.id);
            await wait(1);
            messages.length = 0;
            await store.update(b.id, { enabled: false });
            assert.strictEqual(harness.snapshot(b.id).error, undefined);
            for (let i = 0; i < 100 && !messages.some(message => message.content?.maskedKey); i++) {
                await new Promise(r => setTimeout(r, 5));
            }
            assert.ok(messages.some(message => message.content?.maskedKey === maskKey('key-B-new')),
                'disabled connection retains its saved key identity');
            assert.strictEqual(requests.length, 1, 'disabling does not start a network refresh');
            await store.update(b.id, { enabled: true });
            await wait(2);
            const enabled = refresh(secrets, b.id);
            resolve('Bearer key-B-final', { data: native(19) });
            await disabledRun;
            assert.strictEqual(harness.snapshot(b.id).info, undefined, 'disabled run cannot restore stale data');
            resolve('Bearer key-B-final', { data: { ...KEY_DATA, budgets: undefined, effective_budget: undefined } });
            await wait(1);
            resolve('Bearer key-B-final', { data: CREDITS_DATA }, 'credits');
            await enabled;
            await settle();
            assert.deepStrictEqual(harness.snapshot(b.id).accountCredits, CREDITS_DATA);
            assert.match(String(harness.panelLive()?.creditUsage), /OpenRouter account balance[\s\S]*\$90\.00/);
            assert.match(getStatusText()!, /3\.00.*n\/a/);
            const uncapped = doRefresh(secrets, b.id);
            await wait(1);
            resolve('Bearer key-B-final', { data: KEY_DATA });
            await wait(1);
            assert.ok(requests[0].url.endsWith('/credits'), 'confirmed uncapped fetches credits');
            resolve('Bearer key-B-final', { data: CREDITS_DATA }, 'credits');
            await uncapped;
            await settle();
            assert.match(String(harness.panelLive()?.creditUsage), /90\.00/);
        } finally {
            harness.dispose(); store.dispose(); changes.dispose();
            for (const request of requests) request.resolve(canned({ data: KEY_DATA }));
            teardownFetchSuite();
        }
    });
});
