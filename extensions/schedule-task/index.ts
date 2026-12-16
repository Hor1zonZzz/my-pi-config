/**
 * Schedule Task extension for Pi Coding Agent.
 *
 * Aligns with Claude Code's session-scoped scheduled tasks (/loop + CronCreate/CronList/CronDelete):
 * - Tools: `cron_create`, `cron_list`, `cron_delete` (with outputSchema for codemode compatibility)
 * - Commands: `/loop <interval> <prompt>` and `/cron`
 * - TUI in Pi's own selector style: a quiet clickable `setWidget` line below the editor (zero conflict with
 *   background-task's `setFooter`) and a `/cron` manager in the editor's place, for keyboard and mouse
 * - Safe between-turn delivery: queues due tasks in memory while busy (coalesced, no catch-up),
 *   avoids losing tasks on Esc abort or deadlocking after /compact, and coordinates with CacheWarmer
 * - Session branch persistence via `pi.appendEntry()` + `getBranch()` scoped to `originSessionId`
 */

import { Type } from "typebox";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	describeSchedule,
	firstLinePreview,
	formatCountdown,
	formatLocalDateTime,
	formatRunTime,
	parseScheduleSentence,
} from "./cron.ts";
import {
	type CronCreateDetails,
	type CronDeleteDetails,
	type CronListDetails,
	renderCronCreateCall,
	renderCronCreateResult,
	renderCronDeleteCall,
	renderCronDeleteResult,
	renderCronListCall,
	renderCronListResult,
	type ScheduledMessageDetails,
	scheduledTaskMessageRenderer,
} from "./render.ts";
import {
	buildScheduledMessageContent,
	classifyRunReply,
	MAX_TASKS,
	reconstructHistoryFromBranch,
	type RunReply,
	SCHEDULE_ENTRY_TYPE,
	SCHEDULE_MESSAGE_TYPE,
	type ScheduledTask,
	type ScheduleEntryEvent,
	ScheduleManager,
	reconstructTasksFromBranch,
} from "./scheduler.ts";
import { type CreateTaskOutcome, SchedulePanel, type SchedulePanelResult, ScheduleWidgetBar } from "./ui.ts";

const WIDGET_KEY = "schedule-task-bar";
const TICK_INTERVAL_MS = 1000;
/** Brief cooldown after a user Escape abort so queued tasks do not immediately hijack the next prompt. */
const ABORT_COOLDOWN_MS = 5000;
const CRON_TOOLS = ["cron_create", "cron_list", "cron_delete"] as const;

const CronTaskOutputSchema = Type.Object({
	id: Type.String(),
	cron: Type.Optional(Type.String()),
	delaySpec: Type.Optional(Type.String()),
	prompt: Type.String(),
	recurring: Type.Boolean(),
	cacheAligned5m: Type.Boolean(),
	nextRunAt: Type.Number(),
	nextRunLocal: Type.String(),
	expiresAt: Type.Number(),
	runCount: Type.Number(),
	queued: Type.Boolean(),
	lastStatus: Type.Optional(Type.String()),
	lastSummary: Type.Optional(Type.String()),
});

const CronCreateOutputSchema = Type.Object({
	task: CronTaskOutputSchema,
	nowLocal: Type.String(),
});

const CronListOutputSchema = Type.Object({
	count: Type.Number(),
	maxTasks: Type.Number(),
	nowLocal: Type.String(),
	tasks: Type.Array(CronTaskOutputSchema),
});

const CronDeleteOutputSchema = Type.Object({
	deleted: Type.Boolean(),
	id: Type.String(),
	prompt: Type.Optional(Type.String()),
});

function isDisabledByEnv(): boolean {
	const flag = process.env.PI_DISABLE_CRON?.trim().toLowerCase();
	if (flag === "1" || flag === "true" || flag === "yes") return true;
	// Subagent child sessions run full TUI inside tmux and must exit cleanly when done.
	if (process.env.PI_SUBAGENT_RUN_DIR) return true;
	return false;
}

