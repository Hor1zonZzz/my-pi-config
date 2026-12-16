import assert from "node:assert/strict";
import test from "node:test";
import { computeListWindow, hitTestRegions, moveSelection, type OverlayHitRegion } from "./hit-test.ts";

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
		{ y: 2, xStart: 2, xEnd: 60, action: { kind: "row", taskIndex: 0 } },
		{ y: 2, xStart: 48, xEnd: 53, action: { kind: "run", taskIndex: 0 } },
		{ y: 2, xStart: 54, xEnd: 59, action: { kind: "delete", taskIndex: 0 } },
		{ y: 0, xStart: 56, xEnd: 59, action: { kind: "close" } },
	];

	assert.deepEqual(hitTestRegions(regions, 10, 2), { kind: "row", taskIndex: 0 });
	assert.deepEqual(hitTestRegions(regions, 50, 2), { kind: "run", taskIndex: 0 });
	assert.deepEqual(hitTestRegions(regions, 55, 2), { kind: "delete", taskIndex: 0 });
	assert.deepEqual(hitTestRegions(regions, 57, 0), { kind: "close" });
	assert.equal(hitTestRegions(regions, 0, 2), undefined);
});
