/**
 * Static TUI renderers for schedule-task tools and custom firing messages, in Pi's own idiom: tool rows lead with
 * the bold tool title and accent arguments, results with a success mark and muted details, and the firing message
 * uses Pi's custom-message box (customMessageBg, bold customMessageLabel, customMessageText body).
 * Transcript rows stay static (no live countdowns in chat scrollback) so Pi never has to clear scrollback.
 */

import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { describeSchedule, firstLinePreview, formatCountdown, formatLocalDateTime, formatShortLocalTime } from "./cron.ts";
import type { RunResult, RunStatus, ScheduledTask } from "./scheduler.ts";

/** Beyond this, a row shows the clock time of the next run instead of a countdown. */
const COUNTDOWN_LIMIT_MS = 6 * 60 * 60 * 1000;
/** Narrower than this, task rows drop their cadence column. */
const CADENCE_MIN_WIDTH = 56;
/** Narrower than this, task rows drop their result column. */
const HISTORY_MIN_WIDTH = 64;
/** Results a row shows. */
const HISTORY_MARKS = 6;

/** One result as a mark: ✓ ok, ✗ attention or failed request, · stopped with Escape. */
export function runMark(theme: Theme, status: RunStatus): string {
	if (status === "ok") return theme.fg("success", "✓");
	if (status === "aborted") return theme.fg("dim", "·");
	return theme.fg("error", "✗");
}

class ClippedLines implements Component {
	private readonly build: (width: number) => string[];
	constructor(build: (width: number) => string[]) {
		this.build = build;
	}
	render(width: number): string[] {
		const w = Math.max(1, width);
		return this.build(w).map((line) => truncateToWidth(line, w));
	}
	invalidate(): void {}
}

/** `left` and `right` on one line, `right` flush with the edge when both fit. */
export function spread(left: string, right: string, width: number): string {
	const gap = width - visibleWidth(left) - visibleWidth(right);
	return gap >= 1 ? `${left}${" ".repeat(gap)}${right}` : truncateToWidth(left, width);
}

/** When a task runs next: "queued", "in 4m12s", or its clock time once it is hours away. */
export function whenLabel(task: ScheduledTask, pending: boolean, now: number): { text: string; tone: "warning" | "muted" | "dim" } {
	if (pending) return { text: "queued", tone: "warning" };
	if (!Number.isFinite(task.nextRunAt)) return { text: "pending", tone: "dim" };
	const delta = task.nextRunAt - now;
	if (delta >= COUNTDOWN_LIMIT_MS) return { text: formatShortLocalTime(task.nextRunAt, now), tone: "muted" };
	return { text: `in ${formatCountdown(delta)}`, tone: "muted" };
}

export interface TaskRowColumns {
	/** Width of the prompt column: the longest prompt, or what is left of the row. */
	readonly prompt: number;
	/** Width of the cadence column, or 0 to leave it out. */
	readonly cadence: number;
	/** Width of the result column (one cell per mark), or 0 to leave it out. */
	readonly history: number;
	readonly when: number;
}

/** Gap between columns. */
const GAP = 3;

/**
 * Column widths shared by every row of one list. The cadence and time columns follow the longest prompt rather
 * than the right edge, so they stay next to the text they describe in a wide terminal.
 */
export function taskRowColumns(
	tasks: readonly ScheduledTask[],
	pending: (id: string) => boolean,
	now: number,
	width: number,
	indent = 2,
	history?: (id: string) => readonly RunResult[],
): TaskRowColumns {
	const cadence = width >= CADENCE_MIN_WIDTH ? Math.min(16, Math.max(0, ...tasks.map((t) => visibleWidth(describeSchedule(t))))) : 0;
	const marks = history && width >= HISTORY_MIN_WIDTH ? Math.min(HISTORY_MARKS, Math.max(0, ...tasks.map((t) => history(t.id).length))) : 0;
	const when = Math.min(14, Math.max(0, ...tasks.map((t) => visibleWidth(whenLabel(t, pending(t.id), now).text))));
	const room = width - indent - (cadence > 0 ? cadence + GAP : 0) - (marks > 0 ? marks + GAP : 0) - when - GAP - 1;
	const longest = Math.max(8, ...tasks.map((t) => visibleWidth(firstLinePreview(t.prompt, 500))));
	return { prompt: Math.max(8, Math.min(longest, room)), cadence, history: marks, when };
}

