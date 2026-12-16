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
	readonly domWildcard: boolean;
	readonly dowWildcard: boolean;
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
		domWildcard: domF === "*",
		dowWildcard: dowF === "*",
	};
}

/** Whether a parsed cron expression matches the given local Date's day (vixie-cron DOM/DOW rule). */
function matchesDay(parsed: ParsedCron, d: Date): boolean {
	const domMatch = parsed.doms.has(d.getDate());
	const dowMatch = parsed.dows.has(d.getDay());
	// Standard vixie-cron: when BOTH DOM and DOW are restricted (neither is pure '*'),
	// a day matches if EITHER field matches; otherwise BOTH must match.
	if (!parsed.domWildcard && !parsed.dowWildcard) {
		return domMatch || dowMatch;
	}
	return domMatch && dowMatch;
}

/**
 * Find the next local wall-clock timestamp strictly after `afterMs` matching `parsed`.
 * Bounded to 4 years so impossible dates (e.g. `0 0 31 2 *`) return `undefined` instead of hanging.
 */
export function nextCronMatch(parsed: ParsedCron, afterMs: number): number | undefined {
	const d = new Date(afterMs);
	d.setSeconds(0, 0);
	d.setMinutes(d.getMinutes() + 1);
	if (d.getTime() <= afterMs) {
		d.setMinutes(d.getMinutes() + 1);
	}

	const limitMs = afterMs + FOUR_YEARS_MS;
	for (let step = 0; step < MAX_SEARCH_ITERATIONS && d.getTime() <= limitMs; step++) {
		if (!parsed.months.has(d.getMonth() + 1)) {
			d.setMonth(d.getMonth() + 1, 1);
			d.setHours(0, 0, 0, 0);
			continue;
		}
		if (!matchesDay(parsed, d)) {
			d.setDate(d.getDate() + 1);
			d.setHours(0, 0, 0, 0);
			continue;
		}
		if (!parsed.hours.has(d.getHours())) {
			d.setHours(d.getHours() + 1, 0, 0, 0);
			continue;
		}
		if (!parsed.minutes.has(d.getMinutes())) {
			d.setMinutes(d.getMinutes() + 1, 0, 0);
			continue;
		}
		if (d.getTime() <= afterMs) {
			d.setMinutes(d.getMinutes() + 1, 0, 0);
			continue;
		}
		return d.getTime();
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

/**
 * Convert a `/loop <interval> <prompt>` interval token (`s`, `m`, `h`, `d`) into a 5-field cron expression.
 * Seconds round up to whole minutes; non-clean steps round to the nearest clean cron step.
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
		if (n > 60) {
			const hours = nearestOf(Math.max(1, Math.round(n / 60)), CLEAN_HOUR_STEPS);
			if (hours === 24) {
				const d = new Date(nowMs);
				return {
					cron: `${d.getMinutes()} ${d.getHours()} * * *`,
					pickedLabel: "1d",
					rounded: n !== 1440,
				};
			}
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
		if (n >= 24) {
			const days = Math.min(31, Math.max(1, Math.round(n / 24)));
			const d = new Date(nowMs);
			const cron =
				days === 1
					? `${d.getMinutes()} ${d.getHours()} * * *`
					: `${d.getMinutes()} ${d.getHours()} */${days} * *`;
			return { cron, pickedLabel: `${days}d`, rounded: n !== days * 24 };
		}
		const picked = nearestOf(n, CLEAN_HOUR_STEPS);
		if (picked === 24) {
			const d = new Date(nowMs);
			return {
				cron: `${d.getMinutes()} ${d.getHours()} * * *`,
				pickedLabel: "1d",
				rounded: true,
			};
		}
		return {
			cron: picked === 1 ? "0 * * * *" : `0 */${picked} * * *`,
			pickedLabel: `${picked}h`,
			rounded: picked !== n,
		};
	}

	// unit === "d"
	const days = Math.min(31, n);
	const d = new Date(nowMs);
	const cron =
		days === 1
			? `${d.getMinutes()} ${d.getHours()} * * *`
			: `${d.getMinutes()} ${d.getHours()} */${days} * *`;
	return { cron, pickedLabel: `${days}d`, rounded: days !== n };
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

/** Collapse whitespace to one clean preview line. */
export function firstLinePreview(text: string, maxLen = 120): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > maxLen ? `${clean.slice(0, Math.max(1, maxLen - 1))}…` : clean;
}
