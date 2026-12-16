/**
 * Pure geometry and hit-testing helpers for the mouse-interactive /cron panel
 * and bottom widget bar. Free of Pi imports so `node --test` can verify mouse clicks and scrolling.
 */

export interface ColumnSpan {
	readonly start: number;
	readonly end: number;
}

export type OverlayHitAction =
	| { readonly kind: "close" }
	| { readonly kind: "row"; readonly taskId: string }
	| { readonly kind: "run"; readonly taskId: string }
	| { readonly kind: "delete"; readonly taskId: string }
	| { readonly kind: "footer-run" }
	| { readonly kind: "footer-delete" }
	| { readonly kind: "footer-close" }
	| { readonly kind: "footer-new" }
	| { readonly kind: "compose-submit" }
	| { readonly kind: "compose-cancel" };

export interface OverlayHitRegion {
	readonly y: number;
	readonly xStart: number;
	readonly xEnd: number;
	readonly action: OverlayHitAction;
}

/**
 * The most of the terminal the /cron panel may take, as a percentage of rows. The panel replaces the editor like
 * Pi's own selectors, so it leaves the rest of the screen to the conversation above it.
 */
export const PANEL_MAX_HEIGHT_PERCENT = 75;
/** Panel rows besides task rows: top border, title, blank, blank, detail, blank, key hints, bottom border. */
const PANEL_CHROME_ROWS = 8;
/** The same without the three blank rows, for short terminals. */
const PANEL_COMPACT_CHROME_ROWS = 5;
/** Below this many terminal rows the panel drops its blank rows. */
const PANEL_COMPACT_BELOW_ROWS = 16;
const PANEL_ROWS_PER_TASK = 1;
const PANEL_MAX_VISIBLE_TASKS = 12;
/** Rows an empty list shows instead of tasks. */
const PANEL_EMPTY_ROWS = 2;

/** The panel's height budget for a terminal of `rows` rows (the arithmetic of pi-tui parseSizeValue for "75%"). */
export function panelMaxHeight(rows: number): number {
	return Math.max(1, Math.min(rows, Math.floor((rows * PANEL_MAX_HEIGHT_PERCENT) / 100)));
}

/** Whether a terminal of `rows` rows gets the compact panel (no blank rows). */
export function isCompactPanel(rows: number): boolean {
	return rows < PANEL_COMPACT_BELOW_ROWS;
}

function chromeRows(rows: number): number {
	return isCompactPanel(rows) ? PANEL_COMPACT_CHROME_ROWS : PANEL_CHROME_ROWS;
}

/** Task rows that fit with the borders, detail and key hints inside `panelMaxHeight(rows)`. */
export function maxVisibleTasksForRows(rows: number): number {
	const free = panelMaxHeight(rows) - chromeRows(rows);
	return Math.max(1, Math.min(PANEL_MAX_VISIBLE_TASKS, Math.floor(free / PANEL_ROWS_PER_TASK)));
}

/** Rendered panel height for `taskCount` tasks with `maxVisible` task rows (an empty list shows 2 message rows). */
export function panelHeight(taskCount: number, maxVisible: number, rows = PANEL_COMPACT_BELOW_ROWS): number {
	const chrome = chromeRows(rows);
	if (taskCount <= 0) return chrome + PANEL_EMPTY_ROWS;
	return chrome + PANEL_ROWS_PER_TASK * Math.min(taskCount, maxVisible);
}

/**
 * Resolve the selected task by ID in the current (re-sorted) list. When it is gone, select the task now at
 * `lastRow`, clamped. Returns row -1 and no ID for an empty list.
 */
export function resolveSelection(
	ids: readonly string[],
	selectedId: string | undefined,
	lastRow: number,
): { row: number; id: string | undefined } {
	if (ids.length === 0) return { row: -1, id: undefined };
	const found = selectedId === undefined ? -1 : ids.indexOf(selectedId);
	const row = found >= 0 ? found : Math.min(Math.max(0, lastRow), ids.length - 1);
	return { row, id: ids[row] };
}

/** Keep selected index valid and centered inside a scrolling window of `maxVisible` rows. */
export function computeListWindow(
	selected: number,
	count: number,
	maxVisible: number,
): { selected: number; start: number; end: number } {
	if (count <= 0) return { selected: 0, start: 0, end: 0 };
	const clamped = Math.min(Math.max(0, selected), count - 1);
	const size = Math.max(1, Math.min(maxVisible, count));
	const start = Math.min(Math.max(0, clamped - Math.floor(size / 2)), count - size);
	return { selected: clamped, start, end: start + size };
}

/** Move selection by `delta` (clamped, no wrap for mouse wheel; optional wrap for keyboard). */
export function moveSelection(
	selected: number,
	delta: number,
	count: number,
	wrap: boolean,
): number {
	if (count <= 0) return 0;
	if (wrap) {
		return ((selected + delta) % count + count) % count;
	}
	return Math.min(Math.max(0, selected + delta), count - 1);
}

/**
 * The action a click performs: the one captured at press time, when any. The list can scroll (selection
 * re-centring) or re-sort (1s tick) between press and release, so re-hit-testing the release point could land
 * on a different task. Falls back to hit-testing the release point when no press was recorded.
 */
export function resolveClickAction(
	pressed: OverlayHitAction | undefined,
	regions: readonly OverlayHitRegion[],
	x: number,
	y: number,
): OverlayHitAction | undefined {
	return pressed ?? hitTestRegions(regions, x, y);
}

/** Find the most specific hit region at local coordinates `(x, y)`. Last-added wins for overlapping buttons over rows. */
export function hitTestRegions(
	regions: readonly OverlayHitRegion[],
	x: number,
	y: number,
): OverlayHitAction | undefined {
	for (let i = regions.length - 1; i >= 0; i--) {
		const r = regions[i];
		if (r.y === y && x >= r.xStart && x < r.xEnd) {
			return r.action;
		}
	}
	return undefined;
}
