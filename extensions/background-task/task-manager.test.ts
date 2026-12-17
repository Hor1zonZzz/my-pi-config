import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BackgroundTaskManager, MAX_RUNNING_TASKS, promoteAfterMsFrom } from "./task-manager.ts";
import { exec } from "./test-exec.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "bg-task-"));
	const sent: { message: { content: string; details: Record<string, unknown> }; options: unknown }[] = [];
	const statuses: (string | undefined)[] = [];
	const manager = new BackgroundTaskManager(exec, (message, options) => sent.push({ message, options }));
	manager.startSession({ sessionId: "s1", scratchpad: root, setStatus: (text) => statuses.push(text) });
	t.after(async () => {
		await manager.shutdown();
		await rm(root, { recursive: true, force: true });
	});
	return { root, manager, sent, statuses };
}

test("runs a command in the background and wakes the model with its result", async (t) => {
	const { root, manager, sent, statuses } = await fixture(t);
	const task = await manager.start("printf 'one\\ntwo\\n'; echo oops >&2; exit 3", root);

	assert.equal(task.id, "bg-1");
	assert.ok(task.pgid && task.pgid > 0);
	assert.equal(task.logPath, join(root, "background", "bg-1.log"));
	await manager.whenDone(task.id);

	assert.equal(await readFile(task.logPath, "utf8"), "one\ntwo\noops\n");
	const meta = JSON.parse(await readFile(join(root, "background", "bg-1.json"), "utf8"));
	assert.equal(meta.status, "exited");
	assert.equal(meta.exitCode, 3);
	assert.equal(meta.lines, 3);
	await assert.rejects(stat(join(root, "background", "bg-1.pid")));

	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(sent[0].message.content, /bg-1 exited with code 3/);
	assert.match(sent[0].message.content, /one\ntwo\noops/);
	assert.deepEqual(statuses.slice(-2), ["bg 1", undefined]);
});

test("a task killed through its process group is reported without a new turn", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const task = await manager.start("echo ready; sleep 30", root);
	process.kill(-(task.pgid ?? 0), "SIGTERM");
	await manager.whenDone(task.id);

	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { triggerTurn: false });
	assert.equal(sent[0].message.details.signal, "SIGTERM");
	assert.match(sent[0].message.content, /terminated by SIGTERM/);
});

test("a task stopped by the user is reported quietly", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const task = await manager.start("sleep 30", root);
	assert.equal(manager.stop(task.id), true);
	assert.equal(manager.stop("bg-99"), false);
	await manager.whenDone(task.id);

	assert.deepEqual(sent[0].options, { triggerTurn: false });
	assert.match(sent[0].message.content, /stopped by the user/);
});

test("shutdown kills running tasks without notifying the model", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const task = await manager.start("sleep 30", root);
	await manager.shutdown();

	assert.equal(sent.length, 0);
	const meta = JSON.parse(await readFile(join(root, "background", `${task.id}.json`), "utf8"));
	assert.equal(meta.status, "stopped");
	assert.equal(meta.stopReason, "shutdown");
	await assert.rejects(manager.start("true", root), /No active Pi session/);
});

test("task IDs continue after a resumed session's earlier tasks", async (t) => {
	const { root, manager } = await fixture(t);
	await manager.whenDone((await manager.start("true", root)).id);
	await manager.whenDone((await manager.start("true", root)).id);

	const resumed = new BackgroundTaskManager(exec, () => {});
	resumed.startSession({ sessionId: "s1", scratchpad: root });
	const task = await resumed.start("true", root);
	await resumed.whenDone(task.id);
	assert.equal(task.id, "bg-3");
});

test("rejects a missing working directory and an empty command", async (t) => {
	const { root, manager } = await fixture(t);
	await assert.rejects(manager.start("true", join(root, "missing")), /Working directory does not exist/);
	await assert.rejects(manager.start("  ", root), /must not be empty/);
});

async function backgroundFiles(root: string): Promise<string[]> {
	return (await readdir(join(root, "background")).catch(() => [] as string[])).sort();
}

