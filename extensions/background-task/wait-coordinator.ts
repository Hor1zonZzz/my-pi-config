import {
	DEFAULT_WAIT_TIMEOUT_MS,
	MAX_WAIT_TIMEOUT_MS,
	MIN_WAIT_TIMEOUT_MS,
	type TaskRecord,
	type WaitRunningSummary,
} from "./format.ts";
import { finalMessage, type MonitorRecord } from "./monitor-format.ts";
import type { MonitorManager } from "./monitor-manager.ts";
import type { AbortDeferredSender } from "./process.ts";
import type { BackgroundTaskManager } from "./task-manager.ts";

export type WaitInterruptReason = "user" | "aborted" | "shutdown";

export interface WaitOptions {
	/** Omit to wait for the next report from either manager. */
	taskId?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	interruptImmediately?: "user";
}

export type RunningSummary =
	| (WaitRunningSummary & { kind: "bg" })
	| {
			kind: "mon";
			id: string;
			description: string;
			logPath: string;
			stderrPath: string;
			elapsedMs: number;
			remainingMs: number;
			events: number;
			lines: number;
			newLines?: number;
	  };

type Report =
	| { kind: "completed"; task: TaskRecord; tail: string[]; alreadyFinished: boolean }
	| { kind: "monitor_event"; monitor: MonitorRecord; eventKind: "event" | "silent"; text: string; preview: string[] }
	| { kind: "monitor_ended"; monitor: MonitorRecord; text: string; alreadyFinished: boolean };

export type WaitResult =
	| Report
	| { kind: "queued"; ids: string[] }
	| { kind: "interrupted"; reason: WaitInterruptReason; running: RunningSummary[] }
	| { kind: "timeout"; waitedMs: number; running: RunningSummary[] }
	| { kind: "idle"; recent?: TaskRecord | MonitorRecord }
	| { kind: "missing"; taskId: string };

interface Waiter {
	taskId?: string;
	finish(result: WaitResult): void;
	interrupt(reason: WaitInterruptReason): void;
}

/**
 * One set of waiters per session, not a second task registry. A manager offers a
 * report synchronously before steering it. A waiter removed by one source cannot
 * then suppress a report from the other, even in the same turn of the event loop.
 */
export class WaitCoordinator {
	private readonly tasks: BackgroundTaskManager;
	private readonly monitors?: MonitorManager;
	private readonly sender?: AbortDeferredSender;
	private readonly now: () => number;
	private readonly waiters = new Set<Waiter>();
	private closed = false;

	constructor(tasks: BackgroundTaskManager, monitors?: MonitorManager, sender?: AbortDeferredSender, now = Date.now) {
		this.tasks = tasks;
		this.monitors = monitors;
		this.sender = sender;
		this.now = now;
	}

	runningIds(): string[] {
		if (this.closed) return [];
		return [...this.tasks.runningIds(), ...(this.monitors?.runningIds() ?? [])];
	}

	stop(id: string): "stopping" | "finished" | "missing" {
		const owner = id.startsWith("mon-") ? this.monitors : this.tasks;
		if (this.closed || !owner) return "missing";
		if (owner.stop(id)) return "stopping";
		return owner.snapshot(id) ? "finished" : "missing";
	}

	hasWaiters(): boolean {
		return this.waiters.size > 0;
	}

	hasWaiterFor(id: string): boolean {
		for (const waiter of this.waiters) {
			if (waiter.taskId === undefined || waiter.taskId === id) return true;
		}
		return false;
	}

	/** True means at least one caller received the report instead of a custom message. */
	offer(report: Report): boolean {
		const id = report.kind === "completed" ? report.task.id : report.monitor.id;
		let consumed = false;
		for (const waiter of this.waiters) {
			if (waiter.taskId !== undefined && waiter.taskId !== id) continue;
			waiter.finish(report);
			consumed = true;
		}
		return consumed;
	}

