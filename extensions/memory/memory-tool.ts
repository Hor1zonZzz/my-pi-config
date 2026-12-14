/**
 * The `memory` tool definition, shared by the main session (index.ts) and dream agents (dream-agent.ts).
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BASES } from "./admission.ts";
import { executeMemoryCommand, MEMORY_COMMANDS, type MemoryOptions, type MemoryParams } from "./tool.ts";

export const MEMORY_TOOL = "memory";

const noteFields = {
	path: Type.Optional(Type.String({ description: "Path under /memories" })),
	view_range: Type.Optional(Type.Array(Type.Integer(), { minItems: 2, maxItems: 2, description: "[start, end] lines; end -1 = to the end" })),
	file_text: Type.Optional(Type.String({ description: "create: the whole file" })),
	old_str: Type.Optional(Type.String({ description: "str_replace: text that appears exactly once" })),
	new_str: Type.Optional(Type.String({ description: "str_replace: replacement; omit to delete old_str" })),
	insert_line: Type.Optional(Type.Integer({ description: "insert: line to insert after; 0 = top" })),
	insert_text: Type.Optional(Type.String({ description: "insert: text to insert" })),
	old_path: Type.Optional(Type.String({ description: "rename: current path" })),
	new_path: Type.Optional(Type.String({ description: "rename: new path" })),
};

export const memoryParameters = Type.Object({
	command: StringEnum(MEMORY_COMMANDS),
	...noteFields,
	query: Type.Optional(Type.String({ description: "search: space-separated keywords to search this project's past Pi sessions (all must match, case-insensitive)" })),
	since: Type.Optional(Type.String({ description: "search: start of time window, e.g. '24h', '7d', '30d', 'all', or 'YYYY-MM-DD' (default '30d')" })),
	until: Type.Optional(Type.String({ description: "search: optional end of time window, e.g. '7d' or 'YYYY-MM-DD'" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "search: max matching sessions to return (default 8, max 20)" })),
});

const dreamCommands = MEMORY_COMMANDS.filter((command) => command !== "search");
const organizerParameters = Type.Object({
	command: StringEnum(dreamCommands),
	...noteFields,
	intent: Type.Optional(StringEnum(["trim", "edit"], { description: "Required for content writes. trim for size only, edit for substantive changes." })),
});
const analyzerParameters = Type.Object({
	command: StringEnum(dreamCommands.filter((command) => command !== "rename")),
	...noteFields,
	basis: Type.Optional(StringEnum(BASES, { description: "Required for writes. Use forget only for explicit user deletion." })),
	sources: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 20, description: "Supporting session IDs in this batch." })),
	claim: Type.Optional(Type.String({ maxLength: 120, description: "Experience only: stable subject-condition-outcome slug." })),
});

export interface MemoryToolHooks {
	/** The notes directory, or undefined when memory is off. */
	notes(): string | undefined;
	/** Optional project session directory for `search` over past Pi sessions. */
	sessionDir?(): string | undefined;
	/** Optional current session ID to exclude from `search`. */
	currentSession?(): string | undefined;
	options?: MemoryOptions;
	/** Called after a command that changed the notes. */
	onWrite?(): void;
	offMessage?: string;
}

export function createMemoryTool(hooks: MemoryToolHooks) {
	const createText = hooks.options?.overwrite === false ? "create (fails if the file exists)" : "create (creates or overwrites)";
	const mode = hooks.options?.mode;
	const analyzer = mode === "analyze";
	const dream = analyzer || mode === "organize";
	const extra = analyzer
		? ". Supply basis and sources for each write, plus claim for experience."
		: dream
			? ", rename. Supply intent for content writes."
			: ", rename, search (query + optional since/until/limit over this project's past Pi sessions). Keep preferences, corrections, decisions and safety boundaries. Leave one-off details in history. Check current facts against the repo.";
	return defineTool({
		name: MEMORY_TOOL,
		label: "Memory",
		description: `Read and write this project's persistent memory directory /memories. Commands: view (e.g. /memories/example.md, optional view_range), ${createText}, str_replace, insert (after insert_line, 0 = top), delete${extra} Each note is one markdown file with frontmatter (name, description, type: user | feedback | project | reference) followed by the note. /memories/MEMORY.md is generated from the notes' frontmatter and cannot be edited.`,
		promptSnippet: "Read and write this project's persistent memory (/memories)",
		parameters: analyzer ? analyzerParameters : dream ? organizerParameters : memoryParameters,
		async execute(_toolCallId, params) {
			const notes = hooks.notes();
			if (!notes) throw new Error(hooks.offMessage ?? "Memory is off for this project.");
			const result = await executeMemoryCommand(notes, params as MemoryParams, {
				...hooks.options,
				sessionDir: hooks.sessionDir?.() ?? hooks.options?.sessionDir,
				currentSession: hooks.currentSession?.() ?? hooks.options?.currentSession,
			});
			if (result.isError) throw new Error(result.text);
			if (result.wrote) hooks.onWrite?.();
			return { content: [{ type: "text", text: result.text }], details: { command: params.command } };
		},
	});
}
