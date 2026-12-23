// Pure logic module for the OpenRouter extension.
//
// This module intentionally does NOT import `vscode` (or make any network calls)
// so that it can be unit-tested directly. All state formatting/derivation lives
// here; the vscode-specific bits (SecretStorage, ThemeColor, status bar, HTTP)
// stay in extension.ts.

import { t } from './i18n';

export interface KeyInfo {
    label?: string | null;
    limit: number | null;
    limit_reset: string | null;
    limit_remaining: number | null;
    usage: number;
    usage_daily: number;
    usage_weekly: number;
    usage_monthly: number;
    is_free_tier: boolean;
    /** Bring-your-own-key usage (not counted against OpenRouter credit). */
    byok_usage?: number | null;
    byok_usage_daily?: number | null;
    byok_usage_weekly?: number | null;
    byok_usage_monthly?: number | null;
    /** Whether the key's own credit limit already includes BYOK usage. */
    include_byok_in_limit?: boolean;
    /** New API metadata is validated at the boundary before it drives any display. */
    budgets?: unknown;
    effective_budget?: unknown;
}

export interface KeyBudget {
    scope: keyof typeof BUDGET_SCOPES;
    guardrail_id: string | null;
    budget_id: string | null;
    limit_usd: number;
    spend_usd: number;
    remaining_usd: number;
    reset_interval: "daily" | "weekly" | "monthly" | null;
    resets_at: string | null;
    include_byok: boolean;
}

export interface BudgetState {
    kind: "native" | "uncapped" | "legacy" | "unknown";
    budgets: KeyBudget[];
    effective?: KeyBudget;
    complete: boolean;
}

const BUDGET_SCOPES = {
    workspace: { level: "Workspace", label: "Workspace budget" },
    member: { level: "Member", label: "Member guardrail" },
    workspace_default_member: { level: "Member", label: "Workspace member default guardrail" },
    api_key: { level: "API key", label: "Key guardrail" },
    workspace_default_key: { level: "API key", label: "Workspace key default guardrail" },
    key_limit: { level: "API key", label: "Key limit" },
} as const;

const budgetScopeOrder = Object.keys(BUDGET_SCOPES);

function finiteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function validTimestamp(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(value);
    if (!match || !Number.isFinite(Date.parse(value))) return false;
    const [, year, month, day, hour, minute, second] = match.map(Number);
    return month >= 1 && month <= 12 && day >= 1
        && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
        && hour <= 23 && minute <= 59 && second <= 59;
}

function parseBudget(value: unknown): KeyBudget | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const b = value as Record<string, unknown>;
    if (typeof b.scope !== "string" || !Object.hasOwn(BUDGET_SCOPES, b.scope)
        || !(b.guardrail_id === null || typeof b.guardrail_id === "string")
        || !(b.budget_id === null || typeof b.budget_id === "string")
        || !finiteNumber(b.limit_usd) || b.limit_usd < 0
        || !finiteNumber(b.spend_usd) || b.spend_usd < 0
        || !finiteNumber(b.remaining_usd)
        || !(b.reset_interval === null || b.reset_interval === "daily"
            || b.reset_interval === "weekly" || b.reset_interval === "monthly")
        || !(b.resets_at === null || validTimestamp(b.resets_at))
        || typeof b.include_byok !== "boolean") return undefined;
    return {
        scope: b.scope as KeyBudget["scope"], guardrail_id: b.guardrail_id, budget_id: b.budget_id,
        limit_usd: b.limit_usd, spend_usd: b.spend_usd, remaining_usd: b.remaining_usd,
        reset_interval: b.reset_interval, resets_at: b.resets_at, include_byok: b.include_byok,
    };
}

