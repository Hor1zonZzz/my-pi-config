import assert from "node:assert/strict";
import test from "node:test";
import {
	buildScheduledMessageContent,
	classifyRunReply,
	FIVE_MIN_CACHE_MS,
	MAX_RUN_HISTORY,
	MAX_TASKS,
	plannedRuns,
	reconstructHistoryFromBranch,
	reconstructTasksFromBranch,
	RECURRING_TTL_MS,
	SCHEDULE_ENTRY_TYPE,
	ScheduleManager,
	type SessionBranchEntryLike,
} from "./scheduler.ts";

function makeClock(initialMs: number) {
	let now = initialMs;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
			return now;
		},
		set: (ms: number) => {
			now = ms;
		},
	};
}

function seqIds() {
	let n = 1;
	return () => String(n++).padStart(8, "0");
}

test("create/list/delete enforce 50-task limit and support relative delay one-shots", () => {
	const clock = makeClock(new Date(2026, 5, 10, 14, 0, 0, 0).getTime());
	const mgr = new ScheduleManager({ now: clock.now, idGen: seqIds() });
	mgr.reset("sess-1");

	const { task: oneShot } = mgr.create({ delay: "3m", prompt: "check tests" });
	assert.equal(oneShot.recurring, false);
	assert.equal(oneShot.nextRunAt, clock.now() + 180_000);

	assert.throws(
		() => mgr.create({ delay: "5m", prompt: "bad", recurring: true }),
		/only supports one-shot/,
	);
	assert.throws(() => mgr.create({ prompt: "missing schedule" }), /Provide either/);
	assert.throws(
		() => mgr.create({ cron: "*/5 * * * *", delay: "5m", prompt: "both" }),
		/not both/,
	);

	// Fill up to MAX_TASKS
	for (let i = 1; i < MAX_TASKS; i++) {
		mgr.create({ cron: "*/10 * * * *", prompt: `job ${i}` });
	}
	assert.equal(mgr.size, MAX_TASKS);
	assert.throws(() => mgr.create({ cron: "*/10 * * * *", prompt: "overflow" }), /Maximum of 50/);

	const deleted = mgr.delete(oneShot.id, "user");
	assert.ok(deleted);
	assert.equal(mgr.size, MAX_TASKS - 1);
});

test("busy coalescing prevents missed-interval catch-up storms and deletes one-shot on drain", () => {
	const clock = makeClock(new Date(2026, 5, 10, 14, 0, 0, 0).getTime());
	const mgr = new ScheduleManager({ now: clock.now, idGen: seqIds() });
	mgr.reset("sess-1");

	const { task: rec } = mgr.create({ cron: "*/10 * * * *", prompt: "poll ci" });
	const { task: once } = mgr.create({ delay: "2m", prompt: "push branch" });

	// Simulate busy agent for 35 minutes without draining
	clock.advance(2 * 60_000);
	assert.equal(mgr.tick(), true);
	clock.advance(10 * 60_000);
	assert.equal(mgr.tick(), true);
	clock.advance(10 * 60_000);
	assert.equal(mgr.tick(), true);
	clock.advance(13 * 60_000);
	assert.equal(mgr.tick(), true);

	// Only 2 deduplicated entries (one per task), NOT 3+ missed fires of rec!
	assert.equal(mgr.pendingCount, 2);

	const { deliveries, tombstones } = mgr.drainPendingForDelivery();
	assert.equal(deliveries.length, 2);
	assert.equal(tombstones.length, 1);
	assert.equal(tombstones[0].op, "delete");
	assert.equal(tombstones[0].id, once.id);
	assert.equal(mgr.get(once.id), undefined);
	assert.ok(mgr.get(rec.id) !== undefined);
	assert.equal(mgr.get(rec.id)!.runCount, 1);
	assert.ok(mgr.get(rec.id)!.nextRunAt > clock.now());

	const msg = buildScheduledMessageContent(deliveries[0]);
	assert.ok(msg.includes("poll ci") || msg.includes("push branch"));
});

