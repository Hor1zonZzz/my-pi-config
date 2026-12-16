import assert from "node:assert/strict";
import { test } from "node:test";
import { Delivery } from "./delivery.ts";

function setup(resendDropped = true) {
	const sent: string[] = [];
	const d = new Delivery((id) => sent.push(id), { resendDropped });
	return { d, sent };
}

test("an answer delivered while idle is sent once", () => {
	const { d, sent } = setup();
	d.deliver("sa-1", "A");
	d.onAgentStart(new AbortController().signal);
	d.onMessageStart("A");
	d.onAgentEnd(false);
	d.onAgentSettled(false);
	assert.deepEqual(sent, ["sa-1"]);
	assert.deepEqual(d.pending(), []);
});

test("an answer steered into a run and seen is not sent again", () => {
	const { d, sent } = setup();
	d.onAgentStart(new AbortController().signal);
	d.deliver("sa-1", "A");
	d.onMessageStart("A");
	d.onAgentEnd(false);
	d.onAgentSettled(false);
	assert.deepEqual(sent, ["sa-1"]);
});

test("Esc clears a steered answer from the queue: it is sent again when the run settles", () => {
	const { d, sent } = setup();
	const run = new AbortController();
	d.onAgentStart(run.signal);
	d.deliver("sa-1", "A");
	run.abort();
	d.onAgentEnd(true);
	d.onAgentSettled(true);
	assert.deepEqual(sent, ["sa-1", "sa-1"]);
});

test("an answer finishing while the run aborts is held and sent once after it settles", () => {
	const { d, sent } = setup();
	const run = new AbortController();
	d.onAgentStart(run.signal);
	run.abort();
	d.deliver("sa-2", "B");
	assert.deepEqual(sent, [], "nothing goes into the queue an abort is emptying");
	d.onAgentEnd(true);
	d.onAgentSettled(true);
	assert.deepEqual(sent, ["sa-2"]);
});

test("dequeue drops a steered answer without aborting: sent again at settle when it predates agent_end", () => {
	const { d, sent } = setup();
	d.onAgentStart(new AbortController().signal);
	d.deliver("sa-1", "A");
	// The dequeue key cleared the queue; the loop ends without seeing it.
	d.onAgentEnd(false);
	d.onAgentSettled(false);
	assert.deepEqual(sent, ["sa-1", "sa-1"]);
});

test("an answer steered after the last agent_end may still be queued for the next prompt: not resent", () => {
	const { d, sent } = setup();
	d.onAgentStart(new AbortController().signal);
	d.onAgentEnd(false);
	d.deliver("sa-1", "A");
	d.onAgentSettled(false);
	assert.deepEqual(sent, ["sa-1"]);
	assert.deepEqual(d.pending(), ["sa-1"]);
	// It arrives with the next run.
	d.onAgentStart(new AbortController().signal);
	d.onMessageStart("A");
	assert.deepEqual(d.pending(), []);
});

test("without queue-clearing (RPC), nothing is resent but held answers still go out", () => {
	const { d, sent } = setup(false);
	const run = new AbortController();
	d.onAgentStart(run.signal);
	d.deliver("sa-1", "A");
	run.abort();
	d.deliver("sa-2", "B");
	d.onAgentEnd(true);
	d.onAgentSettled(true);
	assert.deepEqual(sent, ["sa-1", "sa-2"]);
});

test("reset forgets held and tracked answers", () => {
	const { d, sent } = setup();
	const run = new AbortController();
	d.onAgentStart(run.signal);
	d.deliver("sa-1", "A");
	run.abort();
	d.deliver("sa-2", "B");
	d.reset();
	d.onAgentSettled(true);
	assert.deepEqual(sent, ["sa-1"]);
});
