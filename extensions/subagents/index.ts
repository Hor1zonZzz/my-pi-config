import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir, ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentDefinition, loadAgents, THINKING_LEVELS, type ThinkingLevel } from "./agents.ts";
import { BOARD_ENV, type BoardRecord, markEnded, writeRecord } from "./board.ts";
import { applyOverride, readOverrides, setOverride, writeOverrides } from "./config.ts";
import { type ChildProgress, type ChildResult, runChild } from "./runner.ts";

const AGENTS = loadAgents(join(dirname(fileURLToPath(import.meta.url)), "agents"));
/** Set on every child so it can neither register the tool nor dispatch further subagents. */
const CHILD_ENV = "PI_SUBAGENT_CHILD";
const MESSAGE_TYPE = "subagent";
const RESULT_LIMIT = 40_000;
const BOARD_WRITE_DELAY_MS = 150;
const BOARD_BIN = join(homedir(), ".local", "bin", "pi-board");

type JobStatus = "running" | "done" | "failed" | "aborted" | "cancelled";

interface Job {
	id: string;
	agent: string;
	task: string;
	status: JobStatus;
	startedAt: number;
	endedAt?: number;
	progress?: ChildProgress;
	result?: ChildResult;
	/** Set once the result reached the model through subagent_job, so it is not delivered again. */
	collected: boolean;
	controller: AbortController;
	done: Promise<void>;
}

function tok(n: number): string {
	return n < 1000 ? String(n) : n < 1e6 ? `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`;
}

function usageLine(p: ChildProgress | undefined): string {
	if (!p) return "starting";
	const input = p.usage.input + p.usage.cacheRead + p.usage.cacheWrite;
	return `↑${tok(input)} ↓${tok(p.usage.output)} $${p.usage.cost.total.toFixed(3)}`;
}

function cut(text: string): string {
	return text.length <= RESULT_LIMIT ? text : `${text.slice(0, RESULT_LIMIT)}\n… [${text.length - RESULT_LIMIT} more characters cut]`;
}

function footer(agent: string, r: ChildResult): string {
	const session = r.sessionId ? `; pass sessionId="${r.sessionId}" with agent "${agent}" to follow up` : "";
	return `[subagent ${agent} ${r.status} · ${usageLine(r)}${session}]`;
}

function resultText(agent: string, r: ChildResult): string {
	const body = r.status === "done" ? r.text || "(no text)" : `${r.error ?? r.status}${r.text ? `\n\n${r.text}` : ""}`;
	return `${cut(body)}\n\n${footer(agent, r)}`;
}

/** How to start Pi again: the same runtime and entry script as this process. */
function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && !script.startsWith("/$bunfs/") && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	return { command: "pi", args };
}

function agentOf(name: string): AgentDefinition | undefined {
	return AGENTS.find((a) => a.name === name);
}

