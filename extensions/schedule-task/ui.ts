/**
 * Interactive Pi TUI components for schedule-task, drawn the way Pi's own selectors are (see /model):
 * 1. ScheduleWidgetBar — one quiet line below the editor (ctx.ui.setWidget, so it does not collide with
 *    background-task's ctx.ui.setFooter); a click opens /cron.
 * 2. SchedulePanel — the /cron manager. It takes the editor's place like Pi's selectors: border rules above and
 *    below, an accent → cursor, muted secondary text, and a dim key-hint line. Keyboard (↑/↓ or j/k, Enter,
 *    X/d/Delete twice, Esc or q) works everywhere; in fullscreen mode rows and the key hints are also clickable,
 *    a double click runs a task, and the wheel moves the selection. Each row shows the task's latest results
 *    (✓ ✗ ·) and the line under the list the last one's summary. N opens a one-line composer that creates a task
 *    from a sentence ("every weekday at 9 …", "每天 9 点 …") with a live preview of when it runs.
 */

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	isKeyRelease,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { describeSchedule, firstLinePreview, formatRunTime, formatShortLocalTime, parseScheduleSentence } from "./cron.ts";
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
import { runMark, spread, taskRow, taskRowColumns, whenLabel } from "./render.ts";
import { plannedRuns, type RunResult, type ScheduledTask } from "./scheduler.ts";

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
	/** The most recent result that needs a look (✗), while it is its task's latest. */
	attention(): { prompt: string; summary: string } | undefined;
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
		const attention = this.source.attention();
		return `${tasks.length}:${this.source.pendingCount()}:${next.id}:${whenLabel(next, this.source.isPending(next.id), now).text}:${this.pressed}:${attention?.summary ?? ""}`;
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
		// The next task's prompt matters most: the right side shrinks before the prompt does. A result that needs a
		// look shows first, as its summary, then as a bare mark.
		const attention = this.source.attention();
		const flag = (text: string) => (attention ? th.fg("error", text) + th.fg("dim", " · ") : "");
		const reason = attention ? firstLinePreview(attention.summary || attention.prompt, 32) : "";
		const rights: [string, string][] = [
			[flag(`✗ ${reason}`), `${tasks.length} scheduled · /cron`],
			[flag("✗"), `${tasks.length} scheduled · /cron`],
			[flag("✗"), `${tasks.length} · /cron`],
			[flag("✗"), "/cron"],
			["", ""],
		];
		let line = "";
		for (const [lead, label] of rights) {
			const right = label ? lead + queuedText + th.fg(tone, label) : "";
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

export type CreateTaskOutcome =
	| { readonly ok: true; readonly task: ScheduledTask; readonly rounded?: { readonly input: string; readonly picked: string } }
	| { readonly ok: false; readonly error: string };

export interface SchedulePanelActions {
	list(): ScheduledTask[];
	isPending(id: string): boolean;
	history(id: string): RunResult[];
	deleteTask(id: string): boolean;
	/** Create a task from a sentence such as "every weekday at 9 post the standup summary". */
	createTask(text: string): CreateTaskOutcome;
}

type Notice = { readonly text: string; readonly tone: "success" | "warning" };

/** The /cron manager, shown in the editor's place like Pi's built-in selectors. */
export class SchedulePanel implements Component, Focusable {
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
	/** `compose` while the one-line composer for a new task is open. */
	private mode: "list" | "compose" = "list";
	private readonly input: Input;
	/** Why the last Enter in the composer created nothing; cleared by the next edit. */
	private submitError: string | undefined;
	private hasFocus = false;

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
		this.input = new Input({
			prompt: "› ",
			placeholder: "every 30m check CI · daily at 9:00 summarize issues · 每天 9 点 …",
			placeholderStyle: (text) => theme.fg("dim", text),
		});
		this.timer = setInterval(() => {
			this.invalidate();
			this.tui.requestRender();
		}, TICK_MS);
	}

	/** Focusable: the TUI sets this; the composer's Input needs it to place the IME candidate window. */
	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		this.input.focused = value && this.mode === "compose";
	}

	private openComposer(): void {
		this.mode = "compose";
		this.armedId = undefined;
		this.notice = undefined;
		this.submitError = undefined;
		this.input.setValue("");
		this.input.focused = this.hasFocus;
		this.refresh();
	}

	private closeComposer(): void {
		this.mode = "list";
		this.submitError = undefined;
		this.input.focused = false;
		this.refresh();
	}

	private submitComposer(): void {
		const text = this.input.getValue().trim();
		if (!text) return;
		const outcome = this.actions.createTask(text);
		if (!outcome.ok) {
			this.submitError = outcome.error;
			this.refresh();
			return;
		}
		const { task, rounded } = outcome;
		const roundNote = rounded ? ` (${rounded.input} rounded to ${rounded.picked})` : "";
		this.notice = {
			text: `Scheduled ${describeSchedule(task)}${roundNote} · next ${formatRunTime(task.nextRunAt, Date.now())}`,
			tone: "success",
		};
		this.selectedId = task.id;
		this.closeComposer();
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
		if (this.mode === "compose") {
			if (action.kind === "compose-submit") this.submitComposer();
			else if (action.kind === "compose-cancel") this.closeComposer();
			return;
		}
		switch (action.kind) {
			case "compose-submit":
			case "compose-cancel":
				return;
			case "footer-new":
				this.openComposer();
				return;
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
			if (tasks.length === 0 || this.mode === "compose") return { handled: true, render: false };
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
		// In the composer every key edits the sentence: Esc goes back to the list and Enter creates the task.
		if (this.mode === "compose") {
			if (this.keybindings.matches(data, "tui.select.cancel")) {
				this.closeComposer();
				return;
			}
			if (this.keybindings.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) {
				this.submitComposer();
				return;
			}
			this.input.handleInput(data);
			this.submitError = undefined;
			this.refresh();
			return;
		}
		const tasks = this.actions.list();
		if (this.keybindings.matches(data, "tui.select.cancel") || data === "q" || data === "Q") {
			this.close(undefined);
			return;
		}
		if (data === "n" || data === "N") {
			this.openComposer();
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
		const history = this.actions.history(task.id);
		const last = history[history.length - 1];
		if (last) {
			const summary = last.summary ? ` ${th.fg(last.status === "ok" ? "muted" : "text", last.summary)}` : "";
			const meta = th.fg("dim", ` · #${task.id} · ${task.cron ?? `once, ${task.delaySpec ?? "delay"}`} · ran ${task.runCount}×`);
			return `   ${runMark(th, last.status)} ${th.fg("dim", formatShortLocalTime(last.at, now))}${summary}${meta}`;
		}
		const bits = [
			`#${task.id}`,
			task.cron ? (task.cacheAligned5m ? `${task.cron} · 4m45s after the last request` : task.cron) : `once, ${task.delaySpec ?? "delay"}`,
			task.runCount > 0 ? `ran ${task.runCount}×` : "not run yet",
			task.recurring ? `expires ${formatShortLocalTime(task.expiresAt, now)}` : "removed after it runs",
		];
		return `   ${th.fg("muted", bits.join(" · "))}`;
	}

	/** Key hints, dim like Pi's selectors; each hint with an action is also clickable. */
	private pushHints(lines: string[], regions: OverlayHitRegion[], hints: { label: string; action?: OverlayHitAction }[]): void {
		const th = this.theme;
		const y = lines.length;
		let x = 3;
		let line = "   ";
		hints.forEach((hint, index) => {
			if (index > 0) {
				line += th.fg("dim", " · ");
				x += 3;
			}
			if (hint.action) regions.push({ y, xStart: x, xEnd: x + visibleWidth(hint.label), action: hint.action });
			line += th.fg("dim", hint.label);
			x += visibleWidth(hint.label);
		});
		lines.push(line);
	}

	/** Under the composer: when the sentence would run, why it cannot be created, or what to write. */
	private previewLine(now: number): string {
		const th = this.theme;
		if (this.submitError) return `   ${th.fg("error", "✗ ")}${th.fg("warning", this.submitError)}`;
		const text = this.input.getValue().trim();
		if (!text) return `   ${th.fg("dim", "Say when it runs, then what to do: in 20m …, at 18:30 …, every weekday at 9 …")}`;
		try {
			const parsed = parseScheduleSentence(text, now);
			const runs = plannedRuns(parsed, now).map((t) => formatRunTime(t, now));
			const rounded = parsed.rounded ? th.fg("dim", ` (${parsed.rounded.input} → ${parsed.rounded.picked})`) : "";
			const spec = th.fg("dim", ` · ${parsed.cron ?? `in ${parsed.delay}`}`);
			return `   ${th.fg("success", "✓ ")}${th.fg("accent", describeSchedule(parsed))}${rounded}${th.fg("muted", ` · next ${runs.join(", ")}`)}${spec}`;
		} catch (err) {
			return `   ${th.fg("dim", err instanceof Error ? err.message : String(err))}`;
		}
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
		const composing = this.mode === "compose";
		const count = tasks.length > 0 ? th.fg("muted", ` · ${tasks.length} scheduled`) : "";
		const position = tasks.length > maxVisible ? th.fg("muted", `(${selectedRow + 1}/${tasks.length}) `) : "";
		const title = composing ? `   ${th.bold("New scheduled task")}` : `   ${th.bold("Scheduled tasks")}${count}`;
		lines.push(spread(title, position, w));
		blank();

		if (tasks.length === 0) {
			lines.push(`   ${th.fg("muted", "No scheduled tasks")}`);
			lines.push(`   ${th.fg("dim", composing ? "Tasks run between turns while this session is open" : "Press N to add one, or use /loop 5m <prompt>")}`);
		} else {
			const visible = tasks.slice(win.start, win.end);
			const history = (id: string) => this.actions.history(id);
			const columns = taskRowColumns(visible, (id) => this.actions.isPending(id), now, w, 3, history);
			for (const task of visible) {
				const selected = !composing && task.id === this.selectedId;
				const armed = selected && this.armedId === task.id;
				const prefix = selected ? ` ${th.fg(armed ? "warning" : "accent", "→")} ` : "   ";
				if (!composing) regions.push({ y: lines.length, xStart: 0, xEnd: w, action: { kind: "row", taskId: task.id } });
				lines.push(
					taskRow(th, task, { prefix, selected, pending: this.actions.isPending(task.id), now, width: w, columns, history: history(task.id) }),
				);
			}
		}
		blank();

		const confirm = keyLabel(this.keybindings, "tui.select.confirm", "enter");
		const cancel = keyLabel(this.keybindings, "tui.select.cancel", "escape");
		if (composing) {
			this.input.focused = this.hasFocus;
			for (const line of this.input.render(Math.max(10, w - 3))) lines.push(`   ${line}`);
			lines.push(this.previewLine(now));
			// Short terminals keep the panel's height by leaving the hints out: Enter and Esc are the only keys.
			if (!compact) {
				this.pushHints(lines, regions, [
					{ label: `${confirm} to create`, action: { kind: "compose-submit" } },
					{ label: `${cancel} to go back`, action: { kind: "compose-cancel" } },
				]);
			}
		} else {
			lines.push(this.detailLine(tasks.find((t) => t.id === this.selectedId), now));
			blank();
			const hasTasks = tasks.length > 0;
			this.pushHints(lines, regions, [
				...(hasTasks ? [{ label: `${confirm} to run now`, action: { kind: "footer-run" } as const }] : []),
				{ label: "N to add", action: { kind: "footer-new" } },
				...(hasTasks
					? [{ label: "X to delete", action: { kind: "footer-delete" } as const }, { label: "↑↓ to move" }]
					: []),
				{ label: `${cancel} to close`, action: { kind: "footer-close" } },
			]);
		}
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
