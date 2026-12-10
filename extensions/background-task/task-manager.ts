import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	checkMessage,
	completionMessage,
	DEFAULT_WAIT_TIMEOUT_MS,
	MAX_WAIT_TIMEOUT_MS,
	MIN_WAIT_TIMEOUT_MS,
	previewLines,
	type PromotionReason,
	signalFromExitCode,
	type StopReason,
	type TaskRecord,
	TAIL_LINES,
	type WaitRunningSummary,
} from "./format.ts";
import { OutputLog } from "./output-log.ts";
import {
	closeStream,
	DELIBERATE_SIGNALS,
	type ExecFn,
	IdSequence,
	readPid,
	type SendFn,
	type SessionBinding,
	shellQuote,
	sleep,
	waitForPid,
	writeJsonAtomic,
} from "./process.ts";
import { touch } from "./scratchpad.ts";

export type { CompletionMessage, ExecFn, SendFn, SessionBinding } from "./process.ts";

export const MAX_RUNNING_TASKS = 16;
/** A task still running is reported to the model at every multiple of this since its start. */
export const CHECK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_FINISHED_TASKS = 50;
const SHUTDOWN_WAIT_MS = 2000;

interface ExecOutcome {
	exitCode?: number;
	error?: Error;
}

interface Launched {
	controller: AbortController;
	stream: WriteStream;
	output: OutputLog;
	execution: Promise<ExecOutcome>;
	ended: boolean;
	stopReason?: StopReason;
}

export interface ForegroundOptions {
	/** Receives output only until the command moves to the background. */
	onData: (data: Buffer) => void;
	/** The tool call's abort signal; it stops being followed once the command moves to the background. */
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
	/** Seconds; applies to the whole run, before and after the move. */
	timeout?: number;
	/**
	 * Optional automatic promotion delay in milliseconds. `0` or `undefined` waits in the
	 * foreground until the command exits, times out, is aborted, or `promoteForeground()` is called.
	 */
	promoteAfterMs?: number;
	/** When set, move the command to the background right away (e.g. a user message is already queued). */
	promoteImmediately?: PromotionReason;
	/**
	 * A user message is queued: move a command still running after this many milliseconds to the
	 * background as a "user" promotion, so a quick command still returns its result in the
	 * foreground. Whichever of this and `promoteAfterMs` comes first applies.
	 */
	userPromoteAfterMs?: number;
}

interface ForegroundRun {
	controller: AbortController;
	promoting: boolean;
	promote: (reason: PromotionReason) => void;
}

export type WaitInterruptReason = "user" | "aborted" | "shutdown";

export interface WaitOptions {
	/** Specific task ID to wait for; omit to wait for any running background task. */
	taskId?: string;
	/** Max milliseconds to wait before returning a status snapshot (default 270000, clamped to 1000–600000). */
	timeoutMs?: number;
	/** Tool abort signal (Esc); cancels the wait without stopping any background task. */
	signal?: AbortSignal;
	/** If set, return immediately without parking (e.g. a user message is already queued). */
	interruptImmediately?: "user";
}

export type WaitResult =
	| { kind: "completed"; task: TaskRecord; tail: string[]; alreadyFinished: boolean }
	| { kind: "interrupted"; reason: WaitInterruptReason; running: WaitRunningSummary[] }
	| { kind: "timeout"; waitedMs: number; running: WaitRunningSummary[] }
	| { kind: "idle"; recent?: TaskRecord }
	| { kind: "missing"; taskId: string };

interface TaskWaiter {
	taskId?: string;
	settled: boolean;
	resolveCompleted: (task: TaskRecord, tail: string[]) => void;
	interrupt: (reason: WaitInterruptReason) => void;
}

export type ForegroundResult =
	| { promoted: false; exitCode: number | null }
	| { promoted: true; task: TaskRecord; tail: string[] };

export interface ToolForegroundOptions {
	/** The tool call's abort signal; it stops being followed once the call moves to the background. */
	signal?: AbortSignal;
	/** As for {@link ForegroundOptions.promoteAfterMs}. */
	promoteAfterMs?: number;
	/** As for {@link ForegroundOptions.promoteImmediately}. */
	promoteImmediately?: PromotionReason;
	/** As for {@link ForegroundOptions.userPromoteAfterMs}. */
	userPromoteAfterMs?: number;
}

