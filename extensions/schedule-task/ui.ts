/**
 * Interactive Pi TUI components for schedule-task, drawn the way Pi's own selectors are (see /model):
 * 1. ScheduleWidgetBar — one quiet line below the editor (ctx.ui.setWidget, so it does not collide with
 *    background-task's ctx.ui.setFooter); a click opens /cron.
 * 2. SchedulePanel — the /cron manager. It takes the editor's place like Pi's selectors: border rules above and
 *    below, an accent → cursor, muted secondary text, and a dim key-hint line. Keyboard (↑/↓ or j/k, Enter,
 *    X/d/Delete twice, Esc or q) works everywhere; in fullscreen mode rows and the key hints are also clickable,
 *    a double click runs a task, and the wheel moves the selection.
 */

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	isKeyRelease,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { firstLinePreview, formatShortLocalTime } from "./cron.ts";
import {
	computeListWindow,
	hitTestRegions,
	isCompactPanel,
	maxVisibleTasksForRows,
	moveSelection,
	type OverlayHitAction,
	type OverlayHitRegion,
	resolveClickAction,
	resolveSelection,
} from "./hit-test.ts";
import { spread, taskRow, taskRowColumns, whenLabel } from "./render.ts";
import type { ScheduledTask } from "./scheduler.ts";

const TICK_MS = 1000;
const KEY_NAMES: Record<string, string> = { escape: "Esc", enter: "Enter", return: "Enter", up: "↑", down: "↓", delete: "Del" };

/** The first key bound to `id`, formatted like Pi's hints ("Enter", "Esc"), or `fallback`. */
function keyLabel(keybindings: KeybindingsManager, id: string, fallback: string): string {
	let key = fallback;
	try {
		const keys = (keybindings as unknown as { getKeys?: (id: string) => string[] }).getKeys?.(id);
		if (keys?.[0]) key = keys[0];
	} catch {
		// Fall back to the default key.
	}
	return key
		.split("+")
		.map((part) => KEY_NAMES[part] ?? part.charAt(0).toUpperCase() + part.slice(1))
		.join("+");
}

export interface ScheduleWidgetSource {
	list(): ScheduledTask[];
	isPending(id: string): boolean;
	pendingCount(): number;
	onOpenPanel(): void;
}

/**
 * One line below the editor while at least one task exists: the next task and when it runs, and how many are
 * scheduled. Never takes keyboard focus; a click opens /cron.
 */
