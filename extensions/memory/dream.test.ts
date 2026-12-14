import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { readCalls } from "./call-log.ts";
import {
	type AgentRun,
	type AgentTask,
	DREAM_LOW_FREQ_INTERVAL_MS,
	DREAM_SUBSTANTIVE_SESSION_BYTES,
	DREAM_WINDOW_MS,
	type DreamAgents,
	dream,
	dreamSince,
	findStaleRepoPaths,
	shouldAutoFullDream,
	WORK_DIR,
} from "./dream.ts";
import { listNotes, writeNote } from "./store.ts";
import { executeMemoryCommand } from "./tool.ts";

const usage = { input: 1000, output: 100, cacheRead: 0, cost: 0.01 };
const NOW = new Date("2026-11-10T09:00:00Z");
/** Session mtimes in tests are seconds after this point, one day before NOW, inside the dream window. */
const BASE = NOW.getTime() / 1000 - 24 * 60 * 60;
const at = (seconds: number) => (BASE + seconds) * 1000;

type Script = (task: AgentTask, transcript: string, notes: string) => Promise<Partial<AgentRun> | void>;

/** A fake agent runner that edits notes through the memory tool, as the real agents must. */
function agents(notes: string, analyze: Script, organize: Script = async () => {}, seen: AgentTask[] = []): DreamAgents {
	return {
		model: { provider: "deepseek", model: "deepseek-flash" },
		async run(task) {
			seen.push(task);
			const transcript = (await Promise.all((task.transcripts ?? []).map((t) => readFile(t.path, "utf8")))).join("\n");
			const extra = (await (task.role === "analyze" ? analyze : organize)(task, transcript, notes)) ?? {};
			return { ok: true, stopReason: "stop", usage, toolCalls: 1, finalText: "done", sessionFile: "/dreams/x.jsonl", ...extra };
		},
	};
}