/** Only the server chooses the effective constraint; budgets are never added or re-ranked. */
export function getBudgetState(info: KeyInfo): BudgetState {
    const hasBudgets = Object.hasOwn(info, "budgets");
    const hasEffective = Object.hasOwn(info, "effective_budget");
    if (!hasBudgets && !hasEffective) {
        return { kind: Number.isFinite(toNum(info.limit)) && toNum(info.limit) >= 0 ? "legacy" : "unknown",
            budgets: [], complete: false };
    }
    const raw = Array.isArray(info.budgets) ? info.budgets : undefined;
    const budgets = raw?.map(parseBudget).filter((b): b is KeyBudget => b !== undefined) ?? [];
    const effective = parseBudget(info.effective_budget);
    if (effective) {
        const identities = new Set(budgets.map(b => JSON.stringify([b.scope, b.guardrail_id, b.budget_id])));
        const match = budgets.find(b => JSON.stringify(b) === JSON.stringify(effective));
        const complete = !!raw && raw.length === budgets.length && identities.size === budgets.length && !!match;
        return { kind: "native", budgets, effective: match ?? effective, complete };
    }
    if (raw?.length === 0 && info.effective_budget === null && info.limit === null
        && info.limit_remaining == null && info.limit_reset == null) {
        return { kind: "uncapped", budgets: [], complete: true };
    }
    return { kind: "unknown", budgets, complete: false };
}

/** Server reset cadence, or "never" for a lifetime limit. */
export type ResetPeriod = "daily" | "weekly" | "monthly" | "never";

/** Account-wide totals from OpenRouter's `/api/v1/credits` endpoint. */
export interface AccountCredits {
    total_credits: number;
    total_usage: number;
}

export function accountCreditTotals(credits: AccountCredits | undefined): { balance: number; total: number } | undefined {
    if (!finiteNumber(credits?.total_credits) || !finiteNumber(credits.total_usage)) return undefined;
    const balance = credits.total_credits - credits.total_usage;
    return Number.isFinite(balance) ? { balance, total: credits.total_credits } : undefined;
}

/** "Daily"/"Weekly"/"Monthly"/"All-time" label for a reset period. */
export function resetPeriodLabel(p: ResetPeriod): string {
    switch (p) {
        case "weekly":
            return t("Weekly");
        case "monthly":
            return t("Monthly");
        case "never":
            return t("All-time");
        default:
            return t("Daily");
    }
}

/**
 * Return a masked fragment of a stored API key so a user can confirm which key
 * is in use without exposing the full secret. Example: `sk-or-v1-12...1234`.
 * Takes the raw secret as stored; a missing or empty value falls back to a
 * generic label.
 */
export function maskKey(key: string | null | undefined): string {
    if (!key) return t("unknown key");
    const len = key.length;
    if (len <= 4) return "****";
    if (len < 9) return "****";
    // Reveal a small leading/trailing fragment only: at most ~1/4 of long keys
    // (capped at 12 + 3 characters). Keys shorter than 9 characters reveal
    // nothing, and keys from 9 to 15 reveal a single leading character with no
    // trailing character, so the mask never reveals most of a short secret.
    if (len < 16) return `${key.slice(0, 1)}...`;
    const head = Math.min(12, Math.floor(len / 5));
    const tail = Math.min(3, Math.floor(len / 16));
    return `${key.slice(0, head)}...${key.slice(-tail)}`;
}

/** The pure, render-ready result of deriving a status display for a key. */
export interface StatusView {
    /** Status bar text (may include codicon sequences like $(error)). */
    text: string;
    /** Markdown tooltip shown on hover (bold header, italic mode line). */
    tooltip: string;
    /** Which theme background to apply to the status bar item. */
    background: "default" | "error";
}

/** Coerce a possibly-malformed API value to a finite number (NaN otherwise).
 *  Handles string-typed numbers (a plausible API drift) and ±Infinity;
 *  null/undefined stay NaN, and so do booleans and empty strings (a blank or
 *  boolean API field must never render as a misleading 0). */
