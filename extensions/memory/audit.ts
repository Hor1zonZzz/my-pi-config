/**
 * Deterministic, Pi-free pre/post audit for project memory notes.
 * Computes high-precision signals (0 model tokens) to steer the Organizer
 * and enforce post-organize hygiene gates.
 */
import { execFile } from "node:child_process";
import { access, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { isValidNoteName, listNotes, NOTE_TYPES, type NoteInfo, parseNote } from "./store.ts";

const execFileAsync = promisify(execFile);

/** Generous English-native budgets (~2600 B ≈ 400 words); user/feedback protected with higher caps. */
export const SOFT_TOLERANCE_BYTES = 50;
export const NOTE_BUDGET_BYTES = 2600;
export const NOTE_HARD_MAX_BYTES = 2850;
export const PROTECTED_BUDGET_BYTES = 3400;
export const PROTECTED_HARD_MAX_BYTES = 3700;
const PROTECTED_TYPES = new Set(["user", "feedback"]);

const MAX_DRIFT_TOTAL_BYTES = 8_000;
const MAX_EXCERPT_BYTES = 900;
const MAX_DOC_SKILL_ENTRIES = 35;
/** Cap total notes rewritten per organize pass when adding gradual English migration work. */
const MAX_MIGRATION_TARGET_TOTAL = 6;

export function noteBudgets(type: unknown): { soft: number; hard: number } {
	if (typeof type === "string" && PROTECTED_TYPES.has(type)) {
		return { soft: PROTECTED_BUDGET_BYTES, hard: PROTECTED_HARD_MAX_BYTES };
	}
	return { soft: NOTE_BUDGET_BYTES, hard: NOTE_HARD_MAX_BYTES };
}

export interface StalePathHint {
	note: string;
	paths: string[];
}

export interface OversizedNoteHint {
	note: string;
	type: string;
	bytes: number;
	budgetBytes: number;
	hardMaxBytes: number;
	overBy: number;
}

export interface FrontmatterIssue {
	note: string;
	issue: string;
}

export interface DanglingLinkHint {
	note: string;
	targets: string[];
}

export interface MergeCandidate {
	notes: [string, string];
	mutualRef: boolean;
	sharedTokens: string[];
	combinedBytes: number;
}

export interface RepoDriftHint {
	note: string;
	referencedPath: string;
	reason: "newer-sibling-migrations" | "referenced-file-changed";
	changedFiles: string[];
	excerpt: string;
}

export interface MemoryAudit {
	totalNotes: number;
	totalBytes: number;
	stalePaths: StalePathHint[];
	oversizedNotes: OversizedNoteHint[];
	frontmatterIssues: FrontmatterIssue[];
	danglingLinks: DanglingLinkHint[];
	mergeCandidates: MergeCandidate[];
	repoDriftHints: RepoDriftHint[];
	nonEnglishNotes: string[];
	totalNonEnglishCount: number;
	repoDocSkillIndex: string[];
}

const REPO_FILE_EXT = "(?:ts|tsx|js|jsx|mjs|cjs|py|sh|md|json|yaml|yml|sql|toml)";
const REPO_PATH_RE = new RegExp(
	`(?<![A-Za-z0-9_./:-])([A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+\\.${REPO_FILE_EXT})(?![A-Za-z0-9_./-])`,
	"g",
);
const REPO_GLOB_RE = /`([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\*)`/g;
const MD_NOTE_LINK_RE = /\[[^\]]+\]\(((?:[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*\.md)\)/g;
const BACKTICK_TOKEN_RE = /`([^`\n]{3,80})`/g;
const CJK_RE = /[\u3400-\u9fff]/g;

const GENERIC_TOKENS = new Set([
	"completed", "failed", "running", "cancelled", "status", "error",
	"user_id", "started_at", "created_at", "completed_at", "deleted_at",
	"crawler", "postgres", "supabase", "default", "public", "healthz", "readyz",
	"healthy", "ready", "blocked", "cooling", "active", "inactive", "published",
	"request_url", "provider", "records", "journal", "manifest", "dataset",
	"hourly", "daily", "backend", "frontend", "cluster", "retrieval", "storage",
	"session", "sessions", "unknown", "timeout", "retries", "preview", "metrics",
	"service", "systemd", "config", "index", "readme", "build", "deploy",
]);

/** True when > 12% of non-code characters are CJK (flags legacy non-English notes for gradual translation). */
export function isNonEnglishNote(text: string): boolean {
	const cleaned = text.replace(/`[^`]*`/g, "").replace(/\s+/g, "");
	if (cleaned.length < 40) return false;
	const cjk = cleaned.match(CJK_RE)?.length ?? 0;
	return cjk / cleaned.length > 0.12;
}

