import { constants } from "node:os";

export const TAIL_LINES = 30;
export const DEFAULT_WAIT_TIMEOUT_MS = 270_000;
export const MIN_WAIT_TIMEOUT_MS = 1_000;
export const MAX_WAIT_TIMEOUT_MS = 600_000;
const TAIL_LINE_CHARS = 300;
const TAIL_BYTES = 4 * 1024;
const COMMAND_CHARS = 500;

export type TaskStatus = "running" | "exited" | "stopped" | "failed";
export type StopReason = "user" | "shutdown" | "timeout";
export type PromotionReason = "timeout" | "user";

export interface WaitRunningSummary {
	id: string;
	command: string;
	pgid?: number;
	logPath: string;
	elapsedMs: number;
	lines: number;
	newLines?: number;
	tail: string[];
}

export interface TaskRecord {
	id: string;
	command: string;
	cwd: string;
	sessionId: string;
	logPath: string;
	pgid?: number;
	startedAt: number;
	endedAt?: number;
	status: TaskStatus;
	exitCode?: number;
	signal?: string;
	stopReason?: StopReason;
	error?: string;
	lines: number;
	/** Set when a `bash` call was moved to the background after running this long. */
	promotedAfterMs?: number;
	/** Why a foreground `bash` command was moved to the background. */
	promotedBy?: PromotionReason;
	/** The `bash` call's timeout in seconds, which still applies in the background. */
	timeout?: number;
	/**
	 * Set for a non-shell tool call (such as `grep`) that moved to the background. It has no
	 * process group; `command` describes the call and the log receives its result text.
	 */
	tool?: string;
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Shells report a signal-terminated command as 128 + the signal number. */
export function signalFromExitCode(exitCode: number | undefined): string | undefined {
	if (exitCode === undefined || exitCode <= 128) return undefined;
	const number = exitCode - 128;
	return Object.entries(constants.signals).find(([, value]) => value === number)?.[0];
}

export function firstLine(command: string, max = 80): string {
	const lines = command.trim().split("\n");
	const line = lines[0] ?? "";
	const more = lines.length > 1 ? " …" : "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : `${line}${more}`;
}

export function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function codeBlock(text: string): string {
	const longestRun = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(longestRun + 1);
	return `${fence}text\n${text}\n${fence}`;
}

export function boundedTail(lines: readonly string[]): string[] {
	const selected: string[] = [];
	let bytes = 0;
	for (let index = lines.length - 1; index >= 0 && selected.length < TAIL_LINES; index--) {
		const line = clip(lines[index], TAIL_LINE_CHARS);
		bytes += Buffer.byteLength(line) + 1;
		if (bytes > TAIL_BYTES) break;
		selected.unshift(line);
	}
	return selected;
}

export function outcomeText(task: TaskRecord): string {
	if (task.status === "running") return "is running";
	if (task.status === "failed") return `failed to run: ${task.error ?? "unknown error"}`;
	if (task.status === "stopped") {
		if (task.stopReason === "timeout") return `was killed by its ${task.timeout}-second timeout`;
		return task.stopReason === "user" ? "was stopped by the user" : "was stopped";
	}
	if (task.signal) return `was terminated by ${task.signal} (exit ${task.exitCode})`;
	if (task.tool) return "finished";
	return `exited with code ${task.exitCode}`;
}

/** How a task's command line is labelled: a shell command, or a tool call such as `grep`. */
function commandLabel(task: Pick<TaskRecord, "tool">): string {
	return task.tool ? "Call" : "Command";
}

export function completionMessage(task: TaskRecord, tail: readonly string[]): string {
	const elapsed = formatDuration((task.endedAt ?? task.startedAt) - task.startedAt);
	const lines = [
		`Background task ${task.id}${task.tool ? ` (${task.tool})` : ""} ${outcomeText(task)} after ${elapsed}.`,
		"",
		`${commandLabel(task)}: ${clip(task.command.trim().replace(/\s*\n\s*/g, " ; "), COMMAND_CHARS)}`,
		`Working directory: ${task.cwd}`,
		`Log: ${task.logPath} (${task.lines} line${task.lines === 1 ? "" : "s"})`,
	];
	const shown = boundedTail(tail);
	if (shown.length > 0) {
		const firstShown = task.lines - shown.length + 1;
		lines.push(
			"",
			`Last ${shown.length} line${shown.length === 1 ? "" : "s"} (from line ${firstShown}):`,
			codeBlock(shown.join("\n")),
		);
	} else {
		lines.push("", task.tool ? "The call returned no text." : "The command produced no output.");
	}
	return lines.join("\n");
}

export function startedMessage(task: TaskRecord): string {
	const stop = task.pgid
		? `Stop it with \`kill -- -${task.pgid}\` (signals the whole process group).`
		: "Its process group ID was not reported yet; it can be stopped with the user's /bg command.";
	return [
		`Started background task ${task.id}${task.pgid ? ` (process group ${task.pgid})` : ""}.`,
		`Log: ${task.logPath}`,
		"Its exit will be reported automatically with the exit code and the end of the log; do not poll or sleep waiting for it.",
		stop,
	].join("\n");
}

/** The `bash` result for a command that is still running and continues in the background. */
export function promotedMessage(task: TaskRecord, tail: readonly string[]): string {
	const after = formatDuration(task.promotedAfterMs ?? 0);
	if (task.tool) return promotedToolMessage(task, after);
	const pgid = task.pgid ? ` (process group ${task.pgid})` : "";
	const lines =
		task.promotedBy === "user"
			? [
					`The command was moved to the background after ${after} because a new user message arrived, and continues as background task ${task.id}${pgid}.`,
					"Read and address the new user message first.",
					`After answering, if your next step still depends on ${task.id}, call \`wait({ id: "${task.id}" })\` to resume waiting (it remains interruptible if the user sends another message); otherwise continue other work or end your turn and its exit will wake you automatically.`,
				]
			: [`The command was still running after ${after}, so it continues as background task ${task.id}${pgid}.`];
	lines.push(
		`Log: ${task.logPath} (complete output from the start; ${task.lines} line${task.lines === 1 ? "" : "s"} so far)`,
		"Its exit will be reported automatically with the exit code and the end of the log; do not sleep or poll in bash waiting for it.",
	);
	if (task.timeout !== undefined) lines.push(`It is still killed when its ${task.timeout}-second timeout expires.`);
	lines.push(
		task.pgid
			? `Stop it with \`kill -- -${task.pgid}\` (signals the whole process group).`
			: "Its process group ID is unknown; the user can stop it with /bg stop.",
	);
	const shown = boundedTail(tail);
	if (shown.length > 0) {
		lines.push("", `Output so far (last ${shown.length} line${shown.length === 1 ? "" : "s"}):`, codeBlock(shown.join("\n")));
	} else {
		lines.push("", "No output so far.");
	}
	return lines.join("\n");
}

/** The result of a non-shell tool call (such as `grep`) that is still running and continues in the background. */
function promotedToolMessage(task: TaskRecord, after: string): string {
	const lines =
		task.promotedBy === "user"
			? [
					`The ${task.tool} call was moved to the background after ${after} because a new user message arrived, and continues as background task ${task.id}.`,
					"Read and address the new user message first.",
					`After answering, if your next step still depends on ${task.id}, call \`wait({ id: "${task.id}" })\`; otherwise continue other work or end your turn and its result will wake you automatically.`,
				]
			: [
					`The ${task.tool} call was still running after ${after}, so it continues as background task ${task.id}.`,
					`Continue with work that does not need its result, call \`wait({ id: "${task.id}" })\` when your next step depends on it, or end your turn.`,
				];
	lines.push(
		`Its result will be reported automatically when it finishes and written to ${task.logPath}. Do not repeat the call or poll for it.`,
		"The user can stop it with /bg stop.",
	);
	return lines.join("\n");
}

/** Tones for compact list states, mapped to theme colors by the UI. */
export type StateTone = "running" | "success" | "error" | "muted";

/** A compact outcome for the task list. */
export function shortOutcome(task: TaskRecord): { text: string; tone: StateTone } {
	if (task.status === "running") return { text: "running", tone: "running" };
	if (task.status === "failed") return { text: "failed", tone: "error" };
	if (task.stopReason === "timeout") return { text: "timeout", tone: "error" };
	if (task.status === "stopped") return { text: "stopped", tone: "muted" };
	if (task.signal) return { text: task.signal, tone: "muted" };
	if (task.tool) return { text: "done", tone: "success" };
	return { text: `exit ${task.exitCode}`, tone: task.exitCode === 0 ? "success" : "error" };
}

/**
 * The periodic reminder for a task still running. `newLines` is the output added since the
 * previous reminder (or since the start), so a stalled task is visible at a glance.
 */
export function checkMessage(
	task: TaskRecord,
	elapsedMs: number,
	lineCount: number,
	/** Lines added since the previous reminder; undefined for the first one. */
	newLines: number | undefined,
	tail: readonly string[],
): string {
	const elapsed = formatDuration(elapsedMs);
	const progress =
		newLines === undefined
			? ""
			: newLines > 0
				? ` (${newLines} new line${newLines === 1 ? "" : "s"} since the last check)`
				: " (no new output since the last check)";
	const stop = task.pgid ? `\`kill -- -${task.pgid}\`` : "the user's /bg stop";
	const lines = [
		`Background task ${task.id} is still running after ${elapsed}${progress}.`,
		`Check that it is progressing as expected. If it is stuck, failing, or no longer needed, stop it with ${stop} and adjust; if it looks fine, say so in one line and continue. Its exit is still reported automatically, so do not poll or sleep waiting for it.`,
		"",
		`${commandLabel(task)}: ${clip(task.command.trim().replace(/\s*\n\s*/g, " ; "), COMMAND_CHARS)}`,
		`Log: ${task.logPath} (${lineCount} line${lineCount === 1 ? "" : "s"} so far)`,
	];
	const shown = boundedTail(tail);
	if (shown.length > 0) {
		lines.push("", `Last ${shown.length} line${shown.length === 1 ? "" : "s"}:`, codeBlock(shown.join("\n")));
	} else {
		lines.push("", "No output so far.");
	}
	return lines.join("\n");
}

const PREVIEW_LINE_CHARS = 240;

/** The last `count` lines, clipped for message details that renderers show without parsing content. */
export function previewLines(lines: readonly string[], count: number): string[] {
	return lines.slice(-count).map((line) => clip(line, PREVIEW_LINE_CHARS));
}

function runningSummaryLines(running: readonly WaitRunningSummary[], includeTail: boolean): string[] {
	const lines: string[] = [];
	for (const task of running) {
		const elapsed = formatDuration(task.elapsedMs);
		const delta =
			task.newLines === undefined
				? ""
				: task.newLines > 0
					? `, +${task.newLines} new line${task.newLines === 1 ? "" : "s"}`
					: ", no new output";
		const pgid = task.pgid ? `, pgid ${task.pgid}` : "";
		lines.push(
			`- ${task.id} (running ${elapsed}, ${task.lines} line${task.lines === 1 ? "" : "s"}${delta}${pgid}): ${clip(task.command.trim().replace(/\s*\n\s*/g, " ; "), COMMAND_CHARS)}`,
		);
		lines.push(`  Log: ${task.logPath}`);
		if (includeTail) {
			const shown = boundedTail(task.tail);
			if (shown.length > 0) {
				lines.push(`  Output so far (last ${shown.length} line${shown.length === 1 ? "" : "s"}):`, codeBlock(shown.join("\n")));
			} else {
				lines.push("  No output so far.");
			}
		}
	}
	return lines;
}

export function waitInterruptedMessage(
	running: readonly WaitRunningSummary[],
	reason: "user" | "aborted" | "shutdown",
): string {
	const header =
		reason === "user"
			? "Stopped waiting because a new user message arrived. Read and address the new user message first."
			: "Stopped waiting; background tasks continue running in the background.";
	if (running.length === 0) return header;
	const lines = [
		header,
		"",
		`Still running (${running.length}):`,
		...runningSummaryLines(running, false),
		"",
		"Call `wait` again afterwards if you still want to wait for them (remains interruptible), or end your turn and their exit will wake you automatically.",
	];
	return lines.join("\n");
}

export function waitTimeoutMessage(waitedMs: number, running: readonly WaitRunningSummary[]): string {
	const lines = [
		`Wait window elapsed after ${formatDuration(waitedMs)}; ${running.length} background task${running.length === 1 ? " is" : "s are"} still running.`,
		"",
		...runningSummaryLines(running, true),
		"",
		"Call `wait` again to keep waiting, stop any stuck task with `kill -- -<pgid>`, or end your turn and its exit will wake you automatically.",
	];
	return lines.join("\n");
}

export function waitIdleMessage(recent?: TaskRecord): string {
	if (!recent) return "No background tasks are currently running.";
	return `No background tasks are currently running. Most recent task: ${recent.id} ${outcomeText(recent)} (log: ${recent.logPath}).`;
}