function toNum(v: unknown): number {
    if (typeof v === "number") return Number.isFinite(v) ? v : Number.NaN;
    if (typeof v === "string") {
        const s = v.trim();
        if (s === "") return Number.NaN;
        const n = Number(s);
        return Number.isFinite(n) ? n : Number.NaN;
    }
    return Number.NaN;
}

const HUGE_AMOUNT = 1e21;

function hugeAmountText(v: number, withUsd: boolean): string {
    const sign = v < 0 ? "-" : "";
    return `${sign}${withUsd ? "$" : ""}${Math.round(Math.abs(v)).toLocaleString("en-US")}`;
}

/** Render a finite number as USD. `toFixed(2)` returns exponential notation
 *  ("1e+21") for very large values, so those render as a grouped integer. */
export function formatUsd(n: number): string {
    const v = toNum(n);
    if (!Number.isFinite(v)) return t("n/a");
    if (Math.abs(v) >= HUGE_AMOUNT) return hugeAmountText(v, true);
    if (v !== 0 && Math.abs(v) < 0.005) return v < 0 ? "-<$0.01" : "<$0.01";
    return `$${v.toFixed(2)}`;
}

/** Format a possibly-missing USD amount; returns "n/a" when null/undefined/NaN. */
export function formatUsdOrNa(n: number | null | undefined): string {
    if (n == null) return t("n/a");
    return formatUsd(n);
}

/**
 * Round to `digits` significant digits — the standard "round to working
 * precision" guard for binary-floating-point noise. An IEEE-754 double carries
 * about 15-17 significant decimal digits, so rounding to 15 strips the noise
 * digits (`1e-5 + 2e-5` is `3.0000000000000004e-5`) while preserving every digit
 * a real value actually has. 14 is a safe margin; the default of 15 measured
 * lossless on every figure this extension handles.
 *
 * Do **not** lower this to hide drift cheaply. Measured over 100k accumulated
 * micro-dollar turns: plain float accumulation drifted 5.8e-13 relative
 * (invisible at any display precision), quantizing each turn to whole
 * nano-dollars biased 2.7e-5 relative, and rounding each step to **6** digits
 * produced a **5.3%** error. Rounding too hard injects bias instead of removing
 * noise. Non-finite input rounds to 0.
 */
export function roundSignificant(n: number, digits = 15): number {
    const v = toNum(n);
    if (!Number.isFinite(v) || v === 0) return 0;
    return Number(v.toPrecision(digits));
}

/**
 * Render a USD amount with enough decimals that a non-zero value never displays
 * as "$0.00". Per-turn OpenRouter costs are routinely micro-dollars (a `$1.3e-5`
 * BYOK turn is normal). Precision scales with magnitude and below 1e-6 it switches to
 * exponential notation. Zero (and negatives) render "$0".
 */
export function formatUsdPrecise(n: number): string {
    const v = roundSignificant(n);
    if (!Number.isFinite(v) || v <= 0) return "$0";
    if (v >= HUGE_AMOUNT) return hugeAmountText(v, true);
    if (v >= 0.01) return `$${v.toFixed(4)}`;
    if (v >= 0.0001) return `$${v.toFixed(6)}`;
    if (v >= 0.000001) return `$${v.toFixed(8)}`;
    return `$${v.toExponential(2)}`;
}

/**
 * General ("g") style formatting with auto rounding: drops trailing zeros so
 * 10 → "10", 10.5 → "10.5", 10.1234 → "10.12". Used for compact figures like
 * the status bar's limit denominator. Non-finite input renders "n/a".
 */
export function formatCompact(n: number): string {
    const v = toNum(n);
    if (!Number.isFinite(v)) return t("n/a");
    if (Math.abs(v) >= HUGE_AMOUNT) return hugeAmountText(v, false);
    return parseFloat(v.toFixed(2)).toString();
}

// Next daily usage reset, since /api/v1/key does not return a timestamp for the
// daily usage window (usage_daily resets at UTC midnight).
export function nextUtcMidnight(now: Date = new Date()): Date {
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0)
    );
}

