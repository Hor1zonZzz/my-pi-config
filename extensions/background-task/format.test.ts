import assert from "node:assert/strict";
import test from "node:test";
import {
	boundedTail,
	completionMessage,
	firstLine,
	formatDuration,
	promotedMessage,
	signalFromExitCode,
	startedMessage,
	taskStopMessage,
	type TaskRecord,
	type WaitSummary,
	waitIdleMessage,
	waitInterruptedMessage,
	waitMissingMessage,
	waitQueuedMessage,
	waitTimeoutMessage,
} from "./format.ts";

const base: TaskRecord = {
	id: "bg-1",
	command: "pnpm test",
	cwd: "/repo",
	sessionId: "s",
	logPath: "/scratch/background/bg-1.log",
	startedAt: 0,
	endedAt: 134_000,
	status: "exited",
	exitCode: 1,
	lines: 40,
};

test("formats durations", () => {
	assert.equal(formatDuration(4_400), "4s");
	assert.equal(formatDuration(134_000), "2m14s");
	assert.equal(formatDuration(3_720_000), "1h02m");
});

test("maps shell signal exit codes", () => {
	assert.equal(signalFromExitCode(143), "SIGTERM");
	assert.equal(signalFromExitCode(1), undefined);
});

test("shortens commands for listings", () => {
	assert.equal(firstLine("make\nmake test"), "make …");
	assert.equal(firstLine("x".repeat(10), 5), "xxxx…");
});

test("completion message reports the outcome, log size, and a safely fenced tail", () => {
	const message = completionMessage(base, ["ok", "```", "FAIL"]);
	assert.match(message, /^Background task bg-1 exited with code 1 after 2m14s\./);
	assert.match(message, /Log: \/scratch\/background\/bg-1\.log \(40 lines\)/);
	assert.match(message, /Last 3 lines \(from line 38\):\n````text\nok\n```\nFAIL\n````/);
	assert.match(completionMessage({ ...base, exitCode: 143, signal: "SIGTERM", lines: 0 }, []), /terminated by SIGTERM \(exit 143\)[\s\S]*produced no output/);
});

test("the tail is bounded in lines and bytes", () => {
	const lines = Array.from({ length: 100 }, (_, index) => `${index} ${"x".repeat(500)}`);
	const tail = boundedTail(lines);
	assert.ok(tail.length <= 30);
	assert.ok(Buffer.byteLength(tail.join("\n")) <= 4096);
	assert.match(tail.at(-1) ?? "", /^99 /);
});

test("promoted message distinguishes user interruption from timeout promotion", () => {
	const running: TaskRecord = {
		...base,
		status: "running",
		pgid: 4242,
		lines: 2,
		promotedAfterMs: 3_000,
	};
	const byUser = promotedMessage({ ...running, promotedBy: "user" }, ["building"]);
	assert.match(byUser, /moved to the background after 3s because a new user message arrived/);
	assert.match(byUser, /Read and address the new user message first\./);
	assert.match(byUser, /`wait\(\{ id: "bg-1" \}\)`/);
	assert.match(byUser, /task_stop\(\{ id: "bg-1" \}\)/);
	assert.match(startedMessage(running), /task_stop\(\{ id: "bg-1" \}\)/);

	const byTimeout = promotedMessage({ ...running, promotedBy: "timeout", promotedAfterMs: 30_000 }, ["building"]);
	assert.match(byTimeout, /was still running after 30s, so it continues as background task bg-1/);
	assert.doesNotMatch(byTimeout, /new user message/);
});

test("wait messages format bg + monitor progress, queued, missing, and idle states", () => {
	const running: WaitSummary[] = [
		{
			kind: "bg",
			id: "bg-1",
			command: "pnpm test",
			pgid: 1234,
			logPath: "/scratch/background/bg-1.log",
			elapsedMs: 65_000,
			lines: 12,
			newLines: 4,
			tail: ["PASS a.test.ts", "running b.test.ts"],
		},
		{
			kind: "mon",
			id: "mon-1",
			description: "errors in deploy.log",
			logPath: "/scratch/monitor/mon-1.log",
			stderrPath: "/scratch/monitor/mon-1.stderr.log",
			elapsedMs: 120_000,
			remainingMs: 180_000,
			events: 2,
			lines: 5,
			newLines: 1,
		},
	];
	const interrupted = waitInterruptedMessage(running, "user");
	assert.match(interrupted, /Stopped waiting because a new user message arrived/);
	assert.match(interrupted, /bg-1 \(running 1m05s, 12 lines, \+4 new lines, pgid 1234\)/);
	assert.match(interrupted, /mon-1 \(monitor running 2m00s, 3m00s left, 2 events, 5 lines, \+1 new line\): errors in deploy\.log/);
	assert.match(interrupted, /Call `wait` again/);
	assert.equal(waitInterruptedMessage(running, "shutdown"), "Stopped waiting because the session is shutting down.");

	const timedOut = waitTimeoutMessage(270_000, running);
	assert.match(timedOut, /Wait window elapsed after 4m30s; 2 background items are still running/);
	assert.match(timedOut, /PASS a\.test\.ts\nrunning b\.test\.ts/);
	assert.match(timedOut, /task_stop\(\{ id: "<id>" \}\)/);

	assert.match(waitQueuedMessage(["mon-1"]), /notification is already queued for mon-1/i);
	assert.match(waitMissingMessage("sa-1"), /subagent_job\(\{ id: "sa-1", action: "wait" \}\)/);
	assert.match(waitMissingMessage("bg-9"), /No background task or monitor with id bg-9/);
	assert.match(taskStopMessage("bg-1", "stopping"), /Stop requested for bg-1/);
	assert.match(taskStopMessage("mon-1", "finished"), /mon-1 has already finished/);
	assert.match(taskStopMessage("sa-1", "missing"), /subagent_job\(\{ id: "sa-1", action: "cancel" \}\)/);

	assert.match(waitIdleMessage(), /No background tasks or monitors are currently running\./);
	assert.match(waitIdleMessage(base), /Most recent task: bg-1 exited with code 1/);
	assert.match(
		waitIdleMessage({ kind: "mon", id: "mon-1", outcome: "expired", logPath: "/scratch/monitor/mon-1.log" }),
		/Most recent monitor: mon-1 expired/,
	);
});
