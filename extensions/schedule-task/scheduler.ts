/**
 * Pure session-scoped scheduled task manager:
 * - Up to 50 tasks per session, 8-char hex IDs, 30-day recurring TTL
 * - 5-field local vixie-cron + relative `delay` one-shot reminders
 * - Every-5-minute cron runs 4m45s after the settled turn's last provider request to preserve 5-minute prompt caches
 * - Coalesces missed ticks while busy (no catch-up) and coordinates with Pi's CacheWarmer
 * - Branch-aware reconstruction via `getBranch()` scoped to `originSessionId`
 *
 * Kept free of Pi imports so `node --test` can run deterministic fake-clock tests.
 */

import { randomBytes } from "node:crypto";
import {
	formatCountdown,
	formatLocalDateTime,
	isEveryFiveMinutes,
	nextCronMatch,
	parseCron,
	type ParsedCron,
	parseDelayMs,
} from "./cron.ts";

export const MAX_TASKS = 50;
export const RECURRING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 4m45s — fires 15s before a 5-minute prompt cache expires. */
export const FIVE_MIN_CACHE_MS = 285_000;
/** Suppress Pi's 4m30s CacheWarmer when a scheduled task is due within this window. */
export const CACHE_WARM_SUPPRESS_WINDOW_MS = 35_000;
export const SCHEDULE_ENTRY_TYPE = "schedule-task-event";
export const SCHEDULE_MESSAGE_TYPE = "schedule-task";
/** Results kept per task. */
export const MAX_RUN_HISTORY = 8;
/** Longest one-line summary kept per result. */
export const MAX_SUMMARY_CHARS = 80;

/**
 * How a task's run ended: `ok` (the reply began with OK, or had no marker), `attention` (the reply began with
 * ATTENTION), `error` (the model request failed), `aborted` (stopped with Escape).
 */
export type RunStatus = "ok" | "attention" | "error" | "aborted";

export interface RunResult {
	readonly at: number;
	readonly status: RunStatus;
	readonly summary: string;
}

/** The parts of the run's last assistant message that decide its result. */
export interface RunReply {
	readonly text?: string;
	readonly stopReason?: string;
	readonly errorMessage?: string;
}

export interface ScheduledTask {
	readonly id: string;
	readonly originSessionId: string;
	readonly cron?: string;
	readonly delaySpec?: string;
	readonly prompt: string;
	readonly recurring: boolean;
	readonly cacheAligned5m: boolean;
	readonly createdAt: number;
	readonly expiresAt: number;
	nextRunAt: number;
	lastRunAt?: number;
	runCount: number;
}

export type DeleteReason = "tool" | "user" | "fired" | "expired";

export type ScheduleEntryEvent =
	| {
			readonly op: "create";
			readonly originSessionId: string;
			readonly task: ScheduledTask;
	  }
	| {
			readonly op: "delete";
			readonly originSessionId: string;
			readonly id: string;
			readonly reason: DeleteReason;
	  }
	| {
			readonly op: "result";
			readonly originSessionId: string;
			readonly id: string;
			readonly result: RunResult;
	  };

export interface CreateTaskInput {
	readonly cron?: string;
	readonly delay?: string;
	readonly prompt: string;
	readonly recurring?: boolean;
}

export interface DueDelivery {
	readonly task: ScheduledTask;
	readonly trigger: "scheduled" | "manual";
	readonly finalFire: boolean;
	readonly firedAt: number;
}

export interface DrainResult {
	readonly deliveries: DueDelivery[];
	readonly tombstones: ScheduleEntryEvent[];
}

export interface SessionBranchEntryLike {
	readonly type: string;
	readonly customType?: string;
	readonly data?: unknown;
}

interface InternalTask {
	task: ScheduledTask;
	parsed?: ParsedCron;
	/** Set when a recurring task has passed expiresAt and will fire one final time. */
	expiringFinal?: boolean;
}