export function formatLocalDateTime(date: Date | string, withSeconds = false): string {
    const d = typeof date === "string" ? new Date(date) : date;
    const two = (n: number) => String(n).padStart(2, "0");
    const y = d.getFullYear();
    const m = two(d.getMonth() + 1);
    const day = two(d.getDate());
    const h = two(d.getHours());
    const min = two(d.getMinutes());
    const sec = two(d.getSeconds());
    return `${y}/${m}/${day} ${h}:${min}${withSeconds ? `:${sec}` : ""}`;
}

export function formatReset(date: Date | string): string {
    const d = typeof date === "string" ? new Date(date) : date;
    const tz = d.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
    }).split(" ").pop() ?? "";
    return `${formatLocalDateTime(d)} ${tz}`;
}

// A Copilot chat session's store (chatSessions/<sessionId>.jsonl) records the
// user-visible chat title in one of two shapes near the head:
//
//   {"kind":1,"k":["customTitle"],"v":"<title>"}          (a rename mutation)
//   {"kind":0,"v":{...,"customTitle":"<title>",...}}       (the initial state)
//
// Both must be understood: a session that was never renamed has no mutation
// record at all, only the nested field on the `kind:0` line. This pulls that
// title out of the file's first chunk so the panel can label a session by name
// instead of a truncated id. Pure and tolerant: a malformed or absent line
// simply yields `undefined`.
export function parseSessionTitle(raw: string): string | undefined {
    let nested: string | undefined;
    let explicit: string | undefined;
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        let record: unknown;
        try {
            record = JSON.parse(trimmed);
        } catch {
            continue;
        }
        if (typeof record !== "object" || record === null) continue;
        const { k, v } = record as { k?: unknown; v?: unknown };
        if (Array.isArray(k) && k.length === 1 && k[0] === "customTitle" && typeof v === "string") {
            const title = v.trim();
            // A rename follows the initial state, so the last one in the head is
            // the freshest; keep scanning rather than returning on the first.
            if (title !== "") explicit = title;
            continue;
        }
        if (nested === undefined && v !== null && typeof v === "object" && !Array.isArray(v)) {
            const title = (v as { customTitle?: unknown }).customTitle;
            if (typeof title === "string" && title.trim() !== "") nested = title.trim();
        }
    }
    if (explicit !== undefined) return explicit;
    if (nested !== undefined) return nested;
    // The `kind:0` line embeds the whole transcript, so it outgrows the bounded
    // head read long before the title does; when it is cut mid-object the line
    // no longer parses and the title must be recovered from the raw text.
    return titleFromRawHead(raw);
}

/** Recover `customTitle` from a chunk that may end mid-JSON. */
function titleFromRawHead(raw: string): string | undefined {
    const match = /"customTitle"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(raw);
    if (!match) return undefined;
    try {
        const title = JSON.parse(match[1]);
        if (typeof title === "string" && title.trim() !== "") return title.trim();
    } catch {
        // A title cut off mid-string cannot be recovered.
    }
    return undefined;
}

/** Next Monday 00:00 UTC (for weekly resets; ISO weekday 1 = Monday). */
export function nextUtcMonday(now: Date = new Date()): Date {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
    d.setUTCHours(0, 0, 0, 0);
    return d;
}

/** First day of next month 00:00 UTC (for monthly resets). */
export function nextUtcMonthStart(now: Date = new Date()): Date {
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0)
    );
}

/** Unknown OpenRouter usage leaves the budget unknown. Optional BYOK usage defaults to zero. */
function sumUsage(or: number | null | undefined, byok: number | null | undefined, includeByok: boolean): number {
    const o = toNum(or);
    const b = toNum(byok);
    return o + (includeByok && Number.isFinite(b) ? b : 0);
}

