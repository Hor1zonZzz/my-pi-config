import type { WriteStream } from "node:fs";
import { open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Same contract as Pi's `BashOperations.exec`. */
export type ExecFn = (
	command: string,
	cwd: string,
	options: {
		onData: (data: Buffer) => void;
		signal?: AbortSignal;
		/** Seconds; the backend kills the process and rejects with `timeout:<seconds>`. */
		timeout?: number;
		env?: NodeJS.ProcessEnv;
	},
) => Promise<{ exitCode: number | null }>;

export interface CompletionMessage {
	customType: string;
	content: string;
	display: boolean;
	details: Record<string, unknown>;
}

export type SendFn = (
	message: CompletionMessage,
	options: { deliverAs?: "steer"; triggerTurn: boolean },
) => void;

type SendOptions = { deliverAs?: "steer"; triggerTurn: boolean };

interface Pending {
	sessionId: string | undefined;
	message: CompletionMessage;
	options: SendOptions;
}

/** What the sender needs to know about the session it delivers into. */
export interface SenderHost {
	/** Pi's `ctx.isIdle()`: no run and no compaction. */
	isIdle(): boolean;
	/**
	 * Whether an abort also clears Pi's steering queue. In TUI mode every abort (Esc, an
	 * extension's `ctx.abort()`) goes through `restoreQueuedMessagesToEditor`, which drops
	 * queued custom messages; in RPC mode `abort` leaves the queue for the next prompt.
	 */
	abortClearsQueue: boolean;
}

const IDLE_POLL_MS = 250;

/**
 * Wraps `pi.sendMessage` so a waking message (`triggerTurn: true`) is never lost to an abort.
 *
 * Pi steers a message sent while it is busy into the agent's queue, which an aborted run does not
 * drain and the TUI clears on abort. So a waking message enters that queue only while an agent
 * run is active and not aborting (between `agent_start` and `agent_end`); one sent between
 * runs, while a run starts, during compaction, or after an abort is held and sent at the next
 * `agent_start`, at `agent_settled`, or once Pi is idle. Steered messages are tracked until
 * their `message_start`; when a run settles aborted and the abort cleared the queue, those
 * not delivered are sent again. Messages held at settlement go out as one new turn.
 */
export class AbortDeferredSender {
	private readonly sendNow: SendFn;
	private readonly pollMs: number;
	private sessionId: string | undefined;
	private host: SenderHost | undefined;
	/** Between agent_start and agent_end of one low-level run. */
	private runActive = false;
	/** Between agent_start and agent_settled. */
	private busy = false;
	private aborting = false;
	private signal: AbortSignal | undefined;
	private onAbort: (() => void) | undefined;
	private held: Pending[] = [];
	/** Steered into an active run and not yet seen at message_start. */
	private steered: Pending[] = [];
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(sendNow: SendFn, options: { pollMs?: number } = {}) {
		this.sendNow = sendNow;
		this.pollMs = options.pollMs ?? IDLE_POLL_MS;
	}

	/** Bind to a session (or clear on shutdown), dropping every held and tracked message. */
	reset(sessionId?: string, host?: SenderHost): void {
		this.detachSignal();
		this.stopTimer();
		this.runActive = false;
		this.busy = false;
		this.aborting = false;
		this.held = [];
		this.steered = [];
		this.sessionId = sessionId;
		this.host = host;
	}

	/** agent_start: a run is active; follow its abort signal and steer held messages into it. */
	onAgentStart(signal: AbortSignal | undefined): void {
		this.detachSignal();
		this.runActive = true;
		this.busy = true;
		if (signal?.aborted) {
			this.aborting = true;
		} else if (signal) {
			const onAbort = () => {
				this.aborting = true;
			};
			this.signal = signal;
			this.onAbort = onAbort;
			signal.addEventListener("abort", onAbort, { once: true });
		}
		this.pump();
	}

	/** agent_end: the low-level run is over; later messages wait for the next run or settlement. */
	onAgentEnd(aborted: boolean): void {
		this.detachSignal();
		this.runActive = false;
		if (aborted) this.aborting = true;
	}

	/**
	 * Waking reports still held here or steered but not yet seen at message_start.
	 * Pi's pending user-message count does not include custom steers. Never consume
	 * them here: an abort may still require the sender to redeliver them.
	 */
	pendingIds(id?: string, kinds?: readonly string[]): string[] {
		const ids = new Set<string>();
		for (const item of [...this.steered, ...this.held]) {
			if (item.sessionId !== this.sessionId) continue;
			const { taskId, monitorId, kind } = item.message.details;
			const candidate = taskId ?? monitorId;
			if (typeof candidate !== "string" || (id !== undefined && candidate !== id)) continue;
			if (kinds && (typeof kind !== "string" || !kinds.includes(kind))) continue;
			ids.add(candidate);
		}
		return [...ids];
	}

	/** message_start: a steered message reached the run. */
	onMessageStart(message: { role?: unknown; customType?: unknown; content?: unknown }): void {
		if (message.role !== "custom") return;
		const index = this.steered.findIndex(
			(item) => item.message.customType === message.customType && item.message.content === message.content,
		);
		if (index >= 0) this.steered.splice(index, 1);
	}

	/**
	 * agent_settled: send what was held, after resending steered messages an abort cleared.
	 * `aborted` is Pi's own flag, which also covers an abort between runs (retry wait, compaction).
	 */
	onAgentSettled(aborted = false): void {
		this.detachSignal();
		this.stopTimer();
		this.runActive = false;
		this.busy = false;
		const wasAborted = aborted || this.aborting;
		this.aborting = false;
		// Without an abort Pi drains the queue before settling; a leftover stays queued for the next prompt.
		const cleared = wasAborted && this.host?.abortClearsQueue ? this.steered : [];
		this.steered = [];
		const pending = [...cleared, ...this.held];
		this.held = [];
		this.deliverAsTurn(pending);
	}

	send(message: CompletionMessage, options: SendOptions): void {
		if (!options.triggerTurn) {
			this.sendNow(message, options);
			return;
		}
		this.held.push({ sessionId: this.sessionId, message, options });
		this.pump();
	}

	/** Deliver held messages when that is safe now, or poll until Pi is idle. */
	private pump(): void {
		if (this.held.length === 0 || this.aborting) return;
		if (this.runActive) {
			const pending = this.held.splice(0);
			for (const item of pending) {
				if (item.sessionId !== this.sessionId) continue;
				this.steered.push(item);
				this.trySend(item.message, item.options);
			}
			return;
		}
		if (this.isIdle()) {
			this.deliverAsTurn(this.held.splice(0));
			return;
		}
		this.startTimer();
	}

	/**
	 * Send messages while Pi is idle (or settling) as one new turn: all but the last are appended
	 * without a turn, and the last starts the run, so the model sees them together.
	 */
	private deliverAsTurn(items: readonly Pending[]): void {
		const current = items.filter((item) => item.sessionId === this.sessionId);
		for (const [index, item] of current.entries()) {
			const last = index === current.length - 1;
			this.trySend(item.message, last ? item.options : { triggerTurn: false });
		}
	}

	private isIdle(): boolean {
		if (!this.host) return !this.busy;
		try {
			return this.host.isIdle();
		} catch {
			// A stale context: the session is gone, and sending fails quietly.
			return true;
		}
	}

	private trySend(message: CompletionMessage, options: SendOptions): void {
		try {
			this.sendNow(message, options);
		} catch {
			// The session runtime may already be gone.
		}
	}

	private startTimer(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			if (this.held.length === 0 || this.aborting || this.runActive) {
				this.stopTimer();
				return;
			}
			if (this.isIdle()) {
				this.stopTimer();
				this.deliverAsTurn(this.held.splice(0));
			}
		}, this.pollMs);
		this.timer.unref?.();
	}

	private stopTimer(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	private detachSignal(): void {
		if (this.signal && this.onAbort) {
			this.signal.removeEventListener("abort", this.onAbort);
		}
		this.signal = undefined;
		this.onAbort = undefined;
	}
}