export default function subagents(pi: ExtensionAPI) {
	const agentDir = getAgentDir();
	/** The user's model and thinking choices per agent, set with /subagents; applies to every session. */
	const overridesPath = join(agentDir, "subagents.json");
	const effective = (agent: AgentDefinition) => applyOverride(agent, readOverrides(overridesPath)[agent.name]);
	const isChild = process.env[CHILD_ENV] === "1";
	const boardOwner = process.env[BOARD_ENV.owner];

	// ---- Board reporting: a Pi started for a board writes its own live record. ----
	if (boardOwner) {
		let record: BoardRecord | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const flush = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			if (!record) return;
			record.updatedAt = Date.now();
			writeRecord(agentDir, record);
		};
		const save = () => {
			if (!timer) timer = setTimeout(flush, BOARD_WRITE_DELAY_MS);
		};
		pi.on("session_start", (_event, ctx) => {
			const id = ctx.sessionManager.getSessionId();
			if (record?.id === id) return;
			record = {
				v: 2,
				id,
				owner: boardOwner,
				parent: process.env[BOARD_ENV.parent] || undefined,
				name: process.env[BOARD_ENV.name] || "pi",
				task: process.env[BOARD_ENV.task] || "",
				cwd: ctx.cwd,
				pid: process.pid,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
				thinking: pi.getThinkingLevel(),
				status: "starting",
				turns: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				cost: 0,
				startedAt: Date.now(),
				updatedAt: Date.now(),
			};
			flush();
		});
		pi.on("agent_start", () => {
			if (!record) return;
			record.status = "running";
			record.error = undefined;
			save();
		});
		pi.on("message_end", (event) => {
			const message = event.message as any;
			if (!record || message?.role !== "assistant") return;
			const usage = message.usage ?? {};
			record.tokens.input += usage.input || 0;
			record.tokens.output += usage.output || 0;
			record.tokens.cacheRead += usage.cacheRead || 0;
			record.tokens.cacheWrite += usage.cacheWrite || 0;
			record.cost += usage.cost?.total || 0;
			record.turns += 1;
			if (message.provider && message.model) record.model = `${message.provider}/${message.model}`;
			if (message.stopReason === "error" && message.errorMessage) record.error = String(message.errorMessage).slice(0, 200);
			save();
		});
		pi.on("tool_execution_start", (event) => {
			if (!record) return;
			record.tool = event.toolName;
			save();
		});
		pi.on("tool_execution_end", (event) => {
			if (!record || record.tool !== event.toolName) return;
			record.tool = undefined;
			save();
		});
		pi.on("agent_settled", (event) => {
			if (!record) return;
			record.status = event.aborted ? "aborted" : "idle";
			record.tool = undefined;
			save();
		});
		pi.on("session_shutdown", (event) => {
			if (!record || event.reason === "reload") return;
			if (record.status !== "aborted") record.status = "done";
			record.tool = undefined;
			record.endedAt = Date.now();
			flush();
		});
	}

	if (isChild) return;

	// ---- The subagent tool. ----
	const jobs = new Map<string, Job>();
	let seq = 0;
	let session: { id: string; ctx: ExtensionContext } | undefined;
	/** Set while a dispatch checks for, or opens, the board pane. */
	let boardOpening: Promise<void> | undefined;
	/** Whether this session dispatched anything, so quitting tells its board to exit. */
	let dispatched = false;

	const updateStatus = () => {
		const running = [...jobs.values()].filter((j) => j.status === "running").length;
		session?.ctx.ui.setStatus("subagents", running ? `subagents ${running}` : undefined);
	};

	/** Opens pi-board beside this pane unless it is already open, when Pi runs interactively inside Rex. */
	const openBoard = (ctx: ExtensionContext, owner: string) => {
		if (boardOwner || !ctx.hasUI || !process.env.REX_BLOCK || !existsSync(BOARD_BIN)) return;
		boardOpening ??= openBoardPane(owner).finally(() => {
			boardOpening = undefined;
		});
	};
	const openBoardPane = async (owner: string) => {
		const label = `pi-board ${owner.slice(0, 8)}`;
		try {
			const listed = await pi.exec("rex", ["block", "ls", "--json"], { timeout: 10_000 });
			if (listed.code !== 0) return;
			if ((JSON.parse(listed.stdout).blocks ?? []).some((b: { label?: string }) => b.label === label)) return;
			await pi.exec(
				"rex",
				["split", "--json", "--split=right", "--ratio", "40", "--focus=false", "--label", label, "-b", process.env.REX_BLOCK!, "--", BOARD_BIN, "--owner", owner],
				{ timeout: 15_000 },
			);
		} catch {
			// The board is optional.
		}
	};

	const start = (ctx: ExtensionContext, chosen: AgentDefinition, task: string, cwd: string, sessionId: string | undefined, name: string, signal: AbortSignal, onProgress: (p: ChildProgress) => void) => {
		const agent = effective(chosen);
		const parentSession = ctx.sessionManager.getSessionId();
		const owner = boardOwner ?? parentSession;
		dispatched = true;
		openBoard(ctx, owner);
		const model = agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
		const args = ["--mode", "json", "-p"];
		if (sessionId) args.push("--session", sessionId);
		else args.push("--name", `subagent ${agent.name}: ${task.replace(/\s+/g, " ").slice(0, 60)}`);
		if (model) args.push("--model", model);
		args.push("--thinking", agent.thinking ?? pi.getThinkingLevel());
		if (agent.tools) args.push("--tools", agent.tools.join(","));
		if (agent.prompt) args.push("--append-system-prompt", agent.prompt);
		args.push("--", task);
		const invocation = piInvocation(args);
		return runChild({
			command: invocation.command,
			args: invocation.args,
			cwd,
			env: {
				...process.env,
				[CHILD_ENV]: "1",
				[BOARD_ENV.owner]: owner,
				[BOARD_ENV.parent]: parentSession,
				[BOARD_ENV.name]: name,
				[BOARD_ENV.task]: task.slice(0, 300),
			},
			signal,
			onProgress,
		});
	};

	const recordUsage = (agent: string, r: ChildResult) => {
		if (!r.turns || !r.provider || !r.model) return;
		try {
			pi.appendUsage({ kind: MESSAGE_TYPE, provider: r.provider, model: r.model, usage: r.usage as any, note: `${agent}: ${r.sessionId ?? ""}` });
		} catch {
			// The session may be gone.
		}
	};

	const names = AGENTS.map((a) => a.name);
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate a task to a subagent: a separate Pi process with its own context, model and tools.",
			...AGENTS.map((a) => `- ${a.name}: ${a.description}`),
			"Give a self-contained task: the subagent sees none of this conversation.",
			"background=false (default) waits for the answer. background=true returns a job id at once and delivers the answer as a message when the subagent finishes; use subagent_job to check, wait for or cancel it.",
			"Every run is saved as a Pi session; pass sessionId (same agent, same cwd) to send a follow-up that keeps its context.",
		].join("\n"),
		promptSnippet: "Delegate exploration, implementation or review to explore/worker/reviewer subagents",
		parameters: Type.Object({
			agent: StringEnum(names, { description: "Which subagent to run." }),
			task: Type.String({ description: "What the subagent should do and report, self-contained." }),
			background: Type.Optional(Type.Boolean({ description: "Run in the background and deliver the answer later. Default false." })),
			cwd: Type.Optional(Type.String({ description: "Working directory; defaults to this session's." })),
			sessionId: Type.Optional(Type.String({ description: "Continue this earlier subagent session instead of starting a new one." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agent = agentOf(params.agent);
			if (!agent) throw new Error(`Unknown agent "${params.agent}". Available: ${names.join(", ")}.`);
			const task = params.task.trim();
			if (!task) throw new Error("subagent needs a non-empty task.");
			const cwd = params.cwd || ctx.cwd;
			// Print and JSON modes end when the agent settles, which would kill a background child.
			const background = params.background === true && ctx.hasUI;

			if (!background) {
				let last = 0;
				const result = await start(ctx, agent, task, cwd, params.sessionId, agent.name, signal ?? new AbortController().signal, (p) => {
					const now = Date.now();
					if (now - last < 500) return;
					last = now;
					onUpdate?.({ content: [{ type: "text", text: `${agent.name} · ${p.tool ? `⚙ ${p.tool} · ` : ""}${usageLine(p)}` }], details: { agent: agent.name, status: "running" } });
				});
				recordUsage(agent.name, result);
				return { content: [{ type: "text", text: resultText(agent.name, result) }], details: { agent: agent.name, status: result.status, sessionId: result.sessionId } };
			}

			const id = `sa-${++seq}`;
			const owningSession = ctx.sessionManager.getSessionId();
			const controller = new AbortController();
			const job: Job = { id, agent: agent.name, task, status: "running", startedAt: Date.now(), collected: false, controller, done: Promise.resolve() };
			job.done = start(ctx, agent, task, cwd, params.sessionId, `${agent.name} ${id}`, controller.signal, (p) => {
				job.progress = p;
			}).then((result) => {
				job.result = result;
				job.endedAt = Date.now();
				job.status = controller.signal.aborted ? "cancelled" : result.status;
				recordUsage(agent.name, result);
				updateStatus();
				if (job.collected || job.status === "cancelled" || session?.id !== owningSession) return;
				try {
					pi.sendMessage(
						{
							customType: MESSAGE_TYPE,
							content: `Background subagent ${id} (${agent.name}) ${job.status}. Task: ${task}\n\n${resultText(agent.name, result)}`,
							display: true,
							details: { jobId: id, agent: agent.name, status: job.status, sessionId: result.sessionId },
						},
						{ deliverAs: "steer", triggerTurn: true },
					);
				} catch {
					// The session runtime may already be gone.
				}
			});
			jobs.set(id, job);
			updateStatus();
			return {
				content: [{ type: "text", text: `Started background subagent ${id} (${agent.name}). Its answer will arrive as a message when it finishes; use subagent_job to check, wait for or cancel it.` }],
				details: { agent: agent.name, status: "running", jobId: id },
			};
		},
	});

	pi.registerTool({
		name: "subagent_job",
		label: "Subagent job",
		description: 'Inspect background subagents. Without id, lists them. With id: action "status" (default) shows the job and its answer once finished, "wait" blocks until it finishes, "cancel" stops it.',
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Job id, such as sa-1." })),
			action: Type.Optional(StringEnum(["status", "wait", "cancel"] as const)),
		}),
		async execute(_toolCallId, params, signal) {
			const describe = (j: Job) => `${j.id} ${j.agent} [${j.status}, ${Math.round(((j.endedAt ?? Date.now()) - j.startedAt) / 1000)}s, ${usageLine(j.result ?? j.progress)}] ${j.task.slice(0, 80)}`;
			const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });
			if (!params.id) return text(jobs.size ? [...jobs.values()].map(describe).join("\n") : "No background subagents in this session.");
			const job = jobs.get(params.id);
			if (!job) throw new Error(`No background subagent ${params.id}.`);
			if (params.action === "cancel") {
				if (job.status === "running") job.controller.abort();
				await job.done;
				return text(describe(job));
			}
			if (params.action === "wait" && job.status === "running") {
				job.collected = true;
				const aborted = new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
				await Promise.race([job.done, aborted]);
				if (job.status === "running") {
					job.collected = false;
					return text(`${describe(job)}\n(stopped waiting; the job keeps running)`);
				}
			}
			if (job.status === "running") return text(describe(job));
			job.collected = true;
			return text(`${describe(job)}\n\n${job.result ? resultText(job.agent, job.result) : ""}`);
		},
	});

	// ---- /subagents: pick an agent, then change its model or thinking level, or reset it. ----
	const describeAgent = (ctx: ExtensionCommandContext, agent: AgentDefinition) => {
		const e = effective(agent);
		const model = e.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "inherit");
		const changed = e.model !== agent.model || e.thinking !== agent.thinking;
		return `${agent.name.padEnd(9)} ${model} · ${e.thinking ?? "inherit"}${changed ? "   已改" : ""}`;
	};
	const save = (ctx: ExtensionCommandContext, name: string, patch: Parameters<typeof setOverride>[2]) => {
		try {
			writeOverrides(overridesPath, setOverride(readOverrides(overridesPath), name, patch));
			const agent = agentOf(name)!;
			ctx.ui.notify(`✓ ${describeAgent(ctx, agent).replace(/\s+已改$/, "").replace(/\s+/, " 改为 ")}，下次派发生效`, "info");
		} catch (error) {
			ctx.ui.notify(`没能保存：${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};
	const pickModel = async (ctx: ExtensionCommandContext, current: string | undefined) => {
		const slash = current?.indexOf("/") ?? -1;
		const currentModel = current && slash > 0 ? ctx.modelRegistry.find(current.slice(0, slash), current.slice(slash + 1)) : undefined;
		// Pi's own /model selector, backed by this session's model registry (as /btw-model does).
		const runtime = {
			getAvailableSnapshot: () => ctx.modelRegistry.getAvailable(),
			getModel: (provider: string, id: string) => ctx.modelRegistry.find(provider, id),
			refresh: async () => ({ errors: new Map<string, string>(), aborted: false }),
			getError: () => ctx.modelRegistry.getError(),
		};
		return ctx.ui.custom<{ kind: "select"; model: Model<Api> } | { kind: "reset" } | undefined>((tui, _theme, _keys, done) => {
			const selector = new ModelSelectorComponent(tui, currentModel ?? ctx.model, runtime as never, ctx.scopedModels, (model) => done({ kind: "select", model }), () => done(undefined));
			const handle = selector.handleInput.bind(selector);
			selector.handleInput = (data: string) => {
				if (matchesKey(data, "ctrl+r")) return done({ kind: "reset" });
				handle(data);
			};
			return selector;
		});
	};

	pi.registerCommand("subagents", {
		description: "Change each subagent's model or thinking level (saved for every session)",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/subagents needs the interactive UI.", "warning");
				return;
			}
			const rows = AGENTS.map((a) => describeAgent(ctx, a));
			const pickedRow = await ctx.ui.select("子 agent（回车选择，Esc 取消）", rows);
			if (!pickedRow) return;
			const agent = AGENTS[rows.indexOf(pickedRow)]!;
			const e = effective(agent);
			const actions = [
				`模型        ${e.model ?? "inherit"}`,
				`思考等级    ${e.thinking ?? "inherit"}`,
				`恢复默认    ${agent.model ?? "inherit"} · ${agent.thinking ?? "inherit"}`,
			];
			const action = await ctx.ui.select(agent.name, actions);
			if (!action) return;
			if (action === actions[0]) {
				const picked = await pickModel(ctx, e.model);
				if (!picked) return;
				if (picked.kind === "reset") return save(ctx, agent.name, { model: null });
				return save(ctx, agent.name, { model: `${picked.model.provider}/${picked.model.id}` });
			}
			if (action === actions[1]) {
				const levels = THINKING_LEVELS.map((l) => (l === e.thinking ? `${l}   当前` : l));
				const level = await ctx.ui.select(`${agent.name} 的思考等级`, levels);
				if (!level) return;
				return save(ctx, agent.name, { thinking: level.split(/\s+/)[0] as ThinkingLevel });
			}
			return save(ctx, agent.name, { model: null, thinking: null });
		},
	});

	pi.on("session_start", (_event, ctx) => {
		session = { id: ctx.sessionManager.getSessionId(), ctx };
		updateStatus();
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const owner = ctx.sessionManager.getSessionId();
		session = undefined;
		const running = [...jobs.values()].filter((j) => j.status === "running");
		for (const job of running) job.controller.abort();
		await Promise.allSettled(running.map((j) => j.done));
		jobs.clear();
		if (event.reason !== "reload" && dispatched && !boardOwner) markEnded(agentDir, owner);
	});
}
