import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ChildProgress, runChild } from "./runner.ts";

/** A stand-in for `pi --mode json`: a Node script whose body is given per test. */
function fakePi(body: string): string {
	const dir = mkdtempSync(join(tmpdir(), "subagent-runner-"));
	const file = join(dir, "fake-pi.mjs");
	writeFileSync(file, body);
	return file;
}

const assistant = (text: string, usage: object, extra: object = {}) =>
	JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "deepseek", model: "deepseek-flash", content: [{ type: "text", text }], usage, stopReason: "stop", ...extra } });

const run = (script: string, signal?: AbortSignal, onProgress?: (p: ChildProgress) => void) =>
	runChild({ command: process.execPath, args: [script], cwd: tmpdir(), env: process.env, signal, onProgress });

test("folds the event stream into the last answer, summed usage and the session id", async () => {
	const lines = [
		JSON.stringify({ type: "session", id: "s-123" }),
		JSON.stringify({ type: "tool_execution_start", toolName: "read" }),
		assistant("looking", { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115, cost: { total: 0.001 } }),
		JSON.stringify({ type: "tool_execution_end", toolName: "read" }),
		assistant("Answer at a.ts:3", { input: 20, output: 7, cacheRead: 200, cacheWrite: 1, totalTokens: 228, cost: { total: 0.002 } }),
		JSON.stringify({ type: "agent_settled", aborted: false }),
	];
	const seen: (string | undefined)[] = [];
	const result = await run(fakePi(`for (const l of ${JSON.stringify(lines)}) process.stdout.write(l + "\\n");`), undefined, (p) => seen.push(p.tool));
	assert.equal(result.status, "done");
	assert.equal(result.text, "Answer at a.ts:3");
	assert.equal(result.sessionId, "s-123");
	assert.equal(result.turns, 2);
	assert.deepEqual([result.usage.input, result.usage.output, result.usage.cacheRead, result.usage.cacheWrite], [30, 12, 300, 1]);
	assert.ok(Math.abs(result.usage.cost.total - 0.003) < 1e-12);
	assert.equal(result.model, "deepseek-flash");
	assert.ok(seen.includes("read"), "progress reports the running tool");
});

test("a record split across output chunks and a Unicode line separator inside a string stay intact", async () => {
	const line = assistant("one\u2028two", { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } });
	const half = Math.floor(line.length / 2);
	const script = fakePi(`process.stdout.write(${JSON.stringify(line.slice(0, half))}); setTimeout(() => process.stdout.write(${JSON.stringify(line.slice(half) + "\n")}), 50);`);
	const result = await run(script);
	assert.equal(result.status, "done");
	assert.equal(result.text, "one\u2028two");
});

test("a failing child reports its stderr", async () => {
	const result = await run(fakePi(`process.stderr.write("No API key for provider openai"); process.exit(1);`));
	assert.equal(result.status, "failed");
	assert.match(result.error ?? "", /No API key/);
});

test("a model error is a failure with the provider's message", async () => {
	const line = assistant("", { input: 1, output: 0, totalTokens: 1, cost: { total: 0 } }, { stopReason: "error", errorMessage: "rate limited" });
	const result = await run(fakePi(`process.stdout.write(${JSON.stringify(line + "\n")});`));
	assert.equal(result.status, "failed");
	assert.equal(result.error, "rate limited");
});

test("aborting stops the child and reports it aborted", async () => {
	const controller = new AbortController();
	const script = fakePi(`process.stdout.write(${JSON.stringify(JSON.stringify({ type: "session", id: "s-9" }) + "\n")}); setInterval(() => {}, 1000);`);
	const pending = run(script, controller.signal, (p) => {
		if (p.sessionId) controller.abort();
	});
	const result = await pending;
	assert.equal(result.status, "aborted");
	assert.equal(result.sessionId, "s-9");
});
