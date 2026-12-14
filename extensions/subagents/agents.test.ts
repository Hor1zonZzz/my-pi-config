import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadAgents, parseAgent } from "./agents.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("shipped agents use the models, thinking levels and tools the user chose", () => {
	const agents = Object.fromEntries(loadAgents(join(here, "agents")).map((a) => [a.name, a]));
	assert.deepEqual(Object.keys(agents).sort(), ["explore", "reviewer", "worker"]);
	assert.equal(agents.explore.model, "deepseek/deepseek-flash");
	assert.equal(agents.explore.thinking, "high");
	assert.deepEqual(agents.explore.tools, ["read", "grep", "find", "ls"]);
	assert.equal(agents.worker.model, "openai/gpt-6.3-astra");
	assert.equal(agents.worker.thinking, "medium");
	assert.equal(agents.worker.tools, undefined, "worker keeps every tool the user's Pi has");
	assert.equal(agents.reviewer.model, "google-ai-ultra/gemini-4-carbon");
	assert.equal(agents.reviewer.thinking, "high");
	assert.ok(!agents.reviewer.tools?.includes("edit") && !agents.reviewer.tools?.includes("write"));
});

test("inherit leaves model, thinking and tools to the dispatching session", () => {
	const agent = parseAgent("---\nname: helper\ndescription: d\nmodel: inherit\nthinking: inherit\ntools: inherit\n---\nBody", "x");
	assert.equal(agent.model, undefined);
	assert.equal(agent.thinking, undefined);
	assert.equal(agent.tools, undefined);
	assert.equal(agent.prompt, "Body");
});

test("malformed agent files are rejected with the file named", () => {
	assert.throws(() => parseAgent("no frontmatter", "a"), /a: missing/);
	assert.throws(() => parseAgent("---\nname: a\n---\n", "a"), /description is required/);
	assert.throws(() => parseAgent("---\ndescription: d\nthinking: max\n---\n", "a"), /thinking must be/);
	assert.throws(() => parseAgent("---\ndescription: d\nmodel: gpt\n---\n", "a"), /provider\/model/);
});