test("a foreground command that finishes in time behaves like plain bash", async (t) => {
	const { root, manager, sent, statuses } = await fixture(t);
	const chunks: string[] = [];
	const result = await manager.runForeground('echo "hi $FOREGROUND_TEST"; exit 4', root, {
		onData: (data) => chunks.push(data.toString()),
		env: { ...process.env, FOREGROUND_TEST: "there" },
		promoteAfterMs: 5000,
	});

	assert.deepEqual(result, { promoted: false, exitCode: 4 });
	assert.equal(chunks.join(""), "hi there\n");
	assert.deepEqual(await backgroundFiles(root), []);
	assert.equal(sent.length, 0);
	assert.deepEqual(statuses, [undefined]);
});

test("a foreground command still running at the threshold becomes a background task", async (t) => {
	const { root, manager, sent, statuses } = await fixture(t);
	const chunks: string[] = [];
	const tool = new AbortController();
	const result = await manager.runForeground("echo early; sleep 0.4; echo late; exit 2", root, {
		onData: (data) => chunks.push(data.toString()),
		signal: tool.signal,
		promoteAfterMs: 150,
	});

	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.id, "bg-1");
	assert.ok(result.task.pgid && result.task.pgid > 0);
	assert.ok((result.task.promotedAfterMs ?? 0) >= 150);
	assert.deepEqual(result.tail, ["early"]);
	assert.deepEqual(statuses.slice(-1), ["bg 1"]);
	// Esc on the finished tool call must not reach the background task.
	tool.abort();
	await manager.whenDone(result.task.id);

	assert.equal(chunks.join(""), "early\n");
	assert.equal(await readFile(result.task.logPath, "utf8"), "early\nlate\n");
	assert.deepEqual(await backgroundFiles(root), ["bg-1.json", "bg-1.log"]);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(sent[0].message.content, /bg-1 exited with code 2/);
	assert.match(sent[0].message.content, /early\nlate/);
});

test("the tool's abort signal stops a foreground command before promotion", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const tool = new AbortController();
	setTimeout(() => tool.abort(), 50);
	await assert.rejects(
		manager.runForeground("sleep 30", root, { onData: () => {}, signal: tool.signal, promoteAfterMs: 5000 }),
		/^Error: aborted$/,
	);
	assert.deepEqual(await backgroundFiles(root), []);
	assert.equal(sent.length, 0);
});

test("a foreground timeout before promotion is rethrown", async (t) => {
	const { root, manager } = await fixture(t);
	await assert.rejects(
		manager.runForeground("sleep 30", root, { onData: () => {}, timeout: 0.1, promoteAfterMs: 5000 }),
		/^Error: timeout:0.1$/,
	);
});

test("the bash timeout still applies after promotion and wakes the model", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const result = await manager.runForeground("sleep 30", root, { onData: () => {}, timeout: 0.3, promoteAfterMs: 50 });
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	await manager.whenDone(result.task.id);

	assert.deepEqual(sent[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(sent[0].message.content, /killed by its 0.3-second timeout/);
	const meta = JSON.parse(await readFile(join(root, "background", "bg-1.json"), "utf8"));
	assert.equal(meta.stopReason, "timeout");
});

test("shutdown aborts foreground commands", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const running = manager.runForeground("sleep 30", root, { onData: () => {}, promoteAfterMs: 5000 });
	await new Promise((resolveWait) => setTimeout(resolveWait, 50));
	await manager.shutdown();
	await assert.rejects(running, /aborted/);
	assert.equal(sent.length, 0);
});

test("a foreground command is not promoted while the task limit is reached", async (t) => {
	const { root, manager } = await fixture(t);
	for (let index = 0; index < MAX_RUNNING_TASKS; index++) await manager.start("sleep 30", root);
	const result = await manager.runForeground("sleep 0.3; echo done", root, { onData: () => {}, promoteAfterMs: 50 });
	assert.deepEqual(result, { promoted: false, exitCode: 0 });
});

test("a foreground command waits without a time threshold until it exits", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const chunks: string[] = [];
	const result = await manager.runForeground("sleep 0.15; echo finished", root, {
		onData: (data) => chunks.push(data.toString()),
	});

	assert.deepEqual(result, { promoted: false, exitCode: 0 });
	assert.equal(chunks.join(""), "finished\n");
	assert.equal(manager.hasForeground(), false);
	assert.deepEqual(await backgroundFiles(root), []);
	assert.equal(sent.length, 0);
});

