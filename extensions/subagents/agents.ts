import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface AgentDefinition {
	name: string;
	description: string;
	/** `provider/model`; absent means the dispatching session's model. */
	model?: string;
	/** Absent means the dispatching session's thinking level. */
	thinking?: ThinkingLevel;
	/** Tool allowlist; absent means the child keeps every tool the user's Pi has. */
	tools?: string[];
	/** Appended to the child's system prompt. */
	prompt: string;
}

/** Parses an agent file: `---` frontmatter of `key: value` lines, then the prompt. */
export function parseAgent(source: string, fallbackName: string): AgentDefinition {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
	if (!match) throw new Error(`${fallbackName}: missing --- frontmatter`);
	const fields = new Map<string, string>();
	for (const line of match[1]!.split(/\r?\n/)) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const colon = line.indexOf(":");
		if (colon < 0) throw new Error(`${fallbackName}: bad frontmatter line "${line}"`);
		fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
	}
	const name = fields.get("name") || fallbackName;
	if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`${fallbackName}: invalid agent name "${name}"`);
	const description = fields.get("description");
	if (!description) throw new Error(`${name}: description is required`);
	const model = fields.get("model");
	if (model && model !== "inherit" && !model.includes("/")) throw new Error(`${name}: model must be provider/model or inherit`);
	const thinking = fields.get("thinking");
	if (thinking && thinking !== "inherit" && !(THINKING_LEVELS as readonly string[]).includes(thinking)) {
		throw new Error(`${name}: thinking must be one of ${THINKING_LEVELS.join(", ")} or inherit`);
	}
	const tools = fields.get("tools");
	return {
		name,
		description,
		model: model && model !== "inherit" ? model : undefined,
		thinking: thinking && thinking !== "inherit" ? (thinking as ThinkingLevel) : undefined,
		tools: tools && tools !== "inherit" ? tools.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
		prompt: match[2]!.trim(),
	};
}

/** Loads every `*.md` agent in a directory, sorted by name. */
export function loadAgents(dir: string): AgentDefinition[] {
	return readdirSync(dir)
		.filter((file) => file.endsWith(".md"))
		.sort()
		.map((file) => parseAgent(readFileSync(join(dir, file), "utf8"), basename(file, ".md")));
}
