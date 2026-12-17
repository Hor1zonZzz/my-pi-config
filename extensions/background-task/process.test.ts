import assert from "node:assert/strict";
import test from "node:test";
import { AbortDeferredSender, type CompletionMessage, type SenderHost } from "./process.ts";

function makeMessage(id: string): CompletionMessage {
	return {
		customType: "background-task",
		content: `Task ${id} exited.`,
		display: true,
		details: { taskId: id },
	};
}

const WAKE = { deliverAs: "steer", triggerTurn: true } as const;

type Sent = { content: string; triggerTurn: boolean };

/** A sender over a fake Pi whose idleness the test controls. */
function setup(host: Partial<SenderHost> = {}) {
	const sent: Sent[] = [];
	let idle = true;
	const sender = new AbortDeferredSender(
		(message, options) => {
			sent.push({ content: message.content, triggerTurn: options.triggerTurn });
		},
		{ pollMs: 5 },
	);
	sender.reset("s1", { isIdle: () => idle, abortClearsQueue: true, ...host });
	return {
		sent,
		sender,
		setIdle(value: boolean) {
			idle = value;
		},
	};
}

/** What Pi emits when a steered or starting message reaches the run. */
function delivered(id: string) {
	const message = makeMessage(id);
	return { role: "custom", customType: message.customType, content: message.content };
}

test("sends at once when idle, steers during an active run, and passes quiet reports through", () => {
	const { sent, sender, setIdle } = setup();
	sender.send(makeMessage("bg-1"), WAKE);
	setIdle(false);
	sender.onAgentStart(new AbortController().signal);
	sender.send(makeMessage("bg-2"), WAKE);
	sender.send(makeMessage("bg-quiet"), { triggerTurn: false });
	sender.onMessageStart(delivered("bg-2"));
	sender.onAgentEnd(false);
	setIdle(true);
	sender.onAgentSettled(false);

	assert.deepEqual(sent, [
		{ content: "Task bg-1 exited.", triggerTurn: true },
		{ content: "Task bg-2 exited.", triggerTurn: true },
		{ content: "Task bg-quiet exited.", triggerTurn: false },
	]);
});

test("holds waking messages after an abort and sends them at agent_settled as one turn", () => {
	const { sent, sender, setIdle } = setup();
	setIdle(false);
	const controller = new AbortController();
	sender.onAgentStart(controller.signal);
	controller.abort();
	sender.send(makeMessage("bg-1"), WAKE);
	sender.send(makeMessage("bg-2"), WAKE);
	sender.send(makeMessage("bg-quiet"), { triggerTurn: false });
	assert.deepEqual(sent, [{ content: "Task bg-quiet exited.", triggerTurn: false }]);

	sender.onAgentEnd(true);
	setIdle(true);
	sender.onAgentSettled(true);
	// All but the last are appended without a turn; the last starts one run that sees both.
	assert.deepEqual(sent.slice(1), [
		{ content: "Task bg-1 exited.", triggerTurn: false },
		{ content: "Task bg-2 exited.", triggerTurn: true },
	]);

	sender.send(makeMessage("bg-3"), WAKE);
	assert.deepEqual(sent.at(-1), { content: "Task bg-3 exited.", triggerTurn: true });
});

test("resends a message steered before an abort when the abort cleared Pi's queue", () => {
	const { sent, sender, setIdle } = setup({ abortClearsQueue: true });
	setIdle(false);
	const controller = new AbortController();
	sender.onAgentStart(controller.signal);
	sender.send(makeMessage("bg-1"), WAKE); // steered, then the TUI clears the queue on Esc
	sender.send(makeMessage("bg-2"), WAKE); // steered and delivered before the abort
	sender.onMessageStart(delivered("bg-2"));
	controller.abort();
	sender.onAgentEnd(true);
	setIdle(true);
	sender.onAgentSettled(true);

	assert.deepEqual(sent, [
		{ content: "Task bg-1 exited.", triggerTurn: true },
		{ content: "Task bg-2 exited.", triggerTurn: true },
		{ content: "Task bg-1 exited.", triggerTurn: true },
	]);
});