test("promoteForeground moves running foreground commands to the background without stopping them", async (t) => {
	const { root, manager, sent, statuses } = await fixture(t);
	const chunks: string[] = [];
	const tool = new AbortController();
	const running = manager.runForeground("echo early; sleep 0.4; echo late; exit 2", root, {
		onData: (data) => chunks.push(data.toString()),
		signal: tool.signal,
	});
	// Wait until the foreground command has started and emitted its early output.
	await new Promise((resolveWait) => setTimeout(resolveWait, 120));
	assert.equal(manager.hasForeground(), true);
	assert.equal(manager.promoteForeground("user"), 1);
	assert.equal(manager.promoteForeground("user"), 0);

	const result = await running;
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.id, "bg-1");
	assert.equal(result.task.promotedBy, "user");
	assert.ok(result.task.pgid && result.task.pgid > 0);
	assert.deepEqual(result.tail, ["early"]);
	assert.deepEqual(statuses.slice(-1), ["bg 1"]);
	assert.equal(manager.hasForeground(), false);

	// Aborting the returned tool call must not affect the backgrounded task.
	tool.abort();
	await manager.whenDone(result.task.id);

	assert.equal(chunks.join(""), "early\n");
	assert.equal(await readFile(result.task.logPath, "utf8"), "early\nlate\n");
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(sent[0].message.content, /bg-1 exited with code 2/);
	assert.match(sent[0].message.content, /early\nlate/);
});

test("promoteForeground preserves a command's timeout in the background", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const running = manager.runForeground("sleep 30", root, { onData: () => {}, timeout: 0.3 });
	await new Promise((resolveWait) => setTimeout(resolveWait, 50));
	assert.equal(manager.promoteForeground("user"), 1);
	const result = await running;
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.promotedBy, "user");
	await manager.whenDone(result.task.id);

	assert.deepEqual(sent[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(sent[0].message.content, /killed by its 0.3-second timeout/);
});

test("promoteImmediately moves a new foreground command straight to the background", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const result = await manager.runForeground("sleep 0.25; echo done", root, {
		onData: () => {},
		promoteImmediately: "user",
	});
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.promotedBy, "user");
	assert.ok(result.task.pgid && result.task.pgid > 0);
	await manager.whenDone(result.task.id);

	assert.equal(sent.length, 1);
	assert.match(sent[0].message.content, /bg-1 exited with code 0/);
	assert.match(sent[0].message.content, /done/);
});

test("the promotion threshold comes from the environment", () => {
	assert.equal(promoteAfterMsFrom(undefined), 3000);
	assert.equal(promoteAfterMsFrom(""), 3000);
	assert.equal(promoteAfterMsFrom("5000"), 5000);
	assert.equal(promoteAfterMsFrom("0"), 0);
	assert.equal(promoteAfterMsFrom("-1"), 3000);
	assert.equal(promoteAfterMsFrom("soon"), 3000);
});

function delayed<T>(ms: number, value: T, signal: AbortSignal): Promise<T> {
	return new Promise((resolveValue, reject) => {
		const timer = setTimeout(() => resolveValue(value), ms);
		signal.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(new Error("Operation aborted"));
		}, { once: true });
	});
}

test("a tool call that finishes in time returns its own result and leaves nothing behind", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const result = await manager.runToolForeground("grep", "grep \"x\" in .", root, (signal) => delayed(10, "a.ts:1: x", signal), (v) => v, {
		promoteAfterMs: 5000,
	});
	assert.deepEqual(result, { promoted: false, value: "a.ts:1: x" });
	assert.deepEqual(await backgroundFiles(root), []);
	assert.equal(sent.length, 0);
});