/**
 * One task as a list row: `prefix` (cursor or indent), the prompt, then the cadence, the latest results (newest
 * last) and the next run. `selected` paints the prompt in the accent colour, as Pi's selectors do.
 */
export function taskRow(
	theme: Theme,
	task: ScheduledTask,
	options: {
		prefix: string;
		selected: boolean;
		pending: boolean;
		now: number;
		width: number;
		columns: TaskRowColumns;
		history?: readonly RunResult[];
	},
): string {
	const { prefix, selected, pending, now, width, columns } = options;
	const recent = columns.history > 0 ? (options.history ?? []).slice(-columns.history) : [];
	const historyText =
		columns.history > 0
			? `${" ".repeat(columns.history - recent.length)}${recent.map((r) => runMark(theme, r.status)).join("")}${" ".repeat(GAP)}`
			: "";
	const when = whenLabel(task, pending, now);
	const whenText = theme.fg(when.tone, when.text.padStart(columns.when));
	const cadenceText = columns.cadence > 0 ? `${theme.fg("muted", describeSchedule(task).padEnd(columns.cadence).slice(0, columns.cadence))}${" ".repeat(GAP)}` : "";
	const preview = firstLinePreview(task.prompt, columns.prompt);
	const prompt = selected ? theme.fg("accent", preview) : theme.fg("text", preview);
	const pad = " ".repeat(Math.max(0, columns.prompt - visibleWidth(preview)) + GAP);
	return truncateToWidth(`${prefix}${prompt}${pad}${cadenceText}${historyText}${whenText}`, width);
}

export interface CronCreateDetails {
	readonly task?: ScheduledTask;
	readonly nowLocal?: string;
	readonly error?: string;
}

export interface CronListDetails {
	readonly tasks?: ScheduledTask[];
	readonly pendingIds?: string[];
	readonly nowMs?: number;
	readonly nowLocal?: string;
}

export interface CronDeleteDetails {
	readonly deleted?: ScheduledTask;
	readonly notFoundId?: string;
}

export interface ScheduledMessageDetails {
	readonly id: string;
	readonly cron?: string;
	readonly delaySpec?: string;
	readonly recurring: boolean;
	readonly cacheAligned5m: boolean;
	readonly prompt: string;
	readonly runCount: number;
	readonly trigger: "scheduled" | "manual";
	readonly finalFire: boolean;
	readonly firedAt: number;
	/** How the task's previous run ended, when it has one. */
	readonly previous?: RunStatus;
}

function toolTitle(theme: Theme, name: string): string {
	return theme.fg("toolTitle", theme.bold(name));
}

function errorText(result: { content: { type: string; text?: string }[] }, theme: Theme, tone: "error" | "warning" = "error"): Text {
	const text = result.content.find((c) => c.type === "text")?.text ?? "";
	return new Text(theme.fg(tone, text), 0, 0);
}

export function renderCronCreateCall(
	args: { cron?: string; delay?: string; prompt?: string; recurring?: boolean },
	theme: Theme,
): Component {
	const cadence = args.cron
		? args.recurring === false
			? `once at ${args.cron}`
			: describeSchedule({ cron: args.cron })
		: args.delay
			? `once in ${args.delay}`
			: "";
	return new ClippedLines((width) => {
		const head = `${toolTitle(theme, "cron_create")} ${theme.fg("accent", cadence)}`;
		const budget = width - visibleWidth(head) - 3;
		const prompt = args.prompt && budget >= 8 ? theme.fg("muted", ` · ${firstLinePreview(args.prompt, budget)}`) : "";
		return [head + prompt];
	});
}

