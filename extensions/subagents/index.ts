import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir, ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Delivery } from "./delivery.ts";
import { type AgentDefinition, loadAgents, THINKING_LEVELS, type ThinkingLevel } from "./agents.ts";
import { type BoardRecord, markEnded, readUsage, type UsageSnapshot, writeRecord } from "./board.ts";
import { applyOverride, readOverrides, setOverride, writeOverrides } from "./config.ts";
import { type Job, Jobs, type PromotionReason } from "./jobs.ts";
import { finishRun, readBoardTag, readRun, type RunsConfig, startRun, steerRun, type WaitResult, waitRun } from "./runs.ts";

const AGENTS = loadAgents(join(dirname(fileURLToPath(import.meta.url)), "agents"));
const MESSAGE_TYPE = "subagent";
const RESULT_LIMIT = 40_000;
const WAIT_TIMEOUT_SEC = 2 * 3600;
const PROGRESS_MS = 1000;
const BOARD_WRITE_DELAY_MS = 150;
const BOARD_BIN = join(homedir(), ".local", "bin", "pi-board");

interface Outcome extends WaitResult {
	transcript?: string;
	sessionId?: string;
	usage?: UsageSnapshot;
}

function tok(n: number): string {
	return n < 1000 ? String(n) : n < 1e6 ? `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`;
}

function usageLine(u: UsageSnapshot | undefined): string {
	if (!u) return "starting";
	return `↑${tok(u.tokens.input + u.tokens.cacheRead + u.tokens.cacheWrite)} ↓${tok(u.tokens.output)} $${u.cost.toFixed(3)}`;
}

function cut(text: string): string {
	return text.length <= RESULT_LIMIT ? text : `${text.slice(0, RESULT_LIMIT)}\n… [${text.length - RESULT_LIMIT} more characters cut]`;
}

function resultText(agent: string, o: Outcome): string {
	const body = o.status === "done" ? o.text || "(no text)" : `${o.error ?? o.status}${o.text ? `\n\n${o.text}` : ""}`;
	const transcript = o.transcript ? ` · transcript ${o.transcript}` : "";
	return `${cut(body)}\n\n[subagent ${agent} ${o.status} · ${usageLine(o.usage)}${transcript}]`;
}

function agentOf(name: string): AgentDefinition | undefined {
	return AGENTS.find((a) => a.name === name);
}


