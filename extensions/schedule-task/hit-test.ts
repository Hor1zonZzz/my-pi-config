/**
 * Pure geometry and hit-testing helpers for the mouse-interactive /cron overlay panel
 * and bottom widget bar. Free of Pi imports so `node --test` can verify mouse clicks and scrolling.
 */

export interface ColumnSpan {
	readonly start: number;
	readonly end: number;
}

export type OverlayHitAction =
	| { readonly kind: "close" }
	| { readonly kind: "row"; readonly taskIndex: number }
	| { readonly kind: "run"; readonly taskIndex: number }
	| { readonly kind: "delete"; readonly taskIndex: number }
	| { readonly kind: "footer-run" }
	| { readonly kind: "footer-delete" }
	| { readonly kind: "footer-close" };

export interface OverlayHitRegion {
	readonly y: number;
	readonly xStart: number;
	readonly xEnd: number;
	readonly action: OverlayHitAction;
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