test("*/5 * * * * uses a 4m45s cadence anchored to the last provider request and suppresses CacheWarmer nearby", () => {
	const clock = makeClock(new Date(2026, 5, 10, 14, 0, 0, 0).getTime());
	const mgr = new ScheduleManager({ now: clock.now, idGen: seqIds() });
	mgr.reset("sess-1");

	const { task } = mgr.create({ cron: "*/5 * * * *", prompt: "check deploy" });
	assert.equal(task.cacheAligned5m, true);
	assert.equal(task.nextRunAt, clock.now() + FIVE_MIN_CACHE_MS);

	// At 4m00s -> 45s remaining -> do NOT suppress CacheWarmer
	clock.advance(240_000);
	assert.equal(mgr.shouldSuppressCacheWarming(), false);

	// At 4m30s -> 15s remaining -> suppress Pi's CacheWarmer!
	clock.advance(30_000);
	assert.equal(mgr.shouldSuppressCacheWarming(), true);

	// At 4m45s -> fires
	clock.advance(15_000);
	assert.equal(mgr.tick(), true);
	const { deliveries } = mgr.drainPendingForDelivery();
	assert.equal(deliveries.length, 1);

	// The turn's last provider request starts at 4m55s and the turn settles 60s later
	clock.advance(10_000);
	const lastRequestAt = clock.now();
	clock.advance(60_000);
	const settledAt = clock.now();
	mgr.onTurnSettled(settledAt, lastRequestAt);
	assert.equal(mgr.get(task.id)!.nextRunAt, lastRequestAt + FIVE_MIN_CACHE_MS);

	// Pi's CacheWarmer decides at 4m30s after that request: a settlement anchor would leave 75s (no suppression)
	clock.set(lastRequestAt + 270_000);
	assert.equal(mgr.shouldSuppressCacheWarming(), true);
});

test("*/5 re-anchoring falls back to settlement and never schedules into the past", () => {
	const clock = makeClock(new Date(2026, 5, 10, 14, 0, 0, 0).getTime());
	const mgr = new ScheduleManager({ now: clock.now, idGen: seqIds() });
	mgr.reset("sess-1");
	const { task } = mgr.create({ cron: "*/5 * * * *", prompt: "check deploy" });

	// No provider request observed (e.g. aborted before sending): anchor at settlement
	clock.advance(FIVE_MIN_CACHE_MS);
	mgr.tick();
	mgr.drainPendingForDelivery();
	clock.advance(5_000);
	mgr.onTurnSettled(clock.now(), undefined);
	assert.equal(mgr.get(task.id)!.nextRunAt, clock.now() + FIVE_MIN_CACHE_MS);

	// Last request started more than 4m45s before settlement: due now rather than in the past
	clock.advance(FIVE_MIN_CACHE_MS);
	mgr.tick();
	mgr.drainPendingForDelivery();
	const requestAt = clock.now();
	clock.advance(FIVE_MIN_CACHE_MS + 30_000);
	mgr.onTurnSettled(clock.now(), requestAt);
	assert.equal(mgr.get(task.id)!.nextRunAt, clock.now());
});

test("recurring task fires one final time at 30-day expiry then auto-deletes", () => {
	const clock = makeClock(new Date(2026, 5, 10, 14, 0, 0, 0).getTime());
	const mgr = new ScheduleManager({ now: clock.now, idGen: seqIds() });
	mgr.reset("sess-1");

	const { task } = mgr.create({ cron: "0 * * * *", prompt: "hourly health" });
	clock.advance(RECURRING_TTL_MS + 60_000);
	assert.equal(mgr.tick(), true);

	const { deliveries, tombstones } = mgr.drainPendingForDelivery();
	assert.equal(deliveries.length, 1);
	assert.equal(deliveries[0].finalFire, true);
	assert.equal(tombstones.length, 1);
	assert.equal(tombstones[0].reason, "expired");
	assert.equal(mgr.size, 0);
});

