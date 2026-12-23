import * as assert from "assert";

suite("formatUsdPrecise", () => {
    test("a real per-turn BYOK cost never collapses to $0.00", () => {
        // Captured from a live Fireworks BYOK turn: $1.342e-5.
        const out = formatUsdPrecise(1.342e-5);
        assert.notStrictEqual(out, "$0.00");
        assert.strictEqual(out, "$0.00001342");
    });

    test("precision scales with magnitude so tiny values stay readable", () => {
        assert.strictEqual(formatUsdPrecise(12.5), "$12.5000");
        assert.strictEqual(formatUsdPrecise(0.05), "$0.0500");
        assert.strictEqual(formatUsdPrecise(0.0000291), "$0.00002910");
        assert.strictEqual(formatUsdPrecise(0.0000004), "$4.00e-7");
    });

    test("zero, negatives and non-finite render $0 rather than junk", () => {
        assert.strictEqual(formatUsdPrecise(0), "$0");
        assert.strictEqual(formatUsdPrecise(-1), "$0");
        assert.strictEqual(formatUsdPrecise(Number.NaN), "$0");
        assert.strictEqual(formatUsdPrecise(Number.POSITIVE_INFINITY), "$0");
    });

    test("huge values do not become exponential notation", () => {
        const out = formatUsdPrecise(1e21);
        assert.ok(!out.includes("e+"), out);
    });

    test("float artifacts are rounded away before formatting", () => {
        // What naive accumulation produces for 1e-5 + 2e-5.
        const artifact = 1e-5 + 2e-5;
        assert.notStrictEqual(artifact, 3e-5, "the raw sum really does drift");
        assert.strictEqual(formatUsdPrecise(artifact), "$0.00003000");
        assert.strictEqual(formatUsdPrecise(0.1 + 0.2), "$0.3000");
    });
});

suite("roundSignificant", () => {
    test("suppresses accumulated float artifacts", () => {
        assert.strictEqual(roundSignificant(1e-5 + 2e-5), 3e-5);
        assert.strictEqual(roundSignificant(0.1 + 0.2), 0.3);
        assert.strictEqual(roundSignificant(0.0013420000000000003), 0.001342);
    });

    test("the default is working precision, so no real value is altered", () => {
        // 15 significant digits is the standard boundary: a double has ~15-17,
        // so this strips representation noise without touching real digits.
        for (const v of [123.456789, 0.0000291, 1.342e-5, 987654321.123456]) {
            assert.strictEqual(roundSignificant(v), v, `${v} must be preserved`);
        }
    });

    test("rounding harder than working precision injects bias, not noise removal", () => {
        // Regression guard: an earlier revision rounded to 6 significant digits
        // on every accumulation step, which biased 100k accumulated turns by
        // 5.3%. The default must stay well above that.
        let six = 0;
        let working = 0;
        const per = 1.234567e-5;
        for (let i = 0; i < 100000; i++) {
            six = Number((six + per).toPrecision(6));
            working = roundSignificant(working + per);
        }
        const exact = per * 100000;
        assert.ok(Math.abs(six - exact) / exact > 0.01, `6-digit rounding should visibly drift, got ${six}`);
        assert.ok(Math.abs(working - exact) / exact < 1e-12, `working precision should not drift, got ${working}`);
    });

    test("harmless inputs are left alone", () => {
        assert.strictEqual(roundSignificant(0), 0);
        assert.strictEqual(roundSignificant(-0), 0);
        assert.strictEqual(roundSignificant(Number.NaN), 0);
        assert.strictEqual(roundSignificant(Number.POSITIVE_INFINITY), 0);
        assert.strictEqual(roundSignificant(42), 42);
    });

    test("the digit count is adjustable", () => {
        assert.strictEqual(roundSignificant(123.456789, 3), 123);
        assert.strictEqual(roundSignificant(123.456789, 9), 123.456789);
        assert.strictEqual(roundSignificant(1e-5 + 2e-5, 14), 3e-5, "14 significant digits also strips the noise");
    });
});
import {
    buildDetail,
    buildStatus,
    describeReset,
    getBudgetState,
    KeyBudget,
    effectiveIncludeByok,
    formatCompact,
    formatLocalDateTime,
    formatReset,
    formatUsd,
    formatUsdOrNa,
    formatUsdPrecise,
    KeyInfo,
    maskKey,
    nextUtcMidnight,
    nextUtcMonday,
    nextUtcMonthStart,
    parseSessionTitle,
    resetBoundary,
    resetPeriodLabel,
    roundSignificant,
    usedDaily,
    usedWeekly,
    usedMonthly,
} from "../../logic";