export type ToolForegroundResult<T> =
	| { promoted: false; value: T }
	| { promoted: true; task: TaskRecord; tail: string[] };

let foregroundCounter = 0;

/**
 * Start the promotion rules of a foreground run: right away, after `userPromoteAfterMs` as a
 * "user" promotion, or after `promoteAfterMs` as a "timeout" one. Returns a cancel function.
 */
function schedulePromotion(
	promote: (reason: PromotionReason) => void,
	options: { promoteAfterMs?: number; promoteImmediately?: PromotionReason; userPromoteAfterMs?: number },
): () => void {
	if (options.promoteImmediately) {
		promote(options.promoteImmediately);
		return () => {};
	}
	const timers: ReturnType<typeof setTimeout>[] = [];
	if (options.userPromoteAfterMs !== undefined) {
		timers.push(setTimeout(() => promote("user"), Math.max(0, options.userPromoteAfterMs)));
	}
	if (options.promoteAfterMs !== undefined && options.promoteAfterMs > 0) {
		timers.push(setTimeout(() => promote("timeout"), options.promoteAfterMs));
	}
	return () => {
		for (const timer of timers) clearTimeout(timer);
	};
}

interface RunningTask {
	record: TaskRecord;
	controller: AbortController;
	output: OutputLog;
	done: Promise<void>;
}

/** A task's state for display: a copy of its record with the live line count, and its last lines. */
export interface TaskSnapshot {
	record: TaskRecord;
	tail: string[];
}

/** Lines of output kept in message details and snapshots for renderers. */
export const PREVIEW_LINES = 8;

export const MESSAGE_TYPE = "background-task";

export interface TaskManagerOptions {
	/** Interval of the "still running" reminders; 0 disables them. */
	checkIntervalMs?: number;
}

export class BackgroundTaskManager {
	private session?: SessionBinding;
	private readonly running = new Map<string, RunningTask>();
	/** `bash` commands still running in the foreground. */
	private readonly foreground = new Set<ForegroundRun>();
	/** Active `wait` callers parked on one or any running task. */
	private readonly waiters = new Set<TaskWaiter>();
	private finished: TaskRecord[] = [];
	/** The bounded output tail of finished tasks, for snapshots and `wait`. */
	private readonly finishedTails = new Map<string, string[]>();
	private readonly ids = new IdSequence("bg");
	private shuttingDown = false;
	private readonly exec: ExecFn;
	private readonly send: SendFn;
	private readonly now: () => number;
	private readonly checkIntervalMs: number;

	constructor(exec: ExecFn, send: SendFn, now: () => number = Date.now, options: TaskManagerOptions = {}) {
		this.exec = exec;
		this.send = send;
		this.now = now;
		this.checkIntervalMs = options.checkIntervalMs ?? CHECK_INTERVAL_MS;
	}

	startSession(binding: SessionBinding): void {
		this.session = binding;
		this.shuttingDown = false;
		this.ids.reset();
		this.updateStatus();
	}

	get taskDir(): string | undefined {
		return this.session ? join(this.session.scratchpad, "background") : undefined;
	}

	list(): TaskRecord[] {
		return [...this.finished, ...[...this.running.values()].map((task) => task.record)].sort(
			(a, b) => a.startedAt - b.startedAt,
		);
	}

	runningIds(): string[] {
		return [...this.running.keys()];
	}

	/** The current state of a task of this session, or undefined for an unknown ID. */
	snapshot(id: string): TaskSnapshot | undefined {
		const running = this.running.get(id);
		if (running) {
			return {
				record: { ...running.record, lines: running.output.lineCount },
				tail: previewLines(running.output.tail, PREVIEW_LINES),
			};
		}
		// IDs restart in every session, so only this session's finished tasks match.
		const record = this.finished.find((task) => task.id === id && task.sessionId === this.session?.sessionId);
		return record ? { record: { ...record }, tail: previewLines(this.finishedTails.get(id) ?? [], PREVIEW_LINES) } : undefined;
	}

	/** Resolves when the task has finished and its completion has been handled. */
	whenDone(id: string): Promise<void> {
		return this.running.get(id)?.done ?? Promise.resolve();
	}