test("a tool call still running at the threshold becomes a task whose result is reported", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const tool = new AbortController();
	const result = await manager.runToolForeground(
		"grep",
		"grep \"x\" in .",
		root,
		(signal) => delayed(300, { text: "a.ts:1: x\nb.ts:2: x" }, signal),
		(v) => v.text,
		{ signal: tool.signal, promoteAfterMs: 100 },
	);
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.id, "bg-1");
	assert.equal(result.task.tool, "grep");
	assert.equal(result.task.pgid, undefined);
	// Esc on the finished tool call must not reach the background call.
	tool.abort();
	await manager.whenDone(result.task.id);
	assert.equal(await readFile(result.task.logPath, "utf8"), "a.ts:1: x\nb.ts:2: x\n");
	assert.deepEqual(await backgroundFiles(root), ["bg-1.json", "bg-1.log"]);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(sent[0].message.content, /bg-1 \(grep\) finished/);
	assert.match(sent[0].message.content, /Call: grep "x" in \./);
	assert.match(sent[0].message.content, /a\.ts:1: x\nb\.ts:2: x/);
	assert.equal(sent[0].message.details.tool, "grep");
});

test("a tool call fails or aborts like the plain call before promotion", async (t) => {
	const { root, manager } = await fixture(t);
	await assert.rejects(
		manager.runToolForeground("grep", "g", root, async () => { throw new Error("bad regex"); }, String, { promoteAfterMs: 1000 }),
		/bad regex/,
	);
	const tool = new AbortController();
	const pending = manager.runToolForeground("grep", "g", root, (signal) => delayed(5000, "x", signal), String, {
		signal: tool.signal,
		promoteAfterMs: 2000,
	});
	setTimeout(() => tool.abort(), 20);
	await assert.rejects(pending, /aborted/);
	assert.deepEqual(await backgroundFiles(root), []);
});

test("promoteForeground and /bg stop apply to a tool call, and wait consumes its result", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const pending = manager.runToolForeground("grep", "g", root, (signal) => delayed(200, "found", signal), String, {});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(manager.promoteForeground("user"), 1);
	const result = await pending;
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.promotedBy, "user");
	const waited = await manager.wait({ taskId: result.task.id, timeoutMs: 5000 });
	assert.equal(waited.kind, "completed");
	if (waited.kind === "completed") assert.deepEqual(waited.tail, ["found"]);
	assert.equal(sent.length, 0, "a result consumed by wait is not sent again");

	const second = await manager.runToolForeground("grep", "g2", root, (signal) => delayed(5000, "never", signal), String, {
		promoteImmediately: "user",
	});
	assert.equal(second.promoted, true);
	if (!second.promoted) return;
	assert.equal(manager.stop(second.task.id), true);
	await manager.whenDone(second.task.id);
	assert.equal(manager.snapshot(second.task.id)?.record.status, "stopped");
	assert.deepEqual(sent.at(-1)?.options, { triggerTurn: false });
});

test("reminds the model to check a task at every interval while it runs", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "bg-task-"));
	const sent: { message: { content: string; details: Record<string, unknown> }; options: unknown }[] = [];
	const manager = new BackgroundTaskManager(exec, (message, options) => sent.push({ message, options }), Date.now, {
		checkIntervalMs: 300,
	});
	manager.startSession({ sessionId: "s1", scratchpad: root });
	t.after(async () => {
		await manager.shutdown();
		await rm(root, { recursive: true, force: true });
	});
	// Output only at the start, then silence across several intervals.
	const task = await manager.start("echo working; sleep 1.3", root);
	await manager.whenDone(task.id);

	// Timing varies under load, so only the shape of the reminders is checked, not their count.
	const checks = sent.filter((entry) => entry.message.details.kind === "check");
	assert.ok(checks.length >= 2, `expected at least 2 checks, got ${checks.length}`);
	for (const check of checks) assert.deepEqual(check.options, { deliverAs: "steer", triggerTurn: true });
	assert.match(checks[0].message.content, /^Background task bg-1 is still running after \d+s\.\n/);
	assert.match(checks[0].message.content, /stop it with `(?:kill -- -\d+|task_stop\(.*bg-1.*\))`/);
	assert.equal(checks[0].message.details.newLines, undefined);
	assert.ok(checks.slice(1).every((check) => typeof check.message.details.newLines === "number"));
	const stalled = checks.find((check) => check.message.details.newLines === 0);
	assert.match(stalled?.message.content ?? "", /no new output since the last check/);
	assert.ok(checks.some((check) => /```text\nworking\n```/.test(check.message.content)));
	// The exit report comes last, and no check follows it.
	assert.match(sent.at(-1)?.message.content ?? "", /bg-1 exited with code 0/);
	const count = checks.length;
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(sent.filter((entry) => entry.message.details.kind === "check").length, count);
});

