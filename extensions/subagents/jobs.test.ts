import assert from "node:assert/strict";
import { test } from "node:test";
import { type Job, Jobs } from "./jobs.ts";

type O = { status: string; text: string };

/** A job table whose runs finish when the test says so, recording what it delivers. */
function table() {
	const delivered: string[] = [];
	const jobs = new Jobs<O>({ deliver: (j) => delivered.push(j.id), changed: () => {} });
	const finishers = new Map<string, (o: O) => void>();
	const add = (foreground: boolean) => {
		const id = jobs.nextId();
		const job = jobs.add({ id, agent: "explore", task: "t", handle: `h-${id}`, foreground }, (signal) =>
			new Promise<O>((resolve) => {
				finishers.set(id, resolve);
				signal.addEventListener("abort", () => resolve({ status: "aborted", text: "" }), { once: true });
			}),
		);
		return { job, finish: (text = "answer") => finishers.get(id)!({ status: "done", text }) };
	};
	return { jobs, delivered, add };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("a foreground call that finishes returns the answer and delivers nothing", async () => {
	const { jobs, delivered, add } = table();
	const { job, finish } = add(true);
	const waiting = jobs.foreground(job, undefined, { promoteOnAbort: true });
	finish();
	assert.deepEqual(await waiting, {});
	assert.equal(job.status, "done");
	assert.equal(job.outcome?.text, "answer");
	assert.deepEqual(delivered, []);
	assert.equal(jobs.get(job.id), undefined, "a call that returned its answer leaves no job behind");
});

test("a user message moves every waiting foreground call to the background; each is delivered when it finishes", async () => {
	const { jobs, delivered, add } = table();
	const a = add(true);
	const b = add(true);
	const wa = jobs.foreground(a.job, undefined, { promoteOnAbort: true });
	const wb = jobs.foreground(b.job, undefined, { promoteOnAbort: true });
	await tick();
	assert.equal(jobs.promoteForeground("user"), 2);
	assert.deepEqual(await wa, { promotedBy: "user" });
	assert.deepEqual(await wb, { promotedBy: "user" });
	assert.equal(a.job.status, "running");
	assert.equal(a.job.foreground, false);
	assert.equal(jobs.promoteForeground("user"), 0, "nothing is left waiting");
	a.finish();
	await a.job.done;
	assert.deepEqual(delivered, ["sa-1"]);
});

test("Esc stops waiting and leaves the run working when promoteOnAbort is set", async () => {
	const { jobs, delivered, add } = table();
	const { job, finish } = add(true);
	const esc = new AbortController();
	const waiting = jobs.foreground(job, esc.signal, { promoteOnAbort: true });
	esc.abort();
	assert.deepEqual(await waiting, { promotedBy: "abort" });
	assert.equal(job.status, "running");
	assert.equal(job.controller.signal.aborted, false, "the run's own signal is not the tool call's");
	finish();
	await job.done;
	assert.deepEqual(delivered, [job.id]);
});

test("without promoteOnAbort (print mode) an abort cancels the run", async () => {
	const { jobs, delivered, add } = table();
	const { job } = add(true);
	const esc = new AbortController();
	const waiting = jobs.foreground(job, esc.signal, { promoteOnAbort: false });
	esc.abort();
	assert.deepEqual(await waiting, {});
	assert.equal(job.status, "cancelled");
	assert.deepEqual(delivered, []);
});

test("promoteNow moves a call to the background before it waits", async () => {
	const { jobs, add } = table();
	const { job } = add(true);
	assert.deepEqual(await jobs.foreground(job, undefined, { promoteOnAbort: true, promoteNow: "user" }), { promotedBy: "user" });
});

test("a run that already finished returns its answer even when promoted", async () => {
	const { jobs, delivered, add } = table();
	const { job, finish } = add(true);
	finish();
	await job.done;
	assert.deepEqual(await jobs.foreground(job, undefined, { promoteOnAbort: true, promoteNow: "user" }), {});
	assert.deepEqual(delivered, []);
});

test("a background job is delivered once; a wait that collects it suppresses delivery", async () => {
	const { jobs, delivered, add } = table();
	const a = add(false);
	a.finish();
	await a.job.done;
	assert.deepEqual(delivered, ["sa-1"]);
	const b = add(false);
	const waiting = jobs.wait(b.job);
	b.finish();
	assert.equal(await waiting, "done");
	assert.deepEqual(delivered, ["sa-1"]);
});

test("a user message ends a wait and the job is still delivered later", async () => {
	const { jobs, delivered, add } = table();
	const { job, finish } = add(false);
	const waiting = jobs.wait(job);
	await tick();
	assert.equal(jobs.interruptWaiters(), 1);
	assert.equal(await waiting, "user");
	assert.equal(job.status, "running");
	finish();
	await job.done;
	assert.deepEqual(delivered, [job.id]);
});

test("aborting a wait leaves the job running and deliverable", async () => {
	const { jobs, delivered, add } = table();
	const { job, finish } = add(false);
	const esc = new AbortController();
	const waiting = jobs.wait(job, esc.signal);
	esc.abort();
	assert.equal(await waiting, "aborted");
	finish();
	await job.done;
	assert.deepEqual(delivered, [job.id]);
});

test("a foreground job cannot be waited for twice", async () => {
	const { jobs, add } = table();
	const { job, finish } = add(true);
	await assert.rejects(jobs.wait(job), /still being waited for/);
	finish();
});

test("cancel and shutdown stop runs without delivering them", async () => {
	const { jobs, delivered, add } = table();
	const a = add(false);
	const b = add(false);
	await jobs.cancel(a.job);
	assert.equal(a.job.status, "cancelled");
	await jobs.shutdown();
	assert.equal((b.job as Job<O>).status, "cancelled");
	assert.deepEqual(delivered, []);
	assert.equal(jobs.list().length, 0);
});
