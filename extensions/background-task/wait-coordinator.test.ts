import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MonitorManager } from "./monitor-manager.ts";
import { AbortDeferredSender, type CompletionMessage, type ExecFn } from "./process.ts";
import { BackgroundTaskManager } from "./task-manager.ts";
import { exec } from "./test-exec.ts";
import { WaitCoordinator } from "./wait-coordinator.ts";

async function fixture(t: TestContext, options: { checkIntervalMs?: number; silentAfterMs?: number } = {}) {
	const root = await mkdtemp(join(tmpdir(), "wait-"));
	const sent: CompletionMessage[] = [];
	let notify!: (message: CompletionMessage) => void;
	const firstMessage = new Promise<CompletionMessage>((resolve) => (notify = resolve));
	const sender = new AbortDeferredSender((message) => {
		sent.push(message);
		notify(message);
	});
	sender.reset("s1", { isIdle: () => false, abortClearsQueue: true });
	sender.onAgentStart(new AbortController().signal);
	const send = sender.send.bind(sender);
	const tasks = new BackgroundTaskManager(exec, send, Date.now, options);
	// Inject stdout at known boundaries while the actual monitor process stays alive.
	let stdout!: (data: Buffer) => void;
	const watchExec: ExecFn = (command, cwd, opts) => {
		stdout = opts.onData;
		return exec(command, cwd, opts);
	};
	const monitors = new MonitorManager(watchExec, send, Date.now, options);
	const waits = new WaitCoordinator(tasks, monitors, sender);
	const session = { sessionId: "s1", scratchpad: root };
	tasks.startSession(session, waits);
	monitors.startSession(session, waits);
	t.after(async () => {
		await Promise.all([tasks.shutdown(), monitors.shutdown()]);
		sender.reset();
		await rm(root, { recursive: true, force: true });
	});
	const watch = (command = "sleep 30") => monitors.start({ command, cwd: root, description: "deploy" });
	return { root, tasks, monitors, waits, watch, sender, sent, firstMessage, emit: (line: string) => stdout(Buffer.from(line + "\n")) };
}

test("any and targeted callers share one batch; later batches and a nonmatching bg exit are not swallowed", async (t) => {
	const { root, tasks, monitors, waits, watch, emit, sent } = await fixture(t);
	const bg = await tasks.start("sleep 30", root);
	const mon = await watch();
	assert.deepEqual(waits.runningIds(), [bg.id, mon.id]);
	const any = waits.wait({ timeoutMs: 3000 });
	const specific = waits.wait({ taskId: mon.id, timeoutMs: 3000 });
	const lines = Array.from({ length: 45 }, (_, i) => "change " + i);
	emit(lines.join("\n"));
	const first = await any;
	assert.deepEqual(await specific, first);
	assert.equal(first.kind, "monitor_event");
	if (first.kind !== "monitor_event") return;
	assert.equal(first.eventKind, "event");
	assert.deepEqual(first.preview, lines.slice(0, 8));
	assert.match(first.text, /change 39/);
	assert.match(first.text, /5 more lines omitted/);
	assert.equal(waits.hasWaiters(), false);

	const second = waits.wait({ taskId: mon.id, timeoutMs: 3000 });
	assert.equal(waits.hasWaiterFor(bg.id), false);
	assert.equal(waits.stop(bg.id), "stopping");
	await tasks.whenDone(bg.id);
	assert.equal(waits.hasWaiterFor(mon.id), true);
	emit("next");
	const batch = await second;
	assert.equal(batch.kind, "monitor_event");
	if (batch.kind !== "monitor_event") return;
	assert.deepEqual(batch.preview, ["next"]);
	assert.equal(batch.monitor.events, 2);
	assert.equal(first.monitor.events, 1, "the first event was a snapshot");
	assert.equal(waits.stop(mon.id), "stopping");
	await monitors.whenDone(mon.id);
	assert.deepEqual(sent.map((m) => m.details.kind), ["exit", "end"]);
	assert.equal(waits.stop(mon.id), "finished");
	assert.equal(waits.stop("sa-1"), "missing");
});

test("a bg completion wins any-wait without stealing the monitor's next report", async (t) => {
	const { root, tasks, monitors, waits, watch, sent, emit, firstMessage } = await fixture(t);
	const mon = await watch();
	const bg = await tasks.start("sleep 30", root);
	const waiting = waits.wait({ timeoutMs: 3000 });
	assert.equal(waits.stop(bg.id), "stopping");
	const result = await waiting;
	assert.equal(result.kind, "completed");
	if (result.kind !== "completed") return;
	assert.equal(result.task.stopReason, "user");
	assert.equal(sent.length, 0);
	emit("stage 2");
	assert.equal((await firstMessage).details.kind, "event");
	assert.equal(monitors.snapshot(mon.id)?.record.status, "running");
});

