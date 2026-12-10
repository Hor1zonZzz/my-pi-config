/**
 * Lists and searches Pi session files. Free of Pi imports so `node --test` can run it.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

// ── Session files ────────────────────────────────────────────────────────────

export interface SessionFile {
	path: string;
	id: string;
	mtimeMs: number;
	size: number;
}

export function sessionIdFromFile(name: string): string {
	const base = name.replace(/\.jsonl$/, "");
	const underscore = base.indexOf("_");
	return underscore >= 0 ? base.slice(underscore + 1) : base;
}

/** Session files in `dir` changed after `since`, oldest first, leaving out `excludeId`. */
export async function sessionsSince(dir: string, since: number, excludeId?: string): Promise<SessionFile[]> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const out: SessionFile[] = [];
	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		const id = sessionIdFromFile(name);
		if (id === excludeId) continue;
		try {
			const info = await stat(join(dir, name));
			if (info.isFile() && info.mtimeMs > since) out.push({ path: join(dir, name), id, mtimeMs: info.mtimeMs, size: info.size });
		} catch {}
	}
	return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

// ── Session search (episodic recall) ─────────────────────────────────────────

export const DEFAULT_SEARCH_SINCE_DAYS = 30;
export const DEFAULT_SEARCH_LIMIT = 8;
export const MAX_SEARCH_LIMIT = 20;
const MAX_SNIPPETS_PER_SESSION = 3;
const MAX_TOOL_RESULT_SCAN_CHARS = 20_000;
const SNIPPET_BEFORE = 120;
const SNIPPET_AFTER = 200;
const SEARCH_MAX_CHARS = 8_000;

const RELATIVE_TIME_RE = /^(\d+)\s*([hdwm])$/i;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a time bound: relative ('24h', '7d', '2w', '3m'), 'all' (since only), 'YYYY-MM-DD', or ISO timestamp.
 * Returns epoch ms, undefined when omitted for `until`, or NaN when invalid.
 */
export function parseTimeParam(raw: string | undefined, now: number, kind: "since" | "until"): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return kind === "since" ? now - DEFAULT_SEARCH_SINCE_DAYS * 24 * 60 * 60 * 1000 : undefined;
	}
	const lower = trimmed.toLowerCase();
	if (lower === "all") return kind === "since" ? 0 : undefined;
	const rel = RELATIVE_TIME_RE.exec(lower);
	if (rel) {
		const n = Number(rel[1]);
		const unit = rel[2];
		const unitMs =
			unit === "h"
				? 60 * 60 * 1000
				: unit === "d"
					? 24 * 60 * 60 * 1000
					: unit === "w"
						? 7 * 24 * 60 * 60 * 1000
						: 30 * 24 * 60 * 60 * 1000;
		return now - n * unitMs;
	}
	if (DATE_ONLY_RE.test(trimmed)) {
		const suffix = kind === "until" ? "T23:59:59.999Z" : "T00:00:00.000Z";
		return Date.parse(`${trimmed}${suffix}`);
	}
	return Date.parse(trimmed);
}

interface ExtractedMessage {
	index: number;
	role: string;
	text: string;
	priority: number; // higher preferred when picking snippets (user/assistant > toolResult)
}

