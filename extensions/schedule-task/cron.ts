/**
 * Pure 5-field local-timezone vixie-cron parser, interval parser, and time formatters.
 * Kept free of Pi imports so `node --test` can exercise every edge case deterministically.
 */

export interface ParsedCron {
	readonly expr: string;
	readonly minutes: ReadonlySet<number>;
	readonly hours: ReadonlySet<number>;
	readonly doms: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	readonly dows: ReadonlySet<number>;
	// vixie-cron DOM_STAR / DOW_STAR: the field starts with "*" (e.g. "*" or "*/2").
	readonly domWildcard: boolean;
	readonly dowWildcard: boolean;
	/** vixie-cron MIN_STAR / HR_STAR: the field starts with "*"; either one makes this a wildcard job for DST. */
	readonly minuteWildcard: boolean;
	readonly hourWildcard: boolean;
}

const FOUR_YEARS_MS = 4 * 366 * 24 * 60 * 60 * 1000;
const MAX_SEARCH_ITERATIONS = 500_000;
const CLEAN_MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60] as const;
const CLEAN_HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12, 24] as const;
const MAX_DELAY_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_DELAY_MS = 10 * 1000;

function parsePositiveInt(raw: string, fieldName: string): number {
	if (!/^\d+$/.test(raw)) {
		throw new Error(`Invalid ${fieldName} token "${raw}" (only digits, *, -, /, , are supported)`);
	}
	return Number.parseInt(raw, 10);
}

function parseField(
	raw: string,
	min: number,
	max: number,
	fieldName: string,
	normalizeDow = false,
): Set<number> {
	if (!raw) throw new Error(`Empty ${fieldName} field`);
	const out = new Set<number>();

	for (const part of raw.split(",")) {
		if (!part) throw new Error(`Empty list item in ${fieldName} field "${raw}"`);
		const slashParts = part.split("/");
		if (slashParts.length > 2) {
			throw new Error(`Invalid step syntax "${part}" in ${fieldName} field`);
		}
		const [rangePart, stepPart] = slashParts;
		const step = stepPart !== undefined ? parsePositiveInt(stepPart, fieldName) : 1;
		if (step <= 0) {
			throw new Error(`Step must be >= 1 in ${fieldName} field ("${part}")`);
		}

		let start: number;
		let end: number;

		if (rangePart === "*") {
			start = min;
			end = max;
		} else if (rangePart.includes("-")) {
			const bounds = rangePart.split("-");
			if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
				throw new Error(`Invalid range "${rangePart}" in ${fieldName} field`);
			}
			start = parsePositiveInt(bounds[0], fieldName);
			end = parsePositiveInt(bounds[1], fieldName);
			if (start < min || end > max || start > end) {
				throw new Error(
					`Range "${rangePart}" out of bounds [${min}-${max}] in ${fieldName} field`,
				);
			}
		} else {
			const single = parsePositiveInt(rangePart, fieldName);
			if (single < min || single > max) {
				throw new Error(`Value ${single} out of bounds [${min}-${max}] in ${fieldName} field`);
			}
			if (stepPart !== undefined) {
				start = single;
				end = max;
			} else {
				start = single;
				end = single;
			}
		}

		for (let v = start; v <= end; v += step) {
			out.add(normalizeDow && v === 7 ? 0 : v);
		}
	}

	if (out.size === 0) {
		throw new Error(`${fieldName} field "${raw}" matched no values`);
	}
	return out;
}

/**
 * Parse a standard 5-field vixie-cron expression:
 * `minute hour day-of-month month day-of-week` (local timezone).
 */
