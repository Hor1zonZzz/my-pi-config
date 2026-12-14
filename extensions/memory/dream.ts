/**
 * Dream, after the Claude cookbook's "dreaming with a dynamic workflow": one analyzer agent that reads
 * the new sessions from the last 14 days in order, oldest first, then one organizer agent driven by
 * a deterministic pre-audit (byte budgets, repo git/migration drift, merge candidates, stale paths,
 * gradual English migration) and checked by a post-organize hard gate (at most one targeted repair pass).
 * Also supports standalone `organize-only` mode so hygiene runs without waiting for new sessions.
 * This module only orchestrates, so it stays free of Pi imports.
 */
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	auditNotes,
	findStaleRepoPaths,
	formatHealthSummary,
	hasHardViolations,
	type MemoryAudit,
	needsHygienePass,
	type StalePathHint,
} from "./audit.ts";
import { type Admission, openAdmission } from "./admission.ts";
import type { CallUsage } from "./call-log.ts";
import { appendCall } from "./call-log.ts";
import { appendLog, listNotes, rebuildIndex, snapshot, snapshotName } from "./store.ts";
import { type SessionFile, sessionsSince } from "./transcript.ts";

export { auditNotes, findStaleRepoPaths, formatHealthSummary, hasHardViolations, needsHygienePass };
export type { MemoryAudit, StalePathHint };

/** Sessions one dream reads (one analyzer); the rest wait for the next dream. */
export const DREAM_MAX_SESSIONS = 20;
export const DREAM_MIN_NEW_SESSIONS = 3;
export const DREAM_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Weekly fallback cadence for low-frequency projects that rarely accumulate 3 sessions within one window. */
export const DREAM_LOW_FREQ_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Minimum JSONL size for a single session to trigger the weekly low-frequency fallback (filters empty sessions). */
export const DREAM_SUBSTANTIVE_SESSION_BYTES = 4 * 1024;
/** Weekly organize-only hygiene cadence when there are not enough new sessions for a full dream. */
export const ORGANIZE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Minimum cooldown between automatic organize-only hygiene runs triggered by local violations. */
export const HYGIENE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** Dreams read only sessions changed within this window: older ones describe a project that has moved on. */
export const DREAM_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const WORK_DIR = ".dream-work";

/** Where the next dream starts reading: after the last dream, but never earlier than the window. */
export function dreamSince(lastDreamAt: number | undefined, now = Date.now()): number {
	return Math.max(lastDreamAt ?? 0, now - DREAM_WINDOW_MS);
}

/**
 * Decides whether automatic full dream should start on session_start:
 * - Regular cadence: >= 24h since lastDreamAt and >= 3 new sessions.
 * - Low-frequency fallback: >= 7d since lastDreamAt (or, for a project that has never dreamed,
 *   at least one substantive session >= 7d old) with >= 1 substantive (>= 4 KB) session.
 */
export function shouldAutoFullDream(
	lastDreamAt: number | undefined,
	freshSessions: readonly SessionFile[],
	now = Date.now(),
): boolean {
	if (freshSessions.length === 0) return false;
	if (now - (lastDreamAt ?? 0) < DREAM_INTERVAL_MS) return false;
	if (freshSessions.length >= DREAM_MIN_NEW_SESSIONS) return true;
	if (lastDreamAt !== undefined) {
		return (
			now - lastDreamAt >= DREAM_LOW_FREQ_INTERVAL_MS &&
			freshSessions.some((s) => s.size >= DREAM_SUBSTANTIVE_SESSION_BYTES)
		);
	}
	return freshSessions.some(
		(s) => s.size >= DREAM_SUBSTANTIVE_SESSION_BYTES && now - s.mtimeMs >= DREAM_LOW_FREQ_INTERVAL_MS,
	);
}

export type DreamMode = "full" | "organize-only";

export interface AgentTask {
	role: "analyze" | "organize" | "organize-repair";
	/** The dream's work directory and the agent's cwd: holds sessions/. */
	workDir: string;
	/** Analyze only: the copied raw session JSONL files (absolute paths) and their ids, oldest first. */
	transcripts?: { path: string; session: string }[];
	admission?: Admission;
	/** Organize / repair: deterministic pre/post audit results. */
	audit?: MemoryAudit;
	/** Analyze only: canonical repo runbooks/skills index to prevent mirroring docs. */
	repoDocSkillIndex?: string[];
}

export interface AgentRun {
	ok: boolean;
	error?: string;
	stopReason: string;
	usage: CallUsage | null;
	toolCalls: number;
	finalText: string;
	/** The agent's own session file under dreams/. */
	sessionFile?: string;
}

