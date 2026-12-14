import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The pi-board contract: every run started through this layer writes its live state to
 * `<agent-dir>/board/<session-id>.json`, tagged with the owner from the run's `board.json`
 * (a Claude session, or the Pi session that dispatched it); the board draws one owner's
 * records and exits when `<agent-dir>/board/ended-<owner>` appears.
 */
export type BoardStatus = "starting" | "running" | "idle" | "aborted" | "done";

export interface BoardRecord {
	v: 2;
	id: string;
	owner: string;
	parent?: string;
	name: string;
	task: string;
	cwd: string;
	pid: number;
	model: string;
	thinking: string;
	status: BoardStatus;
	tool?: string;
	error?: string;
	turns: number;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
	cost: number;
	startedAt: number;
	updatedAt: number;
	endedAt?: number;
}

export function boardDir(agentDir: string): string {
	return join(agentDir, "board");
}

export function endedMarker(agentDir: string, owner: string): string {
	return join(boardDir(agentDir), `ended-${owner}`);
}

/** Atomically writes a record. The board is best effort: failures are ignored. */
export function writeRecord(agentDir: string, record: BoardRecord): void {
	const dir = boardDir(agentDir);
	const path = join(dir, `${record.id}.json`);
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(`${path}.tmp`, JSON.stringify(record));
		renameSync(`${path}.tmp`, path);
	} catch {
		// Never disturb the agent over a status file.
	}
}

export function markEnded(agentDir: string, owner: string): void {
	try {
		mkdirSync(boardDir(agentDir), { recursive: true });
		writeFileSync(endedMarker(agentDir, owner), "");
	} catch {
		// Best effort.
	}
}

/** What a run's board record says about its model, current tool and usage so far. */
export interface UsageSnapshot {
	model: string;
	tool?: string;
	tokens: BoardRecord["tokens"];
	cost: number;
}

export function readUsage(agentDir: string, sessionId: string | undefined): UsageSnapshot | undefined {
	if (!sessionId) return undefined;
	try {
		const r = JSON.parse(readFileSync(join(boardDir(agentDir), `${sessionId}.json`), "utf8"));
		return { model: r.model, tool: r.tool, tokens: r.tokens, cost: r.cost };
	} catch {
		return undefined;
	}
}