export interface SessionBinding {
	sessionId: string;
	scratchpad: string;
	setStatus?: (text: string | undefined) => void;
}

/** Signals that normally mean somebody stopped the process on purpose. */
export const DELIBERATE_SIGNALS = new Set(["SIGTERM", "SIGINT", "SIGHUP"]);

const PID_WAIT_MS = 1000;
const PID_POLL_MS = 20;

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

let temporaryCounter = 0;

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	temporaryCounter += 1;
	const temporary = `${path}.${process.pid}-${temporaryCounter}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
	await rename(temporary, path);
}

export async function readPid(path: string): Promise<number | undefined> {
	const text = await readFile(path, "utf8").catch(() => "");
	const pid = Number.parseInt(text.trim(), 10);
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** Wait until the wrapped shell has written its PID, the command has ended, or a short deadline passes. */
export async function waitForPid(
	path: string,
	ended: () => boolean,
	now: () => number,
): Promise<number | undefined> {
	const deadline = now() + PID_WAIT_MS;
	for (;;) {
		const pid = await readPid(path);
		if (pid !== undefined) return pid;
		if (ended() || now() >= deadline) return undefined;
		await sleep(PID_POLL_MS);
	}
}

export function closeStream(stream: WriteStream): Promise<void> {
	return new Promise((resolveClose) => {
		stream.once("error", () => resolveClose());
		stream.end(() => resolveClose());
	});
}

/** Per-directory `<prefix>-<n>` IDs that continue after a resumed session's earlier ones. */
export class IdSequence {
	private value = 0;
	private loaded?: Promise<void>;
	private readonly prefix: string;

	constructor(prefix: string) {
		this.prefix = prefix;
	}

	reset(): void {
		this.value = 0;
		this.loaded = undefined;
	}

	async reserve(dir: string): Promise<string> {
		this.loaded ??= this.load(dir);
		await this.loaded;
		for (;;) {
			this.value += 1;
			const id = `${this.prefix}-${this.value}`;
			try {
				// Exclusive creation keeps IDs unique when a resumed session reuses the directory.
				const handle = await open(join(dir, `${id}.json`), "wx");
				await handle.close();
				return id;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	}

	private async load(dir: string): Promise<void> {
		const names = await readdir(dir).catch(() => [] as string[]);
		const pattern = new RegExp(`^${this.prefix}-(\\d+)\\.`);
		for (const name of names) {
			const match = pattern.exec(name);
			if (match) this.value = Math.max(this.value, Number(match[1]));
		}
	}
}