	async start(command: string, cwd: string): Promise<TaskRecord> {
		const session = this.session;
		const taskDir = this.taskDir;
		if (!session || !taskDir || this.shuttingDown) {
			throw new Error("No active Pi session for background tasks.");
		}
		if (command.trim().length === 0) throw new Error("command must not be empty.");
		if (this.running.size >= MAX_RUNNING_TASKS) {
			throw new Error(
				`Too many background tasks are running (${this.running.size}). Stop one before starting another.`,
			);
		}
		const directory = resolve(cwd);
		let isDirectory = false;
		try {
			isDirectory = (await stat(directory)).isDirectory();
		} catch {
			// Reported below.
		}
		if (!isDirectory) throw new Error(`Working directory does not exist: ${directory}`);

		await mkdir(taskDir, { recursive: true });
		await touch(session.scratchpad).catch(() => {});
		const id = await this.ids.reserve(taskDir);
		const logPath = join(taskDir, `${id}.log`);
		const pidPath = join(taskDir, `${id}.pid`);
		const metaPath = join(taskDir, `${id}.json`);
		const record: TaskRecord = {
			id,
			command,
			cwd: directory,
			sessionId: session.sessionId,
			logPath,
			startedAt: this.now(),
			status: "running",
			lines: 0,
		};

		const run = this.launch(command, directory, pidPath, logPath, {});
		const done = this.track(record, run, pidPath, metaPath);
		this.running.set(id, { record, controller: run.controller, output: run.output, done });
		this.updateStatus();

		// A quick command may finish first; its completion handler then records the ID.
		const pgid = await waitForPid(pidPath, () => run.ended, this.now);
		record.pgid ??= pgid;
		await writeJsonAtomic(metaPath, record).catch(() => {});
		return { ...record };
	}

	/** Whether any `wait` call is currently parked waiting for a task. */
	hasWaiters(): boolean {
		for (const waiter of this.waiters) {
			if (!waiter.settled) return true;
		}
		return false;
	}

	/**
	 * Wake every parked `wait` call without stopping any background task (e.g. when
	 * a new user message arrives). Returns how many waiters were signaled.
	 */
	interruptWaiters(reason: WaitInterruptReason = "user"): number {
		let count = 0;
		for (const waiter of [...this.waiters]) {
			if (waiter.settled) continue;
			count += 1;
			waiter.interrupt(reason);
		}
		return count;
	}

