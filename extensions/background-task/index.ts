import { resolve } from "node:path";
import { Type } from "typebox";
import {
	type BashToolDetails,
	createBashToolDefinition,
	createGrepToolDefinition,
	createLocalBashOperations,
	defineTool,
	type ExtensionAPI,
	getAgentDir,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	completionMessage,
	DEFAULT_WAIT_TIMEOUT_MS,
	firstLine,
	formatDuration,
	MAX_WAIT_TIMEOUT_MS,
	MIN_WAIT_TIMEOUT_MS,
	outcomeText,
	previewLines,
	promotedMessage,
	type PromotionReason,
	shortOutcome,
	startedMessage,
	taskStopMessage,
	type TaskRecord,
	waitIdleMessage,
	waitInterruptedMessage,
	waitMissingMessage,
	waitQueuedMessage,
	waitTimeoutMessage,
} from "./format.ts";
import {
	DEFAULT_TIMEOUT_MS,
	MAX_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
	monitorOutcomeText,
	monitorStartedMessage,
	shortMonitorOutcome,
} from "./monitor-format.ts";
import { MONITOR_MESSAGE_TYPE, MonitorManager, SILENT_AFTER_MS } from "./monitor-manager.ts";
import {
	ensureScratchpad,
	pruneScratchpads,
	scratchpadPromptSection,
	scratchpadRoot,
	sessionScratchpad,
} from "./scratchpad.ts";
import {
	renderMonitorCall,
	renderMonitorMessage,
	renderMonitorRow,
	renderStopCall,
	renderStopRow,
	type StopRowDetails,
	renderTaskCall,
	renderTaskMessage,
	renderTaskRow,
	renderWaitCall,
	renderWaitRow,
	type WaitRowDetails,
} from "./render.ts";
import { type PanelDetail, type PanelRow, StatusPanels } from "./status-ui.ts";
import { AbortDeferredSender } from "./process.ts";
import { BackgroundTaskManager, CHECK_INTERVAL_MS, MESSAGE_TYPE, promoteAfterMsFrom } from "./task-manager.ts";
import { WaitCoordinator } from "./wait-coordinator.ts";

const STATUS_KEY = "background-task";
const MONITOR_STATUS_KEY = "monitor";
const PROMPT_SECTION = "scratchpad";
/** Tools that need a session that outlives the turn; print and JSON modes exit once the agent settles. */
const BACKGROUND_TOOLS = ["background_task", "wait", "monitor", "task_stop"];
/** Thrown through the built-in bash execution once its command has moved to the background. */
const PROMOTED = "moved to background";
/** How long a call started while a user message is queued may run before it moves to the background. */
const STEER_GRACE_MS = 1000;

/** The text of a tool result, for errors rendered without the custom card. */
function errorText(result: { content: { type: string; text?: string }[] }, theme: Theme): Text {
	const text = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
	return new Text(theme.fg("error", text), 0, 0);
}

/** The first line of a command, plus how many more lines it has. */
function commandTitle(command: string): string {
	const lines = command.trim().split("\n");
	return lines.length > 1 ? `${lines[0]} (+${lines.length - 1} lines)` : (lines[0] ?? "");
}

/** Running rows first, then finished ones, newest first in each group. */
function panelRows<T extends { id: string; status: string; startedAt: number; endedAt?: number }>(
	records: T[],
	now: number,
	describe: (record: T) => Pick<PanelRow, "state" | "label">,
): PanelRow[] {
	return records
		.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt)
		.map((record) => ({
			id: record.id,
			running: record.status === "running",
			elapsed: formatDuration((record.endedAt ?? now) - record.startedAt),
			...describe(record),
		}));
}