export default function subagents(pi: ExtensionAPI) {
	const agentDir = getAgentDir();
	/** Set by pi-subagent in every run it starts; such a Pi cannot dispatch further subagents. */
	const runDir = process.env.PI_SUBAGENT_RUN_DIR || undefined;
	const runs: RunsConfig = { agentDir };

	// ---- Board reporting: a run started through this layer writes its own live record. ----
	if (runDir) {
		let record: BoardRecord | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const flush = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			if (!record) return;
			// The tag is written right after spawn, so the first events may come before it.
			if (!record.owner) {
				const tag = readBoardTag(runDir);
				if (!tag) return;
				Object.assign(record, { owner: tag.owner, parent: tag.parent, name: tag.name, task: tag.task });
			}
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
				owner: "",
				name: "pi",
				task: "",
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
		return;
	}

	// ---- The parent side: the subagent tool over pi-subagent. ----
	/** The user's model and thinking choices per agent, set with /subagents; applies to every session. */
	const overridesPath = join(agentDir, "subagents.json");
	const effective = (agent: AgentDefinition) => applyOverride(agent, readOverrides(overridesPath)[agent.name]);
	/** The session each job was dispatched from; only that session gets its answer. */
	const owners = new Map<string, string>();
	const jobs: Jobs<Outcome> = new Jobs<Outcome>({
		changed: () => updateStatus(),
		deliver: (job) => {
			if (session?.id !== owners.get(job.id)) return;
			// A tool host such as codemode may have reported the call aborted when Esc only stopped the wait.
			const kept = job.promotedBy === "abort" ? " It kept working after Esc stopped the wait, even if that call was reported as aborted or cancelled." : "";
			delivery.deliver(job.id, `Background subagent ${job.id} (${job.agent}) ${job.status}.${kept} Task: ${job.task}\n\n${resultText(job.agent, job.outcome!)}`);
		},
	});
	const delivery = new Delivery((id, content) => {
		const job = jobs.get(id);
		// A resend is skipped once subagent_job has returned the answer to the model.
		if (!job || job.claimed || session?.id !== owners.get(id)) return;
		try {
			pi.sendMessage(
				{
					customType: MESSAGE_TYPE,
					content,
					display: true,
					details: { jobId: id, agent: job.agent, status: job.status, transcript: job.outcome?.transcript },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		} catch {
			// The session runtime may already be gone.
		}
	});
	let stopKeyWatch: (() => void) | undefined;
	/** A user message is queued; a subagent call that starts before it is delivered must not block it. */
	let pendingUserSteer = false;
	let session: { id: string; ctx: ExtensionContext } | undefined;
	/** Set while a dispatch checks for, or opens, the board pane. */
	let boardOpening: Promise<void> | undefined;
	/** Whether this session dispatched anything, so quitting tells its board to exit. */
	let dispatched = false;
	/** Runs this process started and has not finished yet, for cleanup on shutdown. */
	const live = new Set<string>();

	// pi-subagent's own skill teaches the raw CLI; this extension's tool replaces it for the model.
	pi.on("before_agent_start", (event) => {
		const skills = event.systemPromptOptions.skills;
		const index = skills.findIndex((s: any) => s.name === "subagent" && String(s.filePath ?? s.baseDir ?? "").includes("pi-subagent"));
		if (index >= 0) skills.splice(index, 1);
	});

	const updateStatus = () => {
		const running = jobs.running();
		session?.ctx.ui.setStatus("subagents", running ? `subagents ${running}` : undefined);
	};

	/** Opens pi-board beside this pane unless it is already open, when Pi runs interactively inside Rex. */
	const openBoard = (ctx: ExtensionContext, owner: string) => {
		if (!ctx.hasUI || !process.env.REX_BLOCK || !existsSync(BOARD_BIN)) return;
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

	/** Starts one run of an agent through pi-subagent and returns its handle. */
	const start = async (ctx: ExtensionContext, chosen: AgentDefinition, task: string, cwd: string, name: string) => {
		const agent = effective(chosen);
		const parentSession = ctx.sessionManager.getSessionId();
		dispatched = true;
		openBoard(ctx, parentSession);
		const model = agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
		if (!model) throw new Error("No model for this subagent: set one with /subagents or select a model.");
		const handle = await startRun(runs, {
			name,
			model,
			thinking: agent.thinking ?? pi.getThinkingLevel(),
			tools: agent.tools,
			cwd,
			task,
			parentSessionId: parentSession,
			board: { owner: parentSession, name, task: task.slice(0, 300) },
		});
		live.add(handle);
		return handle;
	};

	/** Waits for a run, keeps its transcript, stops it, and records its usage in this session. */
	const finish = async (agent: string, handle: string, signal: AbortSignal): Promise<Outcome> => {
		const waited = await waitRun(runs, handle, { timeoutSec: WAIT_TIMEOUT_SEC, signal });
		const childSession = readRun(runs, handle)?.childSessionId;
		const usage = readUsage(agentDir, childSession);
		const kept = await finishRun(runs, handle);
		live.delete(handle);
		if (usage && usage.model.includes("/") && (usage.tokens.input || usage.tokens.output)) {
			const slash = usage.model.indexOf("/");
			try {
				pi.appendUsage({
					kind: MESSAGE_TYPE,
					provider: usage.model.slice(0, slash),
					model: usage.model.slice(slash + 1),
					usage: { ...usage.tokens, totalTokens: usage.tokens.input + usage.tokens.output + usage.tokens.cacheRead + usage.tokens.cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost } } as any,
					note: `${agent}: ${kept.sessionId ?? handle}`,
				});
			} catch {
				// The session may be gone.
			}
		}
		return { ...waited, ...kept, usage };
	};

	const names = AGENTS.map((a) => a.name);
	const backgroundNote = (job: Job<Outcome>) =>
		`Its answer will arrive as a message when it finishes; use subagent_job to steer, check, wait for or cancel it (tmux pi-subagent-${job.handle}).`;
	const promotedText = (job: Job<Outcome>, reason: PromotionReason) =>
		reason === "user"
			? `The user sent a new message, so subagent ${job.id} (${job.agent}) moved to the background and keeps working. ${backgroundNote(job)} Address the user's message first.`
			: `Stopped waiting; subagent ${job.id} (${job.agent}) keeps working in the background. ${backgroundNote(job)}`;
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate a task to a subagent: a separate Pi in its own tmux session (pi-subagent), with its own context, model and tools.",
			...AGENTS.map((a) => `- ${a.name}: ${a.description}`),
			"Give a self-contained task: the subagent sees none of this conversation.",
			"background=false (default) waits for the answer. If the user sends a new message or presses Esc meanwhile, the call returns at once with a job id and the subagent keeps working in the background: address the user first; its answer arrives later as a message.",
			"background=true returns a job id at once and delivers the answer as a message when the subagent finishes.",
			"While a background subagent works, subagent_job can steer it (send it a message it reads after its current step), check it, wait for it or cancel it. A finished subagent cannot be messaged.",
		].join("\n"),
		promptSnippet: "Delegate exploration, implementation or review to explore/worker/reviewer subagents",
		parameters: Type.Object({
			agent: StringEnum(names, { description: "Which subagent to run." }),
			task: Type.String({ description: "What the subagent should do and report, self-contained." }),
			background: Type.Optional(Type.Boolean({ description: "Run in the background and deliver the answer later. Default false." })),
			cwd: Type.Optional(Type.String({ description: "Working directory; defaults to this session's." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agent = agentOf(params.agent);
			if (!agent) throw new Error(`Unknown agent "${params.agent}". Available: ${names.join(", ")}.`);
			const task = params.task.trim();
			if (!task) throw new Error("subagent needs a non-empty task.");
			const cwd = params.cwd || ctx.cwd;
			// Print and JSON modes end when the agent settles, which would orphan a background run.
			const background = params.background === true && ctx.hasUI;

			const id = jobs.nextId();
			const handle = await start(ctx, agent, task, cwd, `${agent.name} ${id}`);
			owners.set(id, ctx.sessionManager.getSessionId());
			const job = jobs.add({ id, agent: agent.name, task, handle, foreground: !background }, (jobSignal) =>
				finish(agent.name, handle, jobSignal).catch((error): Outcome => ({ status: "failed", text: "", error: error instanceof Error ? error.message : String(error) })),
			);
			const details = { agent: agent.name, status: "running", jobId: id, handle };
			if (background) {
				return { content: [{ type: "text", text: `Started background subagent ${id} (${agent.name}). ${backgroundNote(job)}` }], details };
			}

			const ticker = setInterval(() => {
				const u = readUsage(agentDir, readRun(runs, handle)?.childSessionId);
				onUpdate?.({ content: [{ type: "text", text: `${agent.name} ${id} (${handle}) · ${u?.tool ? `⚙ ${u.tool} · ` : ""}${usageLine(u)}` }], details });
			}, PROGRESS_MS);
			try {
				// A user message queued while the run started moves it to the background right away.
				const promoteNow = ctx.hasUI && pendingUserSteer && ctx.hasPendingMessages() ? ("user" as const) : undefined;
				const { promotedBy } = await jobs.foreground(job, signal, { promoteOnAbort: ctx.hasUI, promoteNow });
				if (promotedBy) return { content: [{ type: "text", text: promotedText(job, promotedBy) }], details: { ...details, promotedBy } };
				const outcome = job.outcome!;
				return { content: [{ type: "text", text: resultText(agent.name, outcome) }], details: { agent: agent.name, status: job.status, jobId: id, handle, transcript: outcome.transcript } };
			} finally {
				clearInterval(ticker);
			}
		},
	});

	pi.registerTool({
		name: "subagent_job",
		label: "Subagent job",
		description: [
			"Inspect or steer subagents. Without id, lists them. With id:",
			'"status" (default) shows the job and its answer once finished; "wait" blocks until it finishes, or until the user sends a new message (the job keeps running); "cancel" stops it;',
			'"steer" sends message to the subagent while it works: it reads it after its current step. A finished subagent cannot be messaged.',
		].join(" "),
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Job id, such as sa-1." })),
			action: Type.Optional(StringEnum(["status", "wait", "cancel", "steer"] as const)),
			message: Type.Optional(Type.String({ description: "For steer: what to tell the working subagent." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const describe = (j: Job<Outcome>) => {
				const u = j.outcome?.usage ?? readUsage(agentDir, readRun(runs, j.handle)?.childSessionId);
				return `${j.id} ${j.agent} [${j.status}${j.foreground ? ", foreground" : ""}, ${Math.round(((j.endedAt ?? Date.now()) - j.startedAt) / 1000)}s, ${usageLine(u)}, tmux pi-subagent-${j.handle}] ${j.task.slice(0, 80)}`;
			};
			const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });
			if (!params.id) return text(jobs.list().length ? jobs.list().map(describe).join("\n") : "No subagents in this session.");
			const job = jobs.get(params.id);
			if (!job) throw new Error(`No subagent ${params.id}.`);
			if (params.action === "steer") {
				const message = params.message?.trim();
				if (!message) throw new Error("steer needs a message.");
				if (job.status !== "running") throw new Error(`${job.id} is ${job.status}; only a working subagent can be steered.`);
				await steerRun(runs, job.handle, message);
				return text(`Steered ${job.id} (${job.agent}): it reads the message after its current step.`);
			}
			if (params.action === "cancel") {
				await jobs.cancel(job);
				return text(describe(job));
			}
			if (params.action === "wait" && job.status === "running") {
				// A user message already queued ends the wait at once instead of blocking it.
				const end = ctx.hasUI && pendingUserSteer && ctx.hasPendingMessages() ? "user" : await jobs.wait(job, signal);
				if (end === "user") return text(`${describe(job)}\n(the user sent a new message; ${job.id} keeps running and its answer arrives as a message. Address the user first, then wait again if you need it.)`);
				if (end === "aborted") return text(`${describe(job)}\n(stopped waiting; the job keeps running)`);
			}
			if (job.status === "running") return text(describe(job));
			job.claimed = true;
			return text(`${describe(job)}\n\n${job.outcome ? resultText(job.agent, job.outcome) : ""}`);
		},
	});

	// A user message typed while a subagent call waits would queue until the call returns: move
	// waiting calls to the background and end subagent_job waits instead (as background-task does for bash).
	pi.on("input", (event, ctx) => {
		if (!ctx.hasUI || event.source === "extension" || event.streamingBehavior !== "steer") return;
		// Defer one turn so Pi finishes queueing the steer message (or drops it if a later input
		// handler returns { action: "handled" }) before the call returns to the agent loop.
		const timer = setTimeout(() => {
			if (!ctx.hasPendingMessages()) return;
			// Also covers calls that start later in this tool batch, before the message is delivered.
			pendingUserSteer = true;
			jobs.promoteForeground("user");
			jobs.interruptWaiters();
		}, 0);
		timer.unref?.();
	});
	pi.on("message_start", (event) => {
		const message = event.message as { role?: string; customType?: string; content?: unknown };
		if (message.role === "user") pendingUserSteer = false;
		if (message.role === "custom" && message.customType === MESSAGE_TYPE) delivery.onMessageStart(message.content);
	});
	pi.on("agent_start", (_event, ctx) => {
		delivery.onAgentStart(ctx.signal);
	});
	pi.on("agent_end", (event) => {
		pendingUserSteer = false;
		delivery.onAgentEnd(event.messages.some((m) => m.role === "assistant" && (m as { stopReason?: string }).stopReason === "aborted"));
	});
	pi.on("agent_settled", (event) => {
		delivery.onAgentSettled(event.aborted);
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
		// Only the TUI empties Pi's queues on Esc and on the dequeue key, dropping answers steered into them.
		delivery.reset({ resendDropped: ctx.mode === "tui" });
		stopKeyWatch?.();
		stopKeyWatch = undefined;
		if (ctx.hasUI) {
			// The dequeue key pulls queued user messages back into the editor: none is pending any more.
			stopKeyWatch = ctx.ui.onTerminalInput((data) => {
				if (!pendingUserSteer || isKeyRelease(data)) return undefined;
				try {
					if (getKeybindings().matches(data, "app.message.dequeue" as never)) pendingUserSteer = false;
				} catch {
					// Keybindings are optional; a stale flag only moves one more call to the background.
				}
				return undefined;
			});
		}
		updateStatus();
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const owner = ctx.sessionManager.getSessionId();
		session = undefined;
		pendingUserSteer = false;
		// Stop every run this session started: abort the waits, then keep transcripts and stop the rest.
		await jobs.shutdown();
		await Promise.allSettled([...live].map((handle) => finishRun(runs, handle)));
		live.clear();
		owners.clear();
		delivery.reset();
		stopKeyWatch?.();
		stopKeyWatch = undefined;
		if (event.reason !== "reload" && dispatched) markEnded(agentDir, owner);
	});
}