suite("OpenRouter budget displays", () => {
    const key = (extra: Partial<KeyInfo> = {}): KeyInfo => ({
        limit: null, limit_remaining: null, limit_reset: null, usage: 10, usage_daily: 1,
        usage_weekly: 3, usage_monthly: 7, byok_usage_weekly: 2, is_free_tier: false, ...extra,
    });
    const budget = (extra: Partial<KeyBudget> = {}): KeyBudget => ({
        scope: "member", guardrail_id: "private-id", budget_id: null, limit_usd: 20,
        spend_usd: 18, remaining_usd: 2, reset_interval: "weekly",
        resets_at: "2026-11-30T00:00:00Z", include_byok: true, ...extra,
    });
    const withBudget = (effective: KeyBudget, extra: Partial<KeyInfo> = {}): KeyInfo =>
        key({ budgets: [effective], effective_budget: effective, ...extra });

    test("inherited budget applies with null own limit and beats a larger own cap", () => {
        const inherited = budget();
        const own = budget({ scope: "key_limit", limit_usd: 100, spend_usd: 10, remaining_usd: 90 });
        for (const limit of [null, 100]) {
            const info = withBudget(inherited, { limit, budgets: [own, inherited] });
            const detail = buildDetail(info, 999, "daily", false);
            const status = buildStatus(info, 999, "daily", false, undefined, "remaining");
            assert.strictEqual(status.text, "$2.00");
            assert.strictEqual(detail.remaining, status.text);
            assert.strictEqual(detail.mode, "native");
            assert.strictEqual(detail.highlight, null);
            assert.strictEqual(detail.budgets.length, 2);
            assert.ok(detail.budgets[0].effective && detail.budgets[0].shared);
            assert.match(status.tooltip, /Member guardrail \(shared\) \(effective\)/);
            assert.match(status.tooltip, /Key limit/);
            assert.ok(!status.tooltip.includes("private-id"));
        }
    });

    test("server selection is authoritative even with multiple exhausted constraints", () => {
        const selected = budget({ remaining_usd: -1, spend_usd: 21 });
        const other = budget({ scope: "workspace", remaining_usd: -5, spend_usd: 25 });
        const info = withBudget(selected, { budgets: [other, selected] });
        assert.strictEqual(buildStatus(info, 0, "daily", false, undefined, "remaining").text, "$-1.00");
        assert.strictEqual(buildDetail(info, 0).background, "error");
        assert.strictEqual(buildDetail(info, 0).budgets[0].remaining, "$-5.00");
    });

    test("missing, partial, malformed, and inconsistent metadata remain unknown", () => {
        const b = budget();
        const cases: Partial<KeyInfo>[] = [
            {}, { budgets: [] }, { effective_budget: null }, { budgets: [], effective_budget: null, limit: 10 },
            { budgets: [b], effective_budget: null }, { budgets: "bad", effective_budget: null },
            { budgets: [], effective_budget: undefined },
            { budgets: [{ ...b, remaining_usd: "2" }], effective_budget: { ...b, remaining_usd: "2" } },
            { budgets: [], effective_budget: { ...b, resets_at: "2026-11-30T00:00:00+00:00" } },
            { budgets: [], effective_budget: { ...b, resets_at: "2026-02-30T00:00:00Z" } },
        ];
        for (const c of cases) {
            const info = key(c);
            assert.strictEqual(getBudgetState(info).kind, "unknown", JSON.stringify(c));
            assert.strictEqual(buildDetail(info, 100, "weekly", true, { total_credits: 99, total_usage: 1 }).remaining, "n/a");
        }
        assert.match(buildStatus(key({ budgets: [b], effective_budget: null }), 0).tooltip, /Member/);
    });

    test("identical and conflicting duplicates mark just one limiting row", () => {
        const effective = budget();
        for (const other of [{ ...effective }, budget({ spend_usd: 17, remaining_usd: 3 })]) {
            const info = withBudget(effective, { budgets: [other, { ...effective }] });
            const detail = buildDetail(info, 0);
            assert.strictEqual(detail.budgetsComplete, false);
            assert.deepStrictEqual(detail.budgets.filter(row => row.effective).map(row => row.remaining), ["$2.00"]);
            assert.strictEqual(buildStatus(info, 0).tooltip.split(" (effective)").length, 2);
        }
    });

    test("contradictory own-key metadata cannot expose the account as remaining credit", () => {
        const credits = { total_credits: 100, total_usage: 30 };
        for (const extra of [{ limit_remaining: 0 }, { limit_remaining: 8 }, { limit_reset: "daily" }]) {
            const info = key({ budgets: [], effective_budget: null, ...extra });
            assert.strictEqual(getBudgetState(info).kind, "unknown");
            assert.strictEqual(buildDetail(info, 0, "daily", true, credits).remaining, "n/a");
            assert.strictEqual(buildStatus(info, 0, "daily", true, credits, "remaining").text, "n/a");
        }
    });

    test("sub-cent balances keep their sign and use the unrounded exhaustion state", () => {
        for (const [remaining, amount, background] of [
            [0.00499, "<$0.01", "default"], [0.005, "$0.01", "default"],
            [-0.001, "-<$0.01", "error"], [-0, "$0.00", "error"],
        ] as const) {
            const info = withBudget(budget({ remaining_usd: remaining }));
            const status = buildStatus(info, 0, "daily", true, undefined, "remaining");
            const detail = buildDetail(info, 0);
            assert.strictEqual(status.text, amount);
            assert.strictEqual(detail.remaining, amount);
            assert.strictEqual(detail.budgets[0].remaining, amount);
            assert.strictEqual(status.background, background);
            assert.strictEqual(detail.background, background);
            assert.ok(!status.tooltip.includes("$-0.00"));
        }
    });

    test("valid effective budget survives an incomplete list", () => {
        const b = budget();
        for (const budgets of [undefined, [b, { ...b, include_byok: "yes" }], []]) {
            const info = key({ budgets, effective_budget: b });
            const state = getBudgetState(info);
            assert.strictEqual(state.kind, "native");
            assert.strictEqual(state.complete, false);
            const detail = buildDetail(info, 0);
            assert.strictEqual(detail.remaining, "$2.00");
            assert.strictEqual(detail.budgetsComplete, false);
            assert.strictEqual(detail.budgets.filter(row => row.effective).length, 1);
            assert.match(buildStatus(info, 0).tooltip, /incomplete/);
        }
    });

    test("only explicitly empty metadata permits account balance, including failed lookup", () => {
        const info = key({ budgets: [], effective_budget: null });
        const credits = { total_credits: 100, total_usage: 30 };
        assert.strictEqual(getBudgetState(info).kind, "uncapped");
        assert.strictEqual(buildDetail(info, 99, "monthly", true, credits).remaining, "$70.00");
        assert.strictEqual(buildStatus(info, 99, "daily", false, credits, "remaining").text, "$70.00");
        assert.strictEqual(buildDetail(info, 99).remaining, "n/a");
        assert.strictEqual(buildDetail(info, 99, "daily", true,
            { total_credits: null as unknown as number, total_usage: 1 }).remaining, "n/a");
        assert.match(buildStatus(info, 99, "daily", true, credits).tooltip, /not a per-key allowance/);
    });

    test("legacy own cap works only when both metadata fields are absent", () => {
        const info = key({ limit: "10" as unknown as number, limit_remaining: "4.5" as unknown as number });
        assert.strictEqual(getBudgetState(info).kind, "legacy");
        assert.strictEqual(buildDetail(info, 100).remaining, "$4.50");
        assert.match(buildStatus(info, 100).tooltip, /Other budgets unknown/);
        assert.strictEqual(getBudgetState({ ...info, budgets: undefined }).kind, "unknown");
    });

    test("uncapped Usage mode displays the key’s own spend", () => {
        const info = key({ budgets: [], effective_budget: null });
        const credits = { total_credits: 100, total_usage: 30 };
        assert.strictEqual(buildStatus(info, 0, "daily", true, credits, "usage").text, "$10.00");
        assert.strictEqual(buildStatus(info, 0, "daily", true, undefined, "usage").text, "$10.00");
    });

    test("legacy keys distinguish missing remaining from exhaustion", () => {
        for (const [limit_remaining, amount, background] of [
            [null, "n/a", "default"], [0, "$0.00", "error"], [-1, "$-1.00", "error"],
        ] as const) {
            const info = key({ limit: 10, limit_remaining });
            const detail = buildDetail(info, 0);
            const status = buildStatus(info, 0);
            assert.strictEqual(detail.remaining, amount);
            assert.strictEqual(status.text, amount + "/10");
            assert.strictEqual(detail.background, background);
            assert.strictEqual(status.background, background);
        }
    });

    test("usage rows split OpenRouter and BYOK and add each period exactly", () => {
        const info = key({ usage: 30, usage_weekly: 2, usage_monthly: 3, byok_usage: 9,
            byok_usage_daily: 0.5, byok_usage_weekly: 1.5, byok_usage_monthly: 2.5 });
        const rows = buildDetail(info, 0).rows;
        assert.deepStrictEqual(rows.map(r => [r.label, r.orValue, r.byokValue, r.sumValue]), [
            ["Daily", "$1.00", "$0.50", "$1.50"], ["Weekly", "$2.00", "$1.50", "$3.50"],
            ["Monthly", "$3.00", "$2.50", "$5.50"], ["All-time", "$30.00", "$9.00", "$39.00"],
        ]);
    });

    test("missing optional BYOK preserves known OpenRouter spend", () => {
        const rows = buildDetail(key({ byok_usage_weekly: undefined, byok_usage: null }), 0).rows;
        assert.ok(rows.every(r => r.byokValue === "n/a" && r.sumValue === r.orValue));
        assert.deepStrictEqual(rows.map(r => r.sumValue), ["$1.00", "$3.00", "$7.00", "$10.00"]);
    });

    test("known BYOK cannot supply a complete total without OpenRouter usage", () => {
        for (const amount of [null, undefined, NaN, Infinity]) {
            const info = key({ usage_weekly: amount as number });
            assert.deepStrictEqual(buildDetail(info, 0).rows[1],
                { label: "Weekly", orValue: "n/a", byokValue: "$2.00", sumValue: "n/a" });
        }
    });

    test("lifetime and missing reset use server data without invented boundaries", () => {
        const lifetime = withBudget(budget({ reset_interval: null, resets_at: null }));
        assert.strictEqual(buildDetail(lifetime, 0).resetDate, "No reset");
        const missing = withBudget(budget({ resets_at: null }));
        assert.strictEqual(buildDetail(missing, 0).resetDate, "Reset time unavailable");
        const dated = withBudget(budget());
        assert.strictEqual(buildDetail(dated, 0).resetDate, formatLocalDateTime("2026-11-30T00:00:00Z"));
        assert.ok(buildStatus(dated, 0).tooltip.includes(formatReset("2026-11-30T00:00:00Z")));
    });

    test("key usage uses the key BYOK flag and effective period, not aggregate spend or local settings", () => {
        const info = withBudget(budget(), { include_byok_in_limit: false });
        assert.strictEqual(buildStatus(info, 0, "monthly", true, undefined, "usage").text, "$3.00");
        assert.match(buildStatus(info, 0).tooltip, /\$18\.00 counted spend/);
        const included = { ...info, include_byok_in_limit: true };
        assert.strictEqual(buildStatus(included, 100, "daily", false, undefined, "usage").text, "$5.00");
        assert.strictEqual(buildDetail(included, 0).remaining, buildDetail(included, 900, "monthly", false).remaining);
    });

    test("detail retains usage rows and does not fabricate missing amounts or free-tier status", () => {
        const info = key({ usage_daily: null as unknown as number, byok_usage_daily: null,
            is_free_tier: null as unknown as boolean });
        const detail = buildDetail(info, 0);
        assert.deepStrictEqual(detail.rows.map(row => row.label), ["Daily", "Weekly", "Monthly", "All-time"]);
        assert.deepStrictEqual(detail.rows[0], { label: "Daily", orValue: "n/a", byokValue: "n/a", sumValue: "n/a" });
        assert.strictEqual(detail.freeTier, "n/a");
    });
});