async function getTopDirs(projectDir: string): Promise<Set<string>> {
	try {
		const entries = await readdir(projectDir, { withFileTypes: true });
		return new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
	} catch {
		return new Set();
	}
}

/**
 * Finds repo-relative file paths (and backticked glob prefixes) mentioned in notes that no longer exist under projectDir.
 * Only checks paths whose first segment is an existing top-level directory in projectDir,
 * so URLs, remote server paths, and non-repo paths are never flagged.
 */
export async function findStaleRepoPaths(notes: string, projectDir: string): Promise<StalePathHint[]> {
	const topDirs = await getTopDirs(projectDir);
	if (topDirs.size === 0) return [];
	const out: StalePathHint[] = [];
	const cache = new Map<string, boolean>();
	for (const note of await listNotes(notes)) {
		const missing = new Set<string>();
		for (const match of note.body.matchAll(REPO_PATH_RE)) {
			const candidate = match[1];
			if (candidate.includes("..")) continue;
			const first = candidate.slice(0, candidate.indexOf("/"));
			if (!topDirs.has(first)) continue;
			let exists = cache.get(candidate);
			if (exists === undefined) {
				try {
					await access(join(projectDir, candidate));
					exists = true;
				} catch {
					exists = false;
				}
				cache.set(candidate, exists);
			}
			if (!exists) missing.add(candidate);
		}
		for (const match of note.body.matchAll(REPO_GLOB_RE)) {
			const glob = match[1];
			const first = glob.slice(0, glob.indexOf("/"));
			if (!topDirs.has(first)) continue;
			const dirPart = dirname(glob);
			const prefix = basename(glob).slice(0, -1);
			try {
				const files = await readdir(join(projectDir, dirPart));
				if (!files.some((f) => f.startsWith(prefix))) missing.add(glob);
			} catch {
				missing.add(glob);
			}
		}
		if (missing.size > 0) out.push({ note: note.path, paths: [...missing].sort() });
	}
	return out;
}

function checkFrontmatter(note: NoteInfo, rawText: string): FrontmatterIssue[] {
	const issues: FrontmatterIssue[] = [];
	const pathStem = note.path.replace(/\.md$/, "");
	const segments = pathStem.split("/");
	const validPath = segments.length >= 1 && segments.length <= 2 && segments.every((seg) => isValidNoteName(seg));
	const fileStem = segments[segments.length - 1];
	if (!rawText.startsWith("---\n")) {
		issues.push({ note: note.path, issue: "missing YAML frontmatter" });
		return issues;
	}
	const { meta } = parseNote(rawText);
	const nameMatches = meta.name === pathStem || (segments.length === 2 && meta.name === fileStem);
	if (!validPath || !nameMatches) {
		issues.push({ note: note.path, issue: `name '${String(meta.name ?? "")}' != '${pathStem}'` });
	}
	if (typeof meta.type !== "string" || !(NOTE_TYPES as readonly string[]).includes(meta.type)) {
		issues.push({ note: note.path, issue: `invalid type '${String(meta.type ?? "")}'` });
	}
	if (typeof meta.description !== "string" || !meta.description.trim()) {
		issues.push({ note: note.path, issue: "missing description" });
	} else if (meta.description.length > 120) {
		issues.push({ note: note.path, issue: `description too long (${meta.description.length} > 120 chars)` });
	}
	return issues;
}

function extractDomainTokens(note: NoteInfo, allNoteNames: Set<string>): Set<string> {
	const tokens = new Set<string>();
	for (const match of note.body.matchAll(BACKTICK_TOKEN_RE)) {
		const raw = match[1].trim();
		if (raw.includes(" ") || raw.length < 5) continue;
		const norm = raw.toLowerCase().replace(/^\/+/, "");
		if (GENERIC_TOKENS.has(norm) || allNoteNames.has(norm)) continue;
		if (/^\d+$/.test(norm)) continue;
		tokens.add(norm);
	}
	return tokens;
}

