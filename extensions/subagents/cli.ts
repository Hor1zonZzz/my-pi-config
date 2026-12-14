#!/usr/bin/env node
/**
 * Command line over runs.ts for callers outside Pi, such as Claude Code's pi-explore mod.
 * Every command prints one JSON object; a failure prints {"error": ...} and exits 1.
 *
 *   cli.ts start --name N --model provider/model --thinking T --cwd DIR --owner ID [--tools a,b] -- TASK
 *   cli.ts wait HANDLE [--timeout SECONDS]   waits, keeps the transcript, stops the run
 *   cli.ts steer HANDLE -- MESSAGE           only while the run works
 *   cli.ts stop HANDLE                       keeps the transcript, stops the run
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readUsage } from "./board.ts";
import { finishRun, readRun, startRun, steerRun, waitRun } from "./runs.ts";

const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const runs = { agentDir };

function parse(args: string[]) {
	const dash = args.indexOf("--");
	const head = dash >= 0 ? args.slice(0, dash) : args;
	const rest = dash >= 0 ? args.slice(dash + 1).join(" ") : "";
	const positional: string[] = [];
	const flags: Record<string, string> = {};
	for (let i = 0; i < head.length; i++) {
		const arg = head[i]!;
		if (arg.startsWith("--")) flags[arg.slice(2)] = head[++i] ?? "";
		else positional.push(arg);
	}
	return { positional, flags, rest };
}

async function main() {
	const [command, ...args] = process.argv.slice(2);
	const { positional, flags, rest } = parse(args);
	const need = (key: string) => {
		if (!flags[key]) throw new Error(`--${key} is required`);
		return flags[key]!;
	};
	switch (command) {
		case "start": {
			if (!rest.trim()) throw new Error("start needs a task after --");
			const handle = await startRun(runs, {
				name: need("name"),
				model: need("model"),
				thinking: need("thinking"),
				tools: flags.tools ? flags.tools.split(",").filter(Boolean) : undefined,
				cwd: need("cwd"),
				task: rest,
				parentSessionId: flags.owner,
				board: { owner: need("owner"), name: need("name"), task: rest.slice(0, 300) },
			});
			return { handle };
		}
		case "wait": {
			const handle = positional[0] ?? "";
			const controller = new AbortController();
			process.on("SIGTERM", () => controller.abort());
			const waited = await waitRun(runs, handle, { timeoutSec: Number(flags.timeout) || 1800, signal: controller.signal });
			const usage = readUsage(agentDir, readRun(runs, handle)?.childSessionId);
			const kept = await finishRun(runs, handle);
			return { ...waited, ...kept, usage };
		}
		case "steer":
			if (!rest.trim()) throw new Error("steer needs a message after --");
			await steerRun(runs, positional[0] ?? "", rest);
			return { ok: true };
		case "stop": {
			const handle = positional[0] ?? "";
			const usage = readUsage(agentDir, readRun(runs, handle)?.childSessionId);
			return { ...(await finishRun(runs, handle)), usage };
		}
		default:
			throw new Error("usage: cli.ts start|wait|steer|stop ...");
	}
}

main().then(
	(out) => process.stdout.write(`${JSON.stringify(out)}\n`),
	(error: unknown) => {
		process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
		process.exitCode = 1;
	},
);