suite("logic.formatUsd", () => {
    test("formats to two decimals", () => {
        assert.strictEqual(formatUsd(3.4), "$3.40");
        assert.strictEqual(formatUsd(0), "$0.00");
        assert.strictEqual(formatUsd(1234.5), "$1234.50");
    });
    test("sanitizes malformed numbers instead of rendering NaN", () => {
        assert.strictEqual(formatUsd(NaN), "n/a");
        assert.strictEqual(formatUsd(Infinity), "n/a");
        // String-typed numbers (a plausible API drift) are coerced.
        assert.strictEqual(formatUsd("5" as unknown as number), "$5.00");
        assert.strictEqual(formatUsdOrNa(null), "n/a");
        assert.strictEqual(formatUsdOrNa(undefined), "n/a");
    });
    test("blank strings and booleans never render a misleading $0.00", () => {
        assert.strictEqual(formatUsd("" as unknown as number), "n/a");
        assert.strictEqual(formatUsd("  " as unknown as number), "n/a");
        assert.strictEqual(formatUsd(true as unknown as number), "n/a");
        assert.strictEqual(formatUsd(false as unknown as number), "n/a");
    });
    test("huge amounts never leak exponential notation", () => {
        assert.strictEqual(formatUsd(1e21), "$1,000,000,000,000,000,000,000");
        assert.strictEqual(formatUsd(-1e21), "-$1,000,000,000,000,000,000,000");
        assert.strictEqual(formatUsd(1e15), "$1000000000000000.00");
    });
});

