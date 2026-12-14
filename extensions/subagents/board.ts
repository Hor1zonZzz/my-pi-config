import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildUsage } from "./runner.ts";

/**
 * The pi-board contract: every Pi process started for a board owner (a Claude session
 * or a Pi session that dispatched subagents) writes its live state to
 * `<agent-dir>/board/<session-id>.json`; the board draws the owner's records and exits
 * when `<agent-dir>/board/ended-<owner>` appears.
 */
export const BOARD_ENV = {
	/** Board owner id: the Claude session id, or the dispatching root Pi session id. */
	owner: "PI_BOARD_OWNER",
	/** Session id of the Pi that dispatched this one, when a Pi did. */
	parent: "PI_BOARD_PARENT_SESSION",
	name: "PI_BOARD_NAME",
	task: "PI_BOARD_TASK",
} as const;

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
	tokens: Pick<ChildUsage, "input" | "output" | "cacheRead" | "cacheWrite">;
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