test("a task that ends before the interval gets no check", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const task = await manager.start("echo quick", root);
	await manager.whenDone(task.id);
	assert.equal(sent.filter((entry) => entry.message.details.kind === "check").length, 0);
});

test("wait returns task completion directly and suppresses duplicate exit messages", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const task = await manager.start("sleep 0.15; echo done-from-wait; exit 2", root);

	const result = await manager.wait({ taskId: task.id, timeoutMs: 5000 });
	assert.equal(result.kind, "completed");
	if (result.kind !== "completed") return;
	assert.equal(result.alreadyFinished, false);
	assert.equal(result.task.id, task.id);
	assert.equal(result.task.exitCode, 2);
	assert.deepEqual(result.tail, ["done-from-wait"]);
	await manager.whenDone(task.id);
	assert.equal(sent.length, 0, "completion consumed by wait must not send a duplicate steer message");

	// Calling wait again on an already-finished task returns its stored outcome immediately.
	const again = await manager.wait({ taskId: task.id, timeoutMs: 5000 });
	assert.equal(again.kind, "completed");
	if (again.kind !== "completed") return;
	assert.equal(again.alreadyFinished, true);
	assert.deepEqual(again.tail, ["done-from-wait"]);
});

test("a finished wait keeps all 30 tail lines independently of the UI preview", async (t) => {
	const { root, manager } = await fixture(t);
	const task = await manager.start("for i in {1..40}; do echo $i; done", root);
	await manager.whenDone(task.id);
	assert.equal(manager.snapshot(task.id)?.tail.length, 8);
	const result = await manager.wait({ taskId: task.id });
	assert.equal(result.kind, "completed");
	if (result.kind !== "completed") return;
	assert.equal(result.alreadyFinished, true);
	assert.deepEqual(result.tail, Array.from({ length: 30 }, (_, i) => String(i + 11)));
	result.tail.pop();
	assert.equal(manager.waitSnapshot(task.id)?.tail.length, 30);
});

test("wait without an id resolves when any running background task finishes", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const slow = await manager.start("sleep 30", root);
	const fast = await manager.start("sleep 0.12; echo fast-done", root);

	const result = await manager.wait({ timeoutMs: 5000 });
	assert.equal(result.kind, "completed");
	if (result.kind !== "completed") return;
	assert.equal(result.task.id, fast.id);
	assert.deepEqual(result.tail, ["fast-done"]);
	assert.equal(sent.length, 0);
	assert.equal(manager.stop(slow.id), true);
	await manager.whenDone(slow.id);
});

test("interruptWaiters wakes wait without stopping the task, and later exit is still reported", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const task = await manager.start("echo step1; sleep 0.35; echo step2", root);
	const waiting = manager.wait({ taskId: task.id, timeoutMs: 5000 });
	await new Promise((resolveWait) => setTimeout(resolveWait, 100));

	assert.equal(manager.hasWaiters(), true);
	assert.equal(manager.interruptWaiters("user"), 1);
	assert.equal(manager.interruptWaiters("user"), 0);

	const interrupted = await waiting;
	assert.equal(interrupted.kind, "interrupted");
	if (interrupted.kind !== "interrupted") return;
	assert.equal(interrupted.reason, "user");
	assert.equal(interrupted.running.length, 1);
	assert.equal(interrupted.running[0].id, task.id);
	assert.equal(manager.hasWaiters(), false);

	// The task keeps running and its eventual exit wakes the session normally.
	await manager.whenDone(task.id);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(sent[0].message.content, /bg-1 exited with code 0/);
	assert.match(sent[0].message.content, /step1\nstep2/);
});

test("aborting wait with Esc stops waiting without stopping the background task", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const task = await manager.start("sleep 0.3; echo survived", root);
	const ac = new AbortController();
	const waiting = manager.wait({ taskId: task.id, timeoutMs: 5000, signal: ac.signal });
	setTimeout(() => ac.abort(), 80);

	const result = await waiting;
	assert.equal(result.kind, "interrupted");
	if (result.kind !== "interrupted") return;
	assert.equal(result.reason, "aborted");

	await manager.whenDone(task.id);
	assert.equal(sent.length, 1);
	assert.match(sent[0].message.content, /survived/);
});