function findMergeCandidates(noteList: NoteInfo[]): MergeCandidate[] {
	const allNames = new Set(noteList.map((n) => n.name));
	const tokenSets = new Map<string, Set<string>>();
	const tokenFreq = new Map<string, number>();

	for (const n of noteList) {
		const toks = extractDomainTokens(n, allNames);
		tokenSets.set(n.path, toks);
		for (const t of toks) tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + 1);
	}

	const candidates: MergeCandidate[] = [];
	for (let i = 0; i < noteList.length; i++) {
		for (let j = i + 1; j < noteList.length; j++) {
			const a = noteList[i];
			const b = noteList[j];
			if (a.meta.type !== b.meta.type) continue;
			const aRefsB = a.body.includes(`\`${b.name}\``) || a.body.includes(`(${b.path})`);
			const bRefsA = b.body.includes(`\`${a.name}\``) || b.body.includes(`(${a.path})`);
			const mutualRef = aRefsB && bRefsA;
			const oneWayRef = aRefsB || bRefsA;

			const toksA = tokenSets.get(a.path)!;
			const toksB = tokenSets.get(b.path)!;
			const sharedRare: string[] = [];
			for (const t of toksA) {
				if (toksB.has(t) && (tokenFreq.get(t) ?? 0) <= 3) sharedRare.push(t);
			}
			sharedRare.sort();

			// Cross-links alone are navigation, especially after a split. Require independent overlap.
			if ((oneWayRef && sharedRare.length >= 3) || sharedRare.length >= 5) {
				candidates.push({
					notes: [a.path, b.path],
					mutualRef,
					sharedTokens: sharedRare.slice(0, 10),
					combinedBytes: a.size + b.size,
				});
			}
		}
	}
	candidates.sort((x, y) => Number(y.mutualRef) - Number(x.mutualRef) || y.sharedTokens.length - x.sharedTokens.length);
	return candidates.slice(0, 6);
}

