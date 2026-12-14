import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { archivePath, finishRun, readBoardTag, runDirOf, startRun, steerRun, waitRun } from "./runs.ts";

/**
 * A stand-in for the pi-subagent CLI with its observable contract: spawn prints
 * "Spawned <name> (<handle>)" and creates <agent-dir>/subagents/<handle>/metadata.json;
 * status prints "<name> (<handle>): <state> (...)"; wait prints "<handle> finished\n\n<text>";
 * stop deletes the run directory. Every call is logged.
 */
function fakeCli(behaviour: { state?: string; wait?: string } = {}) {
	const agentDir = mkdtempSync(join(tmpdir(), "subagents-runs-"));
	const log = join(agentDir, "calls.jsonl");
	const script = join(agentDir, "fake-subagent.mjs");
	writeFileSync(
		script,
		`import fs from "node:fs"; import path from "node:path";
const [cmd, ...args] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cmd, args, session: process.env.PI_SESSION_ID, runDir: process.env.PI_SUBAGENT_RUN_DIR }) + "\\n");
const runs = path.join(${JSON.stringify(agentDir)}, "subagents");
const handle = "abc123";
const dir = path.join(runs, handle);
if (cmd === "spawn") {
  fs.mkdirSync(dir, { recursive: true });
  const cwd = args[args.indexOf("--cwd") + 1];
  fs.writeFileSync(path.join(dir, "session.jsonl"), JSON.stringify({ type: "session", id: "child-1" }) + "\\n");
  fs.writeFileSync(path.join(dir, "metadata.json"), JSON.stringify({ handle, runDir: dir, sessionFile: path.join(dir, "session.jsonl"), cwd, createdAt: "2026-12-14T15:00:00.000Z", childSessionId: "child-1", state: "busy" }));
  console.log("Spawned " + args[args.indexOf("--name") + 1] + " (" + handle + ")\\nState: busy");
} else if (cmd === "status") {
  console.log("x (" + handle + "): ${behaviour.state ?? "busy"} (p/m, high)");
} else if (cmd === "wait") {
  ${behaviour.wait ?? 'console.log(handle + " finished\\n\\nThe answer at a.ts:3");'}
} else if (cmd === "stop") {
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("Stopped");
}`,
	);
	const calls = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	return { cfg: { agentDir, cli: [process.execPath, script], env: { ...process.env, PI_SUBAGENT_RUN_DIR: "/somewhere" } }, agentDir, calls };
}

const start = (cfg: Parameters<typeof startRun>[0]) =>
	startRun(cfg, { name: "worker sa-1", model: "openrouter/openai/gpt-6.3-astra", thinking: "medium", tools: ["read", "ls"], cwd: "/repo/x", task: "Do it", parentSessionId: "parent-1", board: { owner: "owner-1", parent: "parent-1", name: "worker sa-1", task: "Do it" } });

test("start passes the role's model, thinking, tools and cwd, records the parent, and tags the run for the board", async () => {
	const { cfg, calls } = fakeCli();
	const handle = await start(cfg);
	assert.equal(handle, "abc123");
	const [spawn] = calls();
	const arg = (flag: string) => spawn.args[spawn.args.indexOf(flag) + 1];
	assert.equal(arg("--provider"), "openrouter");
	assert.equal(arg("--model"), "openai/gpt-6.3-astra");
	assert.equal(arg("--thinking"), "medium");
	assert.equal(arg("--tools"), "read,ls");
	assert.equal(arg("--cwd"), "/repo/x");
	assert.equal(arg("--prompt"), "Do it");
	assert.equal(spawn.session, "parent-1");
	assert.equal(spawn.runDir, "", "a run started from inside another run must not be refused as nested");
	assert.equal(readBoardTag(runDirOf(cfg, handle))?.owner, "owner-1");
});

test("wait returns the last answer, or the failure and timeout the CLI reports", async () => {
	assert.deepEqual(await waitRun(fakeCli().cfg, "abc123", { timeoutSec: 5 }), { status: "done", text: "The answer at a.ts:3" });
	const failed = await waitRun(fakeCli({ wait: 'console.error("abc123 exited before finishing"); process.exit(1);' }).cfg, "abc123", { timeoutSec: 5 });
	assert.equal(failed.status, "failed");
	assert.match(failed.error ?? "", /exited before finishing/);
	const late = await waitRun(fakeCli({ wait: 'console.error("Timed out after 5s waiting for abc123"); process.exit(1);' }).cfg, "abc123", { timeoutSec: 5 });
	assert.equal(late.status, "timed out");
});

test("aborting a wait stops waiting promptly", async () => {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 100);
	const result = await waitRun(fakeCli({ wait: "setInterval(() => {}, 1000);" }).cfg, "abc123", { timeoutSec: 60, signal: controller.signal });
	assert.equal(result.status, "aborted");
});

test("only a working run can be steered; a finished one is refused without sending", async () => {
	const busy = fakeCli({ state: "busy" });
	await steerRun(busy.cfg, "abc123", "focus on the parser");
	assert.deepEqual(busy.calls().find((c) => c.cmd === "send")?.args, ["abc123", "focus on the parser"]);
	const idle = fakeCli({ state: "idle" });
	await assert.rejects(steerRun(idle.cfg, "abc123", "more"), /only a working subagent can be steered/);
	assert.equal(idle.calls().some((c) => c.cmd === "send"), false);
});

test("finishing keeps the transcript among Pi's sessions before the run is stopped", async () => {
	const { cfg, agentDir, calls } = fakeCli();
	const handle = await start(cfg);
	const { transcript, sessionId } = await finishRun(cfg, handle);
	assert.equal(sessionId, "child-1");
	assert.equal(transcript, archivePath(agentDir, { cwd: "/repo/x", createdAt: "2026-12-14T15:00:00.000Z" }, "child-1"));
	assert.equal(transcript, join(agentDir, "sessions", "--repo-x--", "2026-12-14T15-00-00-000Z_child-1.jsonl"));
	assert.match(readFileSync(transcript!, "utf8"), /child-1/);
	assert.equal(calls().at(-1)?.cmd, "stop");
});