test("reconstructTasksFromBranch isolates /fork sessions, respects /tree branch, and drops expired tasks on --resume", () => {
	const t0 = new Date(2026, 5, 10, 14, 0, 0, 0).getTime();
	const mgr = new ScheduleManager({ now: () => t0, idGen: seqIds() });
	mgr.reset("sess-A");

	const createdRec = mgr.create({ cron: "*/10 * * * *", prompt: "recurring" });
	const createdOnce = mgr.create({ delay: "5m", prompt: "one-shot" });
	const createdDeleted = mgr.create({ cron: "0 * * * *", prompt: "deleted later" });
	const delEvt = mgr.delete(createdDeleted.task.id, "user")!;

	const branch: SessionBranchEntryLike[] = [
		{ type: "custom", customType: SCHEDULE_ENTRY_TYPE, data: createdRec.event },
		{ type: "custom", customType: SCHEDULE_ENTRY_TYPE, data: createdOnce.event },
		{ type: "custom", customType: SCHEDULE_ENTRY_TYPE, data: createdDeleted.event },
		{ type: "custom", customType: SCHEDULE_ENTRY_TYPE, data: delEvt.event },
	];

	// Forked session (sess-B) must NOT inherit sess-A's live loops!
	assert.equal(reconstructTasksFromBranch(branch, "sess-B", t0 + 60_000).length, 0);

	// Resuming sess-A 37 minutes later: recurring survives (rescheduled past now), past one-shot & deleted dropped
	const resume37m = t0 + 37 * 60_000;
	const restored = reconstructTasksFromBranch(branch, "sess-A", resume37m);
	assert.equal(restored.length, 1);
	assert.equal(restored[0].id, createdRec.task.id);
	assert.ok(restored[0].nextRunAt > resume37m);

	// Resuming sess-A 40 days later: expired recurring task is dropped silently (no zombie fire)
	const resume40d = t0 + 40 * 24 * 60 * 60_000;
	assert.equal(reconstructTasksFromBranch(branch, "sess-A", resume40d).length, 0);
});

test("classifyRunReply reads the OK / ATTENTION marker, failed requests and Escape", () => {
	assert.deepEqual(classifyRunReply({ text: "OK — all 12 checks passed.", stopReason: "stop" }, false), {
		status: "ok",
		summary: "all 12 checks passed.",
	});
	assert.deepEqual(classifyRunReply({ text: "**ATTENTION:** gh auth expired\nRun gh auth login.", stopReason: "stop" }, false), {
		status: "attention",
		summary: "gh auth expired",
	});
	// A bare marker takes the summary from the next line; a reply without a marker counts as ok.
	assert.deepEqual(classifyRunReply({ text: "ATTENTION\n\n3 checks failed on main", stopReason: "stop" }, false), {
		status: "attention",
		summary: "3 checks failed on main",
	});
	assert.equal(classifyRunReply({ text: "Okay, nothing new.", stopReason: "stop" }, false).status, "ok");
	assert.equal(classifyRunReply({ text: "Okay, nothing new.", stopReason: "stop" }, false).summary, "Okay, nothing new.");
	assert.deepEqual(classifyRunReply({ stopReason: "error", errorMessage: "429 rate limited\nretry later" }, false), {
		status: "error",
		summary: "429 rate limited",
	});
	assert.equal(classifyRunReply({ text: "OK", stopReason: "stop" }, true).status, "aborted");
	assert.equal(classifyRunReply(undefined, false).status, "ok");
	assert.ok(classifyRunReply({ text: `OK ${"x".repeat(200)}`, stopReason: "stop" }, false).summary.length <= 80);
});