suite("logic.formatCompact", () => {
    test("drops trailing zeros and rounds to two decimals", () => {
        assert.strictEqual(formatCompact(10), "10");
        assert.strictEqual(formatCompact(10.5), "10.5");
        assert.strictEqual(formatCompact(10.1234), "10.12");
        assert.strictEqual(formatCompact(1000), "1000");
    });
    test("sanitizes malformed numbers", () => {
        assert.strictEqual(formatCompact(NaN), "n/a");
        assert.strictEqual(formatCompact(Infinity), "n/a");
        assert.strictEqual(formatCompact("" as unknown as number), "n/a");
        assert.strictEqual(formatCompact(true as unknown as number), "n/a");
    });
    test("huge amounts never leak exponential notation", () => {
        assert.strictEqual(formatCompact(1e21), "1,000,000,000,000,000,000,000");
        assert.strictEqual(formatCompact(1e15), "1000000000000000");
    });
});

suite("logic.nextUtcMidnight", () => {
    test("returns the next 00:00:00.000 UTC strictly after the given time", () => {
        const cases: Array<[string, string]> = [
            ["2026-08-27T12:34:56Z", "2026-08-28T00:00:00.000Z"],
            ["2026-08-27T23:59:59Z", "2026-08-28T00:00:00.000Z"],
            // Exactly at midnight rolls to the next day.
            ["2026-08-28T00:00:00.000Z", "2026-08-29T00:00:00.000Z"],
            // Month boundary.
            ["2026-09-30T05:00:00.000Z", "2026-10-01T00:00:00.000Z"],
            // Year boundary.
            ["2026-12-31T15:30:00.000Z", "2027-01-01T00:00:00.000Z"],
            // Leap year.
            ["2028-02-28T09:00:00.000Z", "2028-02-29T00:00:00.000Z"],
            ["2028-02-29T09:00:00.000Z", "2028-03-01T00:00:00.000Z"],
        ];
        for (const [input, expected] of cases) {
            const reset = nextUtcMidnight(new Date(input));
            assert.strictEqual(reset.toISOString(), expected, `for input ${input}`);
            assert.ok(reset > new Date(input), `should be strictly later for ${input}`);
        }
    });
});