test("queued events unblock wait until message_start, without being replayed or blocking a different id", async (t) => {
	const { root, tasks, waits, watch, sender, emit, firstMessage, sent } = await fixture(t);
	const mon = await watch();
	emit("queued change");
	const message = await firstMessage;
	const bg = await tasks.start("sleep 30", root);
	assert.deepEqual(await waits.wait(), { kind: "queued", ids: [mon.id] });
	assert.deepEqual(await waits.wait({ taskId: mon.id }), { kind: "queued", ids: [mon.id] });
	const waiting = waits.wait({ taskId: bg.id });
	assert.equal(waits.interruptAll(), 1);
	assert.equal((await waiting).kind, "interrupted");
	sender.onMessageStart({ role: "custom", ...message });
	const next = waits.wait({ taskId: mon.id });
	assert.equal(waits.interruptAll(), 1, "lastEvent is not an unread event");
	assert.equal((await next).kind, "interrupted");
	assert.equal(sent.length, 1);
});

test("a queued exit wins over history and idle until acknowledged; check reminders do not count", async (t) => {
	const { root, tasks, waits, sender, firstMessage } = await fixture(t);
	const bg = await tasks.start("echo done", root);
	await tasks.whenDone(bg.id);
	const queued = { kind: "queued", ids: [bg.id] };
	assert.deepEqual(await waits.wait(), queued);
	assert.deepEqual(await waits.wait({ taskId: bg.id }), queued);
	const message = await firstMessage;
	sender.onMessageStart({ role: "custom", ...message });
	sender.send({ ...message, details: { kind: "check", taskId: bg.id } }, { triggerTurn: true });
	assert.equal((await waits.wait({ taskId: bg.id })).kind, "completed");
	const idle = await waits.wait();
	assert.equal(idle.kind, "idle");
	if (idle.kind === "idle") assert.equal(idle.recent?.id, bg.id);
});

test("end consumes the unflushed batch and failure stderr once; explicit repeat is a summary", async (t) => {
	const { root, waits, watch, sent } = await fixture(t);
	const mon = await watch("while [ ! -f finish ]; do sleep 0.02; done; echo final; echo failed >&2; exit 2");
	const pending = waits.wait({ taskId: mon.id, timeoutMs: 3000 });
	await writeFile(join(root, "finish"), "");
	const result = await pending;
	assert.equal(result.kind, "monitor_ended");
	if (result.kind !== "monitor_ended") return;
	assert.equal(result.alreadyFinished, false);
	assert.equal(result.monitor.events, 0);
	assert.match(result.text, /Final events:/);
	assert.match(result.text, /Last stderr lines/);
	assert.match(result.text, /exited with code 2/);
	assert.equal(sent.length, 0);
	const again = await waits.wait({ taskId: mon.id });
	assert.equal(again.kind, "monitor_ended");
	if (again.kind !== "monitor_ended") return;
	assert.equal(again.alreadyFinished, true);
	assert.doesNotMatch(again.text, /Final events:|Last stderr lines/);
	const idle = await waits.wait();
	assert.equal(idle.kind, "idle");
	if (idle.kind === "idle") assert.equal(idle.recent?.id, mon.id);
});

test("silent is a wake, not a terminal event; stopping a parked monitor returns its end quietly", async (t) => {
	const { waits, watch, sent } = await fixture(t, { silentAfterMs: 300 });
	const mon = await watch("echo disconnected >&2; sleep 30");
	const result = await waits.wait({ timeoutMs: 3000 });
	assert.equal(result.kind, "monitor_event");
	if (result.kind !== "monitor_event") return;
	assert.equal(result.eventKind, "silent");
	assert.equal(result.monitor.status, "running");
	assert.deepEqual(result.preview, ["disconnected"]);
	assert.match(result.text, /without printing/);
	const pending = waits.wait({ taskId: mon.id });
	assert.equal(waits.stop(mon.id), "stopping");
	const end = await pending;
	assert.equal(end.kind, "monitor_ended");
	if (end.kind === "monitor_ended") assert.equal(end.monitor.stopReason, "user");
	assert.equal(sent.length, 0);
});