export default function (pi: ExtensionAPI) {
	// Pi's own shell backend: same shell resolution, PATH (including <agent-dir>/bin), and
	// process-group tracking as the built-in bash tool, so Pi kills leftovers when it exits.
	const operations = createLocalBashOperations();
	const sender = new AbortDeferredSender((message, options) => pi.sendMessage(message, options));
	const manager = new BackgroundTaskManager(
		(command, cwd, options) => operations.exec(command, cwd, options),
		(message, options) => sender.send(message, options),
	);
	const monitors = new MonitorManager(
		(command, cwd, options) => operations.exec(command, cwd, options),
		(message, options) => sender.send(message, options),
	);
	let waits = new WaitCoordinator(manager, monitors, sender);
	let scratchpad: string | undefined;
	const promoteAfterMs = promoteAfterMsFrom(process.env.PI_BASH_BACKGROUND_AFTER_MS);
	const promoteAfter = formatDuration(promoteAfterMs);
	// A bash or grep call that starts while a user message is queued gets this long to finish in the
	// foreground before it moves to the background, so a quick command still returns its result.
	const steerGraceMs = promoteAfterMs > 0 ? Math.min(STEER_GRACE_MS, promoteAfterMs) : STEER_GRACE_MS;
	let bashRegistered = false;
	let grepRegistered = false;
	let pendingUserSteer = false;

	// Takes over the built-in bash tool: the built-in definition keeps its schema, truncation,
	// streaming, PI_* environment, and rendering; only its process backend is replaced.
	const registerBash = () => {
		const builtin = createBashToolDefinition(process.cwd());
		const bashDescription =
			promoteAfterMs > 0
				? `${builtin.description} A command still running after ${promoteAfter} (or when a new user message arrives) continues as a background task, and its exit is reported later.`
				: `${builtin.description} If a new user message arrives while a command is running, the command continues as a background task and its exit is reported later.`;
		const bashRoutingGuideline =
			"Use bash for a one-off check or immediate result. For repeated changes (log errors, PR/CI transitions, progress updates) use monitor; to wait on an existing bg-N or mon-N use wait, not a sleep or polling loop.";
		const bashGuideline =
			promoteAfterMs > 0
				? `A bash command still running after ${promoteAfter}, or when a new user message arrives, is moved to the background: the call returns with the task ID, log path, and output so far, and the exit is reported automatically. Address any new user message first, then call wait if your next step depends on the command, continue other work, or end your turn.`
				: "A bash command normally waits for completion in the foreground. If a new user message arrives while it is running, it is moved to the background automatically and the call returns with the task ID, log path, and output so far; read and address the new user message first, then call wait if your next step still depends on it (or end your turn and its exit will wake you automatically).";
		pi.registerTool({
			...builtin,
			description: bashDescription,
			promptGuidelines: [...(builtin.promptGuidelines ?? []), bashRoutingGuideline, bashGuideline],
			// A command moved to the background is shown as a task row; anything else keeps the built-in look.
			renderResult(result, options, theme, context) {
				const details = result.details as
					| {
							backgroundTaskId?: string;
							pgid?: number;
							fullOutputPath?: string;
							promotedAfterMs?: number;
							promotedBy?: PromotionReason;
							tail?: string[];
					  }
					| undefined;
				if (!details?.backgroundTaskId || options.isPartial) {
					return builtin.renderResult
						? builtin.renderResult(result as Parameters<typeof builtin.renderResult>[0], options, theme, context)
						: new Text("", 0, 0);
				}
				// The built-in renderer's elapsed-time ticker only stops on a final result it renders itself.
				const builtinState = context.state as { interval?: ReturnType<typeof setInterval> };
				if (builtinState.interval) {
					clearInterval(builtinState.interval);
					builtinState.interval = undefined;
				}
				return renderTaskRow(
					theme,
					{
						taskId: details.backgroundTaskId,
						pgid: details.pgid,
						logPath: details.fullOutputPath,
						promotedAfterMs: details.promotedAfterMs ?? promoteAfterMs,
						promotedBy: details.promotedBy,
						tail: details.tail,
					},
					options.expanded,
				);
			},
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				// The flag stays set until the user message is delivered, so every call started before then gets the grace.
				const userPromoteAfterMs = pendingUserSteer && ctx.hasPendingMessages() ? steerGraceMs : undefined;
				let promoted: { task: TaskRecord; tail: string[] } | undefined;
				const definition = createBashToolDefinition(ctx.cwd, {
					operations: {
						exec: async (command, cwd, options) => {
							const result = await manager.runForeground(command, cwd, {
								...options,
								promoteAfterMs: promoteAfterMs > 0 ? promoteAfterMs : undefined,
								userPromoteAfterMs,
							});
							if (!result.promoted) return { exitCode: result.exitCode };
							promoted = { task: result.task, tail: result.tail };
							throw new Error(PROMOTED);
						},
					},
				});
				try {
					return await definition.execute(toolCallId, params, signal, onUpdate, ctx);
				} catch (error) {
					if (!promoted) throw error;
					const { task, tail } = promoted;
					// The built-in renderer shows fullOutputPath as "Full output: <log>".
					const details: BashToolDetails & {
						backgroundTaskId: string;
						pgid?: number;
						promotedAfterMs?: number;
						promotedBy?: PromotionReason;
						tail: string[];
					} = {
						fullOutputPath: task.logPath,
						backgroundTaskId: task.id,
						pgid: task.pgid,
						promotedAfterMs: task.promotedAfterMs,
						promotedBy: task.promotedBy,
						tail: previewLines(tail, 8),
					};
					return { content: [{ type: "text", text: promotedMessage(task, tail) }], details };
				}
			},
		});
	};
	// Takes over the built-in grep tool: a search still running after the threshold (or when a new
	// user message arrives) continues as a background task whose result text is reported later.
	// Everything else (schema, rg invocation, truncation, rendering) is the built-in definition.
	const registerGrep = () => {
		const builtin = createGrepToolDefinition(process.cwd());
		const when = promoteAfterMs > 0 ? `after ${promoteAfter} (or when a new user message arrives)` : "when a new user message arrives";
		pi.registerTool({
			...builtin,
			description: `${builtin.description} A search still running ${when} continues as a background task, and its result is reported later.`,
			promptGuidelines: [
				...(builtin.promptGuidelines ?? []),
				`A grep search still running ${when} is moved to the background and returns a task ID; its result is reported automatically. Do not repeat the search; continue other work, call wait if your next step depends on it, or end your turn.`,
			],
			renderResult(result, options, theme, context) {
				const details = result.details as
					| { backgroundTaskId?: string; logPath?: string; promotedAfterMs?: number; promotedBy?: PromotionReason }
					| undefined;
				if (!details?.backgroundTaskId || options.isPartial) {
					return builtin.renderResult
						? builtin.renderResult(result as Parameters<typeof builtin.renderResult>[0], options, theme, context)
						: new Text("", 0, 0);
				}
				return renderTaskRow(
					theme,
					{
						taskId: details.backgroundTaskId,
						logPath: details.logPath,
						promotedAfterMs: details.promotedAfterMs ?? promoteAfterMs,
						promotedBy: details.promotedBy,
					},
					options.expanded,
				);
			},
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const userPromoteAfterMs = pendingUserSteer && ctx.hasPendingMessages() ? steerGraceMs : undefined;
				const definition = createGrepToolDefinition(ctx.cwd);
				let promoted = false;
				const label = [`grep ${JSON.stringify(params.pattern)}`, `in ${params.path ?? "."}`, params.glob ? `--glob ${params.glob}` : ""]
					.filter(Boolean)
					.join(" ");
				const result = await manager.runToolForeground(
					"grep",
					label,
					ctx.cwd,
					(callSignal) =>
						definition.execute(
							toolCallId,
							params,
							callSignal,
							(update) => {
								if (!promoted) onUpdate?.(update);
							},
							ctx,
						),
					(value) =>
						value.content
							.map((part) => (part.type === "text" ? part.text : ""))
							.filter(Boolean)
							.join("\n"),
					{ signal, promoteAfterMs: promoteAfterMs > 0 ? promoteAfterMs : undefined, userPromoteAfterMs },
				);
				if (!result.promoted) return result.value;
				promoted = true;
				const { task } = result;
				return {
					content: [{ type: "text", text: promotedMessage(task, []) }],
					// Not GrepToolDetails: the renderer above recognizes a moved search by backgroundTaskId.
					details: {
						backgroundTaskId: task.id,
						logPath: task.logPath,
						promotedAfterMs: task.promotedAfterMs,
						promotedBy: task.promotedBy,
					} as unknown as undefined,
				};
			},
		});
	};
	const panels = new StatusPanels([
		{
			kind: "bg",
			statusKey: STATUS_KEY,
			label: "bg",
			title: "Background tasks",
			empty: "No background tasks in this session.",
			running: () => manager.runningIds().length,
			rows: (now) =>
				panelRows(manager.list(), now, (task) => ({ state: shortOutcome(task), label: firstLine(task.command, 200) })),
			detail: (id, now): PanelDetail | undefined => {
				const task = manager.snapshot(id)?.record;
				if (!task) return undefined;
				return {
					id,
					running: task.status === "running",
					state: shortOutcome(task),
					elapsed: formatDuration((task.endedAt ?? now) - task.startedAt),
					title: commandTitle(task.command),
					meta: `${task.lines} line${task.lines === 1 ? "" : "s"}${task.pgid ? ` · pgid ${task.pgid}` : ""}`,
					logLabel: "output",
					logPath: task.logPath,
				};
			},
			stop: (id) => waits.stop(id) === "stopping",
		},
		{
			kind: "mon",
			statusKey: MONITOR_STATUS_KEY,
			label: "mon",
			title: "Monitors",
			empty: "No monitors in this session.",
			running: () => monitors.runningIds().length,
			rows: (now) =>
				panelRows(monitors.list(), now, (monitor) => ({
					state: shortMonitorOutcome(monitor),
					label: `${firstLine(monitor.description, 80)} · ${monitor.events} events`,
				})),
			detail: (id, now): PanelDetail | undefined => {
				const monitor = monitors.snapshot(id)?.record;
				if (!monitor) return undefined;
				const elapsedMs = (monitor.endedAt ?? now) - monitor.startedAt;
				const left = monitor.status === "running" ? ` · ${formatDuration(Math.max(0, monitor.timeoutMs - elapsedMs))} left` : "";
				return {
					id,
					running: monitor.status === "running",
					state: shortMonitorOutcome(monitor),
					elapsed: formatDuration(elapsedMs),
					title: monitor.description,
					meta: `${monitor.events} event${monitor.events === 1 ? "" : "s"} · ${monitor.lines} line${monitor.lines === 1 ? "" : "s"}${left}`,
					logLabel: "stdout (every line was an event)",
					logPath: monitor.logPath,
					stderrPath: monitor.stderrPath,
				};
			},
			stop: (id) => waits.stop(id) === "stopping",
		},
	]);

	pi.registerTool(
		defineTool({
			name: "background_task",
			label: "Background Task",
			description:
				"Start a server or long shell command in the background and return immediately; get its exit report and log path when it finishes, not a live event stream.",
			promptSnippet: "Start a server or long command in the background; get its exit report automatically",
			promptGuidelines: [
				promoteAfterMs > 0
					? `Use background_task for a server, build, test suite, or a command that exits once a single condition holds (e.g. \`until grep -q Ready app.log; do sleep 1; done\`). Use monitor if intermediate changes, errors, or progress updates matter. Other long commands can use bash, which moves a command to the background after ${promoteAfter} or when a new user message arrives.`
					: "Use background_task for a server, build, test suite, or a command that exits once a single condition holds. Use monitor if intermediate changes, errors, or progress updates matter. Commands run with bash wait in the foreground unless a new user message arrives, in which case they move to the background automatically.",
				"After starting a background task, do not sleep or poll in bash waiting for it. Continue with other work, call wait when your next step depends on its completion (it remains interruptible by new user messages), or end your turn and let its exit report wake you automatically.",
				"Read a background task's log with read; the exit report gives its line count, so use an offset near the end. Stop a task with task_stop({ id }), and stop servers you started once they are no longer needed.",
				`Every ${CHECK_INTERVAL_MS / 60_000} minutes a task is still running, you are sent the end of its log and asked to check it: if it is stuck, failing, or no longer needed, stop it with task_stop({ id }) and adjust; otherwise answer in one line. Prefer commands that print progress as they go, so these checks show whether it is advancing.`,
			],
			parameters: Type.Object({
				command: Type.String({ description: "Shell command to run in the background" }),
				cwd: Type.Optional(
					Type.String({
						description: "Working directory, absolute or relative to the session directory (default: the session directory)",
					}),
				),
			}),
			renderCall(args, theme) {
				return renderTaskCall(theme, args.command, args.cwd);
			},
			renderResult(result, options, theme, context) {
				const details = result.details as { taskId?: string; pgid?: number; logPath?: string } | undefined;
				if (context.isError || !details?.taskId) return errorText(result, theme);
				return renderTaskRow(theme, { taskId: details.taskId, pgid: details.pgid, logPath: details.logPath }, options.expanded);
			},
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const task = await manager.start(params.command, resolve(ctx.cwd, params.cwd ?? "."));
				return {
					content: [{ type: "text", text: startedMessage(task) }],
					details: { taskId: task.id, pgid: task.pgid, logPath: task.logPath },
				};
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "wait",
			label: "Wait",
			description:
				`Wait for the next bg-N completion or mon-N event batch, reminder, or end. Omit id to wait on either source. Waits up to a bounded window (default ${formatDuration(DEFAULT_WAIT_TIMEOUT_MS)}, max ${formatDuration(MAX_WAIT_TIMEOUT_MS)}) and returns immediately on a matching report, a queued notification, or a new user steering message (leaving tasks and monitors running).`,
			promptSnippet: "Wait for the next bg-N completion or mon-N event/end; wakes on reports or a new user message",
			promptGuidelines: [
				"Use wait only when your next step depends on an existing bg-N or mon-N. Otherwise continue working or end your turn—reports arrive automatically. A monitor event does not mean the monitor ended.",
				"Do not sleep or poll in bash when waiting for a bg-N or mon-N. For subagent jobs (sa-N), use subagent_job instead.",
				`wait wakes immediately on a new user steering message (leaving tasks and monitors running so you can answer and wait again), when a matching notification is already queued, or after its wait window (default ${formatDuration(DEFAULT_WAIT_TIMEOUT_MS)}) with progress.`,
			],
			parameters: Type.Object(
				{
					id: Type.Optional(
						Type.String({
							description: 'Background task or monitor ID (e.g. "bg-1" or "mon-1"). Omit to wait for either source.',
							minLength: 1,
							maxLength: 64,
							pattern: "^[^\\r\\n]+$",
						}),
					),
					timeout_seconds: Type.Optional(
						Type.Number({
							description: `Max seconds to wait before returning a progress snapshot (default ${DEFAULT_WAIT_TIMEOUT_MS / 1000}, ${MIN_WAIT_TIMEOUT_MS / 1000} to ${MAX_WAIT_TIMEOUT_MS / 1000})`,
						}),
					),
				},
				{ additionalProperties: false },
			),
			renderCall(args, theme) {
				return renderWaitCall(theme, args, DEFAULT_WAIT_TIMEOUT_MS);
			},
			renderResult(result, options, theme, context) {
				const details = result.details as WaitRowDetails | undefined;
				if (context.isError || !details?.kind) return errorText(result, theme);
				return renderWaitRow(theme, details, options.expanded);
			},
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				if (pendingUserSteer && !ctx.hasPendingMessages()) pendingUserSteer = false;
				const interruptImmediately = pendingUserSteer ? ("user" as const) : undefined;
				const runningIds = waits.runningIds();
				if (!interruptImmediately && (params.id ? runningIds.includes(params.id) : runningIds.length > 0)) {
					onUpdate?.({
						content: [
							{
								type: "text",
								text: params.id
									? `Waiting for ${params.id}…`
									: `Waiting for ${runningIds.length} running background item${runningIds.length === 1 ? "" : "s"}…`,
							},
						],
						details: { kind: "waiting", taskId: params.id, runningCount: runningIds.length } satisfies WaitRowDetails,
					});
				}
				const result = await waits.wait({
					taskId: params.id,
					timeoutMs: params.timeout_seconds !== undefined ? params.timeout_seconds * 1000 : undefined,
					signal,
					interruptImmediately,
				});
				if (result.kind === "completed") {
					return {
						content: [{ type: "text", text: completionMessage(result.task, result.tail) }],
						details: {
							kind: "completed",
							task: result.task,
							tail: previewLines(result.tail, 8),
						} satisfies WaitRowDetails,
					};
				}
				if (result.kind === "monitor_event") {
					return {
						content: [{ type: "text", text: result.text }],
						details: {
							kind: "monitor_event",
							monitor: result.monitor,
							eventKind: result.eventKind,
							preview: result.preview,
						} satisfies WaitRowDetails,
					};
				}
				if (result.kind === "monitor_ended") {
					return {
						content: [{ type: "text", text: result.text }],
						details: {
							kind: "monitor_ended",
							monitor: result.monitor,
						} satisfies WaitRowDetails,
					};
				}
				if (result.kind === "queued") {
					return {
						content: [{ type: "text", text: waitQueuedMessage(result.ids) }],
						details: {
							kind: "queued",
							queuedIds: result.ids,
						} satisfies WaitRowDetails,
					};
				}
				if (result.kind === "interrupted") {
					return {
						content: [{ type: "text", text: waitInterruptedMessage(result.running, result.reason) }],
						details: {
							kind: "interrupted",
							reason: result.reason,
							running: result.running.map((item) =>
								item.kind === "bg" ? { ...item, tail: previewLines(item.tail, 8) } : item,
							),
						} satisfies WaitRowDetails,
					};
				}
				if (result.kind === "timeout") {
					return {
						content: [{ type: "text", text: waitTimeoutMessage(result.waitedMs, result.running) }],
						details: {
							kind: "timeout",
							waitedMs: result.waitedMs,
							running: result.running.map((item) =>
								item.kind === "bg" ? { ...item, tail: previewLines(item.tail, 8) } : item,
							),
						} satisfies WaitRowDetails,
					};
				}
				if (result.kind === "idle") {
					const recent = result.recent;
					const recentFormatted =
						recent && "events" in recent
							? { kind: "mon" as const, id: recent.id, outcome: monitorOutcomeText(recent), logPath: recent.logPath }
							: recent;
					const recentState =
						recent && "events" in recent
							? shortMonitorOutcome(recent).text
							: recent
								? shortOutcome(recent).text
								: undefined;
					return {
						content: [{ type: "text", text: waitIdleMessage(recentFormatted) }],
						details: {
							kind: "idle",
							recentId: recent?.id,
							recentState,
						} satisfies WaitRowDetails,
					};
				}
				return {
					content: [{ type: "text", text: waitMissingMessage(result.taskId) }],
					isError: true,
					details: { kind: "missing", taskId: result.taskId } satisfies WaitRowDetails,
				};
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "task_stop",
			label: "Stop Task",
			description:
				"Request stopping a running background task (bg-N) or monitor (mon-N) in this session by ID, including backgrounded grep searches that have no process group.",
			promptSnippet: "Stop a running bg-N background task or mon-N monitor by ID",
			promptGuidelines: [
				'Use task_stop({ id }) to stop a running bg-N or mon-N instead of assembling shell kill commands. Stopping an already finished ID is a no-op; for subagent jobs (sa-N), use subagent_job({ id, action: "cancel" }).',
			],
			parameters: Type.Object(
				{
					id: Type.String({
						description: 'Background task or monitor ID in this session (e.g. "bg-1" or "mon-1").',
						minLength: 1,
						maxLength: 64,
						pattern: "^[^\\r\\n]+$",
					}),
				},
				{ additionalProperties: false },
			),
			renderCall(args, theme) {
				return renderStopCall(theme, args.id);
			},
			renderResult(result, _options, theme, context) {
				const details = result.details as StopRowDetails | undefined;
				if (context.isError || !details?.id) return errorText(result, theme);
				return renderStopRow(theme, details);
			},
			async execute(_toolCallId, params) {
				const state = waits.stop(params.id);
				return {
					content: [{ type: "text", text: taskStopMessage(params.id, state) }],
					isError: state === "missing",
					details: { id: params.id, state } satisfies StopRowDetails,
				};
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "monitor",
			label: "Monitor",
			description:
				"Watch for repeated changes and receive filtered stdout lines in batches (200ms) while the script runs; stderr goes to a file and is not an event. Script exit ends the watch, and every monitor expires after timeout_ms (default 5 minutes, at most 30 minutes).",
			promptSnippet: "Watch logs, CI/PR status, or remote progress; filtered stdout lines arrive as events",
			promptGuidelines: [
				"Use monitor for each new error, PR comment, CI transition, or progress change while a job runs. Emit only actionable changes; include failure and cancellation states. For a single exit report, use background_task instead.",
				"In a monitor script, every pipeline stage must flush per line: `grep --line-buffered`, `awk` with `fflush()`, `sed -u`. Never pipe into `head`. `tail -f`, `while true`, and similar loops never exit on their own, so use them only when every occurrence matters.",
				"A monitor's filter must match every terminal state, not only success: also match errors, tracebacks, crashes, `Killed`, and failed or cancelled statuses, because a silent monitor looks the same as one still waiting. For a command you run directly in the script, add `2>&1` so its errors reach the filter.",
				"Emit only lines you would act on; never stream raw logs. A monitor that produces too many events is stopped. Poll remote APIs no more than every 30 seconds and tolerate transient failures (`|| true`).",
				"Give each monitor a specific description such as `errors in deploy.log`. Stop one early with task_stop({ id }). After starting one, continue other work, call wait if your next step depends on the next event, or end your turn; do not sleep or poll in bash waiting for its events.",
				"Only what reaches the script's stdout is an event. A polling loop that keeps its result in a variable and prints only on the final state sends nothing until then; when progress matters (counts, stages, new results), print a short line each time it changes.",
				"A wrapper that collects output and prints it when its command exits (for example a remote-exec helper that compacts its log) delivers nothing to a monitor until then; use its streaming mode, or call `ssh host '…'` directly. On the remote side flush every line as well (`grep --line-buffered`, `python3 -u`).",
				"`pgrep -f PATTERN` also matches any shell whose command line contains PATTERN, such as the `ssh host '…'` or `bash -c` running the check, so the check always sees the process as alive. Write the pattern as `[d]ownload.py` so it cannot match itself.",
				`A monitor that prints no stdout line in its first ${SILENT_AFTER_MS / 60_000} minutes is reported to you once; then check whether the script is broken and fix it, or confirm the silence is expected.`,
			],
			parameters: Type.Object({
				command: Type.String({
					description: "Shell script whose stdout lines are events. Its exit ends the monitor.",
				}),
				description: Type.String({
					description: "Short, specific description of what is being watched; shown with every event",
				}),
				timeout_ms: Type.Optional(
					Type.Number({
						description: `Stop the monitor after this many milliseconds (default 300000, ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS})`,
					}),
				),
				cwd: Type.Optional(
					Type.String({
						description: "Working directory, absolute or relative to the session directory (default: the session directory)",
					}),
				),
			}),
			renderCall(args, theme, context) {
				return renderMonitorCall(theme, args, context.expanded, DEFAULT_TIMEOUT_MS);
			},
			renderResult(result, options, theme, context) {
				const details = result.details as
					| { monitorId?: string; pgid?: number; logPath?: string; stderrPath?: string; timeoutMs?: number }
					| undefined;
				if (context.isError || !details?.monitorId) return errorText(result, theme);
				return renderMonitorRow(
					theme,
					{
						monitorId: details.monitorId,
						pgid: details.pgid,
						logPath: details.logPath,
						stderrPath: details.stderrPath,
						timeoutMs: details.timeoutMs,
					},
					options.expanded,
				);
			},
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const monitor = await monitors.start({
					command: params.command,
					description: params.description,
					timeoutMs: params.timeout_ms,
					cwd: resolve(ctx.cwd, params.cwd ?? "."),
				});
				return {
					content: [{ type: "text", text: monitorStartedMessage(monitor) }],
					details: {
						monitorId: monitor.id,
						pgid: monitor.pgid,
						logPath: monitor.logPath,
						stderrPath: monitor.stderrPath,
						timeoutMs: monitor.timeoutMs,
					},
				};
			},
		}),
	);

	pi.registerMessageRenderer(MESSAGE_TYPE, renderTaskMessage);
	pi.registerMessageRenderer(MONITOR_MESSAGE_TYPE, renderMonitorMessage);

	pi.registerCommand("bg", {
		description: "List this session's background tasks and monitors, or stop one with /bg stop <id>",
		getArgumentCompletions: (prefix) => {
			const [action = "", partial = ""] = prefix.trimStart().split(/\s+/, 2);
			if (!prefix.includes(" ")) {
				return "stop".startsWith(action) ? [{ value: "stop ", label: "stop", description: "Stop a running task" }] : null;
			}
			if (action !== "stop") return null;
			return waits
				.runningIds()
				.filter((id) => id.startsWith(partial))
				.map((id) => ({ value: `stop ${id}`, label: id }));
		},
		handler: async (args, ctx) => {
			const [action, id] = args.trim().split(/\s+/);
			if (action === "stop") {
				if (!id) {
					ctx.ui.notify("Usage: /bg stop <task or monitor id>", "warning");
				} else if (waits.stop(id) === "stopping") {
					ctx.ui.notify(`Stopping ${id}.`, "info");
				} else {
					ctx.ui.notify(`${id} is not a running background task or monitor.`, "warning");
				}
				return;
			}
			const now = Date.now();
			const rows = [
				...manager.list().map((task) => ({
					startedAt: task.startedAt,
					text: `${task.id}  ${outcomeText(task)}  ${formatDuration((task.endedAt ?? now) - task.startedAt)}  ${firstLine(task.command, 60)}`,
				})),
				...monitors.list().map((monitor) => ({
					startedAt: monitor.startedAt,
					text: `${monitor.id}  ${monitorOutcomeText(monitor)}  ${formatDuration((monitor.endedAt ?? now) - monitor.startedAt)}  ${monitor.events} events  ${firstLine(monitor.description, 60)}`,
				})),
			].sort((a, b) => a.startedAt - b.startedAt);
			if (rows.length === 0) {
				ctx.ui.notify("No background tasks or monitors in this session.", "info");
				return;
			}
			const lines = rows.map((row) => row.text);
			if (scratchpad) lines.push("", `Logs: ${manager.taskDir}`, `Monitors: ${monitors.monitorDir}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("input", (event, ctx) => {
		if (!ctx.hasUI) return;
		if (event.source === "extension" || event.streamingBehavior !== "steer") return;
		// Defer one turn so Pi finishes queueing the steer message (or skips it if a later input
		// handler returns { action: "handled" }) before foreground bash returns to the agent loop.
		const timer = setTimeout(() => {
			if (!ctx.hasPendingMessages()) return;
			pendingUserSteer = true;
			manager.promoteForeground("user");
			waits.interruptAll("user");
		}, 0);
		timer.unref?.();
	});

	pi.on("message_start", (event) => {
		if (event.message.role === "user") pendingUserSteer = false;
		sender.onMessageStart(event.message as { role?: unknown; customType?: unknown; content?: unknown });
	});

	pi.on("agent_start", (_event, ctx) => {
		sender.onAgentStart(ctx.signal);
	});

	pi.on("agent_end", (event) => {
		pendingUserSteer = false;
		const aborted = event.messages.some(
			(message) => message.role === "assistant" && message.stopReason === "aborted",
		);
		sender.onAgentEnd(aborted);
	});

	pi.on("agent_settled", (event) => {
		sender.onAgentSettled(event.aborted);
	});

	pi.on("session_start", async (_event, ctx) => {
		pendingUserSteer = false;
		const agentDir = getAgentDir();
		const sessionId = ctx.sessionManager.getSessionId();
		sender.reset(sessionId, { isIdle: () => ctx.isIdle(), abortClearsQueue: ctx.mode === "tui" });
		const dir = sessionScratchpad(agentDir, sessionId);
		try {
			await ensureScratchpad(dir);
			scratchpad = dir;
		} catch (error) {
			scratchpad = undefined;
			if (ctx.hasUI) ctx.ui.notify(`Could not create the session scratchpad: ${String(error)}`, "warning");
		}
		waits = new WaitCoordinator(manager, monitors, sender);
		const binding = { sessionId, scratchpad: dir, setStatus: () => panels.refresh() };
		manager.startSession(binding, waits);
		monitors.startSession(binding, waits);
		if (ctx.hasUI) panels.attach(ctx.ui, ctx.mode === "tui");
		if (!ctx.hasUI) {
			// Print and JSON modes dispose the session as soon as the agent settles, which would
			// kill background work silently, so they keep plain synchronous bash only.
			pi.setActiveTools(pi.getActiveTools().filter((name) => !BACKGROUND_TOOLS.includes(name)));
		} else {
			// Registering activates a tool; keep bash and grep off when they were not active.
			const active = new Set(pi.getActiveTools());
			const registered: string[] = [];
			if (!bashRegistered) {
				bashRegistered = true;
				registerBash();
				registered.push("bash");
			}
			if (!grepRegistered) {
				grepRegistered = true;
				registerGrep();
				registered.push("grep");
			}
			const inactive = registered.filter((name) => !active.has(name));
			if (inactive.length > 0) pi.setActiveTools(pi.getActiveTools().filter((name) => !inactive.includes(name)));
		}
		void pruneScratchpads(scratchpadRoot(agentDir), dir).catch(() => {});
	});

	pi.on("before_agent_start", (event) => {
		if (scratchpad) {
			event.systemPromptOptions.sections ??= {};
			event.systemPromptOptions.sections[PROMPT_SECTION] = scratchpadPromptSection(scratchpad);
		}
	});

	pi.on("session_shutdown", async () => {
		waits.interruptAll("shutdown");
		sender.reset();
		await Promise.all([manager.shutdown(), monitors.shutdown()]);
		panels.detach();
	});
}
