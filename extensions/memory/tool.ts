/**
 * The `memory` tool's commands, following Anthropic's memory tool (memory_20250818):
 * view, create, str_replace, insert, delete, rename under a virtual /memories root.
 * Free of Pi imports so `node --test` can run it.
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { type Admission, allowRestore, type Evidence, isForgotten, markForgotten } from "./admission.ts";
import { noteBudgets, SOFT_TOLERANCE_BYTES } from "./audit.ts";
import { INDEX_FILE, listNotes, parseNote, rebuildIndex } from "./store.ts";
import { formatSearchResult, searchSessions } from "./transcript.ts";

function sizeReport(text: string, reportBudget = true): string {
	if (!reportBudget) return "";
	const bytes = Buffer.byteLength(text);
	const { meta } = parseNote(text);
	const { soft } = noteBudgets(meta.type);
	const status = bytes <= soft + SOFT_TOLERANCE_BYTES
		? `within ${soft} B budget (+${SOFT_TOLERANCE_BYTES} B tolerance), stop trimming`
		: `OVER ${soft} B budget by +${bytes - soft} B`;
	return ` (${bytes} bytes, ${text.length} chars — ${status})`;
}

export const MEMORY_ROOT = "/memories";
export const MEMORY_COMMANDS = ["view", "create", "str_replace", "insert", "delete", "rename", "search"] as const;
export type MemoryCommand = (typeof MEMORY_COMMANDS)[number];
const VIEW_MAX_CHARS = 16_000;
const FILE_MAX_BYTES = 100_000;

export interface MemoryParams extends Evidence {
	command: MemoryCommand;
	intent?: "trim" | "edit";
	path?: string;
	view_range?: number[];
	file_text?: string;
	old_str?: string;
	new_str?: string;
	insert_line?: number;
	insert_text?: string;
	old_path?: string;
	new_path?: string;
	query?: string;
	since?: string;
	until?: string;
	limit?: number;
}

export interface MemoryResult {
	text: string;
	isError: boolean;
	/** True when the command changed the notes directory. */
	wrote: boolean;
}

export class MemoryPathError extends Error {}

/** Maps /memories/... onto the notes directory and rejects anything that escapes it. */
export function resolveMemoryPath(root: string, path: string | undefined): string {
	if (typeof path !== "string" || path.length === 0) throw new MemoryPathError("Error: path is required");
	let decoded = path;
	try {
		decoded = decodeURIComponent(path);
	} catch {}
	if (decoded !== MEMORY_ROOT && !decoded.startsWith(`${MEMORY_ROOT}/`)) {
		throw new MemoryPathError(`Error: The path ${path} must start with ${MEMORY_ROOT}`);
	}
	if (decoded.includes("\\") || decoded.split("/").includes("..")) {
		throw new MemoryPathError(`Error: The path ${path} is not allowed`);
	}
	const base = resolve(root);
	const real = resolve(base, `.${decoded.slice(MEMORY_ROOT.length)}`);
	if (real !== base && !real.startsWith(base + sep)) throw new MemoryPathError(`Error: The path ${path} is not allowed`);
	return real;
}

function virtualPath(root: string, real: string): string {
	const rel = relative(resolve(root), real).split(sep).join("/");
	return rel ? `${MEMORY_ROOT}/${rel}` : MEMORY_ROOT;
}

function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
	return `${(bytes / 1024 / 1024).toFixed(1)}M`;
}

async function kind(path: string): Promise<"file" | "dir" | undefined> {
	try {
		const info = await stat(path);
		return info.isDirectory() ? "dir" : info.isFile() ? "file" : undefined;
	} catch {
		return undefined;
	}
}

function numbered(text: string, start = 1): string {
	return text
		.split("\n")
		.map((line, i) => `${String(i + start).padStart(6, " ")}\t${line}`)
		.join("\n");
}

function isIndex(root: string, real: string): boolean {
	return real === join(resolve(root), INDEX_FILE);
}

