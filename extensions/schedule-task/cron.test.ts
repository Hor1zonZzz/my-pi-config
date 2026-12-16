import assert from "node:assert/strict";
import test from "node:test";
import {
	formatCountdown,
	intervalToCron,
	isEveryFiveMinutes,
	nextCronMatch,
	parseCron,
	parseDelayMs,
	parseLoopCommand,
} from "./cron.ts";

test("parseCron validates 5-field expressions and rejects invalid tokens", () => {
	const p = parseCron("*/5 * * * *");
	assert.equal(p.expr, "*/5 * * * *");
	assert.equal(p.minutes.size, 12);
	assert.equal(p.domWildcard, true);
	assert.equal(p.dowWildcard, true);

	// Sunday 7 normalizes to 0
	const sun = parseCron("0 9 * * 7");
	assert.ok(sun.dows.has(0));
	assert.equal(sun.dows.size, 1);

	assert.throws(() => parseCron("* * * *"), /exactly 5 fields/);
	assert.throws(() => parseCron("*/0 * * * *"), /Step must be >= 1/);
	assert.throws(() => parseCron("60 * * * *"), /out of bounds/);
	assert.throws(() => parseCron("0 9 * * MON"), /Invalid day-of-week/);
	assert.throws(() => parseCron("0 9 ? * *"), /Invalid day-of-month/);
	assert.throws(() => parseCron("10-5 * * * *"), /out of bounds/);
});

test("nextCronMatch honors vixie-cron DOM/DOW AND vs OR semantics", () => {
	// Only DOW restricted (DOM is '*'): MUST match Monday only (AND), not every day!
	const monOnly = parseCron("0 9 * * 1");
	// 2026-06-02 is a Tuesday (local)
	const tueMorning = new Date(2026, 5, 2, 8, 0, 0, 0).getTime();
	const nextMon = nextCronMatch(monOnly, tueMorning);
	assert.ok(nextMon !== undefined);
	const dMon = new Date(nextMon);
	assert.equal(dMon.getDay(), 1);
	assert.equal(dMon.getDate(), 8);
	assert.equal(dMon.getHours(), 9);
	assert.equal(dMon.getMinutes(), 0);

	// BOTH DOM (15th) and DOW (Monday) restricted: matches EITHER (OR)
	const either = parseCron("0 9 15 * 1");
	// Starting Tuesday 2026-06-02 08:00 -> next match is Monday June 8 (before June 15)
	const nextEither = nextCronMatch(either, tueMorning);
	assert.ok(nextEither !== undefined);
	assert.equal(new Date(nextEither).getDate(), 8);

	// Starting Tuesday 2026-06-09 08:00 -> next match is Monday June 15 (DOM & DOW)
	// Starting Friday 2026-06-12 08:00 -> next match is Monday June 15; let's test DOM hit before DOW:
	// 2026-07-15 is a Wednesday; starting Tue 2026-07-14 08:00 -> hits Wed July 15 (DOM) before Mon July 20 (DOW)
	const jul14 = new Date(2026, 6, 14, 8, 0, 0, 0).getTime();
	const hitDom = nextCronMatch(either, jul14);
	assert.ok(hitDom !== undefined);
	assert.equal(new Date(hitDom).getDate(), 15);
	assert.equal(new Date(hitDom).getDay(), 3);
});

test("nextCronMatch terminates cleanly on impossible dates (Feb 31)", () => {
	const feb31 = parseCron("0 0 31 2 *");
	const start = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
	const t0 = Date.now();
	const res = nextCronMatch(feb31, start);
	assert.equal(res, undefined);
	assert.ok(Date.now() - t0 < 500, "should bail out quickly without hanging");
});

test("nextCronMatch advances strictly past afterMs", () => {
	const p = parseCron("30 14 * * *");
	const exact = new Date(2026, 5, 10, 14, 30, 0, 0).getTime();
	const next = nextCronMatch(p, exact);
	assert.ok(next !== undefined);
	assert.equal(new Date(next).getDate(), 11);
});

test("isEveryFiveMinutes detects canonical 5m cron", () => {
	assert.equal(isEveryFiveMinutes("*/5 * * * *"), true);
	assert.equal(isEveryFiveMinutes("  */5   * * * * "), true);
	assert.equal(isEveryFiveMinutes("*/10 * * * *"), false);
	assert.equal(isEveryFiveMinutes("5 * * * *"), false);
});

test("parseDelayMs parses valid delays and rejects out-of-range inputs", () => {
	assert.equal(parseDelayMs("30s"), 30_000);
	assert.equal(parseDelayMs("3m"), 180_000);
	assert.equal(parseDelayMs("2h"), 7_200_000);
	assert.equal(parseDelayMs("1d"), 86_400_000);
	assert.throws(() => parseDelayMs("5s"), /minimum is 10s/);
	assert.throws(() => parseDelayMs("31d"), /exceeds maximum/);
	assert.throws(() => parseDelayMs("abc"), /Invalid delay/);
});

test("intervalToCron and parseLoopCommand round seconds and non-clean steps", () => {
	const fixedNow = new Date(2026, 5, 10, 14, 22, 0, 0).getTime();
	assert.deepEqual(intervalToCron("5m", fixedNow), {
		cron: "*/5 * * * *",
		pickedLabel: "5m",
		rounded: false,
	});
	assert.deepEqual(intervalToCron("45s", fixedNow), {
		cron: "*/1 * * * *",
		pickedLabel: "1m",
		rounded: true,
	});
	const seven = intervalToCron("7m", fixedNow);
	assert.equal(seven.cron, "*/6 * * * *");
	assert.equal(seven.rounded, true);

	const daily = intervalToCron("1d", fixedNow);
	assert.equal(daily.cron, "22 14 * * *");
	assert.equal(daily.rounded, false);

	const parsed = parseLoopCommand("5m check deploy logs", fixedNow);
	assert.equal(parsed.cron, "*/5 * * * *");
	assert.equal(parsed.prompt, "check deploy logs");
	assert.throws(() => parseLoopCommand("5m"), /Usage:/);
});

test("formatCountdown produces compact human-readable strings", () => {
	assert.equal(formatCountdown(0), "due");
	assert.equal(formatCountdown(45_000), "45s");
	assert.equal(formatCountdown(285_000), "4m45s");
	assert.equal(formatCountdown(3_600_000), "1h");
});
