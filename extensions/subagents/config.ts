import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type AgentDefinition, THINKING_LEVELS, type ThinkingLevel } from "./agents.ts";

/** A user's choice for one agent, set with /subagents; absent fields keep the agent file's value. */
export interface AgentOverride {
	model?: string;
	thinking?: ThinkingLevel;
}

export type Overrides = Record<string, AgentOverride>;

const isThinking = (value: unknown): value is ThinkingLevel => (THINKING_LEVELS as readonly unknown[]).includes(value);
const isModel = (value: unknown): value is string => typeof value === "string" && /^[^/\s]+\/\S+$/.test(value);

/** Reads `{ "agents": { name: { model, thinking } } }`; a missing or broken file, or invalid fields, count as no override. */
export function readOverrides(path: string): Overrides {
	let parsed: any;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return {};
	}
	const out: Overrides = {};
	for (const [name, value] of Object.entries(parsed?.agents ?? {})) {
		const v = value as any;
		const override: AgentOverride = {};
		if (isModel(v?.model)) override.model = v.model;
		if (isThinking(v?.thinking)) override.thinking = v.thinking;
		if (override.model || override.thinking) out[name] = override;
	}
	return out;
}

export function writeOverrides(path: string, overrides: Overrides): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.tmp`, `${JSON.stringify({ agents: overrides }, null, 2)}\n`);
	renameSync(`${path}.tmp`, path);
}

/** Sets or, with null, clears fields of one agent's override, dropping it once empty. */
export function setOverride(overrides: Overrides, name: string, patch: { model?: string | null; thinking?: ThinkingLevel | null }): Overrides {
	const next: AgentOverride = { ...overrides[name] };
	if (patch.model === null) delete next.model;
	else if (patch.model !== undefined) {
		if (!isModel(patch.model)) throw new Error(`model must be provider/model, got "${patch.model}"`);
		next.model = patch.model;
	}
	if (patch.thinking === null) delete next.thinking;
	else if (patch.thinking !== undefined) {
		if (!isThinking(patch.thinking)) throw new Error(`thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		next.thinking = patch.thinking;
	}
	const out = { ...overrides };
	if (next.model || next.thinking) out[name] = next;
	else delete out[name];
	return out;
}

export function applyOverride(agent: AgentDefinition, override: AgentOverride | undefined): AgentDefinition {
	return { ...agent, model: override?.model ?? agent.model, thinking: override?.thinking ?? agent.thinking };
}