/** Daily spend (usage_daily + optional BYOK). */
export function usedDaily(info: KeyInfo, includeByok: boolean): number {
    return sumUsage(info.usage_daily, info.byok_usage_daily, includeByok);
}

/** Calendar-week spend (UTC Monday through Sunday), plus optional BYOK. */
export function usedWeekly(info: KeyInfo, includeByok: boolean): number {
    return sumUsage(info.usage_weekly, info.byok_usage_weekly, includeByok);
}

/** Monthly spend (usage_monthly + optional BYOK). */
export function usedMonthly(info: KeyInfo, includeByok: boolean): number {
    return sumUsage(info.usage_monthly, info.byok_usage_monthly, includeByok);
}

/** Only the key's own flag controls whether displayed usage includes BYOK. */
export function effectiveIncludeByok(info: KeyInfo, legacyPreference?: boolean): boolean;
export function effectiveIncludeByok(info: KeyInfo): boolean {
    return info.include_byok_in_limit === true;
}

function usedThisPeriod(info: KeyInfo, p: ResetPeriod, includeByok: boolean): number {
    switch (p) {
        case "weekly": return usedWeekly(info, includeByok);
        case "monthly": return usedMonthly(info, includeByok);
        case "never": return sumUsage(info.usage, info.byok_usage, includeByok);
        default: return usedDaily(info, includeByok);
    }
}

/** Calendar reset boundaries for legacy own-key metadata only. */
export function resetBoundary(p: ResetPeriod, now: Date = new Date()): Date {
    if (p === "never") return new Date(Number.NaN);
    if (p === "weekly") return nextUtcMonday(now);
    if (p === "monthly") return nextUtcMonthStart(now);
    return nextUtcMidnight(now);
}

function limitResetPeriod(reset: string | null | undefined): ResetPeriod {
    return reset === "daily" || reset === "weekly" || reset === "monthly" ? reset : "never";
}

export function describeReset(reset: string | null | undefined): string {
    const period = limitResetPeriod(reset);
    return period === "never" ? t("No reset")
        : `${formatReset(resetBoundary(period))} (${resetPeriodLabel(period)})`;
}

export interface DetailRow {
    label: string;
    orValue: string;
    byokValue: string;
    sumValue: string;
}

export interface DetailHighlight {
    row: number;
    col: "or" | "sum";
}

export interface DetailBudget {
    scopeId: KeyBudget["scope"];
    level: (typeof BUDGET_SCOPES)[KeyBudget["scope"]]["level"];
    scope: string;
    period: string;
    limit: string;
    spend: string;
    remaining: string;
    resetDate: string;
    byok: string;
    effective: boolean;
    shared: boolean;
}

export interface Detail {
    rows: DetailRow[];
    remaining: string;
    freeTier: string;
    background: "default" | "error";
    limitValue: string;
    limitNum: number | null;
    resetPeriod: string;
    resetDate: string;
    mode: ViewMode;
    modeText: string;
    highlight: DetailHighlight | null;
    budgets: DetailBudget[];
    budgetsComplete: boolean;
}

export type ViewMode = BudgetState["kind"];

const MODE_TEXT: Record<ViewMode, { short: string; long?: string }> = {
    native: {
        short: "OpenRouter budget",
    },
    uncapped: {
        short: "No applicable budgets",
        long: "OpenRouter reports no applicable budgets for this key.",
    },
    legacy: {
        short: "Key limit reported. Other budgets unknown.",
        long: "OpenRouter reported this key’s limit. Other budgets may apply.",
    },
    unknown: {
        short: "Budget unknown",
        long: "OpenRouter did not provide enough information to determine this key’s budgets.",
    },
};

export interface CoreView {
    mode: ViewMode;
    remainingNum: number;
    /** Server-counted budget spend, distinct from this key's usage. */
    used: number;
    effectivePeriod: ResetPeriod;
    includeByok: boolean;
    limitNum: number;
    exhausted: boolean;
    resetDate: string;
    highlight: DetailHighlight | null;
}