test("wait returns a progress snapshot when the wait window expires and handles idle/missing", async (t) => {
	const { root, manager } = await fixture(t);
	const idle = await manager.wait({ timeoutMs: 1000 });
	assert.equal(idle.kind, "idle");

	const missing = await manager.wait({ taskId: "bg-999", timeoutMs: 1000 });
	assert.deepEqual(missing, { kind: "missing", taskId: "bg-999" });

	const task = await manager.start("echo first; sleep 0.2; echo second; sleep 30", root);
	await new Promise((resolveWait) => setTimeout(resolveWait, 60));
	const timedOut = await manager.wait({ taskId: task.id, timeoutMs: 1000 });
	assert.equal(timedOut.kind, "timeout");
	if (timedOut.kind !== "timeout") return;
	assert.equal(timedOut.running.length, 1);
	assert.equal(timedOut.running[0].id, task.id);
	assert.equal(timedOut.running[0].kind, "bg");
	if (timedOut.running[0].kind === "bg") assert.ok(timedOut.running[0].tail.includes("second"));
	assert.equal(manager.stop(task.id), true);
	await manager.whenDone(task.id);
});

test("wait with interruptImmediately returns at once without parking", async (t) => {
	const { root, manager } = await fixture(t);
	const task = await manager.start("sleep 30", root);
	const result = await manager.wait({ taskId: task.id, timeoutMs: 5000, interruptImmediately: "user" });
	assert.equal(result.kind, "interrupted");
	if (result.kind !== "interrupted") return;
	assert.equal(result.reason, "user");
	assert.equal(result.running.length, 1);
	assert.equal(manager.stop(task.id), true);
	await manager.whenDone(task.id);
});

test("userPromoteAfterMs lets a quick command finish in the foreground", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const result = await manager.runForeground("sleep 0.05; echo done", root, {
		onData: () => {},
		promoteAfterMs: 3000,
		userPromoteAfterMs: 1000,
	});
	assert.deepEqual(result, { promoted: false, exitCode: 0 });
	assert.equal(sent.length, 0);
});

test("userPromoteAfterMs moves a slower command to the background as a user promotion", async (t) => {
	const { root, manager, sent } = await fixture(t);
	const started = Date.now();
	const result = await manager.runForeground("sleep 0.6; echo done", root, {
		onData: () => {},
		promoteAfterMs: 3000,
		userPromoteAfterMs: 150,
	});
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.promotedBy, "user");
	assert.ok((result.task.promotedAfterMs ?? 0) >= 100, "waits for the grace first");
	assert.ok(Date.now() - started < 600, "does not wait for the command or the timed threshold");
	await manager.whenDone(result.task.id);
	assert.match(sent[0].message.content, /bg-1 exited with code 0/);
});

test("the timed threshold still wins when it is shorter than userPromoteAfterMs", async (t) => {
	const { root, manager } = await fixture(t);
	const result = await manager.runForeground("sleep 0.6", root, {
		onData: () => {},
		promoteAfterMs: 100,
		userPromoteAfterMs: 2000,
	});
	assert.equal(result.promoted, true);
	if (!result.promoted) return;
	assert.equal(result.task.promotedBy, "timeout");
	await manager.whenDone(result.task.id);
});

test("userPromoteAfterMs applies to tool calls", async (t) => {
	const { root, manager } = await fixture(t);
	const quick = await manager.runToolForeground("grep", "g", root, (signal) => delayed(20, "hit", signal), String, {
		userPromoteAfterMs: 500,
	});
	assert.deepEqual(quick, { promoted: false, value: "hit" });

	const slow = await manager.runToolForeground("grep", "g2", root, (signal) => delayed(400, "late", signal), String, {
		userPromoteAfterMs: 100,
	});
	assert.equal(slow.promoted, true);
	if (!slow.promoted) return;
	assert.equal(slow.task.promotedBy, "user");
	await manager.whenDone(slow.task.id);
});