function extractMessageText(message: Record<string, unknown>): { role: string; text: string; priority: number } | undefined {
	const role = typeof message.role === "string" ? message.role : "";
	const content = message.content;
	if (role === "user") {
		if (typeof content === "string") return content.trim() ? { role, text: content, priority: 3 } : undefined;
		if (Array.isArray(content)) {
			const parts: string[] = [];
			for (const blk of content) {
				if (blk && typeof blk === "object" && (blk as { type?: unknown }).type === "text") {
					const t = (blk as { text?: unknown }).text;
					if (typeof t === "string" && t.trim()) parts.push(t);
				}
			}
			return parts.length ? { role, text: parts.join(" "), priority: 3 } : undefined;
		}
		return undefined;
	}
	if (role === "assistant") {
		if (typeof content === "string") return content.trim() ? { role, text: content, priority: 2 } : undefined;
		if (Array.isArray(content)) {
			const parts: string[] = [];
			for (const blk of content) {
				if (!blk || typeof blk !== "object") continue;
				const b = blk as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
				if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
					parts.push(b.text);
				} else if (b.type === "toolCall" && typeof b.name === "string") {
					let args = "";
					try {
						args = JSON.stringify(b.arguments ?? {}).slice(0, 240);
					} catch {}
					parts.push(`[tool:${b.name} ${args}]`);
				}
				// Intentionally skip thinking and binary/image blocks.
			}
			return parts.length ? { role, text: parts.join(" "), priority: 2 } : undefined;
		}
		return undefined;
	}
	if (role === "toolResult") {
		const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
		if (toolName === "memory") return undefined;
		let raw = "";
		if (typeof content === "string") raw = content;
		else if (Array.isArray(content)) {
			const parts: string[] = [];
			for (const blk of content) {
				if (blk && typeof blk === "object" && (blk as { type?: unknown }).type === "text") {
					const t = (blk as { text?: unknown }).text;
					if (typeof t === "string" && t.trim()) parts.push(t);
				}
			}
			raw = parts.join(" ");
		}
		raw = raw.slice(0, MAX_TOOL_RESULT_SCAN_CHARS).trim();
		return raw ? { role: `toolResult:${toolName}`, text: raw, priority: 1 } : undefined;
	}
	return undefined;
}

interface SearchTerm {
	raw: string;
	/** Digit-only terms (e.g. '502', '9222') require non-digit boundaries so timestamps/PIDs don't false-match. */
	re?: RegExp;
}

function compileTerms(query: string): SearchTerm[] {
	return query
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.map((raw) => (/^\d+$/.test(raw) ? { raw, re: new RegExp(`(?<!\\d)${raw}(?!\\d)`) } : { raw }));
}

function findTermIndex(lower: string, term: SearchTerm): number {
	if (!term.re) return lower.indexOf(term.raw);
	const m = term.re.exec(lower);
	return m ? m.index : -1;
}

function makeSnippet(text: string, terms: readonly SearchTerm[]): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const lower = flat.toLowerCase();
	let best = -1;
	for (const term of terms) {
		const at = findTermIndex(lower, term);
		if (at >= 0 && (best < 0 || at < best)) best = at;
	}
	if (best < 0) best = 0;
	const start = Math.max(0, best - SNIPPET_BEFORE);
	const end = Math.min(flat.length, best + SNIPPET_AFTER);
	return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export interface SessionSearchMatch {
	sessionId: string;
	mtimeMs: number;
	snippets: { index: number; role: string; text: string }[];
}

export interface SessionSearchOptions {
	query: string;
	since?: string;
	until?: string;
	limit?: number;
	excludeId?: string;
	now?: number;
}

export interface SessionSearchResult {
	matches: SessionSearchMatch[];
	scannedFiles: number;
	totalInWindow: number;
	sinceLabel: string;
	untilLabel?: string;
	truncated: boolean;
}

/**
 * Searches a project's raw Pi JSONL sessions (newest first) by space-separated keywords and time window.
 * Skips `thinking` and image blocks and bounds every snippet so large JSONL lines never bloat context.
 */
