/**
 * Delivery of finished subagent answers into the session, kept exactly-once across the two ways
 * Pi's TUI drops queued messages: Esc clears every queue before it aborts the run, and the dequeue
 * key (restore queued messages to the editor) clears them without aborting.
 *
 * - While a run is aborting, answers are held and sent once it settles (as background-task does).
 * - An answer steered into a run and not seen at message_start by the time the run settles is sent
 *   again when the run was aborted, or when it was steered before the run's last agent_end: Pi's
 *   loop consumes every queued steer before agent_end, so such an answer can only have been dropped.
 *   One steered after the last agent_end may still sit in Pi's queue for the next prompt; it is left.
 * Free of Pi imports so `node --test` can run it.
 */

export type SendAnswer = (id: string, content: string) => void;

interface Unread {
	content: string;
	/** Steered into a busy run (rather than starting a run of its own). */
	steered: boolean;
	/** Event sequence number when it was sent. */
	at: number;
}

export class Delivery {
	private readonly sendNow: SendAnswer;
	/** Resend dropped answers; only the TUI clears queues on Esc and dequeue. */
	private resendDropped: boolean;
	private busy = false;
	private aborting = false;
	private seq = 0;
	private lastAgentEnd = 0;
	private signal: AbortSignal | undefined;
	private readonly onAbort = () => {
		this.aborting = true;
	};
	private readonly unread = new Map<string, Unread>();
	private readonly held = new Map<string, string>();

	constructor(sendNow: SendAnswer, options: { resendDropped?: boolean } = {}) {
		this.sendNow = sendNow;
		this.resendDropped = options.resendDropped ?? true;
	}

	/** A new session (or none): forget every held and tracked answer. */
	reset(options: { resendDropped?: boolean } = {}): void {
		this.detach();
		this.busy = false;
		this.aborting = false;
		this.unread.clear();
		this.held.clear();
		if (options.resendDropped !== undefined) this.resendDropped = options.resendDropped;
	}

	deliver(id: string, content: string): void {
		if (this.busy && this.aborting) {
			this.held.set(id, content);
			return;
		}
		this.unread.set(id, { content, steered: this.busy, at: ++this.seq });
		this.sendNow(id, content);
	}

	/** agent_start: a run is active; follow its abort signal. */
	onAgentStart(signal: AbortSignal | undefined): void {
		this.detach();
		this.busy = true;
		if (signal?.aborted) this.aborting = true;
		else if (signal) {
			this.signal = signal;
			signal.addEventListener("abort", this.onAbort, { once: true });
		}
	}

	/** agent_end: the low-level loop has consumed every steer queued so far. */
	onAgentEnd(aborted: boolean): void {
		this.lastAgentEnd = ++this.seq;
		if (aborted) this.aborting = true;
	}

	/** message_start of a custom message: an answer reached the conversation. */
	onMessageStart(content: unknown): void {
		for (const [id, entry] of this.unread) {
			if (entry.content === content) {
				this.unread.delete(id);
				return;
			}
		}
	}

	/** agent_settled: resend dropped answers, then send the held ones. */
	onAgentSettled(aborted: boolean): void {
		const wasAborted = aborted || this.aborting;
		this.detach();
		this.busy = false;
		this.aborting = false;
		const again: [string, string][] = [];
		if (this.resendDropped) {
			for (const [id, entry] of this.unread) {
				if (entry.steered && (wasAborted || entry.at < this.lastAgentEnd)) again.push([id, entry.content]);
			}
		}
		const held = [...this.held];
		this.held.clear();
		for (const [id, content] of [...again, ...held]) this.deliver(id, content);
	}

	/** Answers sent and not yet seen in the conversation, by job id (for tests and diagnostics). */
	pending(): string[] {
		return [...this.unread.keys()];
	}

	private detach(): void {
		this.signal?.removeEventListener("abort", this.onAbort);
		this.signal = undefined;
	}
}