function serializeTask(task: ScheduledTask, queued: boolean, last?: { status: string; summary: string }) {
	return {
		...(last ? { lastStatus: last.status, lastSummary: last.summary } : {}),
		id: task.id,
		...(task.cron ? { cron: task.cron } : {}),
		...(task.delaySpec ? { delaySpec: task.delaySpec } : {}),
		prompt: task.prompt,
		recurring: task.recurring,
		cacheAligned5m: task.cacheAligned5m,
		nextRunAt: Number.isFinite(task.nextRunAt) ? task.nextRunAt : 0,
		nextRunLocal: Number.isFinite(task.nextRunAt) ? formatLocalDateTime(task.nextRunAt) : "queued",
		expiresAt: task.expiresAt,
		runCount: task.runCount,
		queued,
	};
}

export default function (pi: ExtensionAPI) {
	if (isDisabledByEnv()) return;

	const manager = new ScheduleManager();
	let activeCtx: ExtensionContext | undefined;
	let boundSessionId: string | undefined;
	let tickTimer: ReturnType<typeof setInterval> | undefined;
	let widgetMounted = false;
	let widgetInstance: ScheduleWidgetBar | undefined;
	let panelOpen = false;
	let uiPromptDepth = 0;
	let abortCooldownUntil = 0;
	let sessionActive = false;
	/** Send time of the active run's latest provider request: Pi's CacheWarmer starts its prompt-cache clock there. */
	let lastProviderRequestAt: number | undefined;
	/** The last assistant message of the run serving delivered tasks; recorded as their result when it settles. */
	let lastReply: RunReply | undefined;

	function persistEvent(event: ScheduleEntryEvent): void {
		pi.appendEntry(SCHEDULE_ENTRY_TYPE, event);
	}

	/** The most recent ✗ result that is still its task's latest. */
	function latestAttention(): { prompt: string; summary: string } | undefined {
		let found: { prompt: string; summary: string; at: number } | undefined;
		for (const task of manager.list()) {
			const last = manager.lastResult(task.id);
			if (!last || (last.status !== "attention" && last.status !== "error")) continue;
			if (!found || last.at > found.at) found = { prompt: task.prompt, summary: last.summary, at: last.at };
		}
		return found && { prompt: found.prompt, summary: found.summary };
	}

	/** Create a task from a sentence ("every weekday at 9 …", "30m …", "每天 9 点 …") and persist it. */
	function createFromSentence(ctx: ExtensionContext, text: string): CreateTaskOutcome {
		try {
			const parsed = parseScheduleSentence(text, Date.now());
			const { task, event } = manager.create({
				cron: parsed.cron,
				delay: parsed.delay,
				prompt: parsed.prompt,
				recurring: parsed.recurring,
			});
			persistEvent(event);
			syncWidget(ctx);
			return { ok: true, task, ...(parsed.rounded ? { rounded: parsed.rounded } : {}) };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	function unmountWidget(ctx?: ExtensionContext): void {
		widgetInstance?.dispose();
		widgetInstance = undefined;
		if (widgetMounted && ctx?.hasUI) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
		}
		widgetMounted = false;
	}

	function syncWidget(ctx: ExtensionContext | undefined): void {
		if (!ctx || ctx.mode !== "tui" || !sessionActive) {
			unmountWidget(ctx);
			return;
		}
		if (manager.size === 0) {
			unmountWidget(ctx);
			return;
		}
		if (!widgetMounted) {
			widgetMounted = true;
			ctx.ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					widgetInstance?.dispose();
					const bar = new ScheduleWidgetBar(tui, theme, {
						list: () => manager.list(),
						isPending: (id) => manager.isPending(id),
						pendingCount: () => manager.pendingCount,
						attention: () => latestAttention(),
						onOpenPanel: () => {
							if (activeCtx) void openCronPanel(activeCtx);
						},
					});
					widgetInstance = bar;
					return bar;
				},
				{ placement: "belowEditor" },
			);
		} else {
			widgetInstance?.invalidate();
		}
	}

	function stopTick(): void {
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = undefined;
		}
	}

	function startTick(): void {
		stopTick();
		tickTimer = setInterval(() => {
			if (!sessionActive || !activeCtx) return;
			const now = Date.now();
			const hasPending = manager.tick(now);
			if (hasPending) {
				tryFlush(activeCtx, now);
			}
		}, TICK_INTERVAL_MS);
	}

	function canDeliverNow(ctx: ExtensionContext, now: number): boolean {
		if (!sessionActive || !boundSessionId) return false;
		if (ctx.sessionManager.getSessionId() !== boundSessionId) return false;
		if (!ctx.isIdle()) return false;
		if (uiPromptDepth > 0 || panelOpen) return false;
		if (now < abortCooldownUntil) return false;
		return true;
	}

	function tryFlush(ctx: ExtensionContext | undefined, now = Date.now()): void {
		if (!ctx || manager.pendingCount === 0) return;
		if (!canDeliverNow(ctx, now)) return;

		const { deliveries, tombstones } = manager.drainPendingForDelivery(now);
		const previous = deliveries.map((d) => manager.lastResult(d.task.id)?.status);
		for (const tombstone of tombstones) {
			persistEvent(tombstone);
		}
		syncWidget(ctx);

		if (deliveries.length === 0) return;

		// Deliver all due tasks together in one turn: first N-1 without triggering a turn, last with triggerTurn: true.
		for (let i = 0; i < deliveries.length; i++) {
			const delivery = deliveries[i];
			const isLast = i === deliveries.length - 1;
			const details: ScheduledMessageDetails = {
				id: delivery.task.id,
				cron: delivery.task.cron,
				delaySpec: delivery.task.delaySpec,
				recurring: delivery.task.recurring,
				cacheAligned5m: delivery.task.cacheAligned5m,
				prompt: delivery.task.prompt,
				runCount: delivery.task.runCount,
				trigger: delivery.trigger,
				finalFire: delivery.finalFire,
				firedAt: delivery.firedAt,
				...(previous[i] ? { previous: previous[i] } : {}),
			};
			pi.sendMessage(
				{
					customType: SCHEDULE_MESSAGE_TYPE,
					content: buildScheduledMessageContent(delivery),
					display: true,
					details,
				},
				{
					deliverAs: "followUp",
					triggerTurn: isLast,
				},
			);
		}
	}

	function rebuildFromBranch(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId();
		boundSessionId = sessionId;
		const branch = ctx.sessionManager.getBranch();
		const restored = reconstructTasksFromBranch(branch, sessionId, Date.now());
		manager.loadRestored(sessionId, restored, reconstructHistoryFromBranch(branch, sessionId));
		syncWidget(ctx);
	}

	async function openCronPanel(ctx: ExtensionContext): Promise<void> {
		if (!sessionActive) {
			ctx.ui.notify("Scheduled tasks are disabled in non-interactive mode.", "warning");
			return;
		}
		if (ctx.mode !== "tui") {
			const tasks = manager.list();
			const now = Date.now();
			const msg = tasks.length
				? tasks
						.map(
							(t) =>
								`#${t.id} [${t.cron ?? `delay ${t.delaySpec}`}] next ${formatCountdown(t.nextRunAt - now)} — ${firstLinePreview(t.prompt, 60)}`,
						)
						.join("\n")
				: "No scheduled tasks in this session.";
			ctx.ui.notify(msg, "info");
			return;
		}
		if (panelOpen) return;
		panelOpen = true;
		let result: SchedulePanelResult;
		try {
			result = await ctx.ui.custom<SchedulePanelResult>(
				(tui, theme, keybindings, done) =>
					new SchedulePanel(
						tui,
						theme,
						keybindings,
						{
							list: () => manager.list(),
							isPending: (id) => manager.isPending(id),
							history: (id) => manager.history(id),
							createTask: (text) => createFromSentence(ctx, text),
							deleteTask: (id) => {
								const deleted = manager.delete(id, "user");
								if (!deleted) return false;
								persistEvent(deleted.event);
								syncWidget(ctx);
								return true;
							},
						},
						done,
					),
			);
		} finally {
			panelOpen = false;
			syncWidget(ctx);
		}

		if (result?.action === "run") {
			if (manager.triggerNow(result.id)) {
				if (!ctx.isIdle()) {
					ctx.ui.notify("Runs as soon as the current turn finishes", "info");
				}
				abortCooldownUntil = 0;
				tryFlush(ctx, Date.now());
			}
		} else {
			tryFlush(ctx, Date.now());
		}
	}

	// ── Message renderer ──────────────────────────────────────────────────────
	pi.registerMessageRenderer(SCHEDULE_MESSAGE_TYPE, scheduledTaskMessageRenderer);

	// ── Lifecycle hooks ───────────────────────────────────────────────────────
	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		uiPromptDepth = 0;
		abortCooldownUntil = 0;
		panelOpen = false;
		lastProviderRequestAt = undefined;

		if (!ctx.hasUI) {
			sessionActive = false;
			stopTick();
			unmountWidget(ctx);
			manager.reset();
			// Deactivate cron tools in print/JSON modes where the process exits after one run.
			const active = pi.getActiveTools().filter((name) => !(CRON_TOOLS as readonly string[]).includes(name));
			pi.setActiveTools(active);
			return;
		}

		sessionActive = true;
		rebuildFromBranch(ctx);
		startTick();
	});

	pi.on("session_tree", async (_event, ctx) => {
		activeCtx = ctx;
		if (!sessionActive) return;
		rebuildFromBranch(ctx);
		tryFlush(ctx, Date.now());
	});

	pi.on("session_compact", async (_event, ctx) => {
		activeCtx = ctx;
		if (!sessionActive) return;
		tryFlush(ctx, Date.now());
	});

	pi.on("session_compact_failed", async (_event, ctx) => {
		activeCtx = ctx;
		if (!sessionActive) return;
		tryFlush(ctx, Date.now());
	});

	pi.on("ui_prompt_start", async () => {
		uiPromptDepth += 1;
	});

	pi.on("ui_prompt_end", async (_event, ctx) => {
		uiPromptDepth = Math.max(0, uiPromptDepth - 1);
		activeCtx = ctx;
		if (sessionActive && uiPromptDepth === 0) {
			tryFlush(ctx, Date.now());
		}
	});

	// Observe-only: returning undefined keeps the payload. Requests sent while idle are ignored; any request
	// sent during a run counts, since each one restarts the prompt-cache clock.
	pi.on("before_provider_request", (_event, ctx) => {
		if (!sessionActive || ctx.isIdle()) return undefined;
		lastProviderRequestAt = Date.now();
		return undefined;
	});

	// A run can end with several low-level runs (retries, compaction, queued follow-ups); keep the latest reply.
	pi.on("agent_end", async (event) => {
		if (!sessionActive || manager.inFlightCount === 0) return;
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role !== "assistant") continue;
			const text = message.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			lastReply = { text, stopReason: message.stopReason, errorMessage: message.errorMessage };
			return;
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		activeCtx = ctx;
		const lastRequestAt = lastProviderRequestAt;
		lastProviderRequestAt = undefined;
		const reply = lastReply;
		lastReply = undefined;
		if (!sessionActive) return;
		const now = Date.now();
		// Record the delivered tasks' result before an abort returns early and before tryFlush delivers more.
		if (manager.inFlightCount > 0) {
			for (const resultEvent of manager.recordRunResult(classifyRunReply(reply, event.aborted), now)) {
				persistEvent(resultEvent);
			}
		}
		manager.onTurnSettled(now, lastRequestAt);
		if (event.aborted) {
			abortCooldownUntil = now + ABORT_COOLDOWN_MS;
			syncWidget(ctx);
			return;
		}
		syncWidget(ctx);
		tryFlush(ctx, now);
	});

	pi.on("cache_warming_decision", () => {
		if (!sessionActive) return;
		if (manager.shouldSuppressCacheWarming(Date.now())) {
			return { action: "stop" as const };
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		sessionActive = false;
		stopTick();
		unmountWidget(ctx ?? activeCtx);
		manager.reset();
		boundSessionId = undefined;
		activeCtx = undefined;
		uiPromptDepth = 0;
		panelOpen = false;
		lastProviderRequestAt = undefined;
		lastReply = undefined;
	});

	// ── Tools ─────────────────────────────────────────────────────────────────
	pi.registerTool({
		name: "cron_create",
		label: "Cron Create",
		description:
			"Schedule a session-scoped recurring inspection or one-shot reminder. Fires between turns while this Pi session is open (up to 50 tasks; recurring tasks auto-expire after 30 days). Use `cron` (5-field local vixie-cron, e.g. '*/5 * * * *' or '0 9 * * 1-5') or `delay` (relative one-shot like '3m', '45m', '2h').",
		promptSnippet:
			"Schedule a recurring cron inspection or one-shot delayed reminder in this Pi session",
		promptGuidelines: [
			"Use cron_create for periodic LLM inspections or delayed reminders; for real-time log/CI event streams without polling tokens, prefer monitor instead of cron_create.",
			"For relative one-shot reminders like 'in 15 minutes', pass delay (e.g. delay: '15m') to cron_create instead of guessing the current clock time. For fixed clock schedules, pass a 5-field local cron expression (and call cron_list if you need the current local clock time).",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			cron: Type.Optional(
				Type.String({
					description:
						"5-field local-timezone cron expression: minute hour day-of-month month day-of-week (e.g. '*/5 * * * *', '0 9 * * 1-5'). Omit when using delay.",
				}),
			),
			delay: Type.Optional(
				Type.String({
					description:
						"Relative one-shot delay from now (e.g. '30s', '3m', '45m', '2h', '1d'). Omit when using cron.",
				}),
			),
			prompt: Type.String({
				description: "The self-contained instruction to run when the task fires.",
			}),
			recurring: Type.Optional(
				Type.Boolean({
					description:
						"Whether a cron task repeats (default true for cron, false for delay). One-shot tasks delete themselves after firing.",
				}),
			),
		}),
		outputSchema: CronCreateOutputSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!sessionActive) {
				throw new Error("Scheduled tasks are disabled in non-interactive mode.");
			}
			const { task, event } = manager.create({
				cron: params.cron,
				delay: params.delay,
				prompt: params.prompt,
				recurring: params.recurring,
			});
			persistEvent(event);
			syncWidget(ctx);

			const now = Date.now();
			const nowLocal = formatLocalDateTime(now);
			const nextLocal = formatLocalDateTime(task.nextRunAt);
			const cadenceNote = task.cacheAligned5m
				? " (fires 4m45s after the start of each run's last model request to preserve the 5-minute prompt cache)"
				: "";
			const expiryNote = task.recurring
				? ` · expires ${formatLocalDateTime(task.expiresAt)}`
				: " · one-shot (auto-deletes after firing)";
			const text = `Scheduled task #${task.id}: ${task.cron ?? `delay ${task.delaySpec}`}${cadenceNote}\nNext run: ${nextLocal} (in ${formatCountdown(task.nextRunAt - now)})${expiryNote}\nCurrent local time: ${nowLocal}`;

			return {
				content: [{ type: "text", text }],
				details: { task, nowLocal } satisfies CronCreateDetails,
				structuredContent: {
					task: serializeTask(task, false),
					nowLocal,
				},
			};
		},
		renderCall: (args, theme) => renderCronCreateCall(args, theme),
		renderResult: (result, { expanded }, theme) => renderCronCreateResult(result, expanded, theme),
	});

	pi.registerTool({
		name: "cron_list",
		label: "Cron List",
		description:
			"List all active scheduled tasks in the current session with their IDs, schedules, next run times, and current local time.",
		promptSnippet: "List active scheduled tasks and current local time in this session",
		executionMode: "sequential",
		parameters: Type.Object({}),
		outputSchema: CronListOutputSchema,
		async execute() {
			const now = Date.now();
			const nowLocal = formatLocalDateTime(now);
			const tasks = manager.list();
			const pendingIds = tasks.filter((t) => manager.isPending(t.id)).map((t) => t.id);

			const text =
				tasks.length === 0
					? `No active scheduled tasks. Current local time: ${nowLocal}`
					: [
							`Active scheduled tasks (${tasks.length}/${MAX_TASKS}) · Local time: ${nowLocal}`,
							...tasks.map((t) => {
								const spec = t.cron
									? t.cacheAligned5m
										? `${t.cron} [4m45s]`
										: t.cron
									: `delay ${t.delaySpec ?? "once"}`;
								const nextStr = manager.isPending(t.id)
									? "queued"
									: `${formatLocalDateTime(t.nextRunAt)} (in ${formatCountdown(t.nextRunAt - now)})`;
								const last = manager.lastResult(t.id);
								const lastStr = last ? ` | last: ${last.status}${last.summary ? ` (${last.summary})` : ""}` : "";
								return `- #${t.id} | ${spec} | ${t.recurring ? "recurring" : "one-shot"} | runs:${t.runCount} | next: ${nextStr}${lastStr} | ${t.prompt}`;
							}),
						].join("\n");

			return {
				content: [{ type: "text", text }],
				details: { tasks, pendingIds, nowMs: now, nowLocal } satisfies CronListDetails,
				structuredContent: {
					count: tasks.length,
					maxTasks: MAX_TASKS,
					nowLocal,
					tasks: tasks.map((t) => serializeTask(t, manager.isPending(t.id), manager.lastResult(t.id))),
				},
			};
		},
		renderCall: (args, theme) => renderCronListCall(args, theme),
		renderResult: (result, { expanded }, theme) => renderCronListResult(result, expanded, theme),
	});

	pi.registerTool({
		name: "cron_delete",
		label: "Cron Delete",
		description: "Cancel a session-scoped scheduled task by its 8-character ID.",
		promptSnippet: "Cancel a scheduled task by ID",
		executionMode: "sequential",
		parameters: Type.Object({
			id: Type.String({ description: "8-character task ID returned by cron_create or cron_list." }),
		}),
		outputSchema: CronDeleteOutputSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cleanId = params.id.replace(/^#/, "").trim();
			const removed = manager.delete(cleanId, "tool");
			if (!removed) {
				return {
					content: [{ type: "text", text: `Scheduled task #${cleanId} not found.` }],
					details: { notFoundId: cleanId } satisfies CronDeleteDetails,
					structuredContent: { deleted: false, id: cleanId },
				};
			}
			persistEvent(removed.event);
			syncWidget(ctx);
			return {
				content: [
					{
						type: "text",
						text: `Cancelled scheduled task #${removed.task.id}: ${removed.task.prompt}`,
					},
				],
				details: { deleted: removed.task } satisfies CronDeleteDetails,
				structuredContent: {
					deleted: true,
					id: removed.task.id,
					prompt: removed.task.prompt,
				},
			};
		},
		renderCall: (args, theme) => renderCronDeleteCall(args, theme),
		renderResult: (result, { expanded }, theme) => renderCronDeleteResult(result, expanded, theme),
	});

	// ── Commands ──────────────────────────────────────────────────────────────
	pi.registerCommand("loop", {
		description: "Schedule a prompt: /loop <when> <prompt> (e.g. /loop 5m check CI, /loop every weekday at 9 post the standup)",
		handler: async (args, ctx) => {
			if (!sessionActive) {
				ctx.ui.notify("Scheduled tasks are disabled in non-interactive mode.", "warning");
				return;
			}
			const trimmed = args.trim();
			if (!trimmed || trimmed === "list") {
				await openCronPanel(ctx);
				return;
			}
			const outcome = createFromSentence(ctx, trimmed);
			if (!outcome.ok) {
				ctx.ui.notify(outcome.error, "error");
				return;
			}
			const { task, rounded } = outcome;
			const roundNote = rounded ? ` (${rounded.input} rounded to ${rounded.picked})` : "";
			ctx.ui.notify(
				`Scheduled ${describeSchedule(task)}${roundNote} · next ${formatRunTime(task.nextRunAt, Date.now())} · ${firstLinePreview(task.prompt, 48)}`,
				"info",
			);
		},
	});

	pi.registerCommand("cron", {
		description: "Open the interactive scheduled tasks panel (mouse + keyboard)",
		handler: async (_args, ctx) => {
			await openCronPanel(ctx);
		},
	});
}