export async function searchSessions(dir: string, options: SessionSearchOptions): Promise<SessionSearchResult> {
	const now = options.now ?? Date.now();
	const query = options.query.trim();
	if (!query) throw new Error("Error: query is required for search");
	const terms = compileTerms(query);

	const sinceMs = parseTimeParam(options.since, now, "since");
	if (sinceMs === undefined || Number.isNaN(sinceMs)) {
		throw new Error(`Error: Invalid since '${options.since}'. Use e.g. "24h", "7d", "30d", "all", or "YYYY-MM-DD".`);
	}
	const untilMs = parseTimeParam(options.until, now, "until");
	if (untilMs !== undefined && Number.isNaN(untilMs)) {
		throw new Error(`Error: Invalid until '${options.until}'. Use e.g. "7d" or "YYYY-MM-DD".`);
	}
	if (untilMs !== undefined && untilMs < sinceMs) {
		throw new Error("Error: until must be later than since");
	}
	const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT)));

	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return {
			matches: [],
			scannedFiles: 0,
			totalInWindow: 0,
			sinceLabel: options.since?.trim() || `${DEFAULT_SEARCH_SINCE_DAYS}d`,
			untilLabel: options.until?.trim() || undefined,
			truncated: false,
		};
	}

	const candidates: SessionFile[] = [];
	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		const id = sessionIdFromFile(name);
		if (id === options.excludeId) continue;
		try {
			const info = await stat(join(dir, name));
			if (!info.isFile()) continue;
			if (info.mtimeMs < sinceMs) continue;
			if (untilMs !== undefined && info.mtimeMs > untilMs) continue;
			candidates.push({ path: join(dir, name), id, mtimeMs: info.mtimeMs, size: info.size });
		} catch {}
	}
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

	const matches: SessionSearchMatch[] = [];
	let scannedFiles = 0;
	for (const file of candidates) {
		if (matches.length >= limit) break;
		scannedFiles += 1;
		let raw: string;
		try {
			raw = await readFile(file.path, "utf8");
		} catch {
			continue;
		}
		const rawLower = raw.toLowerCase();
		if (!terms.every((t) => rawLower.includes(t.raw))) continue;

		const messages: ExtractedMessage[] = [];
		let msgIndex = 0;
		for (const line of raw.split("\n")) {
			if (!line) continue;
			let entry: Record<string, unknown>;
			try {
				entry = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
			msgIndex += 1;
			const extracted = extractMessageText(entry.message as Record<string, unknown>);
			if (extracted) messages.push({ index: msgIndex, ...extracted });
		}

		// First prefer messages containing ALL terms; fallback to cross-message AND within non-thinking text.
		const scored: { msg: ExtractedMessage; hits: number }[] = [];
		const covered = new Set<string>();
		for (const msg of messages) {
			const lower = msg.text.toLowerCase();
			let hits = 0;
			for (const t of terms) {
				if (findTermIndex(lower, t) >= 0) {
					hits += 1;
					covered.add(t.raw);
				}
			}
			if (hits > 0) scored.push({ msg, hits });
		}
		if (covered.size < terms.length) continue;

		scored.sort((a, b) => b.hits - a.hits || b.msg.priority - a.msg.priority || a.msg.index - b.msg.index);
		const chosen = scored.slice(0, MAX_SNIPPETS_PER_SESSION).sort((a, b) => a.msg.index - b.msg.index);
		matches.push({
			sessionId: file.id,
			mtimeMs: file.mtimeMs,
			snippets: chosen.map(({ msg }) => ({ index: msg.index, role: msg.role, text: makeSnippet(msg.text, terms) })),
		});
	}

	return {
		matches,
		scannedFiles,
		totalInWindow: candidates.length,
		sinceLabel: options.since?.trim() || `${DEFAULT_SEARCH_SINCE_DAYS}d`,
		untilLabel: options.until?.trim() || undefined,
		truncated: scannedFiles < candidates.length,
	};
}

export function formatSearchResult(query: string, result: SessionSearchResult): string {
	const windowDesc = result.untilLabel ? `${result.sinceLabel} .. ${result.untilLabel}` : `since ${result.sinceLabel}`;
	if (result.matches.length === 0) {
		return `No matching past sessions found for "${query}" (${windowDesc}; scanned ${result.scannedFiles} session file(s)). Try broadening \`since\` (e.g. "90d" or "all") or using fewer keywords.`;
	}
	const lines: string[] = [
		`Found ${result.matches.length} matching session(s) (${windowDesc}; scanned ${result.scannedFiles}/${result.totalInWindow} files) for "${query}":`,
	];
	for (const [i, m] of result.matches.entries()) {
		const ts = new Date(m.mtimeMs).toISOString().slice(0, 16).replace("T", " ") + "Z";
		const block = [
			``,
			`${i + 1}. session ${m.sessionId} (${ts})`,
			...m.snippets.map((s) => `   - #${s.index} [${s.role}]: ${s.text}`),
		].join("\n");
		if (lines.join("\n").length + block.length > SEARCH_MAX_CHARS) {
			lines.push("", "… (output truncated; narrow query or time window to see more)");
			break;
		}
		lines.push(block);
	}
	return lines.join("\n");
}