async function collectRepoDocSkillIndex(projectDir: string): Promise<string[]> {
	const entries: string[] = [];
	const readTitle = async (absPath: string): Promise<string> => {
		try {
			const head = (await readFile(absPath, "utf8")).slice(0, 800);
			const desc = head.match(/^description:\s*(.+)$/m)?.[1]?.trim();
			if (desc) return desc.slice(0, 80);
			const h1 = head.match(/^#\s+(.+)$/m)?.[1]?.trim();
			return h1 ? h1.slice(0, 80) : "";
		} catch {
			return "";
		}
	};

	const scanFlatDir = async (relDir: string) => {
		try {
			const files = (await readdir(join(projectDir, relDir), { withFileTypes: true }))
				.filter((e) => e.isFile() && e.name.endsWith(".md") && e.name !== "README.md")
				.map((e) => e.name)
				.sort();
			for (const file of files) {
				const rel = `${relDir}/${file}`;
				const title = await readTitle(join(projectDir, rel));
				entries.push(title ? `${rel} — ${title}` : rel);
			}
		} catch {}
	};

	try {
		const skillDirs = (await readdir(join(projectDir, ".agents/skills"), { withFileTypes: true }))
			.filter((e) => e.isDirectory())
			.map((e) => e.name)
			.sort();
		for (const sd of skillDirs) {
			const rel = `.agents/skills/${sd}/SKILL.md`;
			try {
				await access(join(projectDir, rel));
				const title = await readTitle(join(projectDir, rel));
				entries.push(title ? `${rel} — ${title}` : rel);
			} catch {}
		}
	} catch {}

	await scanFlatDir("ops/runbooks");
	return entries.slice(0, MAX_DOC_SKILL_ENTRIES);
}

async function gitChangedFilesSince(projectDir: string, sinceMs: number): Promise<Set<string>> {
	try {
		const sinceIso = new Date(sinceMs).toISOString();
		const { stdout } = await execFileAsync(
			"git",
			["log", `--since=${sinceIso}`, "--name-only", "--pretty=format:"],
			{ cwd: projectDir, timeout: 5_000, maxBuffer: 2 * 1024 * 1024 },
		);
		return new Set(stdout.split("\n").map((s) => s.trim()).filter(Boolean));
	} catch {
		return new Set();
	}
}

async function gitRecentDiffSummary(projectDir: string, relPath: string, sinceMs: number): Promise<string> {
	try {
		const sinceIso = new Date(sinceMs).toISOString();
		const { stdout } = await execFileAsync(
			"git",
			["log", `--since=${sinceIso}`, "-n", "3", "--stat", "--oneline", "--", relPath],
			{ cwd: projectDir, timeout: 5_000, maxBuffer: 512 * 1024 },
		);
		return stdout.trim().slice(0, MAX_EXCERPT_BYTES);
	} catch {
		return "";
	}
}

function migrationKeywords(filename: string): string[] {
	const stem = filename.replace(/^\d+_/, "").replace(/\.sql$/, "");
	const stop = new Set([
		"add", "fix", "drop", "create", "update", "alter", "table", "index",
		"check", "checks", "only", "grants", "allow", "for", "from", "the",
		"chat", "user", "users", "public", "harden", "permissions", "storage",
	]);
	return stem.split("_").filter((w) => w.length >= 2 && !stop.has(w));
}

async function findRepoDriftHints(
	noteList: NoteInfo[],
	projectDir: string,
	sinceMs: number,
): Promise<RepoDriftHint[]> {
	const topDirs = await getTopDirs(projectDir);
	if (topDirs.size === 0) return [];
	const changedSet = await gitChangedFilesSince(projectDir, sinceMs);
	const hints: RepoDriftHint[] = [];
	let totalExcerptBytes = 0;

	const dirCache = new Map<string, string[]>();
	const listDir = async (relDir: string): Promise<string[]> => {
		let files = dirCache.get(relDir);
		if (!files) {
			try {
				files = (await readdir(join(projectDir, relDir))).sort();
			} catch {
				files = [];
			}
			dirCache.set(relDir, files);
		}
		return files;
	};

	for (const note of noteList) {
		const seenRefs = new Set<string>();
		for (const match of note.body.matchAll(REPO_PATH_RE)) {
			const ref = match[1];
			if (seenRefs.has(ref) || ref.includes("..")) continue;
			seenRefs.add(ref);
			const first = ref.slice(0, ref.indexOf("/"));
			if (!topDirs.has(first)) continue;

			const migMatch = ref.match(/^(.+\/migrations)\/(\d{8,14}_.+\.sql)$/);
			if (migMatch) {
				const [, migDir, migFile] = migMatch;
				const allMigs = await listDir(migDir);
				const refKw = new Set(migrationKeywords(migFile));
				const newerRelated: string[] = [];
				for (const f of allMigs) {
					if (f <= migFile || !f.endsWith(".sql")) continue;
					const kw = migrationKeywords(f);
					if (kw.some((k) => refKw.has(k))) newerRelated.push(`${migDir}/${f}`);
				}
				if (newerRelated.length < 3) {
					for (const f of allMigs) {
						if (f <= migFile || !f.endsWith(".sql")) continue;
						const rel = `${migDir}/${f}`;
						if (newerRelated.includes(rel)) continue;
						try {
							const sql = (await readFile(join(projectDir, rel), "utf8")).slice(0, 1500);
							if ([...refKw].some((k) => k.length >= 4 && sql.toLowerCase().includes(k))) {
								newerRelated.push(rel);
							}
						} catch {}
					}
				}
				if (newerRelated.length > 0 && totalExcerptBytes < MAX_DRIFT_TOTAL_BYTES) {
					const snippets: string[] = [];
					for (const rel of newerRelated.slice(0, 3)) {
						try {
							const content = (await readFile(join(projectDir, rel), "utf8")).trim().slice(0, 500);
							snippets.push(`--- ${rel} ---\n${content}`);
						} catch {}
					}
					const excerpt = snippets.join("\n").slice(0, MAX_EXCERPT_BYTES);
					totalExcerptBytes += Buffer.byteLength(excerpt);
					hints.push({
						note: note.path,
						referencedPath: ref,
						reason: "newer-sibling-migrations",
						changedFiles: newerRelated.slice(0, 5),
						excerpt,
					});
				}
				continue;
			}

			if (changedSet.has(ref) && totalExcerptBytes < MAX_DRIFT_TOTAL_BYTES) {
				const excerpt = await gitRecentDiffSummary(projectDir, ref, sinceMs);
				if (excerpt) {
					totalExcerptBytes += Buffer.byteLength(excerpt);
					hints.push({
						note: note.path,
						referencedPath: ref,
						reason: "referenced-file-changed",
						changedFiles: [ref],
						excerpt,
					});
				}
			}
		}
	}
	return hints;
}

export interface AuditOptions {
	sinceMs?: number;
	localOnly?: boolean;
}

export async function auditNotes(notes: string, projectDir?: string, options: AuditOptions = {}): Promise<MemoryAudit> {
	const noteList = await listNotes(notes);
	const existingPaths = new Set(noteList.map((n) => n.path));
	const totalBytes = noteList.reduce((acc, n) => acc + n.size, 0);

	const oversizedNotes: OversizedNoteHint[] = [];
	const frontmatterIssues: FrontmatterIssue[] = [];
	const danglingLinks: DanglingLinkHint[] = [];
	const allNonEnglish: string[] = [];

	for (const n of noteList) {
		const type = typeof n.meta.type === "string" ? n.meta.type : "project";
		const { soft, hard } = noteBudgets(type);
		if (n.size > soft + SOFT_TOLERANCE_BYTES) {
			oversizedNotes.push({ note: n.path, type, bytes: n.size, budgetBytes: soft, hardMaxBytes: hard, overBy: n.size - soft });
		}
		try {
			const raw = await readFile(join(notes, n.path), "utf8");
			frontmatterIssues.push(...checkFrontmatter(n, raw));
			if (isNonEnglishNote(raw)) allNonEnglish.push(n.path);
		} catch {}
		const bad = new Set<string>();
		const noteDir = n.path.includes("/") ? n.path.slice(0, n.path.lastIndexOf("/")) : "";
		for (const m of n.body.matchAll(MD_NOTE_LINK_RE)) {
			const target = m[1];
			const exists = existingPaths.has(target) || (!target.includes("/") && noteDir !== "" && existingPaths.has(`${noteDir}/${target}`));
			if (!exists) bad.add(target);
		}
		if (bad.size > 0) danglingLinks.push({ note: n.path, targets: [...bad].sort() });
	}
	oversizedNotes.sort((a, b) => b.overBy - a.overBy);

	const mergeCandidates = options.localOnly ? [] : findMergeCandidates(noteList);
	const stalePaths = projectDir ? await findStaleRepoPaths(notes, projectDir) : [];

	let repoDriftHints: RepoDriftHint[] = [];
	let repoDocSkillIndex: string[] = [];
	if (projectDir && !options.localOnly) {
		const sinceMs = options.sinceMs ?? (Date.now() - 7 * 24 * 60 * 60 * 1000);
		[repoDriftHints, repoDocSkillIndex] = await Promise.all([
			findRepoDriftHints(noteList, projectDir, sinceMs),
			collectRepoDocSkillIndex(projectDir),
		]);
	}

	// Pace gradual English migration: fill up to MAX_MIGRATION_TARGET_TOTAL total targeted notes per pass.
	const alreadyTargeted = new Set<string>([
		...oversizedNotes.map((x) => x.note),
		...repoDriftHints.map((x) => x.note),
		...mergeCandidates.flatMap((x) => x.notes),
	]);
	const extraBudget = Math.max(0, MAX_MIGRATION_TARGET_TOTAL - alreadyTargeted.size);
	const extraNonEnglish = allNonEnglish.filter((p) => !alreadyTargeted.has(p)).slice(0, extraBudget);

	return {
		totalNotes: noteList.length,
		totalBytes,
		stalePaths,
		oversizedNotes,
		frontmatterIssues,
		danglingLinks,
		mergeCandidates,
		repoDriftHints,
		nonEnglishNotes: extraNonEnglish,
		totalNonEnglishCount: allNonEnglish.length,
		repoDocSkillIndex,
	};
}

export function hasHardViolations(audit: MemoryAudit): boolean {
	return (
		audit.oversizedNotes.some((n) => n.bytes > n.hardMaxBytes) ||
		audit.frontmatterIssues.length > 0 ||
		audit.danglingLinks.length > 0 ||
		audit.stalePaths.length > 0
	);
}

/** True when local hygiene signals justify an automatic organize-only pass without waiting for new sessions. */
export function needsHygienePass(audit: MemoryAudit): boolean {
	return (
		hasHardViolations(audit) ||
		audit.oversizedNotes.length >= 3 ||
		audit.mergeCandidates.length > 0 ||
		audit.totalNonEnglishCount > 0
	);
}

/** Compact one-line health label for the /memory panel. */
export function formatHealthSummary(audit: MemoryAudit): string {
	const parts: string[] = [];
	if (audit.oversizedNotes.length > 0) parts.push(`${audit.oversizedNotes.length} 超限`);
	if (audit.stalePaths.length > 0) parts.push(`${audit.stalePaths.length} 失效路径`);
	if (audit.frontmatterIssues.length > 0) parts.push(`${audit.frontmatterIssues.length} 格式异常`);
	if (audit.danglingLinks.length > 0) parts.push(`${audit.danglingLinks.length} 死链`);
	if (audit.mergeCandidates.length > 0) parts.push(`${audit.mergeCandidates.length} 对高重叠`);
	if (audit.totalNonEnglishCount > 0) parts.push(`${audit.totalNonEnglishCount} 待转英文`);
	return parts.length > 0 ? parts.join(" · ") : "状态健康";
}