function nativeReset(budget: KeyBudget, formatDate: (date: Date | string) => string): string {
    if (budget.reset_interval === null) return t("No reset");
    return budget.resets_at === null ? t("Reset time unavailable") : formatDate(budget.resets_at);
}

export function coreView(
    info: KeyInfo,
    accountCredits?: AccountCredits,
    formatDate: (date: Date | string) => string = formatReset
): CoreView {
    const state = getBudgetState(info);
    const budget = state.effective;
    let remainingNum = Number.NaN;
    let limitNum = Number.NaN;
    let resetDate = t("Unknown");
    let effectivePeriod: ResetPeriod = "never";
    if (state.kind === "native" && budget) {
        remainingNum = budget.remaining_usd;
        limitNum = budget.limit_usd;
        effectivePeriod = budget.reset_interval ?? "never";
        resetDate = nativeReset(budget, formatDate);
    } else if (state.kind === "legacy") {
        remainingNum = toNum(info.limit_remaining);
        limitNum = toNum(info.limit);
        effectivePeriod = limitResetPeriod(info.limit_reset);
        resetDate = effectivePeriod === "never" ? t("No reset") : formatDate(resetBoundary(effectivePeriod));
    } else if (state.kind === "uncapped") {
        const credits = accountCreditTotals(accountCredits);
        if (credits) {
            remainingNum = credits.balance;
            limitNum = credits.total;
        }
        resetDate = t("No reset");
    }
    return {
        mode: state.kind, remainingNum, used: budget?.spend_usd ?? Number.NaN,
        effectivePeriod, includeByok: effectiveIncludeByok(info), limitNum,
        exhausted: Number.isFinite(remainingNum) && remainingNum <= 0,
        resetDate, highlight: null,
    };
}

function sharedBudget(budget: KeyBudget): boolean {
    return budget.scope === "member" || budget.scope === "workspace_default_member" || budget.scope === "workspace";
}

function detailBudgets(state: BudgetState, formatDate: (date: Date | string) => string): DetailBudget[] {
    const source = [...state.budgets];
    if (state.effective && !source.includes(state.effective)) {
        source.push(state.effective);
    }
    source.sort((a, b) => budgetScopeOrder.indexOf(a.scope) - budgetScopeOrder.indexOf(b.scope));
    const effectiveIndex = state.effective ? source.indexOf(state.effective) : -1;
    return source.map((b, index) => ({
        scopeId: b.scope,
        level: BUDGET_SCOPES[b.scope].level,
        scope: t(BUDGET_SCOPES[b.scope].label),
        period: resetPeriodLabel(b.reset_interval ?? "never"),
        limit: formatUsd(b.limit_usd), spend: formatUsd(b.spend_usd), remaining: formatUsd(b.remaining_usd),
        resetDate: nativeReset(b, formatDate), byok: b.include_byok ? t("Included") : t("Excluded"),
        effective: index === effectiveIndex,
        shared: sharedBudget(b),
    }));
}

export type StatusBarBudgetDisplay = 'remaining' | 'usage';

// Older callers place three local settings before the server data.
type BudgetArguments = [credits?: AccountCredits, display?: StatusBarBudgetDisplay]
    | [limit: number, period?: ResetPeriod, byok?: boolean, credits?: AccountCredits, display?: StatusBarBudgetDisplay];

function serverOptions(args: BudgetArguments) {
    return typeof args[0] === "number" ? { credits: args[3], display: args[4] }
        : { credits: args[0], display: args[1] };
}