suite("logic.formatReset", () => {
    test("parses an ISO string and returns a non-empty localized string", () => {
        const str = formatReset("2026-08-30T00:00:00.000Z");
        assert.strictEqual(typeof str, "string");
        assert.ok(str.length > 0);
        const date = formatReset(new Date("2026-08-30T00:00:00.000Z"));
        assert.ok(date.length > 0);
    });
    test("string and Date inputs render identically", () => {
        assert.strictEqual(
            formatReset("2026-08-30T00:00:00.000Z"),
            formatReset(new Date("2026-08-30T00:00:00.000Z"))
        );
    });
    // Exact pins: the Date constructor arguments below are LOCAL wall time, so
    // the expected YYYY/MM/DD HH:MM prefix is the same in every timezone. A
    // constant-string or UTC/local-mixup regression fails these.
    test("renders local date parts exactly (YYYY/MM/DD HH:MM TZ)", () => {
        assert.match(formatReset(new Date(2026, 0, 2, 3, 4)), /^2026\/01\/02 03:04 \S+$/);
        assert.match(formatReset(new Date(2026, 8, 9, 5, 6)), /^2026\/09\/09 05:06 \S+$/);
        assert.match(formatReset(new Date(2026, 11, 31, 23, 59)), /^2026\/12\/31 23:59 \S+$/);
        assert.match(formatReset(new Date(2026, 0, 2, 0, 0)), /^2026\/01\/02 00:00 \S+$/);
    });
    test("an invalid date is visibly invalid, never silently 'valid'", () => {
        assert.match(formatReset(new Date("garbage")), /NaN/);
    });
});

