/**
 * Interactive Pi TUI components for schedule-task:
 * 1. ScheduleWidgetBar — 1-line clickable widget placed below the editor via ctx.ui.setWidget()
 *    (avoids colliding with background-task's ctx.ui.setFooter()).
 * 2. SchedulePanelOverlay — floating /cron modal supporting both mouse (click row, click [Run]/[Del]/[Close],
 *    wheel scroll) and full keyboard navigation (↑/↓, r/Enter, x/d, Esc/q) for both fullscreen and regular modes.
 */

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { firstLinePreview, formatCountdown, formatShortLocalTime } from "./cron.ts";
import {
	computeListWindow,
	hitTestRegions,
	moveSelection,
	type OverlayHitAction,
	type OverlayHitRegion,
} from "./hit-test.ts";
import type { ScheduledTask } from "./scheduler.ts";

const TICK_MS = 1000;

export interface ScheduleWidgetSource {
	list(): ScheduledTask[];
	isPending(id: string): boolean;
	pendingCount(): number;
	onOpenPanel(): void;
}

/**
 * 1-line clickable bar below the editor. Mounted only while >= 1 scheduled task exists.
 * Never steals keyboard focus so typing in the editor is completely unaffected.
 */
export class ScheduleWidgetBar implements Component {
	private timer: ReturnType<typeof setInterval> | undefined;
	private lastSignature = "";
	private pressed = false;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly source: ScheduleWidgetSource,
	) {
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
		const countdown = this.source.isPending(next.id)
			? "queued"
			: formatCountdown(next.nextRunAt - now);
		return `${tasks.length}:${this.source.pendingCount()}:${next.id}:${countdown}:${this.pressed}`;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		if (event.type === "press") {
			this.pressed = true;
			this.invalidate();
			return { handled: true, render: true };
		}
		if (event.type === "release") {
			if (this.pressed) {
				this.pressed = false;
				this.invalidate();
				return { handled: true, render: true };
			}
			return undefined;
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
		if (this.cachedLines && this.cachedWidth === w && sig === this.lastSignature) {
			return this.cachedLines;
		}
		this.lastSignature = sig;
		this.cachedWidth = w;

		const tasks = this.source.list();
		if (tasks.length === 0) {
			this.cachedLines = [];
			return this.cachedLines;
		}

		const next = tasks[0];
		const pendingCount = this.source.pendingCount();
		const th = this.theme;
		const badgeRaw = ` cron ${tasks.length} `;
		const badge = this.pressed
			? th.style(badgeRaw, { fg: "accent", bg: "selectedBg", bold: true })
			: th.style(badgeRaw, { fg: "accent", bold: true });

		const nextCountdown = this.source.isPending(next.id)
			? th.fg("warning", "queued")
			: th.fg("muted", `in ${formatCountdown(next.nextRunAt - now)}`);
		const pendingTag = pendingCount > 0 ? ` ${th.fg("warning", `(${pendingCount} queued)`)}` : "";
		const manageBtn = th.fg("accent", "[/cron]");
		const leftPrefix = `${badge}${pendingTag} ${th.fg("dim", "next")} ${th.fg("accent", `#${next.id}`)} ${nextCountdown}`;

		const rightWidth = visibleWidth(manageBtn);
		const prefixWidth = visibleWidth(leftPrefix);
		const promptBudget = w - prefixWidth - rightWidth - 6;

		let left = leftPrefix;
		if (promptBudget >= 10) {
			left += ` ${th.fg("dim", "·")} ${th.fg("muted", firstLinePreview(next.prompt, promptBudget))}`;
		}

		const gap = w - visibleWidth(left) - rightWidth;
		const line = gap >= 2 ? `${left}${" ".repeat(gap)}${manageBtn}` : left;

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

/**
 * Interactive floating overlay for /cron.
 * Supports full mouse interaction (row click, inline [Run] / [Del] buttons, footer buttons,
 * header [×], and mouse wheel scrolling) plus complete keyboard equivalents.
 */
export class SchedulePanelOverlay implements Component {
	readonly capturesViewportInput = true;

	private selectedIndex = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private hitRegions: OverlayHitRegion[] = [];
	private pressedAction?: OverlayHitAction;
	private cachedWidth?: number;
	private cachedLines?: string[];
	private notice?: { text: string; tone: "info" | "warning" };

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly actions: SchedulePanelActions,
		private readonly done: (result: SchedulePanelResult) => void,
	) {
		this.timer = setInterval(() => {
			this.invalidate();
			this.tui.requestRender();
		}, TICK_MS);
	}

	private close(result: SchedulePanelResult = undefined): void {
		this.dispose();
		this.done(result);
	}

	private maxVisibleTasks(): number {
		const rows = this.tui.terminal.rows || 24;
		// Reserve 6 rows for frame/header/hint/footer; each task takes 2 rows.
		return Math.max(3, Math.min(10, Math.floor((rows - 10) / 2)));
	}

	private executeAction(action: OverlayHitAction): boolean {
		const tasks = this.actions.list();
		switch (action.kind) {
			case "close":
			case "footer-close":
				this.close(undefined);
				return true;
			case "row":
				if (action.taskIndex >= 0 && action.taskIndex < tasks.length) {
					this.selectedIndex = action.taskIndex;
					this.notice = undefined;
					this.invalidate();
					return true;
				}
				return false;
			case "run": {
				const target = tasks[action.taskIndex];
				if (!target) return false;
				this.close({ action: "run", id: target.id });
				return true;
			}
			case "footer-run": {
				const target = tasks[this.selectedIndex];
				if (!target) return false;
				this.close({ action: "run", id: target.id });
				return true;
			}
			case "delete": {
				const target = tasks[action.taskIndex];
				if (!target) return false;
				if (this.actions.deleteTask(target.id)) {
					this.notice = { text: `Cancelled #${target.id}`, tone: "warning" };
					this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.actions.list().length - 1));
					this.invalidate();
				}
				return true;
			}
			case "footer-delete": {
				const target = tasks[this.selectedIndex];
				if (!target) return false;
				if (this.actions.deleteTask(target.id)) {
					this.notice = { text: `Cancelled #${target.id}`, tone: "warning" };
					this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.actions.list().length - 1));
					this.invalidate();
				}
				return true;
			}
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const tasks = this.actions.list();

		if (event.type === "wheel" && event.wheelDelta) {
			if (tasks.length === 0) return { handled: true, render: false };
			const delta = event.wheelDelta < 0 ? -1 : 1;
			const next = moveSelection(this.selectedIndex, delta, tasks.length, false);
			const changed = next !== this.selectedIndex;
			this.selectedIndex = next;
			if (changed) this.invalidate();
			return { handled: true, render: changed };
		}

		if (event.button !== "left") return undefined;

		if (event.type === "press") {
			const hit = hitTestRegions(this.hitRegions, event.x, event.y);
			this.pressedAction = hit;
			if (hit && (hit.kind === "row" || hit.kind === "run" || hit.kind === "delete")) {
				this.selectedIndex = hit.taskIndex;
				this.invalidate();
				return { handled: true, focus: true, render: true };
			}
			return { handled: true, focus: true, render: false };
		}

		if (event.type === "click") {
			const hit = hitTestRegions(this.hitRegions, event.x, event.y) ?? this.pressedAction;
			this.pressedAction = undefined;
			if (!hit) return { handled: true, render: false };
			const changed = this.executeAction(hit);
			return { handled: true, render: changed };
		}

		return undefined;
	}

	handleInput(data: string): void {
		const tasks = this.actions.list();

		if (this.keybindings.matches(data, "tui.select.cancel") || data === "q" || data === "Q") {
			this.close(undefined);
			return;
		}

		if (tasks.length === 0) return;

		if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
			this.selectedIndex = moveSelection(this.selectedIndex, -1, tasks.length, true);
			this.notice = undefined;
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
			this.selectedIndex = moveSelection(this.selectedIndex, 1, tasks.length, true);
			this.notice = undefined;
			this.invalidate();
			this.tui.requestRender();
			return;
		}

		if (this.keybindings.matches(data, "tui.select.confirm") || data === "r" || data === "R") {
			this.executeAction({ kind: "footer-run" });
			return;
		}

		if (data === "x" || data === "X" || data === "d" || data === "D" || matchesKey(data, "delete")) {
			this.executeAction({ kind: "footer-delete" });
			this.tui.requestRender();
		}
	}

	private frameLine(content: string, innerWidth: number): string {
		const th = this.theme;
		const clipped = truncateToWidth(content, innerWidth, "…");
		const pad = Math.max(0, innerWidth - visibleWidth(clipped));
		return th.fg("borderAccent", "│") + " " + clipped + " ".repeat(pad) + " " + th.fg("borderAccent", "│");
	}

	render(width: number): string[] {
		const w = Math.max(24, width);
		if (this.cachedLines && this.cachedWidth === w) return this.cachedLines;

		const th = this.theme;
		const innerWidth = Math.max(10, w - 4);
		const now = Date.now();
		const tasks = this.actions.list();
		const maxVisible = this.maxVisibleTasks();
		const win = computeListWindow(this.selectedIndex, tasks.length, maxVisible);
		this.selectedIndex = win.selected;

		const lines: string[] = [];
		const regions: OverlayHitRegion[] = [];

		// Row 0: Top border with title and clickable [×]
		const titleText = ` Scheduled Tasks (${tasks.length}/50) `;
		const closeBtnText = "[×]";
		const topLeft = th.fg("borderAccent", "┌─") + th.style(titleText, { fg: "accent", bold: true });
		const topRight = th.fg("muted", closeBtnText) + th.fg("borderAccent", "─┐");
		const topFillCount = Math.max(1, w - visibleWidth(topLeft) - visibleWidth(topRight));
		const topLine = topLeft + th.fg("borderAccent", "─".repeat(topFillCount)) + topRight;
		const closeXStart = visibleWidth(topLeft) + topFillCount;
		regions.push({
			y: 0,
			xStart: closeXStart,
			xEnd: closeXStart + visibleWidth(closeBtnText),
			action: { kind: "close" },
		});
		lines.push(truncateToWidth(topLine, w));

		// Row 1: Subheader / notice
		const subText = this.notice
			? th.fg(this.notice.tone === "warning" ? "warning" : "accent", this.notice.text)
			: th.fg("dim", "Click row to select · click [Run] / [Del] · wheel to scroll");
		lines.push(this.frameLine(subText, innerWidth));

		// Task rows
		if (tasks.length === 0) {
			lines.push(this.frameLine("", innerWidth));
			lines.push(
				this.frameLine(
					th.fg("dim", "No scheduled tasks. Use /loop 5m <prompt> or ask Pi to schedule one."),
					innerWidth,
				),
			);
			lines.push(this.frameLine("", innerWidth));
		} else {
			for (let idx = win.start; idx < win.end; idx++) {
				const task = tasks[idx];
				const isSelected = idx === this.selectedIndex;
				const isPending = this.actions.isPending(task.id);
				const spec = task.cron
					? task.cacheAligned5m
						? `${task.cron} · 4m45s`
						: task.cron
					: `once (${task.delaySpec ?? "delay"})`;
				const timing = isPending
					? th.fg("warning", "queued")
					: Number.isFinite(task.nextRunAt)
						? th.fg("muted", `in ${formatCountdown(task.nextRunAt - now)} (${formatShortLocalTime(task.nextRunAt, now)})`)
						: th.fg("dim", "pending");

				const runBtn = "[Run]";
				const delBtn = "[Del]";
				const buttonsPlainWidth = visibleWidth(runBtn) + 1 + visibleWidth(delBtn);

				const marker = isSelected ? th.fg("accent", "▸ ") : "  ";
				const idSpan = isSelected
					? th.style(`#${task.id}`, { fg: "accent", bold: true })
					: th.fg("accent", `#${task.id}`);
				const runsSpan = th.fg("dim", `#${task.runCount}`);
				const leftInfo = `${marker}${idSpan} ${th.fg("text", spec)}  ${timing}  ${runsSpan}`;

				const showInlineButtons = innerWidth >= 46;
				const rowY = lines.length;

				if (showInlineButtons) {
					const maxLeftW = Math.max(8, innerWidth - buttonsPlainWidth - 2);
					const clippedLeft = truncateToWidth(leftInfo, maxLeftW, "…");
					const pad = Math.max(1, innerWidth - visibleWidth(clippedLeft) - buttonsPlainWidth);
					const runStyled = isSelected ? th.fg("success", runBtn) : th.fg("dim", runBtn);
					const delStyled = isSelected ? th.fg("error", delBtn) : th.fg("dim", delBtn);
					const rowContent = `${clippedLeft}${" ".repeat(pad)}${runStyled} ${delStyled}`;
					const styledRow = isSelected ? th.bg("selectedBg", rowContent) : rowContent;
					lines.push(this.frameLine(styledRow, innerWidth));

					// Base row hit region first, then specific button regions (last-added wins)
					regions.push({ y: rowY, xStart: 2, xEnd: 2 + innerWidth, action: { kind: "row", taskIndex: idx } });
					const runX = 2 + visibleWidth(clippedLeft) + pad;
					regions.push({
						y: rowY,
						xStart: runX,
						xEnd: runX + visibleWidth(runBtn),
						action: { kind: "run", taskIndex: idx },
					});
					const delX = runX + visibleWidth(runBtn) + 1;
					regions.push({
						y: rowY,
						xStart: delX,
						xEnd: delX + visibleWidth(delBtn),
						action: { kind: "delete", taskIndex: idx },
					});
				} else {
					const rowContent = truncateToWidth(leftInfo, innerWidth, "…");
					const styledRow = isSelected ? th.bg("selectedBg", rowContent) : rowContent;
					lines.push(this.frameLine(styledRow, innerWidth));
					regions.push({ y: rowY, xStart: 2, xEnd: 2 + innerWidth, action: { kind: "row", taskIndex: idx } });
				}

				// Second line: prompt preview
				const promptY = lines.length;
				const promptLine = `  ${th.fg(isSelected ? "text" : "muted", firstLinePreview(task.prompt, Math.max(12, innerWidth - 2)))}`;
				const promptPadded = promptLine + " ".repeat(Math.max(0, innerWidth - visibleWidth(promptLine)));
				lines.push(this.frameLine(isSelected ? th.bg("selectedBg", promptPadded) : promptLine, innerWidth));
				regions.push({ y: promptY, xStart: 2, xEnd: 2 + innerWidth, action: { kind: "row", taskIndex: idx } });
			}
		}

		// Divider
		lines.push(truncateToWidth(th.fg("borderAccent", "├" + "─".repeat(Math.max(0, w - 2)) + "┤"), w));

		// Footer buttons row
		const footerY = lines.length;
		const fRun = "[r Run]";
		const fDel = "[x Delete]";
		const fClose = "[Esc Close]";
		const countStr = tasks.length > 0 ? `(${this.selectedIndex + 1}/${tasks.length})` : "(0/0)";

		const hasTasks = tasks.length > 0;
		const fRunStyled = hasTasks ? th.fg("success", fRun) : th.fg("dim", fRun);
		const fDelStyled = hasTasks ? th.fg("error", fDel) : th.fg("dim", fDel);
		const fCloseStyled = th.fg("muted", fClose);

		const footerLeft = `${fRunStyled}  ${fDelStyled}  ${fCloseStyled}`;
		const footerRight = th.fg("dim", countStr);
		const footerGap = innerWidth - visibleWidth(footerLeft) - visibleWidth(footerRight);
		const footerContent =
			footerGap >= 2 ? `${footerLeft}${" ".repeat(footerGap)}${footerRight}` : footerLeft;
		lines.push(this.frameLine(footerContent, innerWidth));

		let cursorX = 2;
		if (hasTasks) {
			regions.push({
				y: footerY,
				xStart: cursorX,
				xEnd: cursorX + visibleWidth(fRun),
				action: { kind: "footer-run" },
			});
		}
		cursorX += visibleWidth(fRun) + 2;
		if (hasTasks) {
			regions.push({
				y: footerY,
				xStart: cursorX,
				xEnd: cursorX + visibleWidth(fDel),
				action: { kind: "footer-delete" },
			});
		}
		cursorX += visibleWidth(fDel) + 2;
		regions.push({
			y: footerY,
			xStart: cursorX,
			xEnd: cursorX + visibleWidth(fClose),
			action: { kind: "footer-close" },
		});

		// Bottom border
		lines.push(truncateToWidth(th.fg("borderAccent", "└" + "─".repeat(Math.max(0, w - 2)) + "┘"), w));

		this.hitRegions = regions;
		this.cachedWidth = w;
		this.cachedLines = lines;
		return lines;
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