export function buildDetail(info: KeyInfo, ...args: BudgetArguments): Detail {
    const view = coreView(info, serverOptions(args).credits, formatLocalDateTime);
    const state = getBudgetState(info);
    const row = (label: string, or: number | null | undefined, byok: number | null | undefined): DetailRow => {
        return { label, orValue: formatUsdOrNa(or), byokValue: formatUsdOrNa(byok),
            sumValue: formatUsd(sumUsage(or, byok, true)) };
    };
    const rows = [
        row(t("Daily"), info.usage_daily, info.byok_usage_daily),
        row(t("Weekly"), info.usage_weekly, info.byok_usage_weekly),
        row(t("Monthly"), info.usage_monthly, info.byok_usage_monthly),
        row(t("All-time"), info.usage, info.byok_usage),
    ];
    const explanation = MODE_TEXT[view.mode].long;
    return {
        rows, remaining: formatUsd(view.remainingNum),
        freeTier: info.is_free_tier == null ? t("n/a") : info.is_free_tier ? t("yes") : t("no"),
        background: view.exhausted ? "error" : "default",
        limitValue: view.mode === "uncapped" ? t("No limit") : formatUsd(view.limitNum),
        limitNum: Number.isFinite(view.limitNum) ? view.limitNum : null,
        resetPeriod: view.effectivePeriod, resetDate: view.resetDate, mode: view.mode,
        modeText: explanation ? t(explanation) : "", highlight: view.highlight,
        budgets: detailBudgets(state, formatLocalDateTime), budgetsComplete: state.complete,
    };
}

export function buildStatus(info: KeyInfo, ...args: BudgetArguments): StatusView {
    const { credits, display } = serverOptions(args);
    const view = coreView(info, credits);
    const state = getBudgetState(info);
    const period = resetPeriodLabel(view.effectivePeriod);
    const keyUsage = usedThisPeriod(info, view.effectivePeriod, view.includeByok);
    const lines = [
        ...(display ? [] : [t("**OpenRouter key credits**")]),
        `*${t(MODE_TEXT[view.mode].short)}*`,
        t("This key’s {0} usage: {1}", period.toLowerCase(), formatUsd(keyUsage)),
        t("BYOK in this usage figure ({0})", view.includeByok ? t("Included") : t("Excluded")),
    ];
    if (state.kind === "native" && state.effective) {
        lines.push(t("Effective budget: {0}", t(BUDGET_SCOPES[state.effective.scope].label)),
            t("Budget remaining: {0}", formatUsd(view.remainingNum)),
            t("Resets: {0}", view.resetDate),
            t("Counted budget spend can include other keys or members; it is separate from this key’s usage."));
        if (!state.complete) lines.push(t("Applicable budget list incomplete; showing the reported effective budget."));
    } else if (state.kind === "legacy") {
        lines.push(t("{0} limit: {1}", period, formatUsd(view.limitNum)),
            t("{0} remaining: {1}", period, formatUsd(view.remainingNum)),
            t("Resets: {0}", describeReset(info.limit_reset)));
    } else if (state.kind === "uncapped") {
        lines.push(t("Account credit balance: {0}", formatUsd(view.remainingNum)),
            t("Account balance is not a per-key allowance."), t("Resets: No reset"));
    } else {
        lines.push(t("Budget information and remaining amounts are unavailable."));
    }
    for (const b of detailBudgets(state, formatReset)) {
        lines.push(t("{0}{1}{2}: {3} limit; {4} counted spend; {5} remaining; {6}; resets: {7}; BYOK: {8}",
            b.scope, b.shared ? t(" (shared)") : "", b.effective ? t(" (effective)") : "",
            b.limit, b.spend, b.remaining, b.period, b.resetDate, b.byok));
    }
    if (info.is_free_tier) lines.push(t("Free tier: yes"));
    const balance = state.kind === "native" || state.kind === "legacy"
        ? `${formatUsd(view.remainingNum)}/${formatCompact(view.limitNum)}` : formatUsd(view.remainingNum);
    return {
        text: display === "usage" ? formatUsd(keyUsage)
            : display === "remaining" ? formatUsd(view.remainingNum) : balance,
        tooltip: lines.join("  \n"), background: view.exhausted ? "error" : "default",
    };
}
