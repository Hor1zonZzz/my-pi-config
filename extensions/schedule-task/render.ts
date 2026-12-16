/**
 * Static TUI renderers for schedule-task tools and custom firing messages.
 * All transcript rows stay static (no live countdown timers in chat scrollback)
 * so Pi's differential renderer never has to clear scrollback.
 */

import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { firstLinePreview, formatCountdown, formatLocalDateTime, formatShortLocalTime } from "./cron.ts";
import type { ScheduledTask } from "./scheduler.ts";

class ClippedLines implements Component {
	constructor(private readonly build: (width: number) => string[]) {}
	render(width: number): string[] {
		const w = Math.max(1, width);
		return this.build(w).map((line) => truncateToWidth(line, w));
	}
	invalidate(): void {}
}

function spread(left: string, right: string, width: number): string {
	const gap = width - visibleWidth(left) - visibleWidth(right);
	return gap >= 2 ? `${left}${" ".repeat(gap)}${right}` : left;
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
}

export function renderCronCreateCall(
	args: { cron?: string; delay?: string; prompt?: string; recurring?: boolean },
	theme: Theme,
): Text {
	const spec = args.cron
		? `cron="${args.cron}"`
		: args.delay
			? `delay="${args.delay}"`
			: "";
	const mode = args.recurring === false || args.delay ? "once" : "recurring";
	const preview = args.prompt ? ` "${firstLinePreview(args.prompt, 64)}"` : "";
	const line =
		theme.fg("toolTitle", theme.bold("cron_create ")) +
		theme.fg("accent", spec) +
		theme.fg("muted", ` (${mode})`) +
		theme.fg("dim", preview);
	return new Text(line, 0, 0);
}

export function renderCronCreateResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	expanded: boolean,
	theme: Theme,
): Component {
	const details = result.details as CronCreateDetails | undefined;
	if (!details?.task) {
		const text = result.content.find((c) => c.type === "text")?.text ?? "";
		return new Text(theme.fg("error", text), 0, 0);
	}
	const task = details.task;
	const spec = task.cron
		? task.cacheAligned5m
			? `${task.cron} (4m45s)`
			: task.cron
		: `delay ${task.delaySpec ?? "once"}`;
	const kind = task.recurring ? "recurring" : "one-shot";
	const nextStr = formatShortLocalTime(task.nextRunAt, task.createdAt);

	return new ClippedLines((width) => {
		const left =
			theme.fg("success", "✓ ") +
			theme.fg("accent", `#${task.id}`) +
			theme.fg("muted", ` · ${spec} · ${kind}`);
		const right = theme.fg("dim", `next ${nextStr}`);
		const lines = [spread(left, right, width)];
		lines.push(`  ${theme.fg("muted", firstLinePreview(task.prompt, Math.max(20, width - 4)))}`);
		if (expanded) {
			lines.push(`  ${theme.fg("dim", `next run: ${formatLocalDateTime(task.nextRunAt)}`)}`);
			if (task.recurring) {
				lines.push(`  ${theme.fg("dim", `expires:  ${formatLocalDateTime(task.expiresAt)}`)}`);
			}
		}
		return lines;
	});
}

export function renderCronListCall(_args: Record<string, unknown>, theme: Theme): Text {
	return new Text(theme.fg("toolTitle", theme.bold("cron_list")), 0, 0);
}

export function renderCronListResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	expanded: boolean,
	theme: Theme,
): Component {
	const details = result.details as CronListDetails | undefined;
	if (!details?.tasks) {
		const text = result.content.find((c) => c.type === "text")?.text ?? "";
		return new Text(text, 0, 0);
	}
	const tasks = details.tasks;
	const nowMs = details.nowMs ?? Date.now();
	const pending = new Set(details.pendingIds ?? []);

	if (tasks.length === 0) {
		return new Text(theme.fg("dim", "No scheduled tasks in this session."), 0, 0);
	}

	return new ClippedLines((width) => {
		const lines = [
			spread(
				theme.fg("muted", `${tasks.length} scheduled task${tasks.length === 1 ? "" : "s"}`),
				details.nowLocal ? theme.fg("dim", details.nowLocal) : "",
				width,
			),
		];
		const visible = expanded ? tasks : tasks.slice(0, 6);
		for (const t of visible) {
			const spec = t.cron ?? `once(${t.delaySpec ?? "delay"})`;
			const nextLabel = pending.has(t.id)
				? theme.fg("warning", "queued")
				: Number.isFinite(t.nextRunAt)
					? theme.fg("dim", `in ${formatCountdown(t.nextRunAt - nowMs)}`)
					: theme.fg("dim", "pending");
			const head =
				`  ${theme.fg("accent", `#${t.id}`)} ` +
				`${theme.fg("muted", spec)} ` +
				`${nextLabel} ` +
				theme.fg("text", firstLinePreview(t.prompt, Math.max(16, width - 36)));
			lines.push(head);
		}
		if (!expanded && tasks.length > visible.length) {
			lines.push(theme.fg("dim", `  … ${tasks.length - visible.length} more`));
		}
		return lines;
	});
}

export function renderCronDeleteCall(args: { id?: string }, theme: Theme): Text {
	return new Text(
		theme.fg("toolTitle", theme.bold("cron_delete ")) + theme.fg("accent", args.id ? `#${args.id}` : ""),
		0,
		0,
	);
}

export function renderCronDeleteResult(
	result: { content: { type: string; text?: string }[]; details?: unknown },
	_expanded: boolean,
	theme: Theme,
): Component {
	const details = result.details as CronDeleteDetails | undefined;
	if (details?.deleted) {
		const t = details.deleted;
		return new Text(
			theme.fg("success", "✓ Cancelled ") +
				theme.fg("accent", `#${t.id}`) +
				theme.fg("muted", ` · ${firstLinePreview(t.prompt, 80)}`),
			0,
			0,
		);
	}
	const text = result.content.find((c) => c.type === "text")?.text ?? "";
	return new Text(theme.fg("warning", text), 0, 0);
}

export const scheduledTaskMessageRenderer: MessageRenderer = (message, options, theme) => {
	const details = message.details as ScheduledMessageDetails | undefined;
	const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));

	if (!details) {
		const content = typeof message.content === "string" ? message.content : "";
		box.addChild(new Text(theme.fg("accent", "[schedule-task] ") + content, 0, 0));
		return box;
	}

	const spec = details.cron
		? details.cacheAligned5m
			? `${details.cron} · 4m45s`
			: details.cron
		: `one-shot`;
	const tag = details.trigger === "manual" ? "manual run" : details.finalFire ? "final fire" : `run #${details.runCount}`;
	const timeStr = formatShortLocalTime(details.firedAt, details.firedAt);

	box.addChild(
		new ClippedLines((width) => {
			const left =
				theme.fg("accent", "◷ ") +
				theme.bold(`#${details.id}`) +
				theme.fg("muted", `  ${spec}  ·  ${tag}`);
			const right = theme.fg("dim", timeStr);
			const lines = [spread(left, right, width)];
			if (options.expanded) {
				const raw = typeof message.content === "string" ? message.content : details.prompt;
				for (const line of raw.split("\n")) {
					lines.push(`  ${theme.fg("text", line)}`);
				}
			} else {
				lines.push(`  ${theme.fg("text", firstLinePreview(details.prompt, Math.max(20, width - 4)))}`);
			}
			return lines;
		}),
	);
	return box;
};