	/**
	 * Park until the named background task (or any running background task when `taskId` is
	 * omitted) finishes, a new user steering message interrupts the wait, `signal` aborts, or
	 * `timeoutMs` elapses. When a task finishes while a waiter is waiting on it, the completion
	 * is returned directly and no duplicate exit message is sent to the session.
	 */
	async wait(options: WaitOptions = {}): Promise<WaitResult> {
		const rawTimeout = options.timeoutMs;
		if (rawTimeout !== undefined && (!Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
			throw new Error("Invalid timeout: must be a positive finite number of seconds.");
		}
		const timeoutMs =
			rawTimeout === undefined
				? DEFAULT_WAIT_TIMEOUT_MS
				: Math.min(Math.max(Math.floor(rawTimeout), MIN_WAIT_TIMEOUT_MS), MAX_WAIT_TIMEOUT_MS);

		if (options.taskId !== undefined) {
			if (!this.running.has(options.taskId)) {
				const done = this.finished.find(
					(task) => task.id === options.taskId && task.sessionId === this.session?.sessionId,
				);
				if (done) {
					return {
						kind: "completed",
						task: { ...done },
						tail: [...(this.finishedTails.get(done.id) ?? [])],
						alreadyFinished: true,
					};
				}
				return { kind: "missing", taskId: options.taskId };
			}
		} else if (this.running.size === 0) {
			const recent = [...this.finished]
				.reverse()
				.find((task) => task.sessionId === this.session?.sessionId);
			return { kind: "idle", recent: recent ? { ...recent } : undefined };
		}

		const baselineLines = new Map<string, number>();
		for (const task of this.targetTasks(options.taskId)) {
			baselineLines.set(task.record.id, task.output.lineCount);
		}
		if (this.shuttingDown) {
			return { kind: "interrupted", reason: "shutdown", running: this.runningSummaries(options.taskId, baselineLines) };
		}
		if (options.signal?.aborted) {
			return { kind: "interrupted", reason: "aborted", running: this.runningSummaries(options.taskId, baselineLines) };
		}
		if (options.interruptImmediately) {
			return {
				kind: "interrupted",
				reason: options.interruptImmediately,
				running: this.runningSummaries(options.taskId, baselineLines),
			};
		}

		const startedAt = this.now();
		return await new Promise<WaitResult>((resolveWait) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const cleanup = () => {
				if (timer !== undefined) clearTimeout(timer);
				timer = undefined;
				options.signal?.removeEventListener("abort", onAbort);
				this.waiters.delete(waiter);
			};
			const waiter: TaskWaiter = {
				taskId: options.taskId,
				settled: false,
				resolveCompleted: (task, tail) => {
					if (waiter.settled) return;
					waiter.settled = true;
					cleanup();
					resolveWait({ kind: "completed", task, tail, alreadyFinished: false });
				},
				interrupt: (reason) => {
					if (waiter.settled) return;
					waiter.settled = true;
					cleanup();
					resolveWait({
						kind: "interrupted",
						reason,
						running: this.runningSummaries(options.taskId, baselineLines),
					});
				},
			};
			const onAbort = () => waiter.interrupt("aborted");
			this.waiters.add(waiter);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => {
				if (waiter.settled) return;
				waiter.settled = true;
				cleanup();
				resolveWait({
					kind: "timeout",
					waitedMs: this.now() - startedAt,
					running: this.runningSummaries(options.taskId, baselineLines),
				});
			}, timeoutMs);
			timer.unref?.();
		});
	}

	private hasWaiterFor(taskId: string): boolean {
		for (const waiter of this.waiters) {
			if (!waiter.settled && (waiter.taskId === undefined || waiter.taskId === taskId)) return true;
		}
		return false;
	}

	private targetTasks(taskId: string | undefined): RunningTask[] {
		if (taskId !== undefined) {
			const one = this.running.get(taskId);
			return one ? [one] : [];
		}
		return [...this.running.values()].sort((a, b) => a.record.startedAt - b.record.startedAt);
	}

	private runningSummaries(taskId: string | undefined, baselineLines: Map<string, number>): WaitRunningSummary[] {
		const now = this.now();
		return this.targetTasks(taskId).map((task) => {
			const lineCount = task.output.lineCount;
			const base = baselineLines.get(task.record.id);
			return {
				id: task.record.id,
				command: task.record.command,
				pgid: task.record.pgid,
				logPath: task.record.logPath,
				elapsedMs: Math.max(0, now - task.record.startedAt),
				lines: lineCount,
				newLines: base === undefined ? undefined : Math.max(0, lineCount - base),
				tail: [...task.output.tail],
			};
		});
	}

	/** Whether any `bash` command is currently waiting in the foreground. */
	hasForeground(): boolean {
		for (const entry of this.foreground) {
			if (!entry.promoting) return true;
		}
		return false;
	}

	/**
	 * Move every `bash` command currently waiting in the foreground to the background without
	 * stopping it, e.g. when a new user message arrives. Returns how many commands were signaled.
	 */
	promoteForeground(reason: PromotionReason = "user"): number {
		let count = 0;
		for (const entry of [...this.foreground]) {
			if (entry.promoting) continue;
			count += 1;
			entry.promote(reason);
		}
		return count;
	}

	/**
	 * Run a `bash` tool command in the foreground. Output and the tool's abort signal behave as
	 * for a plain execution until the command exits, `promoteAfterMs` elapses (when > 0), or
	 * `promoteForeground()` / `promoteImmediately` triggers; a command still running then becomes
	 * a background task, detached from the tool's signal, and the call resolves with that task.
	 * Errors before promotion (`aborted`, `timeout:<seconds>`, spawn failures) are rethrown.
	 */
	async runForeground(command: string, cwd: string, options: ForegroundOptions): Promise<ForegroundResult> {
		const session = this.session;
		const taskDir = this.taskDir;
		const plain = async (): Promise<ForegroundResult> => {
			const result = await this.exec(command, cwd, options);
			return { promoted: false, exitCode: result.exitCode };
		};
		if (!session || !taskDir || this.shuttingDown) return plain();
		const directory = resolve(cwd);
		try {
			await mkdir(taskDir, { recursive: true });
		} catch {
			return plain();
		}
		foregroundCounter += 1;
		const pending = join(taskDir, `.foreground-${process.pid}-${foregroundCounter}`);
		const pendingLog = `${pending}.log`;
		const pidPath = `${pending}.pid`;
		const startedAt = this.now();
		let promoted = false;
		const run = this.launch(command, directory, pidPath, pendingLog, {
			env: options.env,
			timeout: options.timeout,
			onData: (data) => {
				if (!promoted) options.onData(data);
			},
		});
		let resolvePromotion!: (reason: PromotionReason) => void;
		const promotion = new Promise<PromotionReason>((resolveProm) => {
			resolvePromotion = resolveProm;
		});
		const entry: ForegroundRun = {
			controller: run.controller,
			promoting: false,
			promote: (reason) => {
				if (entry.promoting) return;
				entry.promoting = true;
				resolvePromotion(reason);
			},
		};
		this.foreground.add(entry);
		const onToolAbort = () => run.controller.abort();
		if (options.signal?.aborted) onToolAbort();
		else options.signal?.addEventListener("abort", onToolAbort, { once: true });

		const cancelPromotion = schedulePromotion(entry.promote, options);
		const first = await Promise.race([
			run.execution.then(() => ({ kind: "done" as const })),
			promotion.then((reason) => ({ kind: "promote" as const, reason })),
		]);
		cancelPromotion();

		// The ID is reserved first, so a failure leaves the command running in the foreground.
		const id =
			first.kind === "promote" && this.canPromote(session)
				? await this.ids.reserve(taskDir).catch(() => undefined)
				: undefined;
		// A command that ended or was aborted meanwhile is answered in the foreground.
		if (id !== undefined && (run.ended || run.controller.signal.aborted || !this.canPromote(session))) {
			await rm(join(taskDir, `${id}.json`), { force: true }).catch(() => {});
		} else if (id !== undefined && first.kind === "promote") {
			promoted = true;
			options.signal?.removeEventListener("abort", onToolAbort);
			await touch(session.scratchpad).catch(() => {});
			const logPath = join(taskDir, `${id}.log`);
			const metaPath = join(taskDir, `${id}.json`);
			// The open stream keeps writing to the renamed file.
			await rename(pendingLog, logPath).catch(() => {});
			const record: TaskRecord = {
				id,
				command,
				cwd: directory,
				sessionId: session.sessionId,
				logPath,
				startedAt,
				status: "running",
				lines: run.output.lineCount,
				promotedAfterMs: this.now() - startedAt,
				promotedBy: first.reason,
				timeout: options.timeout,
				pgid: await readPid(pidPath),
			};
			this.foreground.delete(entry);
			const done = this.track(record, run, pidPath, metaPath);
			this.running.set(id, { record, controller: run.controller, output: run.output, done });
			this.updateStatus();
			if (record.pgid === undefined) {
				record.pgid ??= await waitForPid(pidPath, () => run.ended, this.now);
			}
			await writeJsonAtomic(metaPath, record).catch(() => {});
			return { promoted: true, task: { ...record }, tail: [...run.output.tail] };
		}

		const result = await run.execution;
		options.signal?.removeEventListener("abort", onToolAbort);
		this.foreground.delete(entry);
		run.output.end();
		await closeStream(run.stream);
		await Promise.all([rm(pendingLog, { force: true }), rm(pidPath, { force: true })]).catch(() => {});
		if (result.error !== undefined) throw result.error;
		return { promoted: false, exitCode: result.exitCode ?? null };
	}

	/**
	 * Run a non-shell tool call (such as `grep`) in the foreground, promoted to a background
	 * task under the same rules as {@link runForeground}: `promoteAfterMs`, `promoteImmediately`,
	 * or `promoteForeground()`. `start` receives the signal that stops the call: the tool's
	 * signal before promotion, `/bg stop` or shutdown after it. Once promoted, the call's result
	 * text (`resultText`) becomes the task's log and is reported like a command's exit; a call
	 * that fails or ends before promotion resolves or rejects as the plain call would.
	 */
	async runToolForeground<T>(
		tool: string,
		label: string,
		cwd: string,
		start: (signal: AbortSignal) => Promise<T>,
		resultText: (value: T) => string,
		options: ToolForegroundOptions,
	): Promise<ToolForegroundResult<T>> {
		const session = this.session;
		const taskDir = this.taskDir;
		const plain = async (): Promise<ToolForegroundResult<T>> => ({
			promoted: false,
			value: await start(options.signal ?? new AbortController().signal),
		});
		if (!session || !taskDir || this.shuttingDown) return plain();
		try {
			await mkdir(taskDir, { recursive: true });
		} catch {
			return plain();
		}
		foregroundCounter += 1;
		const pending = join(taskDir, `.foreground-${process.pid}-${foregroundCounter}`);
		const pendingLog = `${pending}.log`;
		// Never written: a tool call has no process group. `track()` reads and removes it harmlessly.
		const pidPath = `${pending}.pid`;
		const startedAt = this.now();

		const stream = createWriteStream(pendingLog, { flags: "w" });
		stream.on("error", () => {});
		const output = new OutputLog((text) => stream.write(text), TAIL_LINES);
		const controller = new AbortController();
		const run = { controller, stream, output, ended: false } as Launched;
		controller.signal.addEventListener("abort", () => {
			const reason: unknown = controller.signal.reason;
			if (typeof reason === "string") run.stopReason = reason as StopReason;
		});
		let value: { value: T } | undefined;
		run.execution = Promise.resolve()
			.then(() => start(controller.signal))
			.then(
				(result): ExecOutcome => {
					run.ended = true;
					value = { value: result };
					const text = resultText(result);
					output.push(text.endsWith("\n") || text.length === 0 ? text : `${text}\n`);
					return { exitCode: 0 };
				},
				(error: unknown): ExecOutcome => {
					run.ended = true;
					return { error: error instanceof Error ? error : new Error(String(error)) };
				},
			);

		let resolvePromotion!: (reason: PromotionReason) => void;
		const promotion = new Promise<PromotionReason>((resolveProm) => {
			resolvePromotion = resolveProm;
		});
		const entry: ForegroundRun = {
			controller,
			promoting: false,
			promote: (reason) => {
				if (entry.promoting) return;
				entry.promoting = true;
				resolvePromotion(reason);
			},
		};
		this.foreground.add(entry);
		const onToolAbort = () => controller.abort();
		if (options.signal?.aborted) onToolAbort();
		else options.signal?.addEventListener("abort", onToolAbort, { once: true });

		const cancelPromotion = schedulePromotion(entry.promote, options);
		const first = await Promise.race([
			run.execution.then(() => ({ kind: "done" as const })),
			promotion.then((reason) => ({ kind: "promote" as const, reason })),
		]);
		cancelPromotion();

		const id =
			first.kind === "promote" && this.canPromote(session)
				? await this.ids.reserve(taskDir).catch(() => undefined)
				: undefined;
		if (id !== undefined && (run.ended || controller.signal.aborted || !this.canPromote(session))) {
			await rm(join(taskDir, `${id}.json`), { force: true }).catch(() => {});
		} else if (id !== undefined && first.kind === "promote") {
			options.signal?.removeEventListener("abort", onToolAbort);
			await touch(session.scratchpad).catch(() => {});
			const logPath = join(taskDir, `${id}.log`);
			const metaPath = join(taskDir, `${id}.json`);
			await rename(pendingLog, logPath).catch(() => {});
			const record: TaskRecord = {
				id,
				command: label,
				cwd: resolve(cwd),
				sessionId: session.sessionId,
				logPath,
				startedAt,
				status: "running",
				lines: 0,
				promotedAfterMs: this.now() - startedAt,
				promotedBy: first.reason,
				tool,
			};
			this.foreground.delete(entry);
			const done = this.track(record, run, pidPath, metaPath);
			this.running.set(id, { record, controller, output, done });
			this.updateStatus();
			await writeJsonAtomic(metaPath, record).catch(() => {});
			return { promoted: true, task: { ...record }, tail: [] };
		}

		const result = await run.execution;
		options.signal?.removeEventListener("abort", onToolAbort);
		this.foreground.delete(entry);
		output.end();
		await closeStream(stream);
		await rm(pendingLog, { force: true }).catch(() => {});
		if (result.error !== undefined) throw result.error;
		if (!value) throw new Error(`${tool} returned no result.`);
		return { promoted: false, value: value.value };
	}

	private canPromote(session: SessionBinding): boolean {
		return !this.shuttingDown && this.session === session && this.running.size < MAX_RUNNING_TASKS;
	}

	/** Spawn a command whose cleaned output goes to `logPath`. */
	private launch(
		command: string,
		directory: string,
		pidPath: string,
		logPath: string,
		options: { env?: NodeJS.ProcessEnv; timeout?: number; onData?: (data: Buffer) => void },
	): Launched {
		const stream = createWriteStream(logPath, { flags: "w" });
		stream.on("error", () => {});
		const output = new OutputLog((text) => stream.write(text), TAIL_LINES);
		const controller = new AbortController();
		const launched = { controller, stream, output, ended: false } as Launched;
		controller.signal.addEventListener("abort", () => {
			const reason: unknown = controller.signal.reason;
			// A plain abort (the tool call's Esc before promotion) carries a DOMException, not a reason.
			if (typeof reason === "string") launched.stopReason = reason as StopReason;
		});
		// The detached shell leads its own process group, so `$$` is the group ID that
		// `kill -- -<pgid>` needs. It is written before the user's command runs.
		const wrapped = `printf '%s\\n' "$$" > ${shellQuote(pidPath)}\n${command}`;
		launched.execution = this.exec(wrapped, directory, {
			onData: (data) => {
				output.push(data);
				options.onData?.(data);
			},
			signal: controller.signal,
			timeout: options.timeout,
			env: options.env,
		}).then(
			(result): ExecOutcome => {
				launched.ended = true;
				return { exitCode: result.exitCode ?? 1 };
			},
			(error: unknown): ExecOutcome => {
				launched.ended = true;
				return { error: error instanceof Error ? error : new Error(String(error)) };
			},
		);
		return launched;
	}

	/** Record a running task's end, persist it, and report it to its session. */
	private track(record: TaskRecord, run: Launched, pidPath: string, metaPath: string): Promise<void> {
		const cancelChecks = this.scheduleChecks(record, run);
		return run.execution.then(async (result) => {
			cancelChecks();
			run.output.end();
			await closeStream(run.stream);
			record.endedAt = this.now();
			record.lines = run.output.lineCount;
			if (run.stopReason) {
				record.status = "stopped";
				record.stopReason = run.stopReason;
			} else if (result.error?.message.startsWith("timeout:")) {
				record.status = "stopped";
				record.stopReason = "timeout";
			} else if (result.error !== undefined) {
				record.status = "failed";
				record.error = result.error.message;
			} else {
				record.status = "exited";
				record.exitCode = result.exitCode;
				record.signal = signalFromExitCode(result.exitCode);
			}
			record.pgid ??= await readPid(pidPath);
			await writeJsonAtomic(metaPath, record).catch(() => {});
			await rm(pidPath, { force: true }).catch(() => {});
			this.running.delete(record.id);
			this.finished.push(record);
			this.finishedTails.set(record.id, [...run.output.tail]);
			if (this.finished.length > MAX_FINISHED_TASKS) {
				const dropped = this.finished.shift();
				if (dropped) this.finishedTails.delete(dropped.id);
			}
			this.updateStatus();
			let consumedByWaiter = false;
			if (!this.shuttingDown && record.stopReason !== "shutdown") {
				for (const waiter of [...this.waiters]) {
					if (waiter.settled) continue;
					if (waiter.taskId !== undefined && waiter.taskId !== record.id) continue;
					consumedByWaiter = true;
					waiter.resolveCompleted({ ...record }, [...run.output.tail]);
				}
			}
			if (!consumedByWaiter) {
				this.deliver(record, run.output.tail);
			}
		});
	}

	/**
	 * Remind the model of a running task at every multiple of the check interval since it
	 * started, with its progress since the previous reminder and the end of its log.
	 */
	private scheduleChecks(record: TaskRecord, run: Launched): () => void {
		const interval = this.checkIntervalMs;
		if (!(interval > 0)) return () => {};
		let timer: ReturnType<typeof setTimeout> | undefined;
		let linesAtLastCheck: number | undefined;
		const schedule = () => {
			const elapsed = this.now() - record.startedAt;
			const next = (Math.floor(elapsed / interval) + 1) * interval;
			timer = setTimeout(remind, next - elapsed);
			timer.unref?.();
		};
		const remind = () => {
			timer = undefined;
			if (run.ended || run.controller.signal.aborted) return;
			const lineCount = run.output.lineCount;
			if (this.hasWaiterFor(record.id)) {
				linesAtLastCheck = lineCount;
				schedule();
				return;
			}
			const newLines = linesAtLastCheck === undefined ? undefined : lineCount - linesAtLastCheck;
			this.deliverCheck(record, this.now() - record.startedAt, lineCount, newLines, run.output.tail);
			linesAtLastCheck = lineCount;
			schedule();
		};
		schedule();
		return () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
		};
	}

	private deliverCheck(
		record: TaskRecord,
		elapsedMs: number,
		lineCount: number,
		newLines: number | undefined,
		tail: readonly string[],
	): void {
		const session = this.session;
		if (this.shuttingDown || !session || session.sessionId !== record.sessionId) return;
		try {
			this.send(
				{
					customType: MESSAGE_TYPE,
					content: checkMessage(record, elapsedMs, lineCount, newLines, tail),
					display: true,
					details: {
						taskId: record.id,
						kind: "check",
						command: record.command,
						pgid: record.pgid,
						elapsedMs,
						lines: lineCount,
						newLines,
						tail: previewLines(tail, PREVIEW_LINES),
						logPath: record.logPath,
					},
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		} catch {
			// The session runtime may already be gone.
		}
	}

	/** Stop a running task on the user's request. */
	stop(id: string): boolean {
		const task = this.running.get(id);
		if (!task) return false;
		task.controller.abort("user" satisfies StopReason);
		return true;
	}

	/** Kill every running task without notifying the model, then wait briefly for cleanup. */
	async shutdown(): Promise<void> {
		this.shuttingDown = true;
		this.interruptWaiters("shutdown");
		for (const entry of this.foreground) entry.controller.abort("shutdown" satisfies StopReason);
		const pending = [...this.running.values()];
		for (const task of pending) task.controller.abort("shutdown" satisfies StopReason);
		await Promise.race([
			Promise.allSettled(pending.map((task) => task.done)),
			sleep(SHUTDOWN_WAIT_MS),
		]);
		this.session?.setStatus?.(undefined);
	}

	private deliver(record: TaskRecord, tail: readonly string[]): void {
		const session = this.session;
		if (this.shuttingDown || record.stopReason === "shutdown") return;
		if (!session || session.sessionId !== record.sessionId) return;
		// A task stopped on purpose is reported without starting a new model turn.
		const wake =
			record.status === "failed" ||
			record.stopReason === "timeout" ||
			(record.status === "exited" && !DELIBERATE_SIGNALS.has(record.signal ?? ""));
		try {
			this.send(
				{
					customType: MESSAGE_TYPE,
					content: completionMessage(record, tail),
					display: true,
					details: {
						taskId: record.id,
						kind: "exit",
						status: record.status,
						exitCode: record.exitCode,
						signal: record.signal,
						stopReason: record.stopReason,
						error: record.error,
						timeout: record.timeout,
						tool: record.tool,
						command: record.command,
						elapsedMs: (record.endedAt ?? record.startedAt) - record.startedAt,
						lines: record.lines,
						tail: previewLines(tail, PREVIEW_LINES),
						logPath: record.logPath,
					},
				},
				wake ? { deliverAs: "steer", triggerTurn: true } : { triggerTurn: false },
			);
		} catch {
			// The session runtime may already be gone.
		}
	}

	private updateStatus(): void {
		const count = this.running.size;
		this.session?.setStatus?.(count > 0 ? `bg ${count}` : undefined);
	}
}

export const DEFAULT_PROMOTE_AFTER_MS = 3000;

/**
 * `PI_BASH_BACKGROUND_AFTER_MS`: milliseconds before a `bash` command or `grep` call moves to
 * the background automatically (default 3000). `0` waits in the foreground until it ends or a
 * new user message arrives.
 */
export function promoteAfterMsFrom(value: string | undefined): number {
	if (value === undefined || value.trim() === "") return DEFAULT_PROMOTE_AFTER_MS;
	const ms = Number(value);
	return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : DEFAULT_PROMOTE_AFTER_MS;
}