test("a run's result goes to every task it served, is capped, and survives reconstruction", () => {
	const clock = makeClock(new Date(2026, 5, 10, 14, 0, 0, 0).getTime());
	const mgr = new ScheduleManager({ now: clock.now, idGen: seqIds() });
	mgr.reset("sess-1");
	const { task: a, event: ea } = mgr.create({ cron: "*/10 * * * *", prompt: "check CI" });
	const { task: b, event: eb } = mgr.create({ cron: "*/10 * * * *", prompt: "check deploy" });
	const { event: ec } = mgr.create({ delay: "10m", prompt: "one-shot" });
	const journal = [ea, eb, ec];

	// Nothing delivered: nothing recorded.
	assert.deepEqual(mgr.recordRunResult({ status: "ok", summary: "x" }), []);

	clock.advance(10 * 60_000);
	mgr.tick(clock.now());
	const { deliveries, tombstones } = mgr.drainPendingForDelivery(clock.now());
	journal.push(...tombstones);
	assert.equal(deliveries.length, 3);
	assert.equal(mgr.inFlightCount, 3);
	const events = mgr.recordRunResult({ status: "attention", summary: "gh auth expired" }, clock.now());
	journal.push(...events);
	// The one-shot is gone once it fires, so only the two recurring tasks get the result.
	assert.deepEqual(events.map((e) => e.op === "result" && e.id).sort(), [a.id, b.id].sort());
	assert.equal(mgr.inFlightCount, 0);
	assert.equal(mgr.lastResult(a.id)?.status, "attention");

	// An Escape abort is recorded as aborted; the history keeps the latest MAX_RUN_HISTORY results.
	for (let i = 0; i < MAX_RUN_HISTORY + 2; i++) {
		mgr.triggerNow(a.id);
		mgr.drainPendingForDelivery(clock.advance(1000));
		journal.push(...mgr.recordRunResult(classifyRunReply({ text: "OK fine" }, i === MAX_RUN_HISTORY + 1)));
	}
	assert.equal(mgr.history(a.id).length, MAX_RUN_HISTORY);
	assert.equal(mgr.lastResult(a.id)?.status, "aborted");
	assert.equal(mgr.history(b.id).length, 1);

	const entries: SessionBranchEntryLike[] = journal.map((data) => ({ type: "custom", customType: SCHEDULE_ENTRY_TYPE, data }));
	const histories = reconstructHistoryFromBranch(entries, "sess-1");
	assert.equal(histories.get(a.id)?.length, MAX_RUN_HISTORY);
	assert.equal(histories.get(b.id)?.[0].summary, "gh auth expired");
	assert.equal(reconstructHistoryFromBranch(entries, "other-session").size, 0);

	const restored = new ScheduleManager({ now: clock.now, idGen: seqIds() });
	const restoredTasks = reconstructTasksFromBranch(entries, "sess-1", clock.now());
	restored.loadRestored("sess-1", restoredTasks, histories);
	assert.deepEqual(restored.history(a.id), mgr.history(a.id));
	// The run count survives as the number of recorded results.
	assert.equal(restoredTasks.find((t) => t.id === a.id)?.runCount, MAX_RUN_HISTORY + 3);
	assert.equal(restoredTasks.find((t) => t.id === b.id)?.runCount, 1);

	// Deleting a task drops its history, in memory and on reconstruction.
	const removed = mgr.delete(a.id, "user")!;
	assert.deepEqual(mgr.history(a.id), []);
	entries.push({ type: "custom", customType: SCHEDULE_ENTRY_TYPE, data: removed.event });
	assert.equal(reconstructHistoryFromBranch(entries, "sess-1").has(a.id), false);
});

test("plannedRuns previews the runs create() schedules", () => {
	const now = new Date(2026, 11, 16, 18, 0, 0, 0).getTime(); // Wed 18:00
	assert.deepEqual(plannedRuns({ cron: "0 9 * * 1-5", prompt: "x" }, now), [
		new Date(2026, 11, 17, 9, 0).getTime(),
		new Date(2026, 11, 18, 9, 0).getTime(),
		new Date(2026, 11, 21, 9, 0).getTime(),
	]);
	// Every 5 minutes runs 4m45s from now first, as create() does.
	assert.deepEqual(plannedRuns({ cron: "*/5 * * * *", prompt: "x" }, now), [now + FIVE_MIN_CACHE_MS]);
	assert.deepEqual(plannedRuns({ cron: "30 18 16 12 *", prompt: "x", recurring: false }, now), [new Date(2026, 11, 16, 18, 30).getTime()]);
	assert.deepEqual(plannedRuns({ delay: "20m", prompt: "x" }, now), [now + 20 * 60_000]);

	const mgr = new ScheduleManager({ now: () => now, idGen: seqIds() });
	mgr.reset("s");
	assert.equal(mgr.create({ cron: "0 9 * * 1-5", prompt: "x" }).task.nextRunAt, plannedRuns({ cron: "0 9 * * 1-5", prompt: "x" }, now)[0]);
});