function defaultIdGen(): string {
	return randomBytes(4).toString("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parseEntryEvent(raw: unknown): ScheduleEntryEvent | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.originSessionId !== "string" || !raw.originSessionId) return undefined;
	if (raw.op === "delete" && typeof raw.id === "string") {
		const reason = raw.reason;
		if (reason === "tool" || reason === "user" || reason === "fired" || reason === "expired") {
			return { op: "delete", originSessionId: raw.originSessionId, id: raw.id, reason };
		}
		return undefined;
	}
	if (raw.op === "result" && typeof raw.id === "string" && isRecord(raw.result)) {
		const r = raw.result;
		const status = r.status;
		if (typeof r.at !== "number" || typeof r.summary !== "string") return undefined;
		if (status !== "ok" && status !== "attention" && status !== "error" && status !== "aborted") return undefined;
		return { op: "result", originSessionId: raw.originSessionId, id: raw.id, result: { at: r.at, status, summary: r.summary } };
	}
	if (raw.op === "create" && isRecord(raw.task)) {
		const t = raw.task;
		if (
			typeof t.id !== "string" ||
			typeof t.originSessionId !== "string" ||
			typeof t.prompt !== "string" ||
			typeof t.recurring !== "boolean" ||
			typeof t.createdAt !== "number" ||
			typeof t.expiresAt !== "number" ||
			typeof t.nextRunAt !== "number"
		) {
			return undefined;
		}
		return {
			op: "create",
			originSessionId: raw.originSessionId,
			task: {
				id: t.id,
				originSessionId: t.originSessionId,
				cron: typeof t.cron === "string" ? t.cron : undefined,
				delaySpec: typeof t.delaySpec === "string" ? t.delaySpec : undefined,
				prompt: t.prompt,
				recurring: t.recurring,
				cacheAligned5m: Boolean(t.cacheAligned5m),
				createdAt: t.createdAt,
				expiresAt: t.expiresAt,
				nextRunAt: t.nextRunAt,
				lastRunAt: typeof t.lastRunAt === "number" ? t.lastRunAt : undefined,
				runCount: typeof t.runCount === "number" ? t.runCount : 0,
			},
		};
	}
	return undefined;
}

/**
 * Reconstruct live tasks from a session branch (`ctx.sessionManager.getBranch()`).
 *
 * Rules aligned with Claude Code `--resume` + Pi branching:
 * - Only events whose `originSessionId === currentSessionId` apply (blocks `/fork` cloning live loops).
 * - Expired recurring tasks (`expiresAt <= now`) and past one-shot tasks (`nextRunAt <= now`) are dropped.
 * - Surviving recurring tasks advance to the first due time strictly after `now` (no catch-up).
 */
export function reconstructTasksFromBranch(
	branchEntries: readonly SessionBranchEntryLike[],
	currentSessionId: string,
	now: number,
): ScheduledTask[] {
	const live = new Map<string, ScheduledTask>();
	for (const entry of branchEntries) {
		if (entry.type !== "custom" || entry.customType !== SCHEDULE_ENTRY_TYPE) continue;
		const event = parseEntryEvent(entry.data);
		if (!event || event.originSessionId !== currentSessionId) continue;
		if (event.op === "create") {
			live.set(event.task.id, { ...event.task });
		} else if (event.op === "delete") {
			live.delete(event.id);
		} else if (event.op === "result") {
			// Runs are journaled only as results: count them so a restored task keeps its run count.
			const task = live.get(event.id);
			if (task) {
				task.runCount += 1;
				task.lastRunAt = event.result.at;
			}
		}
	}

	const restored: ScheduledTask[] = [];
	for (const task of live.values()) {
		if (!task.recurring) {
			if (task.nextRunAt <= now) continue;
			restored.push(task);
			continue;
		}
		// Recurring task already expired while session was closed: drop silently (no zombie fire).
		if (task.expiresAt <= now) continue;
		if (task.cacheAligned5m) {
			task.nextRunAt = now + FIVE_MIN_CACHE_MS;
			restored.push(task);
			continue;
		}
		if (!task.cron) continue;
		try {
			const parsed = parseCron(task.cron);
			const next = nextCronMatch(parsed, now);
			if (next === undefined) continue;
			task.nextRunAt = next;
			restored.push(task);
		} catch {
			// Skip corrupt entry
		}
	}
	return restored.sort((a, b) => a.nextRunAt - b.nextRunAt);
}

/** Each task's latest results (oldest first, at most `MAX_RUN_HISTORY`) from a session branch. */
export function reconstructHistoryFromBranch(
	branchEntries: readonly SessionBranchEntryLike[],
	currentSessionId: string,
): Map<string, RunResult[]> {
	const histories = new Map<string, RunResult[]>();
	for (const entry of branchEntries) {
		if (entry.type !== "custom" || entry.customType !== SCHEDULE_ENTRY_TYPE) continue;
		const event = parseEntryEvent(entry.data);
		if (!event || event.originSessionId !== currentSessionId) continue;
		if (event.op === "delete") histories.delete(event.id);
		if (event.op !== "result") continue;
		const list = histories.get(event.id) ?? [];
		list.push(event.result);
		histories.set(event.id, list.slice(-MAX_RUN_HISTORY));
	}
	return histories;
}

const MARKER = /^[\s*_`#>-]*(ok|attention)\b[\s*_`:：.,，;—–-]*/i;

function cleanLine(line: string): string {
	return line.replace(/\*\*|__|`/g, "").replace(/^[\s#>*-]+/, "").replace(/\s+/g, " ").trim();
}

function summaryOf(text: string): string {
	return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
}

/**
 * Classify a scheduled run from its last assistant message. The firing message asks the model to begin its reply
 * with `OK` or `ATTENTION: <reason>`; a reply without either counts as ok. The summary is the rest of that first
 * line (or the next non-empty line), one line of at most `MAX_SUMMARY_CHARS`.
 */
export function classifyRunReply(reply: RunReply | undefined, aborted: boolean): { status: RunStatus; summary: string } {
	if (aborted || reply?.stopReason === "aborted") return { status: "aborted", summary: "Stopped before it finished" };
	if (reply?.stopReason === "error") {
		const message = (reply.errorMessage ?? "").split("\n").map(cleanLine).find(Boolean);
		return { status: "error", summary: summaryOf(message || "The model request failed") };
	}
	const lines = (reply?.text ?? "").split("\n").filter((line) => cleanLine(line));
	if (lines.length === 0) return { status: "ok", summary: "" };
	const marker = MARKER.exec(lines[0]);
	const status: RunStatus = marker?.[1].toLowerCase() === "attention" ? "attention" : "ok";
	const first = cleanLine(marker ? lines[0].slice(marker[0].length) : lines[0]);
	const summary = first || (lines[1] ? cleanLine(lines[1]) : "");
	return { status, summary: summaryOf(summary) };
}

/**
 * When a new task's next runs would be: `count` times for a recurring cron, one for a one-shot. An every-5-minute
 * task first runs 4m45s from now (later runs follow each run's last request, so only the first is shown).
 */
export function plannedRuns(input: CreateTaskInput, now: number, count = 3): number[] {
	if (input.delay?.trim()) return [now + parseDelayMs(input.delay)];
	if (!input.cron?.trim()) return [];
	const parsed = parseCron(input.cron);
	const recurring = input.recurring ?? true;
	const first = firstRunAt(parsed, recurring, now);
	if (first === undefined) return [];
	const runs = [first];
	if (!recurring || (recurring && isEveryFiveMinutes(parsed.expr))) return runs;
	while (runs.length < count) {
		const next = nextCronMatch(parsed, runs[runs.length - 1]);
		if (next === undefined) break;
		runs.push(next);
	}
	return runs;
}

function firstRunAt(parsed: ParsedCron, recurring: boolean, now: number): number | undefined {
	return recurring && isEveryFiveMinutes(parsed.expr) ? now + FIVE_MIN_CACHE_MS : nextCronMatch(parsed, now);
}

export class ScheduleManager {
	private readonly nowFn: () => number;
	private readonly idGen: () => string;
	private sessionId = "";
	private readonly tasks = new Map<string, InternalTask>();
	/** Deduplicated queue of due task IDs awaiting an idle delivery window. */
	private readonly pendingDue = new Map<string, "scheduled" | "manual">();
	/** IDs of `cacheAligned5m` tasks delivered in the active turn, to re-anchor when it settles. */
	private readonly active5mTurnIds = new Set<string>();
	/** Each task's latest results, oldest first. */
	private readonly histories = new Map<string, RunResult[]>();
	/** Tasks delivered since the last recorded run: the next settled run is theirs. */
	private readonly inFlight = new Set<string>();

	constructor(options: { now?: () => number; idGen?: () => string } = {}) {
		this.nowFn = options.now ?? (() => Date.now());
		this.idGen = options.idGen ?? defaultIdGen;
	}

	get size(): number {
		return this.tasks.size;
	}

	get pendingCount(): number {
		return this.pendingDue.size;
	}

	getSessionId(): string {
		return this.sessionId;
	}

	/** Reset all in-memory state and bind to a new session (or clear on shutdown). */
	reset(sessionId = ""): void {
		this.sessionId = sessionId;
		this.tasks.clear();
		this.pendingDue.clear();
		this.active5mTurnIds.clear();
		this.histories.clear();
		this.inFlight.clear();
	}

	/** Load reconstructed tasks from `reconstructTasksFromBranch` and their results from `reconstructHistoryFromBranch`. */
	loadRestored(sessionId: string, restored: readonly ScheduledTask[], histories?: ReadonlyMap<string, readonly RunResult[]>): void {
		this.reset(sessionId);
		for (const task of restored) {
			if (this.tasks.size >= MAX_TASKS) break;
			const parsed = task.cron ? parseCron(task.cron) : undefined;
			this.tasks.set(task.id, { task: { ...task }, parsed });
			const history = histories?.get(task.id);
			if (history?.length) this.histories.set(task.id, history.slice(-MAX_RUN_HISTORY));
		}
	}

	/** A task's latest results, oldest first. */
	history(id: string): RunResult[] {
		return [...(this.histories.get(id) ?? [])];
	}

	lastResult(id: string): RunResult | undefined {
		const list = this.histories.get(id);
		return list?.[list.length - 1];
	}

	/** Tasks delivered whose run has not been recorded yet. */
	get inFlightCount(): number {
		return this.inFlight.size;
	}

	/**
	 * Record how the run that served the delivered tasks ended, for each of them still scheduled (a one-shot is
	 * gone once it fires). Returns the journal events to persist.
	 */
	recordRunResult(result: { status: RunStatus; summary: string }, now = this.nowFn()): ScheduleEntryEvent[] {
		const events: ScheduleEntryEvent[] = [];
		for (const id of this.inFlight) {
			if (!this.tasks.has(id)) continue;
			const entry: RunResult = { at: now, status: result.status, summary: result.summary };
			this.histories.set(id, [...(this.histories.get(id) ?? []), entry].slice(-MAX_RUN_HISTORY));
			events.push({ op: "result", originSessionId: this.sessionId, id, result: entry });
		}
		this.inFlight.clear();
		return events;
	}

	/** Create a new scheduled task and return both the task and the journal event to persist. */
	create(input: CreateTaskInput): { task: ScheduledTask; event: ScheduleEntryEvent } {
		if (!this.sessionId) {
			throw new Error("Scheduler is not bound to an active session.");
		}
		if (this.tasks.size >= MAX_TASKS) {
			throw new Error(`Maximum of ${MAX_TASKS} scheduled tasks per session reached. Delete an existing task first.`);
		}
		const prompt = input.prompt.trim();
		if (!prompt) {
			throw new Error("prompt cannot be empty.");
		}

		const hasCron = typeof input.cron === "string" && input.cron.trim().length > 0;
		const hasDelay = typeof input.delay === "string" && input.delay.trim().length > 0;
		if (!hasCron && !hasDelay) {
			throw new Error('Provide either "cron" (5-field expression) or "delay" (e.g. "3m", "45m", "2h").');
		}
		if (hasCron && hasDelay) {
			throw new Error('Provide either "cron" or "delay", not both.');
		}

		const now = this.nowFn();
		let id = this.idGen();
		while (this.tasks.has(id)) {
			id = this.idGen();
		}

		if (hasDelay) {
			if (input.recurring === true) {
				throw new Error('Relative "delay" only supports one-shot tasks. Use "cron" for recurring schedules.');
			}
			const delayMs = parseDelayMs(input.delay!);
			const targetMs = now + delayMs;
			const task: ScheduledTask = {
				id,
				originSessionId: this.sessionId,
				delaySpec: input.delay!.trim(),
				prompt,
				recurring: false,
				cacheAligned5m: false,
				createdAt: now,
				expiresAt: targetMs + 24 * 60 * 60 * 1000,
				nextRunAt: targetMs,
				runCount: 0,
			};
			this.tasks.set(id, { task });
			return {
				task: { ...task },
				event: { op: "create", originSessionId: this.sessionId, task: { ...task } },
			};
		}

		const parsed = parseCron(input.cron!);
		const recurring = input.recurring ?? true;
		const cacheAligned5m = recurring && isEveryFiveMinutes(parsed.expr);
		const nextRunAt = firstRunAt(parsed, recurring, now);
		if (nextRunAt === undefined) {
			throw new Error(`Cron expression "${parsed.expr}" does not match any date in the next 4 years.`);
		}

		const task: ScheduledTask = {
			id,
			originSessionId: this.sessionId,
			cron: parsed.expr,
			prompt,
			recurring,
			cacheAligned5m,
			createdAt: now,
			expiresAt: recurring ? now + RECURRING_TTL_MS : nextRunAt + 24 * 60 * 60 * 1000,
			nextRunAt,
			runCount: 0,
		};
		this.tasks.set(id, { task, parsed });
		return {
			task: { ...task },
			event: { op: "create", originSessionId: this.sessionId, task: { ...task } },
		};
	}

	/** Cancel a task by ID. Returns the deleted task + journal event, or undefined if not found. */
	delete(id: string, reason: DeleteReason = "tool"): { task: ScheduledTask; event: ScheduleEntryEvent } | undefined {
		const trimmed = id.trim();
		const entry = this.tasks.get(trimmed);
		if (!entry) return undefined;
		this.tasks.delete(trimmed);
		this.pendingDue.delete(trimmed);
		this.active5mTurnIds.delete(trimmed);
		this.histories.delete(trimmed);
		this.inFlight.delete(trimmed);
		return {
			task: { ...entry.task },
			event: { op: "delete", originSessionId: this.sessionId, id: trimmed, reason },
		};
	}

	get(id: string): ScheduledTask | undefined {
		const entry = this.tasks.get(id.trim());
		return entry ? { ...entry.task } : undefined;
	}

	/** Active tasks sorted by nextRunAt ascending. */
	list(): ScheduledTask[] {
		return [...this.tasks.values()]
			.map((e) => ({ ...e.task }))
			.sort((a, b) => a.nextRunAt - b.nextRunAt);
	}

	/** Earliest upcoming non-pending task (or earliest task overall). */
	nextUpcoming(): ScheduledTask | undefined {
		const sorted = this.list();
		return sorted[0];
	}

	/** Whether task ID is currently queued awaiting delivery. */
	isPending(id: string): boolean {
		return this.pendingDue.has(id);
	}

	/**
	 * Advance scheduler clock to `now`:
	 * - Enqueues due tasks into `pendingDue` (deduplicated; missed intervals do not pile up).
	 * - Reschedules recurring tasks forward strictly past `now` (or marks final fire on 30d expiry).
	 * Returns true if at least one task is pending delivery.
	 */
	tick(now = this.nowFn()): boolean {
		for (const [id, entry] of this.tasks) {
			const { task } = entry;
			if (task.nextRunAt > now) continue;

			if (!this.pendingDue.has(id)) {
				this.pendingDue.set(id, "scheduled");
			}

			if (!task.recurring) {
				// Hold at Infinity until drained and deleted
				task.nextRunAt = Number.POSITIVE_INFINITY;
				continue;
			}

			if (now >= task.expiresAt) {
				entry.expiringFinal = true;
				task.nextRunAt = Number.POSITIVE_INFINITY;
				continue;
			}

			if (task.cacheAligned5m) {
				// Provisional reschedule; re-anchored when the turn actually settles
				task.nextRunAt = now + FIVE_MIN_CACHE_MS;
			} else if (entry.parsed) {
				const next = nextCronMatch(entry.parsed, now);
				if (next === undefined) {
					entry.expiringFinal = true;
					task.nextRunAt = Number.POSITIVE_INFINITY;
				} else {
					task.nextRunAt = next;
				}
			}
		}
		return this.pendingDue.size > 0;
	}

	/** Queue an existing task for immediate delivery (e.g. from the /cron panel). */
	triggerNow(id: string): boolean {
		const trimmed = id.trim();
		if (!this.tasks.has(trimmed)) return false;
		this.pendingDue.set(trimmed, "manual");
		return true;
	}

	/**
	 * Drain pending due tasks for delivery in one turn.
	 * One-shot and expired-final recurring tasks are deleted and returned as tombstones.
	 */
	drainPendingForDelivery(now = this.nowFn()): DrainResult {
		const deliveries: DueDelivery[] = [];
		const tombstones: ScheduleEntryEvent[] = [];

		for (const [id, trigger] of this.pendingDue) {
			const entry = this.tasks.get(id);
			if (!entry) continue;
			const { task } = entry;
			task.runCount += 1;
			task.lastRunAt = now;

			const isOneShot = !task.recurring;
			const isExpiredFinal = Boolean(entry.expiringFinal);
			const finalFire = isOneShot || isExpiredFinal;

			this.inFlight.add(id);
			deliveries.push({
				task: { ...task },
				trigger,
				finalFire,
				firedAt: now,
			});

			if (finalFire) {
				this.tasks.delete(id);
				this.active5mTurnIds.delete(id);
				tombstones.push({
					op: "delete",
					originSessionId: this.sessionId,
					id,
					reason: isOneShot ? "fired" : "expired",
				});
			} else if (task.cacheAligned5m) {
				// Mark for re-anchor once this turn settles so 4m45s measures from the last provider request
				this.active5mTurnIds.add(id);
				task.nextRunAt = now + FIVE_MIN_CACHE_MS;
			}
		}

		this.pendingDue.clear();
		return { deliveries, tombstones };
	}

	/**
	 * Re-anchor every-5-minute tasks that ran in the just-settled turn to 4m45s after `lastRequestAt`, the start
	 * of the turn's last provider request (when Pi's CacheWarmer starts its prompt-cache clock), so the next firing
	 * lands 15s before that cache expires. Falls back to `now` (settlement) when no request was seen; a request
	 * older than 4m45s fires on the next tick.
	 */
	onTurnSettled(now = this.nowFn(), lastRequestAt?: number): void {
		const anchor = lastRequestAt !== undefined && lastRequestAt <= now ? lastRequestAt : now;
		for (const id of this.active5mTurnIds) {
			const entry = this.tasks.get(id);
			if (!entry || !entry.task.cacheAligned5m || entry.expiringFinal) continue;
			if (now >= entry.task.expiresAt) {
				entry.expiringFinal = true;
				continue;
			}
			entry.task.nextRunAt = Math.max(now, anchor + FIVE_MIN_CACHE_MS);
		}
		this.active5mTurnIds.clear();
	}

	/**
	 * Return true when Pi's built-in CacheWarmer (at 4m30s) should skip warming because
	 * a scheduled task will refresh the session with a real turn momentarily.
	 */
	shouldSuppressCacheWarming(now = this.nowFn()): boolean {
		if (this.pendingDue.size > 0) return true;
		for (const { task } of this.tasks.values()) {
			if (!Number.isFinite(task.nextRunAt)) continue;
			const remaining = task.nextRunAt - now;
			if (remaining >= 0 && remaining <= CACHE_WARM_SUPPRESS_WINDOW_MS) {
				return true;
			}
		}
		return false;
	}
}

/** Build the custom message text delivered to the LLM when a scheduled task fires. */
export function buildScheduledMessageContent(delivery: DueDelivery): string {
	const { task, trigger, finalFire, firedAt } = delivery;
	const scheduleLabel = task.cron
		? task.cacheAligned5m
			? `${task.cron} (4m45s cache-aligned)`
			: task.cron
		: `one-shot (delay ${task.delaySpec ?? "once"})`;
	const kindNote = !task.recurring
		? "One-shot reminder (automatically removed after this fire)."
		: finalFire
			? "Final run of this recurring task (30-day expiry reached; automatically removed)."
			: `Recurring task (run #${task.runCount}; next check in ${formatCountdown(task.nextRunAt - firedAt)}).`;
	const triggerTag = trigger === "manual" ? "Manual trigger" : "Scheduled fire";

	return [
		`[${triggerTag} · task ${task.id} · ${scheduleLabel} · ${formatLocalDateTime(firedAt)}]`,
		kindNote,
		"",
		task.prompt,
		"",
		"Begin your reply with `OK` and one short line when everything is normal, or with `ATTENTION:` and the reason when something needs the user's attention.",
	].join("\n");
}