const ok = (text: string, wrote = false): MemoryResult => ({ text, isError: false, wrote });
const fail = (text: string): MemoryResult => ({ text, isError: true, wrote: false });

export interface MemoryOptions {
	mode?: "foreground" | "analyze" | "organize";
	admission?: Admission;
	/** Per-organizer-run counters, separate for the repair pass. */
	trims?: Map<string, number>;
	/** `create` on an existing file overwrites it (default) or fails, as in Anthropic's reference handler. */
	overwrite?: boolean;
	/** Append byte/budget status to write responses (default true; disabled for dream analyzer to prevent byte-golfing). */
	reportBudget?: boolean;
	/** Project's Pi session directory, enabling `search` over raw session history. */
	sessionDir?: string;
	/** Current running session ID, excluded from `search`. */
	currentSession?: string;
	/** Optional epoch ms override for deterministic tests. */
	now?: number;
}

/** Commands on one notes directory run one at a time, so parallel agents in this process never interleave a read-modify-write. */
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(root: string, task: () => Promise<T>): Promise<T> {
	const key = resolve(root);
	const previous = queues.get(key) ?? Promise.resolve();
	const next = previous.then(task, task);
	const settled = next.catch(() => {});
	queues.set(key, settled);
	void settled.then(() => {
		if (queues.get(key) === settled) queues.delete(key);
	});
	return next;
}

