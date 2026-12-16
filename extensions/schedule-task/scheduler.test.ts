import assert from "node:assert/strict";
import test from "node:test";
import {
	buildScheduledMessageContent,
	FIVE_MIN_CACHE_MS,
	MAX_TASKS,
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