export function renderCronCreateResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	expanded: boolean,
	theme: Theme,
): Component {
	const details = result.details as CronCreateDetails | undefined;
	if (!details?.task) return errorText(result, theme);
	const task = details.task;
	return new ClippedLines(() => {
		const next = formatShortLocalTime(task.nextRunAt, task.createdAt);
		const bits = [describeSchedule(task), `next ${next}`, task.recurring ? `expires ${formatShortLocalTime(task.expiresAt, task.createdAt)}` : "removed after it runs"];
		const lines = [`${theme.fg("success", "✓ Scheduled")}${theme.fg("muted", ` · ${bits.join(" · ")}`)}${theme.fg("dim", ` · #${task.id}`)}`];
		if (expanded) {
			lines.push(theme.fg("dim", `  ${task.cron ?? `delay ${task.delaySpec ?? ""}`}${task.cacheAligned5m ? " · runs 4m45s after the last model request to keep the prompt cache warm" : ""}`));
			lines.push(theme.fg("dim", `  next run ${formatLocalDateTime(task.nextRunAt)}`));
			for (const line of task.prompt.split("\n")) lines.push(`  ${theme.fg("muted", line)}`);
		}
		return lines;
	});
}

export function renderCronListCall(_args: Record<string, unknown>, theme: Theme): Text {
	return new Text(toolTitle(theme, "cron_list"), 0, 0);
}

export function renderCronListResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	expanded: boolean,
	theme: Theme,
): Component {
	const details = result.details as CronListDetails | undefined;
	if (!details?.tasks) return errorText(result, theme, "warning");
	const tasks = details.tasks;
	const nowMs = details.nowMs ?? Date.now();
	const pending = new Set(details.pendingIds ?? []);
	if (tasks.length === 0) return new Text(theme.fg("muted", "No scheduled tasks"), 0, 0);

	return new ClippedLines((width) => {
		const visible = expanded ? tasks : tasks.slice(0, 6);
		const columns = taskRowColumns(visible, (id) => pending.has(id), nowMs, width);
		const lines = [theme.fg("muted", `${tasks.length} scheduled`)];
		for (const t of visible) {
			lines.push(taskRow(theme, t, { prefix: "  ", selected: false, pending: pending.has(t.id), now: nowMs, width, columns }));
		}
		if (!expanded && tasks.length > visible.length) lines.push(theme.fg("dim", `  … ${tasks.length - visible.length} more`));
		return lines;
	});
}

export function renderCronDeleteCall(args: { id?: string }, theme: Theme): Text {
	return new Text(`${toolTitle(theme, "cron_delete")} ${theme.fg("accent", args.id ? `#${args.id}` : "")}`, 0, 0);
}

export function renderCronDeleteResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	_expanded: boolean,
	theme: Theme,
): Component {
	const details = result.details as CronDeleteDetails | undefined;
	if (!details?.deleted) return errorText(result, theme, "warning");
	const t = details.deleted;
	return new ClippedLines((width) => [
		`${theme.fg("success", "✓ Cancelled")}${theme.fg("muted", ` · ${firstLinePreview(t.prompt, Math.max(8, width - 14))}`)}`,
	]);
}

export const scheduledTaskMessageRenderer: MessageRenderer = (message, options, theme) => {
	const details = message.details as ScheduledMessageDetails | undefined;
	const box = new Box(options.outputPad ?? 1, 1, (text) => theme.bg("customMessageBg", text));
	const label = (text: string) => theme.fg("customMessageLabel", theme.bold(text));

	if (!details) {
		const content = typeof message.content === "string" ? message.content : "";
		box.addChild(new Text(`${label("◷ Scheduled task")}\n${theme.fg("customMessageText", content)}`, 0, 0));
		return box;
	}

	const tag = details.trigger === "manual" ? "run now" : details.finalFire ? "last run" : details.recurring ? `run ${details.runCount}` : "reminder";
	const cadence = describeSchedule(details);
	const time = formatShortLocalTime(details.firedAt, details.firedAt);

	box.addChild(
		new ClippedLines((width) => {
			const previous = details.previous ? `${theme.fg("muted", " · last ")}${runMark(theme, details.previous)}` : "";
			const lines = [spread(`${label("◷ Scheduled task")}${theme.fg("muted", ` · ${cadence} · ${tag}`)}${previous}`, theme.fg("dim", time), width)];
			if (options.expanded) {
				const raw = typeof message.content === "string" ? message.content : details.prompt;
				for (const line of raw.split("\n")) lines.push(theme.fg("customMessageText", line));
				lines.push(theme.fg("dim", `#${details.id}${details.cron ? ` · ${details.cron}` : ""} · ${formatLocalDateTime(details.firedAt)}`));
			} else {
				lines.push(theme.fg("customMessageText", firstLinePreview(details.prompt, Math.max(20, width))));
			}
			return lines;
		}),
	);
	return box;
};