test("timeout has mixed progress; matching checks are skipped and abort listeners are removed", async (t) => {
	const { root, tasks, waits, watch, sent, emit } = await fixture(t, { checkIntervalMs: 250 });
	const mon = await watch();
	const bg = await tasks.start("sleep 30", root);
	const ac = new AbortController();
	const result = await waits.wait({ timeoutMs: 1, signal: ac.signal });
	assert.equal(result.kind, "timeout");
	if (result.kind !== "timeout") return;
	assert.ok(result.waitedMs >= 950);
	assert.equal(result.running.length, 2);
	const summary = result.running.find((s) => s.kind === "mon");
	assert.ok(summary && summary.kind === "mon");
	assert.equal(summary.id, mon.id);
	assert.equal(summary.logPath, mon.logPath);
	assert.equal(summary.remainingMs, mon.timeoutMs - summary.elapsedMs);
	assert.equal(summary.events, 0);
	assert.equal(summary.newLines, 0);
	assert.equal(sent.length, 0);
	assert.equal(getEventListeners(ac.signal, "abort").length, 0);
	assert.equal(waits.hasWaiters(), false);
	const next = waits.wait({ signal: ac.signal });
	emit("pending line");
	ac.abort();
	const aborted = await next;
	assert.equal(aborted.kind, "interrupted");
	if (aborted.kind !== "interrupted") return;
	assert.equal(aborted.reason, "aborted");
	assert.equal(aborted.running.find((s) => s.id === mon.id)?.newLines, 1);
	assert.equal(aborted.running.find((s) => s.id === bg.id)?.newLines, 0);
	assert.equal(waits.hasWaiters(), false);
});

test("stop cancels promoted grep by ID without a process group and is idempotent after exit", async (t) => {
	const { tasks, root, waits, sent } = await fixture(t);
	const result = await tasks.runToolForeground(
		"grep", "slow search", root,
		(signal) => new Promise<string>((_, reject) => {
			signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		}),
		String, { promoteImmediately: "timeout" },
	);
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.pgid, undefined);
	const pending = waits.wait({ taskId: result.task.id });
	assert.equal(waits.stop(result.task.id), "stopping");
	const end = await pending;
	assert.equal(end.kind, "completed");
	if (end.kind === "completed") assert.equal(end.task.stopReason, "user");
	assert.equal(waits.stop(result.task.id), "finished");
	assert.equal(sent.length, 0);
});

test("a late result cannot finish or evict the next session's bg task with the same ID", async (t) => {
	const { tasks, root, waits, sent } = await fixture(t);
	let finish!: (text: string) => void;
	const old = await tasks.runToolForeground(
		"grep", "ignores abort", root,
		() => new Promise<string>((resolve) => (finish = resolve)),
		String, { promoteImmediately: "timeout" },
	);
	assert.equal(old.promoted, true);
	if (!old.promoted) return;
	const shutdown = tasks.shutdown();
	const next = new WaitCoordinator(tasks);
	tasks.startSession({ sessionId: "s2", scratchpad: join(root, "new") }, next);
	const current = await tasks.start("sleep 30", root);
	assert.equal(current.id, old.task.id);
	const pending = next.wait({ taskId: current.id });
	finish("stale");
	await shutdown;
	assert.equal(next.interruptAll(), 1);
	assert.equal((await pending).kind, "interrupted");
	assert.equal(tasks.snapshot(current.id)?.record.sessionId, "s2");
	assert.deepEqual(waits.runningIds(), []);
	assert.deepEqual(next.runningIds(), [current.id]);
	assert.deepEqual(sent, []);
});

test("immediate interruption, missing, shutdown and a new session never leave a waiter behind", async (t) => {
	const { root, tasks, monitors, waits, watch, sender, sent } = await fixture(t);
	assert.equal((await waits.wait()).kind, "idle");
	await assert.rejects(waits.wait({ timeoutMs: NaN }), /Invalid timeout/);
	assert.deepEqual(await waits.wait({ taskId: "sa-7" }), { kind: "missing", taskId: "sa-7" });
	const old = await watch();
	const user = await waits.wait({ interruptImmediately: "user" });
	assert.equal(user.kind, "interrupted");
	if (user.kind === "interrupted") assert.equal(user.reason, "user");
	assert.equal(waits.hasWaiters(), false);
	const pending = waits.wait();
	const shutdown = Promise.all([tasks.shutdown(), monitors.shutdown()]);
	const result = await pending;
	assert.equal(result.kind, "interrupted");
	if (result.kind === "interrupted") assert.equal(result.reason, "shutdown");
	const fresh = new WaitCoordinator(tasks, monitors, sender);
	const binding = { sessionId: "s2", scratchpad: join(root, "next") };
	sender.reset("s2");
	tasks.startSession(binding, fresh);
	monitors.startSession(binding, fresh);
	const current = await watch();
	assert.equal(old.id, current.id);
	const waiting = fresh.wait();
	await shutdown;
	assert.equal(waits.stop(current.id), "missing");
	assert.equal(fresh.interruptAll(), 1);
	assert.equal((await waiting).kind, "interrupted");
	assert.deepEqual(fresh.runningIds(), [current.id]);
	assert.equal(sent.length, 0);
});