	interruptAll(reason: WaitInterruptReason = "user"): number {
		const count = this.waiters.size;
		if (reason === "shutdown") this.closed = true;
		for (const waiter of this.waiters) waiter.interrupt(reason);
		return count;
	}

	async wait(options: WaitOptions = {}): Promise<WaitResult> {
		const { taskId, signal, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS } = options;
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw new Error("Invalid timeout: must be a positive finite number of seconds.");
		}
		const delay = Math.min(Math.max(Math.floor(timeoutMs), MIN_WAIT_TIMEOUT_MS), MAX_WAIT_TIMEOUT_MS);
		if (this.closed) return { kind: "interrupted", reason: "shutdown", running: [] };
		if (signal?.aborted || options.interruptImmediately) {
			return { kind: "interrupted", reason: signal?.aborted ? "aborted" : "user", running: this.summaries(taskId) };
		}

		// Pi drains custom steers only after this tool call returns. Do not park
		// behind one, or replay the same completion from the manager's history.
		const queued = this.sender?.pendingIds(taskId, ["exit", "event", "silent", "end"]);
		if (queued?.length) return { kind: "queued", ids: queued };

		const running = this.runningIds();
		if (taskId !== undefined && !running.includes(taskId)) {
			const task = this.tasks.waitSnapshot(taskId);
			if (task) return { kind: "completed", task: task.record, tail: task.tail, alreadyFinished: true };
			const monitor = this.monitors?.snapshot(taskId)?.record;
			if (!monitor) return { kind: "missing", taskId };
			// An explicit repeat gets the outcome, not a replay of earlier events.
			return { kind: "monitor_ended", monitor, text: finalMessage(monitor, undefined, []), alreadyFinished: true };
		}
		if (running.length === 0) {
			const recent = [...this.tasks.list(), ...(this.monitors?.list() ?? [])]
				.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
			return { kind: "idle", recent: recent ? { ...recent } : undefined };
		}

		const baseline = new Map(this.summaries(taskId).map((item) => [item.id, item.lines]));
		const startedAt = this.now();
		return new Promise<WaitResult>((resolve) => {
			const waiter: Waiter = {
				taskId,
				finish: (result) => {
					if (!this.waiters.delete(waiter)) return;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					resolve(result);
				},
				interrupt: (reason) => {
					waiter.finish({ kind: "interrupted", reason, running: this.summaries(taskId, baseline) });
				},
			};
			const onAbort = () => waiter.interrupt("aborted");
			const timer = setTimeout(() => {
				waiter.finish({ kind: "timeout", waitedMs: this.now() - startedAt, running: this.summaries(taskId, baseline) });
			}, delay);
			timer.unref?.();
			this.waiters.add(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	private summaries(taskId?: string, baseline?: Map<string, number>): RunningSummary[] {
		const now = this.now();
		const running: RunningSummary[] = [];
		for (const id of this.runningIds()) {
			if (taskId !== undefined && taskId !== id) continue;
			const base = baseline?.get(id);
			const task = this.tasks.waitSnapshot(id);
			const record = task?.record ?? this.monitors?.snapshot(id)?.record;
			if (!record) continue;
			const { lines, logPath } = record;
			const elapsedMs = Math.max(0, now - record.startedAt);
			const newLines = base === undefined ? undefined : Math.max(0, lines - base);
			const common = { id, logPath, lines, newLines, elapsedMs };
			if ("events" in record) {
				running.push({
					...common,
					kind: "mon",
					description: record.description,
					stderrPath: record.stderrPath,
					events: record.events,
					remainingMs: Math.max(0, record.timeoutMs - elapsedMs),
				});
			} else if (task) {
				running.push({ ...common, kind: "bg", command: record.command, pgid: record.pgid, tail: task.tail });
			}
		}
		return running.sort((a, b) => b.elapsedMs - a.elapsedMs);
	}
}
