import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import { KEY_SECRET } from './storage';
import { assertConnectionCredential, CredentialReadError } from './connectionCredentials';
import { ProfileStorage } from './profileStorage';

export type ConnectionKind = 'openrouter' | 'gateway' | 'openai-compatible';
export interface ConnectionSettings {
    creditLimit: number;
    creditResetPeriod: 'daily' | 'weekly' | 'monthly' | 'never';
    creditIncludeByok: boolean;
    hideUnavailableModels: boolean;
    showBudgetInStatusBar?: boolean;
}
export interface ManualModel {
    id: string;
    name?: string;
    contextLength?: number;
    maxOutputTokens?: number;
    toolCalling?: boolean;
    imageInput?: boolean;
}
export interface ConnectionDefinition {
    id: string;
    name: string;
    kind: ConnectionKind;
    baseUrl: string;
    enabled: boolean;
    revision: number;
    routingRevision?: number;
    settings: ConnectionSettings;
    models?: ManualModel[];
}
export interface ConnectionInput {
    name: string;
    kind: ConnectionKind;
    baseUrl?: string;
    enabled?: boolean;
    settings?: Partial<ConnectionSettings>;
    models?: ManualModel[];
}
export type ConnectionPatch = Partial<ConnectionInput>;
export interface AtomicConnectionState extends vscode.Memento {
    mutate<T>(key: string, transform: (current: T | undefined) => T | undefined): Promise<T | undefined>;
    exclusive<T>(operation: (state: Pick<vscode.Memento, 'get' | 'update'>) => Promise<T>): Promise<T>;
}

export const LEGACY_CONNECTION_ID = 'default-openrouter';
export const DEFAULT_CONNECTION_NAME = 'OpenRouter: RC';
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_CONNECTION_SETTINGS: Readonly<ConnectionSettings> = Object.freeze({
    creditLimit: 0,
    creditResetPeriod: 'daily',
    creditIncludeByok: true,
    hideUnavailableModels: true,
    showBudgetInStatusBar: true,
});

const REGISTRY_KEY = 'connectionRegistry.v1';
const LEGACY_SECRET = 'openrouterCopilot.apiKey';
const LEGACY_STATE_KEYS = [
    'requestTemplate', 'contextCaps', 'contextCapsBase', 'contextMarginPercent', 'sessionCosts', 'parentSession',
];
interface RegistryData {
    version: 1;
    connections: ConnectionDefinition[];
    credentials: Record<string, string>;
    garbageSecrets: string[];
    garbageConnections: string[];
    legacyCleanup: boolean;
}

function clone<T>(value: T): T {
    return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}
