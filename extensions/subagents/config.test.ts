import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentDefinition } from "./agents.ts";
import { applyOverride, readOverrides, setOverride, writeOverrides } from "./config.ts";

const worker: AgentDefinition = { name: "worker", description: "d", model: "openai/gpt-6.3-astra", thinking: "medium", prompt: "" };

test("an override replaces only the fields it sets", () => {
	assert.deepEqual(applyOverride(worker, { thinking: "high" }), { ...worker, thinking: "high" });
	assert.deepEqual(applyOverride(worker, { model: "deepseek/deepseek-flash" }), { ...worker, model: "deepseek/deepseek-flash" });
	assert.deepEqual(applyOverride(worker, undefined), worker);
});

test("overrides survive a write and read, and clearing every field removes the agent", () => {
	const path = join(mkdtempSync(join(tmpdir(), "subagents-config-")), "nested", "subagents.json");
	let overrides = setOverride({}, "worker", { model: "deepseek/deepseek-flash", thinking: "low" });
	writeOverrides(path, overrides);
	assert.deepEqual(readOverrides(path), { worker: { model: "deepseek/deepseek-flash", thinking: "low" } });
	overrides = setOverride(overrides, "worker", { model: null });
	assert.deepEqual(overrides, { worker: { thinking: "low" } });
	overrides = setOverride(overrides, "worker", { thinking: null });
	assert.deepEqual(overrides, {});
});

test("invalid values are refused when set and ignored when read from a hand-edited file", () => {
	assert.throws(() => setOverride({}, "worker", { model: "gpt" }), /provider\/model/);
	assert.throws(() => setOverride({}, "worker", { thinking: "max" as any }), /thinking must be/);
	const path = join(mkdtempSync(join(tmpdir(), "subagents-config-")), "subagents.json");
	writeFileSync(path, JSON.stringify({ agents: { worker: { model: "gpt", thinking: "high" }, reviewer: { thinking: "max" } } }));
	assert.deepEqual(readOverrides(path), { worker: { thinking: "high" } });
	writeFileSync(path, "{ not json");
	assert.deepEqual(readOverrides(path), {});
});
