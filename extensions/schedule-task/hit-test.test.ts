import assert from "node:assert/strict";
import test from "node:test";
import {
	computeListWindow,
	hitTestRegions,
	maxVisibleTasksForRows,
	moveSelection,
	type OverlayHitRegion,
	PANEL_MAX_HEIGHT_PERCENT,
	panelHeight,
	panelMaxHeight,
	resolveClickAction,
	resolveSelection,
} from "./hit-test.ts";

test("computeListWindow clamps selection and slides viewport smoothly", () => {
	assert.deepEqual(computeListWindow(0, 0, 5), { selected: 0, start: 0, end: 0 });
	assert.deepEqual(computeListWindow(0, 3, 5), { selected: 0, start: 0, end: 3 });
	assert.deepEqual(computeListWindow(5, 10, 4), { selected: 5, start: 3, end: 7 });
	assert.deepEqual(computeListWindow(99, 10, 4), { selected: 9, start: 6, end: 10 });
});

test("moveSelection clamps for wheel and wraps for keyboard", () => {
	assert.equal(moveSelection(0, -1, 4, false), 0);
	assert.equal(moveSelection(3, 1, 4, false), 3);
	assert.equal(moveSelection(0, -1, 4, true), 3);
	assert.equal(moveSelection(3, 1, 4, true), 0);
});

test("hitTestRegions prioritizes overlapping inline buttons over row hitboxes", () => {
	const regions: OverlayHitRegion[] = [
		{ y: 2, xStart: 2, xEnd: 60, action: { kind: "row", taskId: "a1b2c3d4" } },
		{ y: 2, xStart: 48, xEnd: 53, action: { kind: "run", taskId: "a1b2c3d4" } },
		{ y: 2, xStart: 54, xEnd: 59, action: { kind: "delete", taskId: "a1b2c3d4" } },
		{ y: 0, xStart: 56, xEnd: 59, action: { kind: "close" } },
	];

	assert.deepEqual(hitTestRegions(regions, 10, 2), { kind: "row", taskId: "a1b2c3d4" });
	assert.deepEqual(hitTestRegions(regions, 50, 2), { kind: "run", taskId: "a1b2c3d4" });
	assert.deepEqual(hitTestRegions(regions, 55, 2), { kind: "delete", taskId: "a1b2c3d4" });
	assert.deepEqual(hitTestRegions(regions, 57, 0), { kind: "close" });
	assert.equal(hitTestRegions(regions, 0, 2), undefined);
});

test("resolveSelection follows the selected task ID across re-sorts and falls back to the same row", () => {
	// Selected one-shot at row 0 becomes due (nextRunAt = Infinity) and re-sorts to the bottom
	assert.deepEqual(resolveSelection(["once", "a", "b"], "once", 0), { row: 0, id: "once" });
	assert.deepEqual(resolveSelection(["a", "b", "once"], "once", 0), { row: 2, id: "once" });
	// It fires and disappears: select the task now at its last row, clamped
	assert.deepEqual(resolveSelection(["a", "b"], "once", 2), { row: 1, id: "b" });
	assert.deepEqual(resolveSelection(["a", "b", "c"], "gone", 1), { row: 1, id: "b" });
	// Nothing selected yet: first row; empty list: nothing
	assert.deepEqual(resolveSelection(["a", "b"], undefined, 0), { row: 0, id: "a" });
	assert.deepEqual(resolveSelection([], "a", 3), { row: -1, id: undefined });
});

test("the /cron panel always fits inside its height budget, so borders and key hints are never pushed off screen", () => {
	assert.equal(PANEL_MAX_HEIGHT_PERCENT, 75);
	// Same arithmetic as pi-tui parseSizeValue("75%", rows)
	assert.equal(panelMaxHeight(24), 18);
	assert.equal(panelMaxHeight(31), 23);
	for (let rows = 11; rows <= 80; rows++) {
		const maxVisible = maxVisibleTasksForRows(rows);
		for (const count of [0, 1, 3, 8, 10, 50]) {
			assert.ok(
				panelHeight(count, maxVisible, rows) <= panelMaxHeight(rows),
				`rows=${rows} tasks=${count}: ${panelHeight(count, maxVisible, rows)} > ${panelMaxHeight(rows)}`,
			);
		}
	}
	// The reported 26..31-row terminals with 8+ tasks
	for (let rows = 26; rows <= 31; rows++) {
		assert.ok(panelHeight(8, maxVisibleTasksForRows(rows), rows) <= panelMaxHeight(rows));
	}
	assert.equal(maxVisibleTasksForRows(200), 12);
});

test("resolveClickAction acts on the task captured at press even if the list moved before release", () => {
	const pressed = { kind: "delete", taskId: "pressed1" } as const;
	// After the press re-centred the window, the same screen cell now shows another task's [Del]
	const shifted: OverlayHitRegion[] = [{ y: 4, xStart: 50, xEnd: 55, action: { kind: "delete", taskId: "other002" } }];
	assert.deepEqual(resolveClickAction(pressed, shifted, 52, 4), pressed);
	assert.deepEqual(resolveClickAction(undefined, shifted, 52, 4), { kind: "delete", taskId: "other002" });
	assert.equal(resolveClickAction(undefined, shifted, 0, 0), undefined);
});