suite("logic.nextUtcMonday", () => {
    test("returns the next Monday 00:00:00.000 UTC", () => {
        const cases: Array<[string, string]> = [
            // Sunday -> next day.
            ["2026-08-23T10:00:00Z", "2026-08-24T00:00:00.000Z"],
            // Exactly Monday 00:00 -> the Monday a week later.
            ["2026-08-24T00:00:00.000Z", "2026-08-31T00:00:00.000Z"],
            // Tuesday.
            ["2026-08-25T12:00:00Z", "2026-08-31T00:00:00.000Z"],
            // Saturday, late evening.
            ["2026-08-29T23:59:59Z", "2026-08-31T00:00:00.000Z"],
        ];
        for (const [input, expected] of cases) {
            assert.strictEqual(nextUtcMonday(new Date(input)).toISOString(), expected, `for input ${input}`);
        }
    });
});

suite("logic.nextUtcMonthStart", () => {
    test("returns the first day of the next month 00:00 UTC", () => {
        const cases: Array<[string, string]> = [
            // Year rollover.
            ["2026-12-15T10:00:00Z", "2027-01-01T00:00:00.000Z"],
            // Leap-year February.
            ["2028-02-15T00:00:00Z", "2028-03-01T00:00:00.000Z"],
            // Non-leap January -> February.
            ["2026-01-31T23:00:00Z", "2026-02-01T00:00:00.000Z"],
            // 30-day month.
            ["2026-04-30T12:00:00Z", "2026-05-01T00:00:00.000Z"],
        ];
        for (const [input, expected] of cases) {
            assert.strictEqual(nextUtcMonthStart(new Date(input)).toISOString(), expected, `for input ${input}`);
        }
    });
});

suite("logic.resetBoundary", () => {
    test("'never' yields an invalid date; recurring periods yield the matching boundary", () => {
        assert.ok(Number.isNaN(resetBoundary("never").getTime()));
        assert.strictEqual(resetBoundary("weekly").toISOString(), nextUtcMonday().toISOString());
        assert.strictEqual(resetBoundary("monthly").toISOString(), nextUtcMonthStart().toISOString());
        assert.strictEqual(resetBoundary("daily").toISOString(), nextUtcMidnight().toISOString());
    });
});

suite("logic.effectiveIncludeByok", () => {
    test("uses only the key flag", () => {
        const info = { include_byok_in_limit: false } as KeyInfo;
        assert.strictEqual(effectiveIncludeByok(info, true), false);
        assert.strictEqual(effectiveIncludeByok({ ...info, include_byok_in_limit: true }, false), true);
    });
});