export class ScheduleWidgetBar implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly source: ScheduleWidgetSource;
	private timer: ReturnType<typeof setInterval> | undefined;
	private lastSignature = "";
	private pressed = false;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(tui: TUI, theme: Theme, source: ScheduleWidgetSource) {
		this.tui = tui;
		this.theme = theme;
		this.source = source;
		this.timer = setInterval(() => {
			const sig = this.computeSignature(Date.now());
			if (sig !== this.lastSignature) {
				this.lastSignature = sig;
				this.invalidate();
				this.tui.requestRender();
			}
		}, TICK_MS);
	}

	private computeSignature(now: number): string {
		const tasks = this.source.list();
		if (tasks.length === 0) return "empty";
		const next = tasks[0];
		return `${tasks.length}:${this.source.pendingCount()}:${next.id}:${whenLabel(next, this.source.isPending(next.id), now).text}:${this.pressed}`;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		if (event.type === "press") {
			this.pressed = true;
			this.invalidate();
			return { handled: true, render: true };
		}
		if (event.type === "release") {
			if (!this.pressed) return undefined;
			this.pressed = false;
			this.invalidate();
			return { handled: true, render: true };
		}
		if (event.type === "click") {
			this.pressed = false;
			this.invalidate();
			this.source.onOpenPanel();
			return { handled: true, render: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		const now = Date.now();
		const sig = this.computeSignature(now);
		if (this.cachedLines && this.cachedWidth === w && sig === this.lastSignature) return this.cachedLines;
		this.lastSignature = sig;
		this.cachedWidth = w;

		const tasks = this.source.list();
		if (tasks.length === 0) {
			this.cachedLines = [];
			return this.cachedLines;
		}
		const th = this.theme;
		const next = tasks[0];
		const when = whenLabel(next, this.source.isPending(next.id), now);
		const queued = this.source.pendingCount();
		const tone = this.pressed ? "accent" : "dim";
		const queuedText = queued > 0 ? th.fg("warning", `${queued} queued`) + th.fg("dim", " · ") : "";
		const head = th.fg(tone, "◷ ");
		const whenText = ` ${th.fg(when.tone === "warning" ? "warning" : "dim", when.text)}`;
		// The next task's prompt matters most: the right side shrinks before the prompt does.
		const rights = [`${tasks.length} scheduled · /cron`, `${tasks.length} · /cron`, ""];
		let line = "";
		for (const label of rights) {
			const right = label ? queuedText + th.fg(tone, label) : "";
			const budget = w - visibleWidth(head) - visibleWidth(whenText) - visibleWidth(right) - 2;
			if (budget < 12 && label) continue;
			const prompt = th.fg("muted", firstLinePreview(next.prompt, Math.max(4, budget)));
			line = spread(`${head}${prompt}${whenText}`, right, w);
			break;
		}
		this.cachedLines = [truncateToWidth(line, w)];
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}
}

export type SchedulePanelResult = { readonly action: "run"; readonly id: string } | undefined;

export interface SchedulePanelActions {
	list(): ScheduledTask[];
	isPending(id: string): boolean;
	deleteTask(id: string): boolean;
}

type Notice = { readonly text: string; readonly tone: "success" | "warning" };

/** The /cron manager, shown in the editor's place like Pi's built-in selectors. */
export class SchedulePanel implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly actions: SchedulePanelActions;
	private readonly done: (result: SchedulePanelResult) => void;
	/** Selection is tracked by task ID: the list re-sorts by nextRunAt every tick while the panel is open. */
	private selectedId: string | undefined;
	/** Row of the selected task at its last resolution; used to pick a neighbour when the task disappears. */
	private selectedRow = 0;
	/** The task a first delete press armed; a second press on the same task cancels it. */
	private armedId: string | undefined;
	private notice: Notice | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private hitRegions: OverlayHitRegion[] = [];
	private pressedAction?: OverlayHitAction;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		actions: SchedulePanelActions,
		done: (result: SchedulePanelResult) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.actions = actions;
		this.done = done;
		this.timer = setInterval(() => {
			this.invalidate();
			this.tui.requestRender();
		}, TICK_MS);
	}

	private close(result: SchedulePanelResult = undefined): void {
		this.dispose();
		this.done(result);
	}

	private rows(): number {
		return this.tui.terminal.rows || 24;
	}

	/** Resolve the selected task's current row in `tasks` (falling back to the same row, clamped). */
	private resolveSelectedRow(tasks: readonly ScheduledTask[]): number {
		const { row, id } = resolveSelection(
			tasks.map((t) => t.id),
			this.selectedId,
			this.selectedRow,
		);
		this.selectedId = id;
		this.selectedRow = Math.max(0, row);
		return row;
	}

	private select(tasks: readonly ScheduledTask[], row: number): void {
		const task = tasks[row];
		if (!task) return;
		if (task.id !== this.selectedId) this.armedId = undefined;
		this.selectedId = task.id;
		this.selectedRow = row;
	}

	/**
	 * The task the highlighted row shows, or undefined when it has disappeared since the last render (fired or
	 * deleted): actions must not hit a fallback row the user has not seen highlighted.
	 */
	private highlightedTask(tasks: readonly ScheduledTask[]): ScheduledTask | undefined {
		const task = this.selectedId === undefined ? undefined : tasks.find((t) => t.id === this.selectedId);
		if (!task) {
			this.resolveSelectedRow(tasks);
			this.refresh();
		}
		return task;
	}

	private refresh(): void {
		this.invalidate();
		this.tui.requestRender();
	}

	/** First press arms the highlighted task; a second press on the same task cancels it. */
	private deletePressed(tasks: readonly ScheduledTask[]): void {
		const target = this.highlightedTask(tasks);
		if (!target) return;
		if (this.armedId !== target.id) {
			this.armedId = target.id;
			this.notice = undefined;
			this.refresh();
			return;
		}
		this.armedId = undefined;
		if (this.actions.deleteTask(target.id)) {
			this.notice = { text: `Deleted ${firstLinePreview(target.prompt, 60)}`, tone: "success" };
			// The deleted selection falls back to the task now at the same row on the next resolution.
			this.selectedId = undefined;
		}
		this.refresh();
	}

	private runHighlighted(tasks: readonly ScheduledTask[]): void {
		const target = this.highlightedTask(tasks);
		if (target) this.close({ action: "run", id: target.id });
	}

	private executeAction(action: OverlayHitAction, clickCount = 1): void {
		const tasks = this.actions.list();
		switch (action.kind) {
			case "close":
			case "footer-close":
				this.close(undefined);
				return;
			case "row":
			case "run":
			case "delete": {
				const row = tasks.findIndex((t) => t.id === action.taskId);
				if (row < 0) return;
				const wasSelected = tasks[row].id === this.selectedId;
				this.select(tasks, row);
				this.notice = undefined;
				if (action.kind === "run" || (wasSelected && clickCount >= 2)) {
					this.close({ action: "run", id: action.taskId });
					return;
				}
				if (action.kind === "delete") {
					this.deletePressed(tasks);
					return;
				}
				this.refresh();
				return;
			}
			case "footer-run":
				this.runHighlighted(tasks);
				return;
			case "footer-delete":
				this.deletePressed(tasks);
				return;
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const tasks = this.actions.list();
		if (event.type === "wheel" && event.wheelDelta) {
			if (tasks.length === 0) return { handled: true, render: false };
			const current = this.resolveSelectedRow(tasks);
			const next = moveSelection(current, event.wheelDelta < 0 ? -1 : 1, tasks.length, false);
			if (next === current) return { handled: true, render: false };
			this.select(tasks, next);
			this.notice = undefined;
			this.invalidate();
			return { handled: true, render: true };
		}
		if (event.button !== "left") return undefined;
		if (event.type === "press") {
			this.pressedAction = hitTestRegions(this.hitRegions, event.x, event.y);
			return { handled: true, focus: true, render: false };
		}
		if (event.type === "click") {
			const hit = resolveClickAction(this.pressedAction, this.hitRegions, event.x, event.y);
			this.pressedAction = undefined;
			if (hit) this.executeAction(hit, event.clickCount ?? 1);
			return { handled: true, render: true };
		}
		return undefined;
	}

	handleInput(data: string): void {
		// The panel opens on the Enter that submits /cron; its key release (Kitty keyboard protocol) must not run a task.
		if (isKeyRelease(data)) return;
		const tasks = this.actions.list();
		if (this.keybindings.matches(data, "tui.select.cancel") || data === "q" || data === "Q") {
			this.close(undefined);
			return;
		}
		if (tasks.length === 0) return;
		const isDelete = data === "x" || data === "X" || data === "d" || data === "D" || matchesKey(data, "delete");
		if (!isDelete) this.armedId = undefined;

		if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
			this.select(tasks, moveSelection(this.resolveSelectedRow(tasks), -1, tasks.length, true));
			this.notice = undefined;
			this.refresh();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
			this.select(tasks, moveSelection(this.resolveSelectedRow(tasks), 1, tasks.length, true));
			this.notice = undefined;
			this.refresh();
			return;
		}
		// Only Enter runs a task: a letter typed while the panel unexpectedly has focus must not start one.
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			this.runHighlighted(tasks);
			return;
		}
		if (isDelete) {
			this.deletePressed(tasks);
			return;
		}
		this.refresh();
	}

	/** The line under the list: a notice, the delete confirmation, or the selected task's details. */
	private detailLine(task: ScheduledTask | undefined, now: number): string {
		const th = this.theme;
		if (this.notice) {
			const mark = this.notice.tone === "success" ? th.fg("success", "✓ ") : "";
			return `   ${mark}${th.fg("muted", this.notice.text)}`;
		}
		if (!task) return "";
		if (this.armedId === task.id) {
			return `   ${th.fg("warning", "Press X again to delete this task")}`;
		}
		const bits = [
			`#${task.id}`,
			task.cron ? (task.cacheAligned5m ? `${task.cron} · 4m45s after the last request` : task.cron) : `once, ${task.delaySpec ?? "delay"}`,
			task.runCount > 0 ? `ran ${task.runCount}×` : "not run yet",
			task.recurring ? `expires ${formatShortLocalTime(task.expiresAt, now)}` : "removed after it runs",
		];
		return `   ${th.fg("muted", bits.join(" · "))}`;
	}

	render(width: number): string[] {
		const w = Math.max(20, width);
		if (this.cachedLines && this.cachedWidth === w) return this.cachedLines;

		const th = this.theme;
		const now = Date.now();
		const tasks = this.actions.list();
		const compact = isCompactPanel(this.rows());
		const maxVisible = maxVisibleTasksForRows(this.rows());
		const selectedRow = this.resolveSelectedRow(tasks);
		const win = computeListWindow(selectedRow, tasks.length, maxVisible);
		const lines: string[] = [];
		const regions: OverlayHitRegion[] = [];
		const border = th.fg("border", "─".repeat(w));
		const blank = () => {
			if (!compact) lines.push("");
		};

		lines.push(border);
		const count = tasks.length > 0 ? th.fg("muted", ` · ${tasks.length} scheduled`) : "";
		const position = tasks.length > maxVisible ? th.fg("muted", `(${selectedRow + 1}/${tasks.length}) `) : "";
		lines.push(spread(`   ${th.bold("Scheduled tasks")}${count}`, position, w));
		blank();

		if (tasks.length === 0) {
			lines.push(`   ${th.fg("muted", "No scheduled tasks")}`);
			lines.push(`   ${th.fg("dim", "Use /loop 5m <prompt>, or ask Pi to schedule one")}`);
		} else {
			const visible = tasks.slice(win.start, win.end);
			const columns = taskRowColumns(visible, (id) => this.actions.isPending(id), now, w, 3);
			for (const task of visible) {
				const selected = task.id === this.selectedId;
				const armed = selected && this.armedId === task.id;
				const prefix = selected ? ` ${th.fg(armed ? "warning" : "accent", "→")} ` : "   ";
				regions.push({ y: lines.length, xStart: 0, xEnd: w, action: { kind: "row", taskId: task.id } });
				lines.push(taskRow(th, task, { prefix, selected, pending: this.actions.isPending(task.id), now, width: w, columns }));
			}
		}
		blank();
		lines.push(this.detailLine(tasks.find((t) => t.id === this.selectedId), now));
		blank();

		// Key hints, dim like Pi's selectors; each action is also clickable.
		const hasTasks = tasks.length > 0;
		const hints: { label: string; action?: OverlayHitAction }[] = [
			...(hasTasks
				? [
						{ label: `${keyLabel(this.keybindings, "tui.select.confirm", "enter")} to run now`, action: { kind: "footer-run" } as const },
						{ label: "X to delete", action: { kind: "footer-delete" } as const },
						{ label: "↑↓ to move" },
					]
				: []),
			{ label: `${keyLabel(this.keybindings, "tui.select.cancel", "escape")} to close`, action: { kind: "footer-close" } as const },
		];
		const hintY = lines.length;
		let x = 3;
		let hintLine = "   ";
		hints.forEach((hint, index) => {
			if (index > 0) {
				hintLine += th.fg("dim", " · ");
				x += 3;
			}
			if (hint.action) regions.push({ y: hintY, xStart: x, xEnd: x + visibleWidth(hint.label), action: hint.action });
			hintLine += th.fg("dim", hint.label);
			x += visibleWidth(hint.label);
		});
		lines.push(hintLine);
		lines.push(border);

		this.hitRegions = regions;
		this.cachedWidth = w;
		this.cachedLines = lines.map((line) => truncateToWidth(line, w));
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}
}
