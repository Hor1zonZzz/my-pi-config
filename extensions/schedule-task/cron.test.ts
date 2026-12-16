import assert from "node:assert/strict";
import test from "node:test";
import {
	describeSchedule,
	formatCountdown,
	intervalToCron,
	isEveryFiveMinutes,
	nextCronMatch,
	parseCron,
	parseDelayMs,
	parseLoopCommand,
	parseScheduleSentence,
	formatRunTime,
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

test("intervalToCron rounds day-or-longer intervals to daily or weekly, never a day-of-month step", () => {
	// 2026-06-10 is a Wednesday (DOW 3)
	const fixedNow = new Date(2026, 5, 10, 14, 22, 0, 0).getTime();
	const daily = { cron: "22 14 * * *", pickedLabel: "1d" };
	const weekly = { cron: "22 14 * * 3", pickedLabel: "7d" };
	const cases: [string, { cron: string; pickedLabel: string }, boolean][] = [
		["1d", daily, false],
		["24h", daily, false],
		["1440m", daily, false],
		["2d", daily, true],
		["36h", daily, true],
		["2880m", daily, true],
		["4d", daily, true], // exact tie between 1d and 7d keeps the shorter cadence
		["5d", weekly, true],
		["100h", weekly, true],
		["7d", weekly, false],
		["168h", weekly, false],
		["10080m", weekly, false],
		["30d", weekly, true],
		["20h", daily, true],
	];
	for (const [token, expected, rounded] of cases) {
		const got = intervalToCron(token, fixedNow);
		assert.deepEqual(got, { ...expected, rounded }, token);
		assert.ok(!got.cron.split(" ")[2].includes("/"), `${token} must not use a day-of-month step`);
	}
	assert.equal(parseLoopCommand("2d rotate logs", fixedNow).rounded, true);
});

test("nextCronMatch treats any DOM/DOW field starting with '*' as unrestricted (vixie-cron)", () => {
	const p = parseCron("0 9 */2 * 1");
	assert.equal(p.domWildcard, true);
	assert.equal(p.dowWildcard, false);
	// 2026-12-15 is a Tuesday: AND rule -> next odd-day Monday is Dec 21, not Thu Dec 17
	const tue = new Date(2026, 11, 15, 10, 0, 0, 0).getTime();
	const next = nextCronMatch(p, tue);
	assert.ok(next !== undefined);
	const d = new Date(next);
	assert.equal(d.getMonth(), 11);
	assert.equal(d.getDate(), 21);
	assert.equal(d.getDay(), 1);
	assert.equal(d.getHours(), 9);
});

function withTimeZone(tz: string, fn: () => void): void {
	const previous = process.env.TZ;
	process.env.TZ = tz;
	try {
		fn();
	} finally {
		if (previous === undefined) delete process.env.TZ;
		else process.env.TZ = previous;
	}
}

function nextUtc(expr: string, afterUtc: number): number | undefined {
	return nextCronMatch(parseCron(expr), afterUtc);
}

test("nextCronMatch follows vixie-cron DST rules on the fall-back transition (America/New_York)", () => {
	withTimeZone("America/New_York", () => {
		// 2026-11-01: 02:00 EDT (06:00Z) falls back to 01:00 EST; 01:xx occurs twice.
		// Wildcard jobs follow real time: */10 runs in both passes.
		assert.equal(nextUtc("*/10 * * * *", Date.UTC(2026, 10, 1, 6, 20)), Date.UTC(2026, 10, 1, 6, 30)); // 01:20 EST -> 01:30 EST
		assert.equal(nextUtc("*/10 * * * *", Date.UTC(2026, 10, 1, 5, 50)), Date.UTC(2026, 10, 1, 6, 0)); // 01:50 EDT -> 01:00 EST
		assert.equal(nextUtc("0 * * * *", Date.UTC(2026, 10, 1, 5, 0)), Date.UTC(2026, 10, 1, 6, 0)); // 01:00 EDT -> 01:00 EST
		assert.equal(nextUtc("0 * * * *", Date.UTC(2026, 10, 1, 6, 0)), Date.UTC(2026, 10, 1, 7, 0)); // 01:00 EST -> 02:00 EST
		// Fixed-time jobs run once, in the first pass.
		assert.equal(nextUtc("30 1 * * *", Date.UTC(2026, 10, 1, 5, 20)), Date.UTC(2026, 10, 1, 5, 30)); // 01:30 EDT
		assert.equal(nextUtc("30 1 * * *", Date.UTC(2026, 10, 1, 5, 40)), Date.UTC(2026, 10, 2, 6, 30)); // not 01:30 EST; Nov 2 01:30 EST
		assert.equal(nextUtc("30 1 * * *", Date.UTC(2026, 10, 1, 6, 20)), Date.UTC(2026, 10, 2, 6, 30)); // from 01:20 EST
	});
});

test("nextCronMatch follows vixie-cron DST rules on the spring-forward transition (America/New_York)", () => {
	withTimeZone("America/New_York", () => {
		// 2026-03-08: 02:00 EST (07:00Z) springs forward to 03:00 EDT; 02:xx does not exist.
		// Fixed-time job in the gap runs once at the first minute after it, then normally the next day.
		assert.equal(nextUtc("30 2 * * *", Date.UTC(2026, 2, 7, 17, 0)), Date.UTC(2026, 2, 8, 7, 0)); // Mar 8 03:00 EDT
		assert.equal(nextUtc("30 2 * * *", Date.UTC(2026, 2, 8, 7, 0)), Date.UTC(2026, 2, 9, 6, 30)); // Mar 9 02:30 EDT
		assert.equal(nextUtc("0 3 * * *", Date.UTC(2026, 2, 8, 6, 50)), Date.UTC(2026, 2, 8, 7, 0)); // 03:00 EDT exists
		// Wildcard jobs simply resume after the skipped hour.
		assert.equal(nextUtc("*/10 2 * * *", Date.UTC(2026, 2, 8, 6, 55)), Date.UTC(2026, 2, 9, 6, 0)); // skips Mar 8
		assert.equal(nextUtc("*/15 * * * *", Date.UTC(2026, 2, 8, 6, 50)), Date.UTC(2026, 2, 8, 7, 0)); // 01:50 EST -> 03:00 EDT
	});
});

test("nextCronMatch is unchanged in a zone without DST (Asia/Shanghai)", () => {
	withTimeZone("Asia/Shanghai", () => {
		// UTC+8 all year: 2026-03-08 02:30 local = 2026-03-07 18:30Z
		assert.equal(nextUtc("30 2 * * *", Date.UTC(2026, 2, 7, 12, 0)), Date.UTC(2026, 2, 7, 18, 30));
		assert.equal(nextUtc("*/10 * * * *", Date.UTC(2026, 10, 1, 6, 20)), Date.UTC(2026, 10, 1, 6, 30));
		assert.equal(nextUtc("*/10 * * * *", Date.UTC(2026, 10, 1, 6, 25, 30)), Date.UTC(2026, 10, 1, 6, 30));
		assert.equal(nextUtc("0 0 1 1 *", Date.UTC(2026, 5, 1, 0, 0)), Date.UTC(2026, 11, 31, 16, 0));
	});
});

test("formatCountdown produces compact human-readable strings", () => {
	assert.equal(formatCountdown(0), "due");
	assert.equal(formatCountdown(45_000), "45s");
	assert.equal(formatCountdown(285_000), "4m45s");
	assert.equal(formatCountdown(3_600_000), "1h");
});

test("describeSchedule gives short human labels and falls back to the expression", () => {
	assert.equal(describeSchedule({}), "once");
	assert.equal(describeSchedule({ cron: "*/5 * * * *" }), "every 5m");
	assert.equal(describeSchedule({ cron: "*/1 * * * *" }), "every minute");
	assert.equal(describeSchedule({ cron: "* * * * *" }), "every minute");
	assert.equal(describeSchedule({ cron: "0 * * * *" }), "hourly");
	assert.equal(describeSchedule({ cron: "15 * * * *" }), "hourly at :15");
	assert.equal(describeSchedule({ cron: "0 */2 * * *" }), "every 2h");
	assert.equal(describeSchedule({ cron: "49 17 * * *" }), "daily 17:49");
	assert.equal(describeSchedule({ cron: "0 9 * * 1" }), "Mon 09:00");
	assert.equal(describeSchedule({ cron: "0 9 * * 7" }), "Sun 09:00");
	assert.equal(describeSchedule({ cron: "30 8 * * 1-5" }), "weekdays 08:30");
	assert.equal(describeSchedule({ cron: "0 10 * * 0,6" }), "weekends 10:00");
	assert.equal(describeSchedule({ cron: "30 18 16 12 *", recurring: false }), "once");
	assert.equal(describeSchedule({ cron: "0 9 1 * *" }), "0 9 1 * *");
	assert.equal(describeSchedule({ cron: "0 9-17 * * *" }), "0 9-17 * * *");
});

test("parseScheduleSentence reads the /loop form and English and Chinese schedules", () => {
	const now = new Date(2026, 11, 16, 18, 0, 0, 0).getTime(); // Wed 18:00
	const p = (text: string) => parseScheduleSentence(text, now);

	assert.deepEqual(p("30m check CI"), { cron: "*/30 * * * *", recurring: true, prompt: "check CI" });
	assert.deepEqual(p("every 7 minutes ping"), {
		cron: "*/6 * * * *",
		recurring: true,
		rounded: { input: "7m", picked: "6m" },
		prompt: "ping",
	});
	assert.equal(p("every 2 hours sync").cron, "0 */2 * * *");
	assert.equal(p("hourly summarize").cron, "0 * * * *");
	assert.equal(p("daily at 9:00 summarize issues").cron, "0 9 * * *");
	assert.equal(p("every weekday at 9am, post the standup").prompt, "post the standup");
	assert.equal(p("every weekday at 9am post the standup").cron, "0 9 * * 1-5");
	assert.equal(p("every monday at 6:30pm weekly report").cron, "30 18 * * 1");
	assert.equal(p("mondays at 9 review").cron, "0 9 * * 1");
	assert.equal(p("weekends at 10 relax").cron, "0 10 * * 0,6");
	assert.equal(p("每 30 分钟 检查 CI").cron, "*/30 * * * *");
	assert.equal(p("每30分钟检查CI").prompt, "检查CI");
	assert.equal(p("每小时同步一下").cron, "0 * * * *");
	assert.equal(p("每天早上9点 总结 issue").cron, "0 9 * * *");
	assert.equal(p("每天9点半检查").cron, "30 9 * * *");
	assert.equal(p("工作日 9:30 站会总结").cron, "30 9 * * 1-5");
	assert.equal(p("每周一 10 点 周报").cron, "0 10 * * 1");
	assert.equal(p("晚上8点 写日报").cron, "0 20 16 12 *");
});

test("parseScheduleSentence makes one-shots for delays and clock times", () => {
	const now = new Date(2026, 11, 16, 18, 0, 0, 0).getTime(); // Wed 18:00
	const p = (text: string) => parseScheduleSentence(text, now);

	assert.deepEqual(p("in 20m remind me to stretch"), { delay: "20m", recurring: false, prompt: "remind me to stretch" });
	assert.deepEqual(p("20 分钟后 提醒我喝水"), { delay: "20m", recurring: false, prompt: "提醒我喝水" });
	// Later today, or tomorrow once the time has passed.
	assert.deepEqual(p("at 18:30 deploy"), { cron: "30 18 16 12 *", recurring: false, prompt: "deploy" });
	assert.equal(p("at 17:00 deploy").cron, "0 17 17 12 *");
	assert.equal(p("tomorrow at 9 call Bob").cron, "0 9 17 12 *");
	assert.equal(p("明天 9 点 打电话").cron, "0 9 17 12 *");
	assert.equal(p("下午3点 部署").cron, "0 15 17 12 *");
	assert.equal(describeSchedule(p("at 18:30 deploy")), "once");
});

test("parseScheduleSentence rejects text without a schedule, a prompt, or a valid time", () => {
	const now = new Date(2026, 11, 16, 18, 0, 0, 0).getTime();
	assert.throws(() => parseScheduleSentence("check the CI", now), /Start with when it runs/);
	assert.throws(() => parseScheduleSentence("", now), /Start with when it runs/);
	assert.throws(() => parseScheduleSentence("every 30m", now), /Add what to run/);
	assert.throws(() => parseScheduleSentence("0m x", now), /positive/);
	assert.throws(() => parseScheduleSentence("at 25:00 x", now), /Invalid time/);
	assert.throws(() => parseScheduleSentence("in 5s x", now), /too short/);
});

test("formatRunTime names the weekday within the coming week", () => {
	const now = new Date(2026, 11, 16, 18, 0, 0, 0).getTime(); // Wed
	assert.equal(formatRunTime(new Date(2026, 11, 16, 18, 30).getTime(), now), "18:30");
	assert.equal(formatRunTime(new Date(2026, 11, 17, 9, 30).getTime(), now), "Thu 09:30");
	assert.equal(formatRunTime(new Date(2026, 11, 22, 9, 0).getTime(), now), "Tue 09:00");
	assert.equal(formatRunTime(new Date(2026, 11, 23, 9, 0).getTime(), now), "12-23 09:00");
});
