import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatSearchResult, parseTimeParam, searchSessions, sessionsSince } from "./transcript.ts";

test("sessions since a time, oldest first, without the running session", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "memory-sessions-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const files = [
		["2026-11-01T00-00-00-000Z_old.jsonl", 1000],
		["2026-11-02T00-00-00-000Z_b.jsonl", 3000],
		["2026-11-03T00-00-00-000Z_a.jsonl", 2000],
		["2026-11-04T00-00-00-000Z_current.jsonl", 4000],
	] as const;
	for (const [name, seconds] of files) {
		await writeFile(join(dir, name), "");
		await utimes(join(dir, name), seconds, seconds);
	}
	const found = await sessionsSince(dir, 1_500_000, "current");
	assert.deepEqual(
		found.map((session) => session.id),
		["a", "b"],
	);
	assert.deepEqual(await sessionsSince(join(dir, "missing"), 0), []);
});

test("parseTimeParam handles relative durations, all, date-only bounds, and invalid inputs", () => {
	const now = Date.parse("2026-12-10T12:00:00.000Z");
	const dayMs = 24 * 60 * 60 * 1000;
	assert.equal(parseTimeParam(undefined, now, "since"), now - 30 * dayMs);
	assert.equal(parseTimeParam(undefined, now, "until"), undefined);
	assert.equal(parseTimeParam("all", now, "since"), 0);
	assert.equal(parseTimeParam("7d", now, "since"), now - 7 * dayMs);
	assert.equal(parseTimeParam("12h", now, "since"), now - 12 * 3600 * 1000);
	assert.equal(parseTimeParam("2026-12-01", now, "since"), Date.parse("2026-12-01T00:00:00.000Z"));
	assert.equal(parseTimeParam("2026-12-01", now, "until"), Date.parse("2026-12-01T23:59:59.999Z"));
	assert.equal(Number.isNaN(parseTimeParam("not-a-date", now, "since")), true);
});

test("searchSessions filters by time, skips thinking/current session, orders newest first, and respects limit", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "memory-search-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const now = Date.parse("2026-12-10T12:00:00.000Z");
	const daySec = 24 * 60 * 60;
	const writeSession = async (name: string, daysAgo: number, entries: unknown[]) => {
		const p = join(dir, name);
		await writeFile(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
		const ts = now / 1000 - daysAgo * daySec;
		await utimes(p, ts, ts);
	};

	await writeSession("2026-11-01T00-00-00-000Z_old.jsonl", 40, [
		{ type: "message", message: { role: "user", content: "proxy 502 error from last month" } },
	]);
	await writeSession("2026-12-04T00-00-00-000Z_noise-only.jsonl", 6, [
		{ type: "message", message: { role: "user", content: "proxy date 20250219 pid 50264" } },
		{ type: "message", message: { role: "toolResult", toolName: "memory", content: [{ type: "text", text: "proxy 502 echoed from memory" }] } },
	]);
	await writeSession("2026-12-05T00-00-00-000Z_thinking-only.jsonl", 5, [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "proxy 502 only in hidden thinking" }, { type: "text", text: "unrelated reply" }],
			},
		},
	]);
	await writeSession("2026-12-07T00-00-00-000Z_older-hit.jsonl", 3, [
		{ type: "message", message: { role: "user", content: "why is proxy returning 502?" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ISP CONNECT failure returns 502" }] } },
	]);
	await writeSession("2026-12-09T00-00-00-000Z_newer-hit.jsonl", 1, [
		{ type: "message", message: { role: "user", content: "check proxy pool logs" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "found 502 on cn exit" }] } },
	]);
	await writeSession("2026-12-10T00-00-00-000Z_current.jsonl", 0.1, [
		{ type: "message", message: { role: "user", content: "proxy 502 current session" } },
	]);

	// Default 30d window: skips 40d-old, skips thinking-only, skips current, returns newest first.
	const res = await searchSessions(dir, { query: "proxy 502", excludeId: "current", now });
	assert.deepEqual(res.matches.map((m) => m.sessionId), ["newer-hit", "older-hit"]);
	const formatted = formatSearchResult("proxy 502", res);
	assert.match(formatted, /Found 2 matching session\(s\)/);
	assert.match(formatted, /session newer-hit/);

	// limit: 1 stops after newest hit.
	const limited = await searchSessions(dir, { query: "proxy 502", excludeId: "current", limit: 1, now });
	assert.deepEqual(limited.matches.map((m) => m.sessionId), ["newer-hit"]);

	// since: 'all' includes the 40d-old session; until: '2026-12-06' filters out newer hits.
	const olderOnly = await searchSessions(dir, { query: "proxy 502", since: "all", until: "2026-12-06", excludeId: "current", now });
	assert.deepEqual(olderOnly.matches.map((m) => m.sessionId), ["old"]);
});