export function parseCron(expression: string): ParsedCron {
	const normalized = expression.trim().replace(/\s+/g, " ");
	const fields = normalized.split(" ");
	if (fields.length !== 5) {
		throw new Error(
			`Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
		);
	}
	const [minF, hourF, domF, monthF, dowF] = fields;
	return {
		expr: normalized,
		minutes: parseField(minF, 0, 59, "minute"),
		hours: parseField(hourF, 0, 23, "hour"),
		doms: parseField(domF, 1, 31, "day-of-month"),
		months: parseField(monthF, 1, 12, "month"),
		dows: parseField(dowF, 0, 7, "day-of-week", true),
		domWildcard: domF.startsWith("*"),
		dowWildcard: dowF.startsWith("*"),
		minuteWildcard: minF.startsWith("*"),
		hourWildcard: hourF.startsWith("*"),
	};
}

/** Whether a parsed cron expression matches the given local Date's day (vixie-cron DOM/DOW rule). */
function matchesDay(parsed: ParsedCron, d: Date): boolean {
	const domMatch = parsed.doms.has(d.getDate());
	const dowMatch = parsed.dows.has(d.getDay());
	// Standard vixie-cron: when BOTH DOM and DOW are restricted (neither starts with '*'),
	// a day matches if EITHER field matches; otherwise BOTH must match.
	if (!parsed.domWildcard && !parsed.dowWildcard) {
		return domMatch || dowMatch;
	}
	return domMatch && dowMatch;
}

/** Whether wall-clock minute-of-day `wall` (hour * 60 + minute) matches the minute and hour fields. */
function matchesWallMinute(parsed: ParsedCron, wall: number): boolean {
	return parsed.hours.has(Math.floor(wall / 60)) && parsed.minutes.has(wall % 60);
}

/**
 * Scan the real minutes of one matching local day, from its first instant up to the next day's first instant,
 * and return the first run strictly after `afterMs`. Follows vixie-cron's DST rules:
 * - wildcard jobs (minute or hour field starts with '*') follow real elapsed time: they run in both passes of a
 *   repeated hour and simply resume after a skipped hour;
 * - fixed-time jobs run once in a repeated hour (first occurrence), and when their wall time falls in a
 *   spring-forward gap they run once at the first minute after the gap.
 */
function scanDay(parsed: ParsedCron, date: number, dayStart: number, dayEnd: number, afterMs: number): number | undefined {
	const fixedTime = !parsed.minuteWildcard && !parsed.hourWildcard;
	const seen = new Set<number>();
	// The minute before the day's first instant; a day whose midnight is skipped starts after a gap.
	let prevWall = -1;
	for (let t = dayStart; t < dayEnd; t += 60_000) {
		const local = new Date(t);
		// Repeated tail of the previous day when a fall-back crosses midnight.
		if (local.getDate() !== date) continue;
		const wall = local.getHours() * 60 + local.getMinutes();
		let due = matchesWallMinute(parsed, wall);
		if (fixedTime) {
			if (seen.has(wall)) {
				due = false;
			} else if (!due) {
				for (let skipped = prevWall + 1; skipped < wall; skipped++) {
					if (matchesWallMinute(parsed, skipped)) {
						due = true;
						break;
					}
				}
			}
			seen.add(wall);
		}
		prevWall = wall;
		if (due && t > afterMs) return t;
	}
	return undefined;
}

/**
 * Find the next local wall-clock timestamp strictly after `afterMs` matching `parsed`, DST-correct
 * (see `scanDay`). Non-matching months and days are skipped by calendar date; a matching day is scanned
 * minute by minute in real time. Bounded to 4 years so impossible dates (e.g. `0 0 31 2 *`) return
 * `undefined` instead of hanging.
 */
export function nextCronMatch(parsed: ParsedCron, afterMs: number): number | undefined {
	const limitMs = afterMs + FOUR_YEARS_MS;
	const start = new Date(afterMs);
	let year = start.getFullYear();
	let month = start.getMonth();
	let date = start.getDate();

	for (let step = 0; step < MAX_SEARCH_ITERATIONS; step++) {
		// Local midnight, or the day's first instant when midnight falls in a DST gap.
		const day = new Date(year, month, date);
		year = day.getFullYear();
		month = day.getMonth();
		date = day.getDate();
		const dayStart = day.getTime();
		if (dayStart > limitMs) return undefined;

		if (!parsed.months.has(month + 1)) {
			month += 1;
			date = 1;
			continue;
		}
		if (matchesDay(parsed, day)) {
			const dayEnd = new Date(year, month, date + 1).getTime();
			const found = scanDay(parsed, date, dayStart, dayEnd, afterMs);
			if (found !== undefined) return found;
		}
		date += 1;
	}
	return undefined;
}

// Detect canonical 5-minute recurring schedule ("*/5 * * * *") eligible for 4m45s prompt-cache alignment.
export function isEveryFiveMinutes(expr: string): boolean {
	return expr.trim().replace(/\s+/g, " ") === "*/5 * * * *";
}

/** Parse a relative delay like "30s", "5m", "2h", "1d" into milliseconds (10s .. 30d). */
export function parseDelayMs(raw: string): number {
	const trimmed = raw.trim();
	const m = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/i.exec(trimmed);
	if (!m) {
		throw new Error(`Invalid delay "${raw}". Use forms like "30s", "5m", "2h", or "1d".`);
	}
	const amount = Number.parseInt(m[1], 10);
	if (!Number.isFinite(amount) || amount <= 0) {
		throw new Error(`Delay must be positive: "${raw}"`);
	}
	const unit = m[2].toLowerCase()[0];
	const mult = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
	const ms = amount * mult;
	if (ms < MIN_DELAY_MS) {
		throw new Error(`Delay "${raw}" is too short (minimum is 10s).`);
	}
	if (ms > MAX_DELAY_MS) {
		throw new Error(`Delay "${raw}" exceeds maximum of 30d.`);
	}
	return ms;
}

export interface ParsedLoopCommand {
	readonly cron: string;
	readonly prompt: string;
	readonly intervalInput: string;
	readonly pickedLabel: string;
	readonly rounded: boolean;
}

function nearestOf<T extends number>(target: number, choices: readonly T[]): T {
	return choices.reduce((best, cur) => (Math.abs(cur - target) < Math.abs(best - target) ? cur : best));
}

const DAY_MINUTES = 24 * 60;
const WEEK_MINUTES = 7 * DAY_MINUTES;

/**
 * Daily (`M H * * *`) or weekly (`M H * * <today's DOW>`) cron at the current local time, whichever is nearer:
 * the only multi-day cadences a 5-field cron expresses exactly (a day-of-month step restarts every month).
 */
function dayOrWeekCron(totalMinutes: number, nowMs: number): { cron: string; pickedLabel: string; rounded: boolean } {
	const d = new Date(nowMs);
	const weekly = nearestOf(totalMinutes, [DAY_MINUTES, WEEK_MINUTES]) === WEEK_MINUTES;
	return {
		cron: weekly ? `${d.getMinutes()} ${d.getHours()} * * ${d.getDay()}` : `${d.getMinutes()} ${d.getHours()} * * *`,
		pickedLabel: weekly ? "7d" : "1d",
		rounded: totalMinutes !== (weekly ? WEEK_MINUTES : DAY_MINUTES),
	};
}

/**
 * Convert a `/loop <interval> <prompt>` interval token (`s`, `m`, `h`, `d`) into a 5-field cron expression.
 * Seconds round up to whole minutes; non-clean steps round to the nearest clean cron step; day-or-longer
 * intervals round to the nearest of daily or weekly at the current local time.
 */
export function intervalToCron(
	token: string,
	nowMs = Date.now(),
): { cron: string; pickedLabel: string; rounded: boolean } {
	const m = /^(\d+)(s|m|h|d)$/i.exec(token.trim());
	if (!m) {
		throw new Error(`Invalid interval "${token}". Expected e.g. 5m, 15m, 1h, 1d.`);
	}
	const n = Number.parseInt(m[1], 10);
	const unit = m[2].toLowerCase();
	if (n <= 0) throw new Error(`Interval must be positive: "${token}"`);

	if (unit === "s") {
		const mins = Math.max(1, Math.ceil(n / 60));
		const picked = nearestOf(mins, CLEAN_MINUTE_STEPS);
		const cron = picked === 60 ? "0 * * * *" : `*/${picked} * * * *`;
		return {
			cron,
			pickedLabel: picked === 60 ? "1h" : `${picked}m`,
			rounded: true,
		};
	}

	if (unit === "m") {
		if (n >= DAY_MINUTES) return dayOrWeekCron(n, nowMs);
		if (n > 60) {
			const hours = nearestOf(Math.max(1, Math.round(n / 60)), CLEAN_HOUR_STEPS);
			if (hours === 24) return dayOrWeekCron(n, nowMs);
			return {
				cron: hours === 1 ? "0 * * * *" : `0 */${hours} * * *`,
				pickedLabel: `${hours}h`,
				rounded: n !== hours * 60,
			};
		}
		const picked = nearestOf(n, CLEAN_MINUTE_STEPS);
		const cron = picked === 60 ? "0 * * * *" : `*/${picked} * * * *`;
		return {
			cron,
			pickedLabel: picked === 60 ? "1h" : `${picked}m`,
			rounded: picked !== n,
		};
	}

	if (unit === "h") {
		if (n >= 24) return dayOrWeekCron(n * 60, nowMs);
		const picked = nearestOf(n, CLEAN_HOUR_STEPS);
		if (picked === 24) return dayOrWeekCron(n * 60, nowMs);
		return {
			cron: picked === 1 ? "0 * * * *" : `0 */${picked} * * *`,
			pickedLabel: `${picked}h`,
			rounded: picked !== n,
		};
	}

	// unit === "d"
	return dayOrWeekCron(n * DAY_MINUTES, nowMs);
}

/** Parse `/loop <interval> <prompt>`. Throws on missing interval or prompt. */
export function parseLoopCommand(args: string, nowMs = Date.now()): ParsedLoopCommand {
	const trimmed = args.trim();
	const match = /^(\S+)\s+([\s\S]+)$/.exec(trimmed);
	if (!match) {
		throw new Error("Usage: /loop <interval> <prompt>  (e.g. /loop 5m check CI status)");
	}
	const [, intervalInput, promptRaw] = match;
	const prompt = promptRaw.trim();
	if (!prompt) {
		throw new Error("Usage: /loop <interval> <prompt>  (prompt cannot be empty)");
	}
	const { cron, pickedLabel, rounded } = intervalToCron(intervalInput, nowMs);
	return { cron, prompt, intervalInput, pickedLabel, rounded };
}

export interface ParsedSchedule {
	/** A 5-field cron expression, or undefined for a relative one-shot `delay`. */
	readonly cron?: string;
	readonly delay?: string;
	readonly recurring: boolean;
	readonly prompt: string;
	/** Set when an interval was rounded to a clean cron step: what was written and what was picked. */
	readonly rounded?: { readonly input: string; readonly picked: string };
}

type UnitLetter = "s" | "m" | "h" | "d";

const EN_UNIT = String.raw`seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d`;
const CN_UNIT = String.raw`秒钟?|分钟?|个?小时|个?钟头|天|日`;
/** What may sit between the schedule and the prompt. */
const SEP = String.raw`[\s,，:：;；]*`;
const EN_TIME = String.raw`(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?=$|[\s,，:：;；])`;
const CN_PERIOD = "早上|早晨|上午|中午|下午|傍晚|晚上|今晚|夜里|凌晨";
const CN_TIME = String.raw`(${CN_PERIOD})?\s*(\d{1,2})\s*(?:[:：](\d{2})|点\s*(?:(半)|(\d{1,2})\s*分?)?|时)`;
const EN_DAYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const CN_DAYS: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

const SENTENCE_HINT =
	'Start with when it runs, e.g. "every 30m check CI", "daily at 9:00 summarize issues", "in 20m remind me …", "每天 9 点 …".';

function unitLetter(unit: string): UnitLetter {
	const u = unit.toLowerCase();
	if (/^(s|secs?|seconds?|秒钟?)$/.test(u)) return "s";
	if (/^(m|mins?|minutes?|分钟?)$/.test(u)) return "m";
	if (/^(h|hrs?|hours?|个?小时|个?钟头)$/.test(u)) return "h";
	return "d";
}

/** A 24-hour clock time from an hour, minutes and an am/pm or Chinese period word. */
function clockTime(hourText: string, minuteText: string | undefined, period: string | undefined): { h: number; m: number } {
	let h = Number.parseInt(hourText, 10);
	const m = minuteText ? Number.parseInt(minuteText, 10) : 0;
	const p = period?.toLowerCase().replace(/\./g, "");
	if (p === "am" && h === 12) h = 0;
	else if (p === "pm" || p === "下午" || p === "傍晚" || p === "晚上" || p === "今晚" || p === "夜里") {
		if (h < 12) h += 12;
	} else if (p === "中午" && h < 11) h += 12;
	if (h > 23 || m > 59 || (p === "am" && h > 12)) throw new Error(`Invalid time "${hourText}${minuteText ? `:${minuteText}` : ""}".`);
	return { h, m };
}

function enClock(match: RegExpExecArray, at: number): { h: number; m: number } {
	return clockTime(match[at], match[at + 1], match[at + 2]);
}

function cnClock(match: RegExpExecArray, at: number): { h: number; m: number } {
	const [period, hour, colonMinutes, half, minutes] = match.slice(at, at + 5);
	return clockTime(hour, colonMinutes ?? (half ? "30" : minutes), period);
}

function withPrompt(schedule: Omit<ParsedSchedule, "prompt">, rest: string | undefined): ParsedSchedule {
	const prompt = (rest ?? "").trim();
	if (!prompt) throw new Error("Add what to run after the schedule, e.g. \"every 30m check CI\".");
	return { ...schedule, prompt };
}

function every(amount: string, unit: string, rest: string | undefined, nowMs: number): ParsedSchedule {
	const input = `${amount}${unitLetter(unit)}`;
	const { cron, pickedLabel, rounded } = intervalToCron(input, nowMs);
	return withPrompt({ cron, recurring: true, ...(rounded ? { rounded: { input, picked: pickedLabel } } : {}) }, rest);
}

function weekly(time: { h: number; m: number }, dow: string, rest: string | undefined): ParsedSchedule {
	return withPrompt({ cron: `${time.m} ${time.h} * * ${dow}`, recurring: true }, rest);
}

/** A one-shot at a clock time: today, or tomorrow once that time has passed (or when `tomorrow`). */
function onceAt(time: { h: number; m: number }, tomorrow: boolean, rest: string | undefined, nowMs: number): ParsedSchedule {
	const target = new Date(nowMs);
	target.setHours(time.h, time.m, 0, 0);
	if (tomorrow || target.getTime() <= nowMs) target.setDate(target.getDate() + 1);
	return withPrompt({ cron: `${time.m} ${time.h} ${target.getDate()} ${target.getMonth() + 1} *`, recurring: false }, rest);
}

function oneShotDelay(amount: string, unit: string, rest: string | undefined): ParsedSchedule {
	const delay = `${amount}${unitLetter(unit)}`;
	parseDelayMs(delay);
	return withPrompt({ delay, recurring: false }, rest);
}

/**
 * Parse a schedule written as a sentence: the schedule first, then the prompt. Accepts the `/loop` form
 * ("30m check CI") and common English and Chinese phrasings:
 * - "every 30 minutes …", "hourly …", "every day …", "每 30 分钟 …", "每小时 …"
 * - "daily at 9:00 …", "every weekday at 9am …", "every monday at 18:30 …", "weekends at 10 …",
 *   "每天早上 9 点 …", "工作日 9:30 …", "每周一 10 点 …"
 * - one-shot: "in 20m …", "at 18:30 …", "tomorrow at 9 …", "20 分钟后 …", "下午 3 点 …", "明天 9 点 …"
 * Intervals round like `/loop` (`intervalToCron`). Throws with a hint when no schedule or no prompt is found.
 */
export function parseScheduleSentence(text: string, nowMs = Date.now()): ParsedSchedule {
	const t = text.trim().replace(/\s+/g, " ");
	if (!t) throw new Error(SENTENCE_HINT);
	const rx = (source: string) => new RegExp(`^${source}${SEP}(.*)$`, "i");
	let m: RegExpExecArray | null;

	// Clock-time recurring schedules come first so "every day at 9" is not read as "every day".
	if ((m = rx(String.raw`(?:every ?day|daily|each day)\s+at\s+${EN_TIME}`).exec(t))) return weekly(enClock(m, 1), "*", m[4]);
	if ((m = rx(String.raw`(?:every weekday|weekdays|on weekdays)\s+at\s+${EN_TIME}`).exec(t))) return weekly(enClock(m, 1), "1-5", m[4]);
	if ((m = rx(String.raw`(?:every weekend|weekends|on weekends)\s+at\s+${EN_TIME}`).exec(t))) return weekly(enClock(m, 1), "0,6", m[4]);
	if ((m = rx(String.raw`(?:every |on )?(sun|mon|tue|wed|thu|fri|sat)[a-z]*?(?:day)?(s)?\s+at\s+${EN_TIME}`).exec(t))) {
		if (/^(every|on) /i.test(t) || m[2]) return weekly(enClock(m, 3), String(EN_DAYS[m[1].toLowerCase()]), m[6]);
	}
	if ((m = rx(String.raw`(?:每天|每日|天天)\s*${CN_TIME}`).exec(t))) return weekly(cnClock(m, 1), "*", m[6]);
	if ((m = rx(String.raw`(?:每个?工作日|工作日|周一[到至]周五)的?\s*${CN_TIME}`).exec(t))) return weekly(cnClock(m, 1), "1-5", m[6]);
	if ((m = rx(String.raw`(?:每个?周末|周末)的?\s*${CN_TIME}`).exec(t))) return weekly(cnClock(m, 1), "0,6", m[6]);
	if ((m = rx(String.raw`每个?(?:周|星期|礼拜)([一二三四五六日天])\s*${CN_TIME}`).exec(t))) return weekly(cnClock(m, 2), String(CN_DAYS[m[1]]), m[7]);

	// Intervals.
	if ((m = rx(String.raw`every\s+(\d+)\s*(${EN_UNIT})\b`).exec(t))) return every(m[1], m[2], m[3], nowMs);
	if ((m = rx(String.raw`(\d+)(${EN_UNIT})\b`).exec(t))) return every(m[1], m[2], m[3], nowMs);
	if ((m = rx(String.raw`(?:every|each)\s+(minute|hour|day)\b`).exec(t))) return every("1", m[1], m[2], nowMs);
	if ((m = rx(String.raw`(hourly|daily)\b`).exec(t))) return every("1", m[1] === "hourly" ? "h" : "d", m[2], nowMs);
	if ((m = rx(String.raw`每隔?\s*(\d+)\s*(${CN_UNIT})`).exec(t))) return every(m[1], m[2], m[3], nowMs);
	if ((m = rx(String.raw`每(分钟|小时|天)`).exec(t))) return every("1", m[1], m[2], nowMs);

	// One-shots.
	if ((m = rx(String.raw`in\s+(\d+)\s*(${EN_UNIT})\b`).exec(t))) return oneShotDelay(m[1], m[2], m[3]);
	if ((m = rx(String.raw`(\d+)\s*(${CN_UNIT})\s*(?:之后|以后|后)`).exec(t))) return oneShotDelay(m[1], m[2], m[3]);
	if ((m = rx(String.raw`tomorrow\s+at\s+${EN_TIME}`).exec(t))) return onceAt(enClock(m, 1), true, m[4], nowMs);
	if ((m = rx(String.raw`(?:today\s+)?at\s+${EN_TIME}`).exec(t))) return onceAt(enClock(m, 1), false, m[4], nowMs);
	if ((m = rx(String.raw`明天\s*${CN_TIME}`).exec(t))) return onceAt(cnClock(m, 1), true, m[6], nowMs);
	if ((m = rx(String.raw`(?:今天\s*)?${CN_TIME}`).exec(t))) return onceAt(cnClock(m, 1), false, m[6], nowMs);

	throw new Error(SENTENCE_HINT);
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** Local wall-clock time string: YYYY-MM-DD HH:mm:ss (TZ). */
export function formatLocalDateTime(ms: number): string {
	const d = new Date(ms);
	const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${tz ? ` (${tz})` : ""}`;
}

/** Compact local time for UI rows: HH:mm or MM-DD HH:mm when on another day. */
export function formatShortLocalTime(targetMs: number, nowMs: number): string {
	const t = new Date(targetMs);
	const n = new Date(nowMs);
	const hm = `${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
	if (t.getFullYear() === n.getFullYear() && t.getMonth() === n.getMonth() && t.getDate() === n.getDate()) {
		return hm;
	}
	return `${pad2(t.getMonth() + 1)}-${pad2(t.getDate())} ${hm}`;
}

/** A run time for previews: "18:30" today, "Thu 09:30" within the coming week, else "12-24 09:30". */
export function formatRunTime(targetMs: number, nowMs: number): string {
	const t = new Date(targetMs);
	const today = new Date(nowMs);
	today.setHours(0, 0, 0, 0);
	const startOfTarget = new Date(targetMs);
	startOfTarget.setHours(0, 0, 0, 0);
	const days = Math.round((startOfTarget.getTime() - today.getTime()) / 86_400_000);
	const hm = `${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
	if (days === 0) return hm;
	if (days > 0 && days < 7) return `${WEEKDAY_NAMES_SHORT[t.getDay()]} ${hm}`;
	return formatShortLocalTime(targetMs, nowMs);
}

const WEEKDAY_NAMES_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** Human-readable countdown like "45s", "4m12s", "2h15m", "3d4h". */
export function formatCountdown(deltaMs: number): string {
	if (deltaMs <= 0) return "due";
	const totalSec = Math.ceil(deltaMs / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	const totalMin = Math.floor(totalSec / 60);
	const remSec = totalSec % 60;
	if (totalMin < 60) return remSec > 0 ? `${totalMin}m${pad2(remSec)}s` : `${totalMin}m`;
	const totalHours = Math.floor(totalMin / 60);
	const remMin = totalMin % 60;
	if (totalHours < 24) return remMin > 0 ? `${totalHours}h${pad2(remMin)}m` : `${totalHours}h`;
	const days = Math.floor(totalHours / 24);
	const remHours = totalHours % 24;
	return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/**
 * A short human label for a task's cadence, for the TUI: "every 30m", "hourly", "every 2h", "daily 17:49",
 * "Mon 09:00", "weekdays 09:00", "once". Falls back to the cron expression itself.
 */
export function describeSchedule(task: { readonly cron?: string; readonly recurring?: boolean }): string {
	if (!task.cron || task.recurring === false) return "once";
	const fields = task.cron.trim().split(/\s+/);
	if (fields.length !== 5) return task.cron;
	const [min, hour, dom, month, dow] = fields;
	const isNum = (s: string) => /^\d+$/.test(s);
	const step = (s: string) => /^\*\/(\d+)$/.exec(s)?.[1];
	if (dom !== "*" || month !== "*") return task.cron;
	if (dow === "*") {
		if (min === "*" && hour === "*") return "every minute";
		const minStep = step(min);
		if (minStep && hour === "*") return minStep === "1" ? "every minute" : `every ${minStep}m`;
		if (isNum(min) && hour === "*") return min === "0" ? "hourly" : `hourly at :${pad2(Number(min))}`;
		const hourStep = step(hour);
		if (isNum(min) && hourStep) return hourStep === "1" ? "hourly" : `every ${hourStep}h`;
		if (isNum(min) && isNum(hour)) return `daily ${pad2(Number(hour))}:${pad2(Number(min))}`;
		return task.cron;
	}
	if (!isNum(min) || !isNum(hour)) return task.cron;
	const at = `${pad2(Number(hour))}:${pad2(Number(min))}`;
	if (dow === "1-5") return `weekdays ${at}`;
	if (dow === "0,6" || dow === "6,0") return `weekends ${at}`;
	if (isNum(dow)) return `${WEEKDAY_NAMES[Number(dow) % 7]} ${at}`;
	return task.cron;
}

/** Collapse whitespace to one clean preview line. */
export function firstLinePreview(text: string, maxLen = 120): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > maxLen ? `${clean.slice(0, Math.max(1, maxLen - 1))}…` : clean;
}