function prefix(id: string): string { return `connections.${id}.`; }
function secretSlot(id: string): string { return `connection.${id}.key.${randomUUID()}`; }
export function nextConnectionName(connections: ReadonlyArray<Pick<ConnectionDefinition, 'name'>>): string {
    const names = new Set(connections.map(item => item.name.toLowerCase()));
    let candidate = DEFAULT_CONNECTION_NAME;
    for (let suffix = 1; names.has(candidate.toLowerCase()); suffix++) {
        candidate = `${DEFAULT_CONNECTION_NAME}${suffix}`;
    }
    return candidate;
}
function normalizeBaseUrl(kind: ConnectionKind, value?: string): string {
    if (kind === 'openrouter') {
        if (value !== undefined && value.replace(/\/+$/, '') !== OPENROUTER_BASE_URL) {
            throw new Error('Direct OpenRouter connections must use the OpenRouter API endpoint.');
        }
        return OPENROUTER_BASE_URL;
    }
    if (typeof value !== 'string' || !value.trim()) throw new Error('An API base URL is required.');
    let url: URL;
    try { url = new URL(value.trim()); } catch { throw new Error('Invalid API base URL.'); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        throw new Error('API endpoints require HTTPS, except HTTP on loopback hosts.');
    }
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('API base URLs cannot contain credentials, query parameters, or fragments.');
    }
    return url.toString().replace(/\/+$/, '');
}
function settings(input?: Partial<ConnectionSettings>): ConnectionSettings {
    const result = { ...DEFAULT_CONNECTION_SETTINGS, ...input };
    if (typeof result.creditLimit !== 'number' || !Number.isFinite(result.creditLimit) || result.creditLimit < 0) {
        throw new Error('Credit limit must be a finite nonnegative number.');
    }
    if (!['daily', 'weekly', 'monthly', 'never'].includes(result.creditResetPeriod)) {
        throw new Error('Invalid credit reset period.');
    }
    if (typeof result.creditIncludeByok !== 'boolean' || typeof result.hideUnavailableModels !== 'boolean'
        || typeof result.showBudgetInStatusBar !== 'boolean') {
        throw new Error('Connection settings must use boolean values.');
    }
    return result;
}
function manualModels(input?: ManualModel[]): ManualModel[] | undefined {
    if (input === undefined) return undefined;
    if (!Array.isArray(input)) throw new Error('Models must be an array.');
    const seen = new Set<string>();
    return input.map(model => {
        if (!model || typeof model.id !== 'string' || !model.id.trim() || seen.has(model.id.trim())) {
            throw new Error('Manual model IDs must be nonempty and unique.');
        }
        const result: ManualModel = { id: model.id.trim() };
        seen.add(result.id);
        if (model.name !== undefined) {
            if (typeof model.name !== 'string' || !model.name.trim()) throw new Error('Invalid model name.');
            result.name = model.name.trim();
        }
        for (const key of ['contextLength', 'maxOutputTokens'] as const) {
            const value = model[key];
            if (value !== undefined) {
                if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Model token limits must be positive integers.');
                result[key] = value;
            }
        }
        for (const key of ['toolCalling', 'imageInput'] as const) {
            const value = model[key];
            if (value !== undefined) {
                if (typeof value !== 'boolean') throw new Error('Model capability values must be boolean.');
                result[key] = value;
            }
        }
        return result;
    });
}
function definition(input: ConnectionInput, id: string, revision: number): ConnectionDefinition {
    if (typeof input.name !== 'string' || !input.name.trim()) throw new Error('A connection name is required.');
    if (!['openrouter', 'gateway', 'openai-compatible'].includes(input.kind)) throw new Error('Invalid connection type.');
    if (input.kind === 'gateway' && input.models !== undefined && (!Array.isArray(input.models) || input.models.length > 0)) {
        throw new Error('Gateway models must come from its filtered catalog; manual models are not supported.');
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('Invalid enabled state.');
    return {
        id, revision, name: input.name.trim(), kind: input.kind,
        baseUrl: normalizeBaseUrl(input.kind, input.baseUrl), enabled: input.enabled ?? true,
        settings: settings(input.settings), models: manualModels(input.models),
    };
}

export class ConnectionRegistry implements vscode.Disposable {
    private data: RegistryData | undefined;
    private ready = false;
    private disposed = false;
    private readonly lifetime = new AbortController();
    private queue: Promise<unknown> = Promise.resolve();
    private readonly profile?: ProfileStorage;
    private profileRevision = 0;
    private observer?: ReturnType<typeof setInterval>;
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChange = this.changed.event;

    constructor(private readonly state: vscode.Memento, private readonly secrets: vscode.SecretStorage,
        directory?: string, coordinationDirectory?: string, private readonly secretTimeoutMs = 10000) {
        if (directory !== undefined) this.profile = new ProfileStorage(directory, coordinationDirectory);
    }

    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.queue.then(() => {
            if (this.disposed) throw new Error('Connection registry is disposed.');
            return this.profile ? this.profile.exclusive(operation, this.lifetime.signal) : operation();
        });
        this.queue = result.catch(() => undefined);
        return result;
    }

    private require(id?: string): RegistryData {
        if (!this.ready || !this.data) throw new Error('Connection registry is not initialized.');
        this.refreshProfile();
        if (id !== undefined && !this.data.connections.some(item => item.id === id)) {
            throw new Error('Connection no longer exists.');
        }
        return this.data;
    }

    private refreshProfile(): void {
        if (!this.profile || this.disposed || !this.ready) return;
        const current = this.profile.getChanged<RegistryData>(REGISTRY_KEY, this.profileRevision);
        if (!current) return;
        const previous = this.data!;
        this.data = current.value;
        this.profileRevision = current.revision;
        if (JSON.stringify(previous.connections) !== JSON.stringify(current.value.connections)) this.changed.fire();
    }

    private async persist(next: RegistryData): Promise<void> {
        if (this.profile) this.profileRevision = this.profile.update(REGISTRY_KEY, next);
        else await this.state.update(REGISTRY_KEY, clone(next));
        this.data = next;
    }

    private scopedGet<T>(key: string): T | undefined {
        return this.profile ? this.profile.get<T>(key) : this.state.get<T>(key);
    }

    private async scopedUpdate(key: string, value: unknown): Promise<void> {
        if (this.profile) this.profile.update(key, value);
        else await this.state.update(key, value);
    }

    private async strictSecret(key: string): Promise<string | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const result = await Promise.race([
                this.secrets.get(key),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(reject, this.secretTimeoutMs);
                }),
            ]);
            return result === '' ? undefined : result;
        } catch {
            // Backend exceptions can contain private keychain details.
            throw new CredentialReadError();
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private async cleanup(): Promise<void> {
        const current = this.ready ? this.require() : this.data!;
        if (current.legacyCleanup) {
            for (const key of [KEY_SECRET, LEGACY_SECRET]) await this.secrets.delete(key);
            for (const key of LEGACY_STATE_KEYS) await this.state.update(key, undefined);
        }
        for (const slot of current.garbageSecrets) await this.secrets.delete(slot);
        for (const id of current.garbageConnections) {
            for (const key of (this.profile ?? this.state).keys().filter(key => key.startsWith(prefix(id)))) {
                await this.scopedUpdate(key, undefined);
            }
        }
        if (current.legacyCleanup || current.garbageSecrets.length || current.garbageConnections.length) {
            await this.persist({ ...current, legacyCleanup: false, garbageSecrets: [], garbageConnections: [] });
        }
    }

    initialize(legacySettings?: Partial<ConnectionSettings>): Promise<void> {
        return this.enqueue(async () => {
            if (this.ready) { await this.cleanup(); return; }
            this.profile?.importMemento(this.state, REGISTRY_KEY);
            const saved = this.scopedGet<RegistryData>(REGISTRY_KEY);
            if (saved !== undefined) {
                if (saved.version !== 1 || !Array.isArray(saved.connections)
                    || !saved.credentials || !Array.isArray(saved.garbageSecrets)
                    || !Array.isArray(saved.garbageConnections) || typeof saved.legacyCleanup !== 'boolean') {
                    throw new Error('Invalid connection registry data.');
                }
                const ids = new Set<string>();
                const names = new Set<string>();
                for (const item of saved.connections) {
                    if (!item || typeof item.id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(item.id)
                        || ids.has(item.id) || !Number.isSafeInteger(item.revision) || item.revision < 1
                        || (item.routingRevision !== undefined && (!Number.isSafeInteger(item.routingRevision)
                            || item.routingRevision < 1 || item.routingRevision > item.revision))) {
                        throw new Error('Invalid saved connection.');
                    }
                    definition(item, item.id, item.revision);
                    if (names.has(item.name.toLowerCase())) throw new Error('Duplicate saved connection names.');
                    ids.add(item.id);
                    names.add(item.name.toLowerCase());
                }
                for (const [id, slot] of Object.entries(saved.credentials)) {
                    if (!ids.has(id) || typeof slot !== 'string' || !slot.startsWith(`connection.${id}.key.`)) {
                        throw new Error('Invalid saved connection credential reference.');
                    }
                }
                if (saved.garbageSecrets.some(slot => typeof slot !== 'string' || !slot.startsWith('connection.'))
                    || saved.garbageConnections.some(id => typeof id !== 'string'
                        || !/^[a-zA-Z0-9-]+$/.test(id) || ids.has(id))) {
                    throw new Error('Invalid saved connection cleanup data.');
                }
                this.data = clone(saved);
                if (this.profile) this.profileRevision = this.profile.getChanged(REGISTRY_KEY, 0)!.revision;
            } else {
                const staged = this.profile?.get<string>('migrationSecretSlot');
                const stagedKey = staged ? await this.strictSecret(staged) : undefined;
                const credential = stagedKey ?? await this.strictSecret(KEY_SECRET) ?? await this.strictSecret(LEGACY_SECRET);
                const initial = definition({ name: DEFAULT_CONNECTION_NAME, kind: 'openrouter', settings: legacySettings },
                    LEGACY_CONNECTION_ID, 1);
                const slot = staged ?? (this.profile ? secretSlot(initial.id) : `connection.${initial.id}.key.migration`);
                for (const key of LEGACY_STATE_KEYS) {
                    await this.scopedUpdate(prefix(initial.id) + key, clone(this.state.get(key)));
                }
                if (credential !== undefined && stagedKey === undefined) {
                    if (this.profile && !staged) this.profile.update('migrationSecretSlot', slot);
                    await this.secrets.store(slot, credential);
                }
                await this.persist({
                    version: 1, connections: [initial], credentials: credential === undefined ? {} : { [initial.id]: slot },
                    legacyCleanup: true, garbageSecrets: credential === undefined && staged ? [staged] : [],
                    garbageConnections: [],
                });
            }
            await this.cleanup();
            await this.profile?.finishImport(this.state, REGISTRY_KEY);
            this.profile?.update('migrationSecretSlot', undefined);
            this.ready = true;
            if (this.profile && !this.disposed) {
                this.observer = setInterval(() => this.refreshProfile(), 1000);
                this.observer.unref();
            }
        });
    }

    list(): ConnectionDefinition[] { return clone(this.require().connections); }
    get(id: string): ConnectionDefinition | undefined {
        return clone(this.require().connections.find(item => item.id === id));
    }

    listOpenRouter(): ConnectionDefinition[] {
        return this.list().filter(connection => connection.kind === 'openrouter');
    }

    getOpenRouter(id: string): ConnectionDefinition | undefined {
        const connection = this.get(id);
        return connection?.kind === 'openrouter' ? connection : undefined;
    }

    private uniqueName(next: ConnectionDefinition): void {
        if (this.data!.connections.some(item => item.id !== next.id && item.name.toLowerCase() === next.name.toLowerCase())) {
            throw new Error('Connection names must be unique.');
        }
    }

    private async saveDefinition(next: ConnectionDefinition, apiKey: string | null | undefined): Promise<void> {
        if (apiKey !== undefined && apiKey !== null && (typeof apiKey !== 'string' || !apiKey.trim())) {
            throw new Error('A nonempty API key is required.');
        }
        const retainedSlot = this.require().credentials[next.id];
        const effectiveKey = apiKey === null ? undefined : apiKey !== undefined ? apiKey
            : next.kind !== 'openrouter' && retainedSlot ? await this.strictSecret(retainedSlot) : undefined;
        assertConnectionCredential(next.kind, effectiveKey);
        if (apiKey !== undefined) await this.cleanup();
        let current = this.require();
        let slot: string | undefined;
        if (typeof apiKey === 'string') {
            slot = secretSlot(next.id);
            // Staging is recoverable without exposing the new definition or credential to readers.
            await this.persist({ ...current, garbageSecrets: [...current.garbageSecrets, slot] });
            await this.secrets.store(slot, apiKey.trim());
            current = this.require();
        }
        const credentials = { ...current.credentials };
        const oldSlot = credentials[next.id];
        if (apiKey === null) delete credentials[next.id];
        else if (slot) credentials[next.id] = slot;
        const exists = current.connections.some(item => item.id === next.id);
        await this.persist({
            ...current, credentials,
            connections: exists ? current.connections.map(item => item.id === next.id ? next : item)
                : [...current.connections, next],
            garbageSecrets: [...current.garbageSecrets.filter(item => item !== slot),
                ...(apiKey !== undefined && oldSlot ? [oldSlot] : [])],
        });
        this.changed.fire();
        if (apiKey !== undefined) await this.cleanup();
    }

    add(input: ConnectionInput, apiKey?: string | null): Promise<ConnectionDefinition> {
        const snapshot = clone(input);
        return this.enqueue(async () => {
            this.require();
            const next = definition(snapshot, randomUUID(), 1);
            this.uniqueName(next);
            await this.saveDefinition(next, apiKey);
            return clone(next);
        });
    }

    update(id: string, patch: ConnectionPatch, apiKey?: string | null): Promise<ConnectionDefinition> {
        const snapshot = clone(patch);
        return this.enqueue(async () => {
            const current = this.require(id);
            const previous = current.connections.find(item => item.id === id)!;
            const kind = snapshot.kind === undefined ? previous.kind : snapshot.kind;
            const inheritedModels = kind === 'gateway' && previous.kind !== 'gateway' ? undefined : previous.models;
            const next = definition({
                ...previous, ...snapshot, kind,
                baseUrl: snapshot.baseUrl !== undefined ? snapshot.baseUrl
                    : kind === 'openrouter' ? undefined : previous.baseUrl,
                models: snapshot.models === undefined ? inheritedModels : snapshot.models,
                settings: { ...previous.settings, ...snapshot.settings },
            }, id, previous.revision + 1);
            if (apiKey !== undefined || next.enabled !== previous.enabled || kind !== previous.kind
                || next.baseUrl !== previous.baseUrl) {
                next.routingRevision = next.revision;
            } else if (previous.routingRevision !== undefined) {
                next.routingRevision = previous.routingRevision;
            }
            if (next.baseUrl !== previous.baseUrl && current.credentials[id] && apiKey === undefined) {
                throw new Error('Clear or replace the connection credential when changing its endpoint.');
            }
            this.uniqueName(next);
            await this.saveDefinition(next, apiKey);
            return clone(next);
        });
    }

    setBudgetVisibility(id: string, showBudgetInStatusBar: boolean): Promise<void> {
        return this.enqueue(async () => {
            const current = this.require(id);
            const connection = current.connections.find(item => item.id === id)!;
            if (connection.kind !== 'openrouter') throw new Error('Connection is unavailable.');
            if ((connection.settings.showBudgetInStatusBar !== false) === showBudgetInStatusBar) return;
            const updated = { ...connection, settings: { ...connection.settings, showBudgetInStatusBar } };
            // This display preference does not change the connection's routing revision.
            await this.persist({ ...current,
                connections: current.connections.map(item => item.id === id ? updated : item) });
        });
    }

    remove(id: string): Promise<void> {
        return this.enqueue(async () => {
            const current = this.require(id);
            const credentials = { ...current.credentials };
            const slot = credentials[id];
            delete credentials[id];
            await this.persist({
                ...current, credentials, connections: current.connections.filter(item => item.id !== id),
                garbageSecrets: [...current.garbageSecrets, ...(slot ? [slot] : [])],
                garbageConnections: [...current.garbageConnections, id],
            });
            this.changed.fire();
            await this.cleanup();
        });
    }

    readKey(id: string): Promise<string | undefined> {
        return this.enqueue(async () => {
            const slot = this.require(id).credentials[id];
            return slot ? this.strictSecret(slot) : undefined;
        });
    }

    hasCredentialReference(id: string): boolean {
        return !!this.require(id).credentials[id];
    }

    async inspectCredentialStorage(id?: string, timeoutMs = 10000): Promise<{
        connectionCount: number;
        selectedConnectionPresent: boolean;
        hasCredentialReference: boolean;
        referencedRead: 'not-attempted' | 'present' | 'missing' | 'error' | 'timeout';
        enumeration: 'available' | 'unsupported' | 'error' | 'timeout';
        legacyAliasPresent: { current: boolean; old: boolean } | null;
        storedConnectionSlotCount: number | null;
    }> {
        if (this.disposed) throw new Error('Connection registry is disposed.');
        if (!this.ready || !this.data) throw new Error('Connection registry is not initialized.');
        const snapshot = this.profile ? this.profile.get<RegistryData>(REGISTRY_KEY) : this.data;
        if (!snapshot) throw new Error('Connection registry is not initialized.');
        const data = clone(snapshot);
        const selectedConnectionPresent = id !== undefined && data.connections.some(item => item.id === id);
        const slot = selectedConnectionPresent ? data.credentials[id!] : undefined;
        const bounded = async <T>(operation: () => Promise<T>): Promise<T | 'error' | 'timeout'> => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                return await Promise.race([
                    Promise.resolve().then(operation).catch(() => 'error' as const),
                    new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        };
        const read = slot ? bounded(async () => {
            const value = await this.secrets.get(slot);
            return value ? 'present' as const : 'missing' as const;
        }) : Promise.resolve('not-attempted' as const);
        const enumerate = bounded(async () => {
            if (typeof this.secrets.keys !== 'function') return { status: 'unsupported' as const };
            const keys = await this.secrets.keys();
            return {
                status: 'available' as const,
                aliases: { current: keys.includes(KEY_SECRET), old: keys.includes(LEGACY_SECRET) },
                count: keys.filter(key => /^connection\.[a-zA-Z0-9-]+\.key\./.test(key)).length,
            };
        });
        const [referencedRead, listed] = await Promise.all([read, enumerate]);
        return {
            connectionCount: data.connections.length,
            selectedConnectionPresent,
            hasCredentialReference: !!slot,
            referencedRead,
            enumeration: typeof listed === 'string' ? listed : listed.status,
            legacyAliasPresent: typeof listed === 'object' && listed.status === 'available' ? listed.aliases : null,
            storedConnectionSlotCount: typeof listed === 'object' && listed.status === 'available' ? listed.count : null,
        };
    }

    storeKey(id: string, value: string): Promise<void> {
        return this.enqueue(async () => {
            const connection = this.require(id).connections.find(item => item.id === id)!;
            if (typeof value !== 'string' || !value.trim()) throw new Error('A nonempty API key is required.');
            assertConnectionCredential(connection.kind, value);
            await this.cleanup();
            const current = this.require(id);
            const slot = secretSlot(id);
            // Persist the staging slot before writing it, so every interrupted rotation is reclaimable.
            await this.persist({ ...current, garbageSecrets: [...current.garbageSecrets, slot] });
            await this.secrets.store(slot, value.trim());
            const staged = this.data!;
            const oldSlot = staged.credentials[id];
            await this.persist({
                ...staged, credentials: { ...staged.credentials, [id]: slot },
                connections: staged.connections.map(item => item.id === id
                    ? { ...item, revision: item.revision + 1, routingRevision: item.revision + 1 } : item),
                garbageSecrets: [...staged.garbageSecrets.filter(item => item !== slot), ...(oldSlot ? [oldSlot] : [])],
            });
            this.changed.fire();
            await this.cleanup();
        });
    }

    clearKey(id: string): Promise<void> {
        return this.enqueue(async () => {
            const current = this.require(id);
            const credentials = { ...current.credentials };
            const slot = credentials[id];
            delete credentials[id];
            await this.persist({
                ...current, credentials,
                connections: current.connections.map(item => item.id === id
                    ? { ...item, revision: item.revision + 1, routingRevision: item.revision + 1 } : item),
                garbageSecrets: [...current.garbageSecrets, ...(slot ? [slot] : [])],
            });
            this.changed.fire();
            await this.cleanup();
        });
    }

    stateFor(id: string): AtomicConnectionState {
        this.require(id);
        const active = () => this.ready && !this.disposed && this.require().connections.some(item => item.id === id);
        return {
            keys: () => active() ? (this.profile ?? this.state).keys().filter(key => key.startsWith(prefix(id)))
                .map(key => key.slice(prefix(id).length)) : [],
            get: (<T>(key: string, fallback?: T): T | undefined => active()
                ? clone(this.scopedGet<T>(prefix(id) + key) ?? fallback) : fallback) as vscode.Memento['get'],
            update: (key: string, value: unknown) => {
                const snapshot = clone(value);
                return this.enqueue(async () => {
                    this.require(id);
                    await this.scopedUpdate(prefix(id) + key, snapshot);
                });
            },
            mutate: <T>(key: string, transform: (current: T | undefined) => T | undefined) =>
                this.enqueue(async () => {
                    this.require(id);
                    const fullKey = prefix(id) + key;
                    const next = transform(clone(this.scopedGet<T>(fullKey)));
                    await this.scopedUpdate(fullKey, next);
                    return clone(next);
                }),
            exclusive: operation => this.enqueue(async () => {
                this.require(id);
                return operation({
                    get: (<T>(key: string, fallback?: T) =>
                        clone(this.scopedGet<T>(prefix(id) + key) ?? fallback)) as vscode.Memento['get'],
                    update: (key, value) => this.scopedUpdate(prefix(id) + key, clone(value)),
                });
            }),
        };
    }

    secretsFor(id: string): vscode.SecretStorage {
        this.require(id);
        const validate = (key: string) => {
            if (key !== KEY_SECRET && key !== LEGACY_SECRET) throw new Error('Unsupported connection secret.');
        };
        return {
            keys: async () => { this.require(id); return await this.readKey(id) === undefined ? [] : [KEY_SECRET]; },
            get: async key => { validate(key); this.require(id); return key === KEY_SECRET ? this.readKey(id) : undefined; },
            store: async (key, value) => { validate(key); await this.storeKey(id, value); },
            delete: async key => { validate(key); this.require(id); if (key === KEY_SECRET) await this.clearKey(id); },
            onDidChange: (listener, thisArgs, disposables) => this.onDidChange(() => {
                listener.call(thisArgs, { key: KEY_SECRET });
            }, undefined, disposables),
        };
    }

    async dispose(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;
        this.lifetime.abort(new Error('Connection registry is disposed.'));
        clearInterval(this.observer);
        this.changed.dispose();
        await this.queue;
        this.profile?.dispose();
    }
}