test("does not resend when the abort leaves Pi's queue in place (RPC) or the run was not aborted", () => {
	for (const [abortClearsQueue, aborted] of [
		[false, true],
		[true, false],
	] as const) {
		const { sent, sender, setIdle } = setup({ abortClearsQueue });
		setIdle(false);
		sender.onAgentStart(new AbortController().signal);
		sender.send(makeMessage("bg-1"), WAKE);
		sender.onAgentEnd(aborted);
		setIdle(true);
		sender.onAgentSettled(aborted);
		assert.deepEqual(sent, [{ content: "Task bg-1 exited.", triggerTurn: true }]);
	}
});

test("holds a message sent between runs and steers it into the next run", () => {
	const { sent, sender, setIdle } = setup();
	setIdle(false);
	sender.onAgentStart(new AbortController().signal);
	sender.onAgentEnd(false); // e.g. waiting to retry, or compacting before continuing
	sender.send(makeMessage("bg-1"), WAKE);
	assert.deepEqual(sent, []);

	sender.onAgentStart(new AbortController().signal);
	assert.deepEqual(sent, [{ content: "Task bg-1 exited.", triggerTurn: true }]);
});

test("a message held between runs goes out once at settlement after an abort Pi reports between runs", () => {
	const { sent, sender, setIdle } = setup();
	setIdle(false);
	sender.onAgentStart(new AbortController().signal);
	sender.onAgentEnd(false);
	sender.send(makeMessage("bg-1"), WAKE);
	// Esc during the retry wait: no run signal fires, but agent_settled reports aborted.
	setIdle(true);
	sender.onAgentSettled(true);
	assert.deepEqual(sent, [{ content: "Task bg-1 exited.", triggerTurn: true }]);
});

test("a message held while Pi is busy without a run is sent once Pi is idle", async () => {
	const { sent, sender, setIdle } = setup();
	setIdle(false); // a run starting (before_agent_start) or a manual compaction
	sender.send(makeMessage("bg-1"), WAKE);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(sent, []);
	setIdle(true);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(sent, [{ content: "Task bg-1 exited.", triggerTurn: true }]);
});

test("pendingIds filters held and steered reports without acknowledging or duplicating them", () => {
	const { sender, setIdle, sent } = setup();
	setIdle(false);
	const controller = new AbortController();
	sender.onAgentStart(controller.signal);
	const event = { ...makeMessage("mon-1"), customType: "monitor", details: { monitorId: "mon-1", kind: "event" } };
	const check = { ...makeMessage("bg-1"), details: { taskId: "bg-1", kind: "check" } };
	sender.send(event, WAKE);
	sender.send(event, WAKE);
	sender.send(check, WAKE);
	sender.send(makeMessage("bg-quiet"), { triggerTurn: false });
	controller.abort();
	sender.send({ ...makeMessage("bg-2"), details: { taskId: "bg-2", kind: "exit" } }, WAKE);

	assert.deepEqual(sender.pendingIds(), ["mon-1", "bg-1", "bg-2"]);
	assert.deepEqual(sender.pendingIds(undefined, ["exit", "event"]), ["mon-1", "bg-2"]);
	assert.deepEqual(sender.pendingIds("mon-1", ["silent"]), []);
	assert.deepEqual(sender.pendingIds("bg-2"), ["bg-2"]);
	sender.onMessageStart({ role: "custom", ...event });
	assert.deepEqual(sender.pendingIds("mon-1"), ["mon-1"], "the other identical batch is still queued");
	sender.onMessageStart({ role: "custom", ...event });
	assert.deepEqual(sender.pendingIds("mon-1"), []);
	sender.onAgentEnd(true);
	setIdle(true);
	sender.onAgentSettled(true);
	assert.deepEqual(sent.slice(-2).map((entry) => entry.content), [check.content, makeMessage("bg-2").content]);
	assert.deepEqual(sender.pendingIds(), []);
});

test("a session reset drops held and tracked messages", () => {
	const { sent, sender, setIdle } = setup();
	setIdle(false);
	const controller = new AbortController();
	sender.onAgentStart(controller.signal);
	sender.send(makeMessage("bg-1"), WAKE);
	controller.abort();
	sender.send(makeMessage("bg-2"), WAKE);
	assert.deepEqual(sender.pendingIds(), ["bg-1", "bg-2"]);
	sender.reset("s2", { isIdle: () => true, abortClearsQueue: true });
	assert.deepEqual(sender.pendingIds(), []);
	sender.onAgentSettled(true);
	assert.deepEqual(sent, [{ content: "Task bg-1 exited.", triggerTurn: true }]);
});
