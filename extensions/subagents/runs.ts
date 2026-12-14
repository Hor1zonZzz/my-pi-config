import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A thin layer over the pi-subagent CLI (git:github.com/badlogic/pi-subagent), shared by the
 * Pi extension and Claude Code's pi-explore mod: start a run, wait for it, steer it, and finish
 * it (keep its transcript among Pi's sessions, then stop it).
 */
export interface RunsConfig {
	agentDir: string;
	/** Environment for CLI calls; defaults to this process's. */
	env?: NodeJS.ProcessEnv;
	/** How to call the CLI; defaults to `node <agent-dir>/git/github.com/badlogic/pi-subagent/subagent.ts`. */
	cli?: string[];
}

/** Who a run is drawn for on pi-board; written beside pi-subagent's own metadata. */
export interface BoardTag {
	owner: string;
	parent?: string;
	name: string;
	task: string;
}

export interface StartOptions {
	name: string;
	/** `provider/model`. */
	model: string;
	thinking: string;
	tools?: string[];
	cwd: string;
	task: string;
	/** The dispatching session, recorded by pi-subagent as the run's parent. */
	parentSessionId?: string;
	board: BoardTag;
}

export interface RunMetadata {
	handle: string;
	name?: string;
	runDir: string;
	sessionFile: string;
	childSessionId?: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	state: string;
	createdAt: string;
}

export type WaitStatus = "done" | "failed" | "aborted" | "timed out";

export interface WaitResult {
	status: WaitStatus;
	text: string;
	error?: string;
}

export const BOARD_TAG_FILE = "board.json";

const cliOf = (cfg: RunsConfig) => cfg.cli ?? ["node", join(cfg.agentDir, "git", "github.com", "badlogic", "pi-subagent", "subagent.ts")];

function call(cfg: RunsConfig, args: string[], options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}) {
	const [command, ...prefix] = cliOf(cfg);
	return new Promise<{ code: number | null; stdout: string; stderr: string; aborted: boolean }>((resolve) => {
		const child = spawn(command!, [...prefix, ...args], { env: options.env ?? cfg.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let aborted = false;
		child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
		child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
		const abort = () => {
			aborted = true;
			child.kill("SIGTERM");
		};
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort, { once: true });
		child.on("error", (error) => resolve({ code: null, stdout, stderr: stderr + error.message, aborted }));
		child.on("close", (code) => {
			options.signal?.removeEventListener("abort", abort);
			resolve({ code, stdout, stderr, aborted });
		});
	});
}

export function runDirOf(cfg: RunsConfig, handle: string): string {
	return join(cfg.agentDir, "subagents", handle);
}

export function readRun(cfg: RunsConfig, handle: string): RunMetadata | undefined {
	try {
		return JSON.parse(readFileSync(join(runDirOf(cfg, handle), "metadata.json"), "utf8"));
	} catch {
		return undefined;
	}
}

export function readBoardTag(runDir: string): BoardTag | undefined {
	try {
		const tag = JSON.parse(readFileSync(join(runDir, BOARD_TAG_FILE), "utf8"));
		return typeof tag?.owner === "string" ? tag : undefined;
	} catch {
		return undefined;
	}
}

/** Starts a run in its own tmux session and returns its handle. */
export async function startRun(cfg: RunsConfig, o: StartOptions): Promise<string> {
	const slash = o.model.indexOf("/");
	if (slash <= 0) throw new Error(`model must be provider/model, got "${o.model}"`);
	const args = ["spawn", "--name", o.name.slice(0, 64), "--provider", o.model.slice(0, slash), "--model", o.model.slice(slash + 1), "--thinking", o.thinking, "--cwd", o.cwd];
	if (o.tools?.length) args.push("--tools", o.tools.join(","));
	args.push("--prompt", o.task);
	// pi-subagent refuses to spawn from inside one of its own runs, and records PI_SESSION_ID as the parent.
	const env = { ...(cfg.env ?? process.env), PI_SUBAGENT_RUN_DIR: "", PI_SESSION_ID: o.parentSessionId ?? "" };
	const out = await call(cfg, args, { env });
	const handle = /\(([a-z0-9]+)\)\s*$/m.exec(out.stdout.split("\n")[0] ?? "")?.[1];
	if (out.code !== 0 || !handle) throw new Error(out.stderr.trim() || out.stdout.trim() || "subagent spawn failed");
	const runDir = runDirOf(cfg, handle);
	try {
		writeFileSync(join(runDir, `${BOARD_TAG_FILE}.tmp`), JSON.stringify(o.board));
		renameSync(join(runDir, `${BOARD_TAG_FILE}.tmp`), join(runDir, BOARD_TAG_FILE));
	} catch {
		// The board is optional.
	}
	return handle;
}

/** Waits until the run finishes its work and returns its last answer. Aborting stops waiting, not the run. */
export async function waitRun(cfg: RunsConfig, handle: string, options: { timeoutSec: number; signal?: AbortSignal }): Promise<WaitResult> {
	const out = await call(cfg, ["wait", handle, "--timeout", String(Math.max(1, Math.round(options.timeoutSec)))], { signal: options.signal });
	if (out.aborted) return { status: "aborted", text: "", error: "Stopped before finishing." };
	const finished = out.stdout.indexOf(`${handle} finished`);
	const text = finished >= 0 ? out.stdout.slice(finished + handle.length + " finished".length).trim() : "";
	if (out.code === 0) return { status: "done", text };
	const error = out.stderr.trim();
	if (/^Timed out/m.test(error)) return { status: "timed out", text, error };
	return { status: "failed", text, error: error || (text ? "The run ended with an error." : `subagent wait exited with code ${out.code}`) };
}

/** Sends a steering message to a run that is working now; a finished or idle run is refused. */
export async function steerRun(cfg: RunsConfig, handle: string, message: string): Promise<void> {
	const status = await call(cfg, ["status", handle]);
	const state = /:\s*(\w+)\s*\(/.exec(status.stdout)?.[1];
	if (status.code !== 0) throw new Error(status.stderr.trim() || `Unknown subagent ${handle}`);
	if (state !== "busy" && state !== "starting") throw new Error(`${handle} is ${state ?? "not running"}; only a working subagent can be steered`);
	const sent = await call(cfg, ["send", handle, message]);
	if (sent.code !== 0) throw new Error(sent.stderr.trim() || "subagent send failed");
}

/** Pi's own session file name for a run's transcript: <sessions>/--<cwd>--/<created>_<id>.jsonl. */
export function archivePath(agentDir: string, meta: Pick<RunMetadata, "cwd" | "createdAt">, sessionId: string): string {
	const dir = `--${meta.cwd.replace(/^\/+|\/+$/g, "").replace(/\//g, "-")}--`;
	return join(agentDir, "sessions", dir, `${meta.createdAt.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
}

function sessionIdOf(meta: RunMetadata): string | undefined {
	if (meta.childSessionId) return meta.childSessionId;
	try {
		return JSON.parse(readFileSync(meta.sessionFile, "utf8").split("\n")[0] ?? "").id;
	} catch {
		return undefined;
	}
}

/** Copies the run's transcript into Pi's sessions, then stops the run (pi-subagent deletes its run directory). */
export async function finishRun(cfg: RunsConfig, handle: string): Promise<{ transcript?: string; sessionId?: string }> {
	const meta = readRun(cfg, handle);
	let transcript: string | undefined;
	const sessionId = meta ? sessionIdOf(meta) : undefined;
	if (meta && sessionId && existsSync(meta.sessionFile) && statSync(meta.sessionFile).size > 0) {
		transcript = archivePath(cfg.agentDir, meta, sessionId);
		try {
			mkdirSync(join(transcript, ".."), { recursive: true });
			copyFileSync(meta.sessionFile, transcript);
		} catch {
			transcript = undefined;
		}
	}
	if (meta) await call(cfg, ["stop", handle]);
	return { transcript, sessionId };
}