suite("logic.describeReset", () => {
    test("daily/weekly/monthly produce an exact next time; never/null report no reset", () => {
        assert.match(describeReset("daily"), /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2} \S+ \(Daily\)$/);
        assert.match(describeReset("weekly"), /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2} \S+ \(Weekly\)$/);
        assert.match(describeReset("monthly"), /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2} \S+ \(Monthly\)$/);
        assert.strictEqual(describeReset(null), "No reset");
        assert.strictEqual(describeReset("never"), "No reset");
    });
    test("unknown reset types report no reset", () => {
        assert.strictEqual(describeReset("hourly"), "No reset");
        assert.strictEqual(describeReset("Weekly"), "No reset");
        assert.strictEqual(describeReset(undefined), "No reset");
    });
});

suite("logic.resetPeriodLabel", () => {
    test("maps each cadence to its display label", () => {
        assert.strictEqual(resetPeriodLabel("daily"), "Daily");
        assert.strictEqual(resetPeriodLabel("weekly"), "Weekly");
        assert.strictEqual(resetPeriodLabel("monthly"), "Monthly");
        assert.strictEqual(resetPeriodLabel("never"), "All-time");
    });
});

suite("logic.parseSessionTitle", () => {
    // A representative chatSessions/<id>.jsonl head.
    const HEAD = [
        '{"kind":0,"v":{"version":3,"creationDate":1790008162757,"initialLocation":"panel","sessionId":"0973027a-02a9-4d24-bbc0-2e9e1d53af12"}}',
        '{"kind":1,"k":["customTitle"],"v":"Test chat title"}',
        '{"kind":2,"k":["requests"],"v":[]}',
    ].join("\n");

    test("reads the customTitle record from the file head", () => {
        assert.strictEqual(parseSessionTitle(HEAD), "Test chat title");
    });

    test("handles CRLF line endings", () => {
        assert.strictEqual(parseSessionTitle(HEAD.replace(/\n/g, "\r\n")), "Test chat title");
    });

    test("a session with no title yields undefined", () => {
        assert.strictEqual(parseSessionTitle('{"kind":0,"v":{"sessionId":"x"}}'), undefined);
        assert.strictEqual(parseSessionTitle(""), undefined);
    });

    test("a blank title is treated as no title", () => {
        assert.strictEqual(parseSessionTitle('{"kind":1,"k":["customTitle"],"v":"   "}'), undefined);
    });

    test("a truncated final line does not break the read", () => {
        assert.strictEqual(parseSessionTitle(`${HEAD}\n{"kind":2,"k":["reque`), "Test chat title");
    });

    test("tolerates malformed lines elsewhere in the head", () => {
        const raw = ['not json', '{"kind":1,"k":["customTitle"],"v":"Named chat"}'].join("\n");
        assert.strictEqual(parseSessionTitle(raw), "Named chat");
    });

    // A never-renamed session has no mutation record: the title lives on the
    // `kind:0` state line only.
    test("reads the nested customTitle on the initial-state record", () => {
        const raw = '{"kind":0,"v":{"version":3,"customTitle":"Test request","sessionId":"0ef97316"}}';
        assert.strictEqual(parseSessionTitle(raw), "Test request");
    });

    test("a rename wins over the initial-state title", () => {
        const raw = [
            '{"kind":0,"v":{"version":3,"customTitle":"Test request","sessionId":"x"}}',
            '{"kind":2,"k":["requests"],"v":[]}',
            '{"kind":1,"k":["customTitle"],"v":"Renamed later"}',
        ].join("\n");
        assert.strictEqual(parseSessionTitle(raw), "Renamed later");
    });

    // The head is append-only, so of several renames the last one is current.
    test("the last rename in the head wins", () => {
        const raw = [
            '{"kind":0,"v":{"version":3,"customTitle":"Generated title","sessionId":"x"}}',
            '{"kind":1,"k":["customTitle"],"v":"First rename"}',
            '{"kind":1,"k":["customTitle"],"v":"Second rename"}',
        ].join("\n");
        assert.strictEqual(parseSessionTitle(raw), "Second rename");
    });

    // Precedence guard: the parsed state title beats an earlier raw-text
    // `customTitle` occurrence, so the structured branch is what returns it.
    test("the state title is not shadowed by an earlier raw customTitle occurrence", () => {
        const raw = '{"kind":0,"v":{"decoy":{"customTitle":"Decoy"},"customTitle":"Real title"}}';
        assert.strictEqual(parseSessionTitle(raw), "Real title");
    });

    // The `kind:0` line embeds the whole transcript, so a long session outgrows
    // the bounded head read and the line arrives cut mid-object — it no longer
    // parses, but the title sits well before the cut.
    test("recovers the title from a state line truncated past the 64 KB cap", () => {
        const long = `{"kind":0,"v":{"version":3,"customTitle":"Test request","requests":[${'"x",'.repeat(20000)}`;
        assert.strictEqual(parseSessionTitle(long), "Test request");
        assert.throws(() => JSON.parse(long), "the fixture must genuinely be unparseable");
    });

    test("handles escaped characters in a recovered title", () => {
        const long = `{"kind":0,"v":{"customTitle":"Say \\"hi\\"","requests":[${'"x",'.repeat(20000)}`;
        assert.strictEqual(parseSessionTitle(long), 'Say "hi"');
    });

    test("a title cut off mid-string is not guessed at", () => {
        assert.strictEqual(parseSessionTitle('{"kind":0,"v":{"customTitle":"Test req'), undefined);
    });
});