export async function executeMemoryCommand(root: string, params: MemoryParams, options: MemoryOptions = {}): Promise<MemoryResult> {
	if (params.command === "search") {
		try {
			if (!options.sessionDir || (options.mode && options.mode !== "foreground")) return fail("Error: Session search is unavailable in this context.");
			const query = params.query ?? "";
			const res = await searchSessions(options.sessionDir, {
				query,
				since: params.since,
				until: params.until,
				limit: params.limit,
				excludeId: options.currentSession,
				now: options.now,
			});
			return ok(formatSearchResult(query.trim(), res));
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
	}
	return serialized(root, async () => {
		await mkdir(root, { recursive: true });
		try {
			if (params.command === "view") return await view(root, params);
			const result = await writeWithPolicy(root, params, options);
			if (result.wrote) await rebuildIndex(root);
			return result;
		} catch (error) {
			if (error instanceof MemoryPathError) return fail(error.message);
			return fail(`Error: ${error instanceof Error ? error.message : String(error)}`);
		}
	});
}

/** Runs inside the notes queue so checks and successful-write counters see the same version. */
async function writeWithPolicy(root: string, params: MemoryParams, options: MemoryOptions): Promise<MemoryResult> {
	const { mode, admission, trims } = options;
	const deleting = params.command === "delete";
	const renaming = params.command === "rename";
	const real = resolveMemoryPath(root, renaming ? params.new_path : params.path);
	const path = relative(root, real);
	const dir = dirname(resolve(root));
	if (!path || isIndex(root, real)) return fail("Cannot change the memory root or generated MEMORY.md.");

	if (mode === "analyze" || mode === "organize") {
		if (!deleting && await isForgotten(dir, path)) {
			return fail("User-deleted note. Do not recreate its contents under any path.");
		}
		const source = renaming ? resolveMemoryPath(root, params.old_path) : real;
		if (await kind(source) === "dir") return fail("Dreams may only change individual files.");
	}

	let accepted: (() => void) | undefined;
	if (mode === "analyze") {
		if (renaming) return fail("Leave renaming to the organizer.");
		if (!admission) return fail("Missing analyzer evidence context.");
		const decision = admission.check(params, deleting);
		if (decision.error) return fail(decision.error);
		if (decision.deferred) return ok("Deferred. No note written. Wait for independent evidence from another session.");
		accepted = decision.accepted;
	}
	if (mode === "organize" && !deleting && !renaming) {
		if (params.intent !== "trim" && params.intent !== "edit") return fail("Supply intent: trim for size only, edit for substantive changes.");
		if (params.intent === "trim") {
			if (!trims || await kind(real) !== "file") return fail("Only trim existing notes in an organizer pass.");
			const current = await readFile(real, "utf8");
			const { soft } = noteBudgets(parseNote(current).meta.type);
			const attempts = trims.get(real) ?? 0;
			if (Buffer.byteLength(current) <= soft + SOFT_TOLERANCE_BYTES || attempts >= 2) {
				return ok("Skipped. Stop trimming this note and move on to the next task.");
			}
			accepted = () => trims.set(real, attempts + 1);
		}
	}
	if (deleting && (mode === "foreground" || (mode === "analyze" && params.basis === "forget"))) {
		const entry = await kind(real);
		if (entry === "dir") {
			for (const note of await listNotes(root)) {
				if (note.path.startsWith(path + "/")) await markForgotten(dir, note.path);
			}
		} else if (entry || mode === "analyze") {
			await markForgotten(dir, path);
			if (!entry) return ok("Already absent. Future Dream writes to this path are blocked.");
		}
	}

	const result = await applyWrite(root, real, params, options);
	if (result.wrote) {
		accepted?.();
		if (mode === "foreground" && !deleting) await allowRestore(dir, path);
	}
	return result;
}

async function applyWrite(root: string, real: string, params: MemoryParams, options: MemoryOptions): Promise<MemoryResult> {
	switch (params.command) {
		case "create": {
			const text = params.file_text ?? "";
			if (Buffer.byteLength(text) > FILE_MAX_BYTES) return fail(`Error: A memory file is limited to ${FILE_MAX_BYTES} bytes`);
			const existing = await kind(real);
			if (existing === "dir") return fail(`Error: ${params.path} is a directory`);
			if (existing === "file" && options.overwrite === false) {
				return fail(`Error: File ${params.path} already exists. View it and change it with str_replace or insert instead.`);
			}
			await mkdir(dirname(real), { recursive: true });
			await writeFile(real, text, "utf8");
			return ok(`File created successfully at: ${params.path}${sizeReport(text, options.reportBudget)}`, true);
		}
		case "str_replace": {
			if ((await kind(real)) !== "file") return fail(`Error: The path ${params.path} does not exist. Please provide a valid path.`);
			const oldStr = params.old_str ?? "";
			if (!oldStr) return fail("Error: old_str is required");
			const content = await readFile(real, "utf8");
			const lines: number[] = [];
			let at = content.indexOf(oldStr);
			while (at >= 0) {
				lines.push(content.slice(0, at).split("\n").length);
				at = content.indexOf(oldStr, at + 1);
			}
			if (lines.length === 0) return fail(`No replacement was performed, old_str \`${oldStr}\` did not appear verbatim in ${params.path}.`);
			if (lines.length > 1) {
				return fail(`No replacement was performed. Multiple occurrences of old_str \`${oldStr}\` in lines: ${lines.join(", ")}. Please ensure it is unique`);
			}
			const updated = content.replace(oldStr, () => params.new_str ?? "");
			await writeFile(real, updated, "utf8");
			const line = lines[0];
			const snippetLines = updated.split("\n");
			const from = Math.max(1, line - 3);
			const snippet = snippetLines.slice(from - 1, line + 3 + (params.new_str ?? "").split("\n").length).join("\n");
			return ok(`The memory file has been edited.${sizeReport(updated, options.reportBudget)}\n${numbered(snippet, from)}`, true);
		}
		case "insert": {
			if ((await kind(real)) !== "file") return fail(`Error: The path ${params.path} does not exist`);
			const lines = (await readFile(real, "utf8")).split("\n");
			const lineNo = params.insert_line ?? -1;
			if (!Number.isInteger(lineNo) || lineNo < 0 || lineNo > lines.length) {
				return fail(`Error: Invalid \`insert_line\` parameter: ${lineNo}. It should be within the range of lines of the file: [0, ${lines.length}]`);
			}
			lines.splice(lineNo, 0, (params.insert_text ?? "").replace(/\n$/, ""));
			const updated = lines.join("\n");
			await writeFile(real, updated, "utf8");
			return ok(`The file ${params.path} has been edited.${sizeReport(updated, options.reportBudget)}`, true);
		}
		case "delete": {
			if (!(await kind(real))) return fail(`Error: The path ${params.path} does not exist`);
			await rm(real, { recursive: true, force: true });
			await pruneEmptyParent(root, real);
			return ok(`Successfully deleted ${params.path}`, true);
		}
		case "rename": {
			const from = resolveMemoryPath(root, params.old_path);
			const to = real;
			if (from === resolve(root)) return fail("Error: Cannot rename the /memories directory itself");
			if (isIndex(root, from)) return fail(`Error: ${MEMORY_ROOT}/${INDEX_FILE} is generated from the notes`);
			if (!(await kind(from))) return fail(`Error: The path ${params.old_path} does not exist`);
			if (await kind(to)) return fail(`Error: The destination ${params.new_path} already exists`);
			await mkdir(dirname(to), { recursive: true });
			await rename(from, to);
			await pruneEmptyParent(root, from);
			return ok(`Successfully renamed ${params.old_path} to ${params.new_path}`, true);
		}
		default:
			return fail(`Error: unknown command ${String((params as { command?: unknown }).command)}`);
	}
}

async function view(root: string, params: MemoryParams): Promise<MemoryResult> {
	const real = resolveMemoryPath(root, params.path ?? MEMORY_ROOT);
	const type = await kind(real);
	if (!type) return fail(`The path ${params.path} does not exist. Please provide a valid path.`);
	if (type === "dir") {
		const rows: string[] = [];
		const total = await listDir(root, real, 1, rows);
		const vpath = virtualPath(root, real);
		return ok(
			`Here're the files and directories up to 2 levels deep in ${vpath}, excluding hidden items and node_modules:\n${humanSize(total)}\t${vpath}${rows.length ? `\n${rows.join("\n")}` : ""}`,
		);
	}
	const content = await readFile(real, "utf8");
	const lines = content.replace(/\n$/, "").split("\n");
	if (lines.length > 999_999) return fail(`File ${params.path} exceeds maximum line limit of 999,999 lines.`);
	let start = 1;
	let end = lines.length;
	if (params.view_range && params.view_range.length === 2) {
		start = Math.max(1, Math.floor(params.view_range[0]));
		end = params.view_range[1] === -1 ? lines.length : Math.min(lines.length, Math.floor(params.view_range[1]));
		if (start > end) return fail(`Error: Invalid view_range ${JSON.stringify(params.view_range)} for a file with ${lines.length} lines`);
	}
	let body = numbered(lines.slice(start - 1, end).join("\n"), start);
	if (!params.view_range && body.length > VIEW_MAX_CHARS) {
		body = `${body.slice(0, body.lastIndexOf("\n", VIEW_MAX_CHARS))}\n… (truncated; use view_range to read further)`;
	}
	return ok(`Here's the content of ${params.path} with line numbers:\n${body}`);
}

async function pruneEmptyParent(root: string, filePath: string): Promise<void> {
	const base = resolve(root);
	const parent = dirname(filePath);
	if (parent === base || !parent.startsWith(base + sep)) return;
	try {
		const rest = await readdir(parent);
		if (rest.length === 0) await rm(parent, { recursive: true, force: true });
	} catch {}
}

async function listDir(root: string, dir: string, depth: number, rows: string[]): Promise<number> {
	let total = 0;
	const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			const before = rows.length;
			rows.push("");
			const size = depth < 2 ? await listDir(root, full, depth + 1, rows) : 0;
			rows[before] = `${humanSize(size)}\t${virtualPath(root, full)}`;
			total += size;
		} else if (entry.isFile()) {
			const size = (await stat(full)).size;
			rows.push(`${humanSize(size)}\t${virtualPath(root, full)}`);
			total += size;
		}
	}
	return total;
}