export interface ModelRef {
	provider: string;
	model: string;
}

export interface DreamAgents {
	/** DeepSeek Flash, or why it cannot be used. */
	model: ModelRef | { unavailable: string };
	run(task: AgentTask, signal: AbortSignal): Promise<AgentRun>;
}

export interface DreamInput {
	dir: string;
	notes: string;
	/** Project working directory, used only for deterministic pre/post audits (never mutated). */
	projectDir?: string;
	/** Pi's session directory for this project. */
	sessionDir: string;
	/** The running session: left out of the review and used to attribute calls. */
	session: string;
	/** The last dream's lastDreamAt; sessions are read after it, within DREAM_WINDOW_MS. */
	since: number;
	agents: DreamAgents;
	signal: AbortSignal;
	now?: Date;
	maxSessions?: number;
	/** "full" (default): analyze new sessions then organize; "organize-only": audit & organize without sessions. */
	mode?: DreamMode;
	/** Lookback cutoff for git drift audit (defaults to Math.max(since, now - 7d)). */
	driftSinceMs?: number;
}

export interface DreamResult {
	status: "nothing" | "done" | "unavailable" | "aborted" | "error";
	mode?: DreamMode;
	reason?: string;
	sessions: number;
	failedSessions: number;
	created: number;
	updated: number;
	deleted: number;
	organizeFailed: boolean;
	repairTriggered?: boolean;
	preAudit?: MemoryAudit;
	postAudit?: MemoryAudit;
	/** The new lastDreamAt: the newest session file read. Unset unless full mode read sessions. */
	readUntil?: number;
}

async function noteTexts(notes: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for (const note of await listNotes(notes)) {
		try {
			out.set(note.path, await readFile(join(notes, note.path), "utf8"));
		} catch {}
	}
	return out;
}

async function recordRun(
	input: DreamInput,
	ref: ModelRef,
	role: "deepseek-analyze" | "deepseek-organize",
	task: Record<string, unknown>,
	started: number,
	run: AgentRun,
): Promise<void> {
	await appendCall(input.dir, {
		ts: new Date(started).toISOString(),
		session: input.session,
		role,
		provider: ref.provider,
		model: ref.model,
		reasoning: "high",
		latencyMs: Date.now() - started,
		usage: run.usage,
		stopReason: run.stopReason,
		error: run.error ?? null,
		input: task,
		output: { finalText: run.finalText, toolCalls: run.toolCalls, sessionFile: run.sessionFile ?? null },
		outcome: run.ok ? "applied" : "error",
	}).catch(() => {});
}

async function safeRun(agents: DreamAgents, task: AgentTask, signal: AbortSignal): Promise<AgentRun> {
	try {
		return await agents.run(task, signal);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: message, stopReason: "error", usage: null, toolCalls: 0, finalText: "" };
	}
}

