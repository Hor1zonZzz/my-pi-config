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

export interface WaitMonitorSummary {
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
}

export type WaitSummary = WaitRunningSummary | (WaitRunningSummary & { kind: "bg" }) | WaitMonitorSummary;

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
	return [
		`Started background task ${task.id}${task.pgid ? ` (process group ${task.pgid})` : ""}.`,
		`Log: ${task.logPath}`,
		"Its exit will be reported automatically with the exit code and the end of the log; do not poll or sleep waiting for it.",
		`Stop it with \`task_stop({ id: "${task.id}" })\`, or the user can stop it with /bg stop.`,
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
	lines.push(`Stop it with \`task_stop({ id: "${task.id}" })\`, or the user can stop it with /bg stop.`);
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
		`Stop it with \`task_stop({ id: "${task.id}" })\`, or the user can stop it with /bg stop.`,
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
	const stop = `\`task_stop({ id: "${task.id}" })\``;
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

const MAX_PROGRESS_TAIL_BYTES = 8 * 1024;

function isMonitorSummary(item: WaitSummary): item is WaitMonitorSummary {
	return "kind" in item && item.kind === "mon";
}

function runningSummaryLines(running: readonly WaitSummary[], includeTail: boolean): string[] {
	const lines: string[] = [];
	let tailBudget = MAX_PROGRESS_TAIL_BYTES;
	for (const item of running) {
		const elapsed = formatDuration(item.elapsedMs);
		const delta =
			item.newLines === undefined
				? ""
				: item.newLines > 0
					? `, +${item.newLines} new line${item.newLines === 1 ? "" : "s"}`
					: ", no new output";
		if (isMonitorSummary(item)) {
			const left = formatDuration(item.remainingMs);
			const events = `${item.events} event${item.events === 1 ? "" : "s"}`;
			lines.push(
				`- ${item.id} (monitor running ${elapsed}, ${left} left, ${events}, ${item.lines} line${item.lines === 1 ? "" : "s"}${delta}): ${clip(item.description.trim().replace(/\s+/g, " "), 120)}`,
			);
			lines.push(`  stdout: ${item.logPath}`, `  stderr: ${item.stderrPath}`);
			continue;
		}
		const pgid = item.pgid ? `, pgid ${item.pgid}` : "";
		lines.push(
			`- ${item.id} (running ${elapsed}, ${item.lines} line${item.lines === 1 ? "" : "s"}${delta}${pgid}): ${clip(item.command.trim().replace(/\s*\n\s*/g, " ; "), COMMAND_CHARS)}`,
		);
		lines.push(`  Log: ${item.logPath}`);
		if (includeTail) {
			const shown = boundedTail(item.tail);
			if (shown.length > 0) {
				const body = shown.join("\n");
				const bytes = Buffer.byteLength(body);
				if (bytes <= tailBudget) {
					tailBudget -= bytes;
					lines.push(`  Output so far (last ${shown.length} line${shown.length === 1 ? "" : "s"}):`, codeBlock(body));
				} else {
					lines.push(`  Output omitted to keep progress bounded; read ${item.logPath}.`);
				}
			} else {
				lines.push("  No output so far.");
			}
		}
	}
	return lines;
}

export function waitInterruptedMessage(
	running: readonly WaitSummary[],
	reason: "user" | "aborted" | "shutdown",
): string {
	const header =
		reason === "user"
			? "Stopped waiting because a new user message arrived. Read and address the new user message first."
			: reason === "shutdown"
				? "Stopped waiting because the session is shutting down."
				: "Stopped waiting; background tasks and monitors continue running in the background.";
	if (reason === "shutdown" || running.length === 0) return header;
	const lines = [
		header,
		"",
		`Still running (${running.length}):`,
		...runningSummaryLines(running, false),
		"",
		"Call `wait` again afterwards if you still want to wait for them (remains interruptible), or end your turn and their events or exit will wake you automatically.",
	];
	return lines.join("\n");
}

export function waitTimeoutMessage(waitedMs: number, running: readonly WaitSummary[]): string {
	const lines = [
		`Wait window elapsed after ${formatDuration(waitedMs)}; ${running.length} background item${running.length === 1 ? " is" : "s are"} still running.`,
		"",
		...runningSummaryLines(running, true),
		"",
		'Call `wait` again to keep waiting, stop any stuck item with `task_stop({ id: "<id>" })`, or end your turn and its events or exit will wake you automatically.',
	];
	return lines.join("\n");
}

export function waitQueuedMessage(ids: readonly string[]): string {
	return [
		`A notification is already queued for ${ids.join(", ")}.`,
		"End this tool call (or codemode script) without calling `wait` again so Pi can deliver the queued message first.",
	].join("\n");
}

export function waitMissingMessage(id: string): string {
	if (id.startsWith("sa-")) {
		return `No background task or monitor with id ${id} in this session. For subagent jobs, use \`subagent_job({ id: "${id}", action: "wait" })\`.`;
	}
	return `No background task or monitor with id ${id} in this session.`;
}

export function taskStopMessage(id: string, state: "stopping" | "finished" | "missing"): string {
	if (state === "stopping") return `Stop requested for ${id}.`;
	if (state === "finished") return `${id} has already finished.`;
	if (id.startsWith("sa-")) {
		return `No background task or monitor with id ${id} in this session. For subagent jobs, use \`subagent_job({ id: "${id}", action: "cancel" })\`.`;
	}
	return `No background task or monitor with id ${id} in this session.`;
}

export function waitIdleMessage(
	recent?: TaskRecord | { kind: "mon"; id: string; outcome: string; logPath: string },
): string {
	if (!recent) return "No background tasks or monitors are currently running.";
	if ("kind" in recent) {
		return `No background tasks or monitors are currently running. Most recent monitor: ${recent.id} ${recent.outcome} (stdout: ${recent.logPath}).`;
	}
	return `No background tasks or monitors are currently running. Most recent task: ${recent.id} ${outcomeText(recent)} (log: ${recent.logPath}).`;
}