async function setup(t: test.TestContext) {
	const root = await mkdtemp(join(tmpdir(), "memory-dream-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "memory");
	const notes = join(dir, "notes");
	const sessionDir = join(root, "sessions");
	await mkdir(sessionDir, { recursive: true });
	/** `seconds` after BASE; negative values reach back before it. */
	const addSession = async (id: string, seconds: number, text: string) => {
		const path = join(sessionDir, `2026-11-10T00-00-00-000Z_${id}.jsonl`);
		await writeFile(
			path,
			[{ type: "session", timestamp: "2026-11-10T00:00:00Z" }, { type: "message", message: { role: "user", content: text } }].map((e) => JSON.stringify(e)).join("\n"),
		);
		await utimes(path, BASE + seconds, BASE + seconds);
	};
	return { root, dir, notes, sessionDir, addSession };
}

const input = (s: Awaited<ReturnType<typeof setup>>, a: DreamAgents, since = 0) => ({
	dir: s.dir,
	notes: s.notes,
	sessionDir: s.sessionDir,
	session: "current",
	since,
	agents: a,
	signal: new AbortController().signal,
	now: NOW,
});

test("no new sessions means nothing to do; no model means unavailable", async (t) => {
	const s = await setup(t);
	assert.equal((await dream(input(s, agents(s.notes, async () => {})))).status, "nothing");
	await s.addSession("a", 100, "x");
	const none: DreamAgents = { model: { unavailable: "DeepSeek is not logged in" }, run: async () => assert.fail("not called") };
	assert.deepEqual((await dream(input(s, none))).reason, "DeepSeek is not logged in");
});

test("one analyzer over every raw session copy, then one organizer; changes are measured on disk", async (t) => {
	const s = await setup(t);
	await writeNote(s.notes, "use-pnpm.md", { name: "use-pnpm", description: "pnpm", type: "feedback" }, "pnpm");
	await writeNote(s.notes, "pnpm-again.md", { name: "pnpm-again", description: "pnpm dup", type: "feedback" }, "pnpm");
	await s.addSession("a", 100, "use pnpm please");
	await s.addSession("b", 150, "run pnpm test");
	await s.addSession("current", 200, "running now");
	const seen: AgentTask[] = [];
	const result = await dream(
		input(
			s,
			agents(
				s.notes,
				async (task, transcript, notes) => {
					assert.ok(transcript.includes("use pnpm please") && transcript.includes("pnpm test"));
					await executeMemoryCommand(notes, { command: "create", path: "/memories/test-cmd.md", file_text: "---\nname: test-cmd\ndescription: 测试命令\ntype: project\n---\n\npnpm test" }, { overwrite: false });
				},
				async (_task, _transcript, notes) => {
					await executeMemoryCommand(notes, { command: "delete", path: "/memories/pnpm-again.md" });
				},
				seen,
			),
		),
	);
	assert.equal(result.status, "done");
	assert.deepEqual(
		seen.map((task) => [task.role, task.transcripts?.map((t) => [t.session, relative(task.workDir, t.path)])]),
		[
			[
				"analyze",
				[
					["a", join("sessions", "01-a.jsonl")],
					["b", join("sessions", "02-b.jsonl")],
				],
			],
			["organize", undefined],
		],
	);
	assert.deepEqual([result.sessions, result.created, result.updated, result.deleted], [2, 1, 0, 1]);
	assert.equal(result.readUntil, at(150));
	const notes = await listNotes(s.notes);
	assert.deepEqual(
		notes.map((note) => note.name),
		["test-cmd", "use-pnpm"],
	);
	const snapshots = await readdir(join(s.dir, ".snapshots"));
	assert.deepEqual((await readdir(join(s.dir, ".snapshots", snapshots[0]))).sort(), ["pnpm-again.md", "use-pnpm.md"]);
	assert.deepEqual(
		(await readCalls(s.dir)).map((call) => [call.role, call.outcome, (call.output as { sessionFile: string }).sessionFile]),
		[
			["deepseek-analyze", "applied", "/dreams/x.jsonl"],
			["deepseek-organize", "applied", "/dreams/x.jsonl"],
		],
	);
	await assert.rejects(readdir(join(s.dir, WORK_DIR)), "the work directory is removed");
});

test("one analyzer run reads at most maxSessions, oldest first; the rest wait for the next dream", async (t) => {
	const s = await setup(t);
	for (let i = 0; i < 5; i++) await s.addSession(`s${i}`, 100 + i, "hi");
	const seen: AgentTask[] = [];
	const result = await dream({ ...input(s, agents(s.notes, async () => {}, async () => {}, seen)), maxSessions: 3 });
	assert.deepEqual(
		seen.filter((task) => task.role === "analyze").map((task) => task.transcripts?.map((t) => t.session)),
		[["s0", "s1", "s2"]],
	);
	assert.equal(result.readUntil, at(102));
});

test("a failed analysis is an error that reads nothing, so every session is read again next time", async (t) => {
	const s = await setup(t);
	await s.addSession("a", 100, "first");
	await s.addSession("b", 200, "second");
	const seen: AgentTask[] = [];
	const result = await dream(input(s, agents(s.notes, async () => ({ ok: false, error: "timeout" }), async () => {}, seen)));
	assert.deepEqual([result.status, result.reason, result.failedSessions, result.readUntil], ["error", "timeout", 2, undefined]);
	assert.deepEqual(
		seen.map((task) => task.role),
		["analyze"],
	);
	const crash: DreamAgents = { model: { provider: "deepseek", model: "deepseek-flash" }, run: async () => Promise.reject(new Error("down")) };
	const all = await dream(input(s, crash));
	assert.equal(all.status, "error");
	assert.equal((await readCalls(s.dir)).at(-1)?.error, "down");
});

test("the analyzer gets a byte-identical copy of the raw session file", async (t) => {
	const s = await setup(t);
	await s.addSession("a", 100, "raw please");
	const original = await readFile(join(s.sessionDir, "2026-11-10T00-00-00-000Z_a.jsonl"), "utf8");
	let copy = "";
	await dream(input(s, agents(s.notes, async (_task, transcript) => void (copy = transcript))));
	assert.equal(copy, original);
});

test("only sessions from the last 14 days are read, even after a long gap", async (t) => {
	const s = await setup(t);
	const day = 24 * 60 * 60;
	await s.addSession("ancient", -20 * day, "three-week-old session");
	await s.addSession("week-old", -6 * day, "week-old session inside 14-day window");
	await s.addSession("recent", 100, "yesterday's session");
	const seen: AgentTask[] = [];
	const result = await dream(input(s, agents(s.notes, async () => {}, async () => {}, seen), 0));
	assert.deepEqual(
		seen.filter((task) => task.role === "analyze").map((task) => task.transcripts?.map((t) => t.session)),
		[["week-old", "recent"]],
	);
	assert.equal(result.readUntil, at(100));
	assert.equal(dreamSince(undefined, NOW.getTime()), NOW.getTime() - DREAM_WINDOW_MS);
	assert.equal(dreamSince(at(100), NOW.getTime()), at(100));
});

test("shouldAutoFullDream preserves daily >=3 cadence and adds weekly low-frequency fallback", () => {
	const now = NOW.getTime();
	const dayMs = 24 * 60 * 60 * 1000;
	const tiny = (ageDays: number) => ({ path: "/s/a.jsonl", id: "a", mtimeMs: now - ageDays * dayMs, size: 512 });
	const big = (ageDays: number) => ({
		path: "/s/b.jsonl",
		id: "b",
		mtimeMs: now - ageDays * dayMs,
		size: DREAM_SUBSTANTIVE_SESSION_BYTES,
	});

	// Under 24h cooldown: never runs.
	assert.equal(shouldAutoFullDream(now - 12 * 3600 * 1000, [big(0.1), big(0.2), big(0.3)], now), false);
	// Regular cadence: >= 24h and >= 3 sessions.
	assert.equal(shouldAutoFullDream(now - 2 * dayMs, [tiny(1), tiny(0.5), tiny(0.1)], now), true);
	// Under 7d and < 3 sessions: waits.
	assert.equal(shouldAutoFullDream(now - 3 * dayMs, [big(1)], now), false);
	// Low-frequency fallback: >= 7d since lastDreamAt and >= 1 substantive session.
	assert.equal(shouldAutoFullDream(now - DREAM_LOW_FREQ_INTERVAL_MS, [big(2)], now), true);
	// Tiny empty sessions do not trigger the low-frequency fallback.
	assert.equal(shouldAutoFullDream(now - 10 * dayMs, [tiny(2)], now), false);
	// Brand-new project (no lastDreamAt): does not spam on 1 fresh session, but triggers once a substantive session is >= 7d old.
	assert.equal(shouldAutoFullDream(undefined, [big(1)], now), false);
	assert.equal(shouldAutoFullDream(undefined, [big(8)], now), true);
});

test("findStaleRepoPaths flags missing repo files and passes hints to organizer without false positives", async (t) => {
	const s = await setup(t);
	const repo = join(s.root, "repo");
	await mkdir(join(repo, "frontend", "components"), { recursive: true });
	await writeFile(join(repo, "frontend", "components", "live.tsx"), "export {};");
	await writeNote(
		s.notes,
		"ui.md",
		{ name: "ui", description: "UI notes", type: "reference" },
		[
			"- Exists: `frontend/components/live.tsx`",
			"- Deleted: `frontend/components/legacy.tsx`",
			"- URL ignored: https://example.com/frontend/components/missing.tsx",
			"- Remote path ignored: /data/arex/frontend/components/missing.tsx",
			"- Non-repo prefix ignored: other/dir/missing.ts",
		].join("\n"),
	);
	await writeNote(s.notes, "prefs.md", { name: "prefs", description: "User prefs", type: "user" }, "Keep it short.");
	const stale = await findStaleRepoPaths(s.notes, repo);
	assert.deepEqual(stale, [{ note: "ui.md", paths: ["frontend/components/legacy.tsx"] }]);

	await s.addSession("a", 100, "check ui");
	const seen: AgentTask[] = [];
	await dream({ ...input(s, agents(s.notes, async () => {}, async () => {}, seen)), projectDir: repo });
	const orgTask = seen.find((task) => task.role === "organize");
	assert.deepEqual(orgTask?.audit?.stalePaths, [{ note: "ui.md", paths: ["frontend/components/legacy.tsx"] }]);
});

test("organize-only mode audits and tidies notes without requiring new sessions", async (t) => {
	const s = await setup(t);
	// Empty notes returns nothing
	assert.equal((await dream({ ...input(s, agents(s.notes, async () => {})), mode: "organize-only" })).status, "nothing");

	await writeNote(s.notes, "a.md", { name: "a", description: "note a", type: "project" }, "old text");
	const seen: AgentTask[] = [];
	const result = await dream({
		...input(
			s,
			agents(
				s.notes,
				async () => assert.fail("analyzer should not run in organize-only mode"),
				async (_task, _transcript, notes) => {
					await executeMemoryCommand(notes, { command: "str_replace", path: "/memories/a.md", old_str: "old text", new_str: "new text" });
				},
				seen,
			),
		),
		mode: "organize-only",
	});
	assert.equal(result.status, "done");
	assert.equal(result.mode, "organize-only");
	assert.equal(result.sessions, 0);
	assert.equal(result.updated, 1);
	assert.equal(result.repairTriggered, false);
	assert.deepEqual(seen.map((t) => t.role), ["organize"]);
});

test("post-organize hard gate triggers at most one targeted organize-repair pass", async (t) => {
	const s = await setup(t);
	await writeNote(s.notes, "huge.md", { name: "huge", description: "too big", type: "project" }, "x".repeat(3200));
	const seen: AgentTask[] = [];
	const result = await dream({
		...input(
			s,
			agents(
				s.notes,
				async () => {},
				async (task, _transcript, notes) => {
					if (task.role === "organize-repair") {
						await executeMemoryCommand(notes, {
							command: "create",
							path: "/memories/huge.md",
							file_text: "---\nname: huge\ndescription: trimmed\ntype: project\n---\n\ncompact summary\n",
						});
					}
				},
				seen,
			),
		),
		mode: "organize-only",
	});
	assert.equal(result.status, "done");
	assert.equal(result.repairTriggered, true);
	assert.deepEqual(seen.map((t) => t.role), ["organize", "organize-repair"]);
	assert.equal(result.postAudit?.oversizedNotes.length, 0);
});

test("experience waits outside the index for independent evidence, then promotes across dreams", async (t) => {
	const s = await setup(t);
	const candidate = join(s.dir, "candidates.json");
	const proposal = {
		command: "create", basis: "experience", claim: "proxy-expired-route-retry", path: "/memories/proxy.md",
		file_text: "---\nname: proxy\ndescription: Proxy retry\ntype: project\n---\nRetry an expired route.",
	} as const;
	const run = async (id: string, since: number, expectedWrite: boolean, fail = false) => {
		const result = await dream(input(s, agents(s.notes, async (task) => {
			const response = await executeMemoryCommand(s.notes, { ...proposal, sources: [id, id] }, {
				mode: "analyze", admission: task.admission,
			});
			assert.equal(response.wrote, expectedWrite);
			if (!expectedWrite) assert.match(response.text, /Deferred/);
			return { ok: !fail };
		}), since));
		assert.equal(result.status, fail ? "error" : "done", result.reason);
	};
	await s.addSession("first", 10, "one observation");
	await run("first", 0, false, true);
	await assert.rejects(readFile(candidate), { code: "ENOENT" });
	await run("first", 0, false);
	const saved = await readFile(candidate, "utf8");
	assert.doesNotMatch(saved, /proxy|expired|retry/i);
	assert.deepEqual(Object.keys(JSON.parse(saved)[0]).sort(), ["expires", "fingerprint", "session"]);
	assert.equal(await readFile(join(s.notes, "MEMORY.md"), "utf8"), "(no notes yet)\n");
	await s.addSession("first", 20, "resumed");
	await run("first", at(10), false);
	assert.equal(await readFile(candidate, "utf8"), saved);
	await s.addSession("second", 30, "independent confirmation");
	await run("second", at(20), true);
	assert.equal((await listNotes(s.notes)).length, 1);
	await assert.rejects(readFile(candidate), { code: "ENOENT" });
});

test("unresolved hard violations mark organization failed after one repair", async (t) => {
	const s = await setup(t);
	await writeNote(s.notes, "over.md", { name: "over", type: "project", description: "oversized" }, "a".repeat(3000));
	const result = await dream({ ...input(s, agents(s.notes, async () => {})), mode: "organize-only" });
	assert.equal(result.repairTriggered, true);
	assert.equal(result.organizeFailed, true);
});
