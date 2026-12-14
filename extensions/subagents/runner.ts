import { spawn } from "node:child_process";

/** Token use summed over a child's assistant messages, in the shape Pi's `Usage` uses. */
export interface ChildUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface ChildProgress {
	sessionId?: string;
	/** Tool the child is running now, if any. */
	tool?: string;
	turns: number;
	usage: ChildUsage;
}

export type ChildStatus = "done" | "failed" | "aborted";

export interface ChildResult extends ChildProgress {
	status: ChildStatus;
	/** The last assistant message's text. */
	text: string;
	error?: string;
	provider?: string;
	model?: string;
}

export interface RunChildOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	onProgress?: (progress: ChildProgress) => void;
}

const KILL_GRACE_MS = 5000;
const STDERR_LIMIT = 4000;

export function emptyUsage(): ChildUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function addUsage(total: ChildUsage, usage: any): void {
	total.input += usage?.input || 0;
	total.output += usage?.output || 0;
	total.cacheRead += usage?.cacheRead || 0;
	total.cacheWrite += usage?.cacheWrite || 0;
	total.totalTokens += usage?.totalTokens || 0;
	total.cost.input += usage?.cost?.input || 0;
	total.cost.output += usage?.cost?.output || 0;
	total.cost.cacheRead += usage?.cost?.cacheRead || 0;
	total.cost.cacheWrite += usage?.cost?.cacheWrite || 0;
	total.cost.total += usage?.cost?.total || 0;
}

function messageText(message: any): string {
	if (!Array.isArray(message?.content)) return typeof message?.content === "string" ? message.content : "";
	return message.content
		.filter((block: any) => block?.type === "text" && typeof block.text === "string")
		.map((block: any) => block.text)
		.join("")
		.trim();
}

/**
 * Runs one child `pi --mode json` process to completion and folds its JSONL event
 * stream into progress updates and a final result. Aborting the signal stops the child
 * with SIGTERM, then SIGKILL after a grace period.
 */
export function runChild(options: RunChildOptions): Promise<ChildResult> {
	const state: ChildResult = { status: "done", text: "", turns: 0, usage: emptyUsage() };
	let stopReason: string | undefined;
	let settledAborted = false;
	let stderr = "";

	const progress = () => options.onProgress?.({ sessionId: state.sessionId, tool: state.tool, turns: state.turns, usage: state.usage });

	const handle = (line: string) => {
		if (!line.trim()) return;
		let event: any;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		switch (event?.type) {
			case "session":
				state.sessionId = event.id;
				progress();
				break;
			case "tool_execution_start":
				state.tool = event.toolName;
				progress();
				break;
			case "tool_execution_end":
				if (state.tool === event.toolName) state.tool = undefined;
				progress();
				break;
			case "message_end": {
				const message = event.message;
				if (message?.role !== "assistant") break;
				state.turns += 1;
				addUsage(state.usage, message.usage);
				state.provider = message.provider ?? state.provider;
				state.model = message.model ?? state.model;
				stopReason = message.stopReason;
				const text = messageText(message);
				if (text) state.text = text;
				if (message.stopReason === "error" && message.errorMessage) state.error = String(message.errorMessage);
				progress();
				break;
			}
			case "agent_settled":
				settledAborted = event.aborted === true;
				break;
		}
	};

	return new Promise((resolve) => {
		let stoppedByUs = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let buffer = "";
		let done = false;

		const child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stop = () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			stoppedByUs = true;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
		};
		const finish = (result: ChildResult) => {
			if (done) return;
			done = true;
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", stop);
			resolve(result);
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			// JSONL records end at LF only; Unicode line separators stay inside strings.
			const parts = (buffer + chunk).split("\n");
			buffer = parts.pop() ?? "";
			for (const part of parts) handle(part.replace(/\r$/, ""));
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-STDERR_LIMIT);
		});
		child.on("error", (error) => {
			finish({ ...state, tool: undefined, status: "failed", error: `Could not start pi: ${error.message}` });
		});
		child.on("close", (code, signal) => {
			if (buffer) handle(buffer);
			const result: ChildResult = { ...state, tool: undefined };
			if (stoppedByUs || settledAborted || stopReason === "aborted") {
				result.status = "aborted";
				result.error ??= "Stopped before finishing.";
			} else if (code !== 0 || signal) {
				result.status = "failed";
				result.error ??= stderr.trim() || (signal ? `pi was killed by ${signal}` : `pi exited with code ${code}`);
			} else if (stopReason === "error") {
				result.status = "failed";
			}
			finish(result);
		});

		if (options.signal?.aborted) stop();
		else options.signal?.addEventListener("abort", stop, { once: true });
	});
}