export async function dream(input: DreamInput): Promise<DreamResult> {
	const mode: DreamMode = input.mode ?? "full";
	const result: DreamResult = {
		status: "done",
		mode,
		sessions: 0,
		failedSessions: 0,
		created: 0,
		updated: 0,
		deleted: 0,
		organizeFailed: false,
		repairTriggered: false,
	};
	const { agents, signal } = input;
	if ("unavailable" in agents.model) return { ...result, status: "unavailable", reason: agents.model.unavailable };
	const ref = agents.model;
	const now = input.now ?? new Date();

	let sessions: SessionFile[] = [];
	if (mode === "full") {
		const since = dreamSince(input.since, now.getTime());
		sessions = (await sessionsSince(input.sessionDir, since, input.session)).slice(0, input.maxSessions ?? DREAM_MAX_SESSIONS);
		if (sessions.length === 0) return { ...result, status: "nothing", readUntil: input.since };
	} else {
		if ((await listNotes(input.notes)).length === 0) return { ...result, status: "nothing" };
	}

	// Leftovers of a crashed dream are discarded; the lock guarantees no other dream is running.
	await rm(join(input.dir, WORK_DIR), { recursive: true, force: true });
	const workDir = join(input.dir, WORK_DIR, snapshotName(now));
	try {
		await snapshot(input.dir, now);
		await rebuildIndex(input.notes);
		const before = await noteTexts(input.notes);
		await mkdir(join(workDir, "sessions"), { recursive: true });

		if (mode === "full") {
			const files: { session: SessionFile; path: string }[] = [];
			for (const [i, session] of sessions.entries()) {
				const path = join(workDir, "sessions", `${String(i + 1).padStart(2, "0")}-${session.id.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
				await copyFile(session.path, path);
				files.push({ session, path });
			}
			if (signal.aborted) return { ...result, status: "aborted" };
			const transcripts = files.map((file) => ({ path: file.path, session: file.session.id }));
			const admission = await openAdmission(input.dir, transcripts.map((t) => t.session), now.getTime());
			const docAudit = input.projectDir ? await auditNotes(input.notes, input.projectDir, { sinceMs: now.getTime() }) : undefined;
			const started = Date.now();
			const analysis = await safeRun(
				agents,
				{
					role: "analyze",
					workDir,
					transcripts,
					admission,
					...(docAudit && docAudit.repoDocSkillIndex.length > 0 ? { repoDocSkillIndex: docAudit.repoDocSkillIndex } : {}),
				},
				signal,
			);
			await recordRun(input, ref, "deepseek-analyze", { transcripts }, started, analysis);
			if (signal.aborted) return { ...result, status: "aborted" };
			result.sessions = files.length;
			// A failed analysis may have changed some notes; nothing counts as read, so every session is read again next time.
			if (!analysis.ok) {
				await rebuildIndex(input.notes);
				return { ...result, failedSessions: files.length, status: "error", reason: analysis.error ?? "analysis failed" };
			}
			await admission.save();
		}

		// Deterministic pre-organize audit + organize pass.
		if ((await listNotes(input.notes)).length > 0) {
			const sevenDaysAgo = now.getTime() - ORGANIZE_INTERVAL_MS;
			const driftSinceMs =
				input.driftSinceMs ?? (mode === "organize-only" ? sevenDaysAgo : Math.max(input.since || 0, sevenDaysAgo));
			const preAudit = await auditNotes(input.notes, input.projectDir, { sinceMs: driftSinceMs });
			result.preAudit = preAudit;

			const started = Date.now();
			const run = await safeRun(agents, { role: "organize", workDir, audit: preAudit }, signal);
			await recordRun(
				input,
				ref,
				"deepseek-organize",
				{
					mode,
					oversized: preAudit.oversizedNotes.length,
					driftHints: preAudit.repoDriftHints.length,
					mergeCandidates: preAudit.mergeCandidates.length,
					stalePaths: preAudit.stalePaths.length,
					nonEnglishBatch: preAudit.nonEnglishNotes.length,
				},
				started,
				run,
			);
			if (signal.aborted) return { ...result, status: "aborted" };
			result.organizeFailed = !run.ok;

			// Post-organize deterministic hard gate (at most 1 targeted repair pass).
			await rebuildIndex(input.notes);
			let postAudit = await auditNotes(input.notes, input.projectDir, { localOnly: true });
			if (run.ok && hasHardViolations(postAudit) && !signal.aborted) {
				result.repairTriggered = true;
				const repairStart = Date.now();
				const repairRun = await safeRun(agents, { role: "organize-repair", workDir, audit: postAudit }, signal);
				await recordRun(
					input,
					ref,
					"deepseek-organize",
					{
						mode: "repair",
						oversized: postAudit.oversizedNotes.filter((n) => n.bytes > n.hardMaxBytes).length,
						frontmatterIssues: postAudit.frontmatterIssues.length,
						danglingLinks: postAudit.danglingLinks.length,
						stalePaths: postAudit.stalePaths.length,
					},
					repairStart,
					repairRun,
				);
				if (signal.aborted) return { ...result, status: "aborted" };
				if (!repairRun.ok) result.organizeFailed = true;
				await rebuildIndex(input.notes);
				postAudit = await auditNotes(input.notes, input.projectDir, { localOnly: true });
			}
			if (hasHardViolations(postAudit)) result.organizeFailed = true;
			result.postAudit = postAudit;
		}

		// What changed, measured on disk rather than taken from the agents' word.
		await rebuildIndex(input.notes);
		const after = await noteTexts(input.notes);
		for (const [path, text] of after) {
			if (!before.has(path)) result.created += 1;
			else if (before.get(path) !== text) result.updated += 1;
		}
		for (const path of before.keys()) if (!after.has(path)) result.deleted += 1;

		const label =
			mode === "organize-only"
				? `organize-only${result.organizeFailed ? " (failed)" : ""}`
				: `dream read ${result.sessions} sessions (${result.failedSessions} failed${result.organizeFailed ? ", organize failed" : ""})`;
		await appendLog(
			input.dir,
			`${label}${result.repairTriggered ? " +repair" : ""}: created ${result.created}, updated ${result.updated}, deleted ${result.deleted}`,
			now,
		);
		if (sessions.length > 0) result.readUntil = sessions[sessions.length - 1].mtimeMs;
		return result;
	} finally {
		await rm(join(input.dir, WORK_DIR), { recursive: true, force: true });
	}
}
