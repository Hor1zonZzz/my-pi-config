/**
 * Dream agents: the analyzer and the organizer are each their own Pi session (Pi SDK `createAgentSession`) on
 * DeepSeek Flash with high thinking.
 *
 * - Analyzer uses `read`, `bash`, `grep`, `find`, `ls`, and `memory` (`overwrite: true, reportBudget: false`)
 *   so it can inspect JSONL session copies with `jq` while all note writes go through `memory` without byte-golfing.
 * - Organizer and Repair use ONLY `read`, `grep`, `ls`, and `memory` (`overwrite: true, reportBudget: true`),
 *   preventing `bash wc -c` loops and direct disk writes; every `memory` write reports exact byte/budget status.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CallUsage } from "./call-log.ts";
import type { AgentRun, AgentTask, DreamAgents } from "./dream.ts";
import { createMemoryTool, MEMORY_TOOL } from "./memory-tool.ts";
import { ANALYZER_AGENT_PROMPT, agentPrompt, analyzeTask, ORGANIZER_AGENT_PROMPT, organizeRepairTask, organizeTask } from "./prompts.ts";
import { MEMORY_ROOT } from "./tool.ts";

/** Base tools for the analyzer (needs bash/jq for raw session JSONL files; no edit/write so notes always go through `memory`). */
export const BASE_TOOLS = ["read", "bash", "grep", "find", "ls"] as const;
/** Restricted toolset for organizer & repair passes: no bash/write/edit. */
export const ORGANIZER_TOOLS = ["read", "grep", "ls"] as const;
const PATH_TOOLS = new Set(["read", "grep", "find", "ls"]);

function addUsage(total: CallUsage | null, usage: unknown): CallUsage | null {
	if (!usage || typeof usage !== "object") return total;
	const u = usage as { input?: number; output?: number; cacheRead?: number; cost?: { total?: number } };
	const base = total ?? { input: 0, output: 0, cacheRead: 0, cost: 0 };
	return {
		input: base.input + (u.input ?? 0),
		output: base.output + (u.output ?? 0),
		cacheRead: base.cacheRead + (u.cacheRead ?? 0),
		cost: base.cost + (u.cost?.total ?? 0),
	};
}

export interface DreamAgentOptions {
	agentDir: string;
	notes: string;
	/** Where the agents' own session files go: <memory>/dreams/. */
	dreamsDir: string;
	model: Model<Api> | undefined;
	unavailable?: string;
}

export function createDreamAgents(options: DreamAgentOptions): DreamAgents {
	const { model } = options;
	return {
		model: !model || options.unavailable ? { unavailable: options.unavailable ?? "DeepSeek Flash is unavailable" } : { provider: model.provider, model: model.id },
		async run(task: AgentTask, signal: AbortSignal): Promise<AgentRun> {
			if (!model) throw new Error("DeepSeek Flash is unavailable");
			const notes = options.notes;
			const analyzer = task.role === "analyze";

			const inline = (pi: ExtensionAPI) => {
				pi.registerTool(createMemoryTool({
					notes: () => notes,
					options: {
						mode: analyzer ? "analyze" : "organize",
						admission: task.admission,
						trims: analyzer ? undefined : new Map(),
						overwrite: true,
						reportBudget: !analyzer,
					},
				}));
				pi.on("tool_call", (event) => {
					if (!PATH_TOOLS.has(event.toolName)) return undefined;
					// Agents naturally reuse the memory tool's /memories paths with read/grep; map them to the notes directory.
					const input = event.input as { path?: string };
					if (typeof input.path === "string" && (input.path === MEMORY_ROOT || input.path.startsWith(`${MEMORY_ROOT}/`))) {
						input.path = notes + input.path.slice(MEMORY_ROOT.length);
					}
					return undefined;
				});
			};

			const resourceLoader = new DefaultResourceLoader({
				cwd: task.workDir,
				agentDir: options.agentDir,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				systemPrompt: agentPrompt(analyzer ? ANALYZER_AGENT_PROMPT : ORGANIZER_AGENT_PROMPT, notes, new Date()),
				extensionFactories: [{ name: `memory-dream-${task.role}`, factory: inline }],
			});
			await resourceLoader.reload();
			const { session } = await createAgentSession({
				cwd: task.workDir,
				agentDir: options.agentDir,
				model,
				thinkingLevel: "high",
				resourceLoader,
				tools: [...(analyzer ? BASE_TOOLS : ORGANIZER_TOOLS), MEMORY_TOOL],
				sessionManager: SessionManager.create(task.workDir, options.dreamsDir),
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true, maxRetries: 2 } }),
			});

			let usage: CallUsage | null = null;
			let toolCalls = 0;
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "message_end" && event.message.role === "assistant") usage = addUsage(usage, event.message.usage);
				if (event.type === "tool_execution_start") toolCalls += 1;
			});
			const onAbort = () => void session.abort();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				if (signal.aborted) throw new Error("aborted");
				const promptText = analyzer
					? analyzeTask(task.transcripts ?? [], task.repoDocSkillIndex)
					: task.role === "organize-repair" && task.audit
						? organizeRepairTask(task.audit)
						: organizeTask(task.audit);
				await session.prompt(promptText);
				const last = [...session.messages].reverse().find((message) => message.role === "assistant") as
					| { stopReason?: string; errorMessage?: string }
					| undefined;
				const stopReason = last?.stopReason ?? "error";
				const ok = !signal.aborted && stopReason === "stop";
				return {
					ok,
					error: ok ? undefined : (last?.errorMessage ?? (signal.aborted ? "aborted" : `stopped: ${stopReason}`)),
					stopReason,
					usage,
					toolCalls,
					finalText: session.getLastAssistantText() ?? "",
					sessionFile: session.sessionFile,
				};
			} finally {
				signal.removeEventListener("abort", onAbort);
				unsubscribe();
				session.dispose();
			}
		},
	};
}
