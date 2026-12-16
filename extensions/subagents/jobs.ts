/**
 * Subagent jobs: one per dispatched run, whether its tool call waits for it (foreground) or not.
 * A foreground call can be moved to the background (promoted) while it waits, and a wait on a
 * job can be interrupted, so a user message never has to queue behind a working subagent.
 * Free of Pi imports so `node --test` can run it.
 */

export type JobStatus = "running" | "done" | "failed" | "aborted" | "timed out" | "cancelled";

/** Why a foreground call stopped waiting while its run kept working. */
export type PromotionReason = "user" | "abort";

export interface Job<O extends { status: string }> {
	id: string;
	agent: string;
	task: string;
	handle: string;
	status: JobStatus;
	startedAt: number;
	endedAt?: number;
	outcome?: O;
	/** A tool call waits for the answer and returns it, so it is not delivered as a message. */
	claimed: boolean;
	/** The dispatching subagent call still waits for this job. */
	foreground: boolean;
	promotedBy?: PromotionReason;
	controller: AbortController;
	done: Promise<void>;
}

export interface JobInit {
	id: string;
	agent: string;
	task: string;
	handle: string;
	foreground: boolean;
}

export interface JobHooks<O extends { status: string }> {
	/** A job nobody waits for finished (not cancelled): hand its answer to the session. */
	deliver(job: Job<O>): void;
	/** The set of running jobs changed. */
	changed(): void;
}

export type WaitEnd = "done" | "user" | "aborted";

export class Jobs<O extends { status: string }> {
	private readonly byId = new Map<string, Job<O>>();
	private readonly promoters = new Map<Job<O>, (reason: PromotionReason) => void>();
	private readonly waiters = new Set<() => void>();
	private seq = 0;
	private readonly hooks: JobHooks<O>;

	constructor(hooks: JobHooks<O>) {
		this.hooks = hooks;
	}

	nextId(): string {
		return `sa-${++this.seq}`;
	}

	get(id: string): Job<O> | undefined {
		return this.byId.get(id);
	}

	list(): Job<O>[] {
		return [...this.byId.values()];
	}

	running(): number {
		return this.list().filter((j) => j.status === "running").length;
	}

	/** Registers a started run. `run` waits for it and must resolve, never reject; its signal is the job's own. */
	add(init: JobInit, run: (signal: AbortSignal) => Promise<O>): Job<O> {
		const controller = new AbortController();
		const job: Job<O> = { ...init, status: "running", startedAt: Date.now(), claimed: init.foreground, controller, done: Promise.resolve() };
		job.done = run(controller.signal).then((outcome) => {
			job.outcome = outcome;
			job.endedAt = Date.now();
			job.status = controller.signal.aborted ? "cancelled" : (outcome.status as JobStatus);
			this.hooks.changed();
			if (!job.claimed && job.status !== "cancelled") this.hooks.deliver(job);
		});
		this.byId.set(job.id, job);
		this.hooks.changed();
		return job;
	}

	/**
	 * Waits for a foreground job until it finishes or is promoted: by promoteForeground(), by
	 * `promoteNow`, or by `signal` aborting when `promoteOnAbort` is set (otherwise an abort cancels
	 * the run). A promoted job keeps running and is delivered as a message when it finishes.
	 */
	async foreground(job: Job<O>, signal: AbortSignal | undefined, options: { promoteOnAbort: boolean; promoteNow?: PromotionReason }): Promise<{ promotedBy?: PromotionReason }> {
		if (job.status !== "running") return {};
		let promote!: (reason: PromotionReason) => void;
		const promoted = new Promise<PromotionReason>((resolve) => (promote = resolve));
		this.promoters.set(job, promote);
		const onAbort = () => (options.promoteOnAbort ? promote("abort") : job.controller.abort());
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		if (options.promoteNow) promote(options.promoteNow);
		try {
			const reason = await Promise.race([job.done.then(() => undefined), promoted]);
			// A run that finished as the promotion came still returns its answer here, and the
			// call that returns it is the only one that needs the job.
			if (job.status !== "running" || !reason) {
				job.foreground = false;
				this.byId.delete(job.id);
				return {};
			}
			job.foreground = false;
			job.claimed = false;
			job.promotedBy = reason;
			this.hooks.changed();
			return { promotedBy: reason };
		} finally {
			this.promoters.delete(job);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	/** Moves every waiting foreground call to the background; returns how many. */
	promoteForeground(reason: PromotionReason): number {
		const promoters = [...this.promoters.values()];
		for (const promote of promoters) promote(reason);
		return promoters.length;
	}

	/**
	 * Waits for a background job. Ends early, leaving it running and deliverable, when `signal`
	 * aborts or interruptWaiters() is called (a new user message).
	 */
	async wait(job: Job<O>, signal?: AbortSignal): Promise<WaitEnd> {
		if (job.status !== "running") return "done";
		if (job.foreground) throw new Error(`${job.id} is still being waited for by its subagent call.`);
		job.claimed = true;
		let wake!: () => void;
		const user = new Promise<"user">((resolve) => (wake = () => resolve("user")));
		const aborted = new Promise<"aborted">((resolve) => {
			if (signal?.aborted) resolve("aborted");
			else signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
		});
		this.waiters.add(wake);
		try {
			const end = await Promise.race([job.done.then(() => "done" as const), user, aborted]);
			if (job.status !== "running") return "done";
			job.claimed = false;
			return end;
		} finally {
			this.waiters.delete(wake);
		}
	}

	/** Ends every pending wait(); returns how many. */
	interruptWaiters(): number {
		const waiters = [...this.waiters];
		for (const wake of waiters) wake();
		return waiters.length;
	}

	/** Hands a finished job's answer to the session again (an abort dropped it). */
	redeliver(job: Job<O>): void {
		if (job.status !== "running" && job.status !== "cancelled" && !job.claimed) this.hooks.deliver(job);
	}

	async cancel(job: Job<O>): Promise<void> {
		if (job.status === "running") job.controller.abort();
		await job.done;
	}

	/** Cancels every running job and forgets them all. */
	async shutdown(): Promise<void> {
		const all = this.list();
		for (const job of all) if (job.status === "running") job.controller.abort();
		await Promise.allSettled(all.map((j) => j.done));
		this.byId.clear();
	}
}
