import assert from "node:assert/strict";
import test from "node:test";
import { AbortDeferredSender, type CompletionMessage } from "./process.ts";

function makeMessage(id: string): CompletionMessage {
	return {
		customType: "background-task",
		content: `Task ${id} exited.`,
		display: true,
		details: { taskId: id },
	};
}

test("AbortDeferredSender sends immediately when idle or during a normal run", () => {
	const sent: Array<{ content: string; triggerTurn: boolean }> = [];
	const sender = new AbortDeferredSender((message, options) => {
		sent.push({ content: message.content, triggerTurn: options.triggerTurn });
	});
	sender.reset("s1");

	sender.send(makeMessage("bg-1"), { deliverAs: "steer", triggerTurn: true });
	const controller = new AbortController();
	sender.onAgentStart(controller.signal);
	sender.send(makeMessage("bg-2"), { deliverAs: "steer", triggerTurn: true });
	sender.onAgentSettled();

	assert.deepEqual(sent, [
		{ content: "Task bg-1 exited.", triggerTurn: true },
		{ content: "Task bg-2 exited.", triggerTurn: true },
	]);
});

test("AbortDeferredSender defers waking messages after abort until agent_settled in order", () => {
	const sent: Array<{ content: string; deliverAs?: "steer"; triggerTurn: boolean }> = [];
	const sender = new AbortDeferredSender((message, options) => {
		sent.push({ content: message.content, deliverAs: options.deliverAs, triggerTurn: options.triggerTurn });
	});
	sender.reset("s1");

	const controller = new AbortController();
	sender.onAgentStart(controller.signal);
	controller.abort();

	sender.send(makeMessage("bg-1"), { deliverAs: "steer", triggerTurn: true });
	sender.send(makeMessage("bg-2"), { deliverAs: "steer", triggerTurn: true });
	// Quiet reports (triggerTurn: false) still pass through immediately.
	sender.send(makeMessage("bg-quiet"), { triggerTurn: false });

	assert.deepEqual(sent, [{ content: "Task bg-quiet exited.", deliverAs: undefined, triggerTurn: false }]);

	sender.onAgentSettled();
	assert.deepEqual(sent, [
		{ content: "Task bg-quiet exited.", deliverAs: undefined, triggerTurn: false },
		{ content: "Task bg-1 exited.", deliverAs: "steer", triggerTurn: true },
		{ content: "Task bg-2 exited.", deliverAs: "steer", triggerTurn: true },
	]);

	// After settlement, new waking messages send immediately again.
	sender.send(makeMessage("bg-3"), { deliverAs: "steer", triggerTurn: true });
	assert.equal(sent.length, 4);
	assert.equal(sent[3]?.content, "Task bg-3 exited.");
});

test("AbortDeferredSender catches aborted agent_end even without a signal and drops deferred messages on session reset", () => {
	const sent: string[] = [];
	const sender = new AbortDeferredSender((message) => {
		sent.push(message.content);
	});
	sender.reset("s1");
	sender.onAgentStart(undefined);
	sender.onAgentEnd(true);

	sender.send(makeMessage("bg-1"), { deliverAs: "steer", triggerTurn: true });
	assert.deepEqual(sent, []);

	// Switching sessions or shutting down discards stale deferred messages.
	sender.reset("s2");
	sender.onAgentSettled();
	assert.deepEqual(sent, []);
});