suite("logic.used* helpers", () => {
    const mk = (overrides: Partial<KeyInfo>): KeyInfo => ({
        limit: null,
        limit_reset: null,
        limit_remaining: null,
        usage: 10,
        usage_daily: 1,
        usage_weekly: 2,
        usage_monthly: 3,
        is_free_tier: false,
        ...overrides,
    });
    test("string-typed usage values are coerced and missing OpenRouter usage stays unknown", () => {
        const info = mk({ usage_daily: "1.5" as unknown as number });
        assert.strictEqual(usedDaily(info, false), 1.5);
        const missing: KeyInfo = mk({ usage_weekly: undefined as unknown as number });
        assert.ok(Number.isNaN(usedWeekly(missing, true)));
        const nan: KeyInfo = mk({ usage_monthly: NaN });
        assert.ok(Number.isNaN(usedMonthly(nan, true)));
    });
    test("BYOK is only added when included", () => {
        const info = mk({ usage_daily: 1, byok_usage_daily: 0.5 });
        assert.strictEqual(usedDaily(info, true), 1.5);
        assert.strictEqual(usedDaily(info, false), 1);
    });
});

suite("logic.maskKey", () => {
    test("masks the middle, keeping a small leading and trailing fragment", () => {
        assert.strictEqual(maskKey("sk-or-v1-" + "0".repeat(51) + "1234"),
            "sk-or-v1-000...234");
    });
    test("scales the mask down for short secrets", () => {
        assert.strictEqual(maskKey("abcdefghij"), "a...");
        assert.strictEqual(maskKey("abcdefghi"), "a...");
    });
    test("reveals no characters for a 5-character secret", () => {
        assert.strictEqual(maskKey("abcde"), "****");
    });
    test("never reveals very short secrets", () => {
        assert.strictEqual(maskKey("abcd"), "****");
        assert.strictEqual(maskKey("ab"), "****");
    });
    test("revealed characters stay bounded for every length", () => {
        for (const len of [5, 6, 7, 8, 9, 11, 12, 15, 16, 23, 24, 31, 32, 40, 72, 73, 100, 200]) {
            const masked = maskKey("a".repeat(len));
            if (len < 9) {
                assert.strictEqual(masked, "****", `key len ${len} must reveal nothing`);
                continue;
            }
            assert.match(masked, /^a+\.\.\.a*$/);
            const visible = masked.replace(/\./g, "").length;
            if (len < 16) {
                assert.strictEqual(visible, 1, `short key len ${len} reveals ${visible} chars`);
            } else {
                assert.ok(visible / len <= 0.25, `key len ${len} reveals ${visible}/${len}`);
            }
        }
    });
    test("falls back for a missing key", () => {
        assert.strictEqual(maskKey(null), "unknown key");
        assert.strictEqual(maskKey(undefined), "unknown key");
    });
});
