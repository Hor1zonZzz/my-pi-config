import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
	auditNotes,
	formatHealthSummary,
	hasHardViolations,
	isNonEnglishNote,
	needsHygienePass,
	NOTE_BUDGET_BYTES,
	NOTE_HARD_MAX_BYTES,
	PROTECTED_BUDGET_BYTES,
} from "./audit.ts";
import { writeNote } from "./store.ts";

const execFileAsync = promisify(execFile);

async function setup(t: test.TestContext) {
	const root = await mkdtemp(join(tmpdir(), "memory-audit-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const notes = join(root, "notes");
	const repo = join(root, "repo");
	await mkdir(notes, { recursive: true });
	await mkdir(repo, { recursive: true });
	return { root, notes, repo };
}

test("per-type budgets protect user/feedback notes while flagging oversized project/reference notes", async (t) => {
	const { notes } = await setup(t);
	const body3000 = "a".repeat(3000);
	await writeNote(notes, "proj.md", { name: "proj", description: "Project note", type: "project" }, body3000);
	await writeNote(notes, "prefs.md", { name: "prefs", description: "User prefs", type: "user" }, body3000);

	const audit = await auditNotes(notes);
	assert.equal(audit.oversizedNotes.length, 1);
	assert.equal(audit.oversizedNotes[0].note, "proj.md");
	assert.equal(audit.oversizedNotes[0].budgetBytes, NOTE_BUDGET_BYTES);
	assert.equal(audit.oversizedNotes[0].hardMaxBytes, NOTE_HARD_MAX_BYTES);
	assert.equal(hasHardViolations(audit), true);

	// User note under 3400 B is NOT flagged; over 3400 B is flagged with protected cap.
	await writeNote(notes, "prefs.md", { name: "prefs", description: "User prefs", type: "user" }, "b".repeat(3500));
	const audit2 = await auditNotes(notes);
	const userHint = audit2.oversizedNotes.find((n) => n.note === "prefs.md");
	assert.ok(userHint);
	assert.equal(userHint.budgetBytes, PROTECTED_BUDGET_BYTES);
});

test("frontmatter issues, dangling links, and stale file/glob paths are detected deterministically", async (t) => {
	const { notes, repo } = await setup(t);
	await mkdir(join(repo, "supabase", "migrations"), { recursive: true });
	await writeFile(join(repo, "supabase", "migrations", "20261126000000_valid.sql"), "-- ok");

	await writeFile(join(notes, "bad-fm.md"), "---\nname: wrong-name\ndescription: x\ntype: bogus\n---\n\nSee [missing](gone.md).\n");
	await writeNote(
		notes,
		"globs.md",
		{ name: "globs", description: "Glob check", type: "project" },
		"- Valid glob: `supabase/migrations/2026112600*`\n- Broken glob: `supabase/migrations/2026999900*`\n",
	);

	const audit = await auditNotes(notes, repo);
	assert.ok(audit.frontmatterIssues.some((i) => i.note === "bad-fm.md" && i.issue.includes("wrong-name")));
	assert.ok(audit.frontmatterIssues.some((i) => i.note === "bad-fm.md" && i.issue.includes("invalid type")));
	assert.deepEqual(audit.danglingLinks, [{ note: "bad-fm.md", targets: ["gone.md"] }]);
	assert.deepEqual(audit.stalePaths, [{ note: "globs.md", paths: ["supabase/migrations/2026999900*"] }]);
	assert.equal(hasHardViolations(audit), true);
	assert.match(formatHealthSummary(audit), /失效路径/);
});

test("merge candidates need independent overlap beyond mutual links", async (t) => {
	const { notes } = await setup(t);
	await writeNote(
		notes,
		"files-a.md",
		{ name: "files-a", description: "Files part A", type: "project" },
		"Uses bucket `arex-user-storage-1456860865` and `quota_audit` with `quota_bucket`. See `files-b`.",
	);
	await writeNote(
		notes,
		"files-b.md",
		{ name: "files-b", description: "Files part B", type: "project" },
		"Also writes `arex-user-storage-1456860865` and skips `quota_audit` with `quota_bucket`. See `files-a`.",
	);
	await writeNote(
		notes,
		"user-rule.md",
		{ name: "user-rule", description: "User rule", type: "user" },
		"Mentions `files-a` and `files-b`.",
	);

	await writeNote(notes, "credits.md", { name: "credits", description: "Credits", type: "project" }, "See `plans`. Zone `Asia/Shanghai`.");
	await writeNote(notes, "plans.md", { name: "plans", description: "Stats", type: "project" }, "See `credits`. Zone `Asia/Shanghai`.");
	const audit = await auditNotes(notes);
	assert.equal(audit.mergeCandidates.length, 1);
	assert.deepEqual(audit.mergeCandidates[0].notes, ["files-a.md", "files-b.md"]);
	assert.equal(audit.mergeCandidates[0].mutualRef, true);
	assert.equal(needsHygienePass(audit), true);
});

test("repoDriftHints detects newer sibling migrations and recently modified git files", async (t) => {
	const { notes, repo } = await setup(t);
	await mkdir(join(repo, "supabase", "migrations"), { recursive: true });
	await mkdir(join(repo, "shared"), { recursive: true });
	await mkdir(join(repo, ".agents", "skills", "local-ci"), { recursive: true });
	await writeFile(join(repo, "supabase", "migrations", "20261125100000_feature_v2_preview.sql"), "-- preview");
	await writeFile(
		join(repo, "supabase", "migrations", "20261126120000_feature_v2_ga.sql"),
		"-- Feature V2 is now GA\nDELETE FROM grants WHERE key = 'feature-v2';\n",
	);
	await writeFile(join(repo, "shared", "registry.ts"), "export const GA = true;\n");
	await writeFile(join(repo, ".agents", "skills", "local-ci", "SKILL.md"), "---\nname: local-ci\ndescription: Run local CI\n---\n");

	await execFileAsync("git", ["init"], { cwd: repo });
	await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
	await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repo });
	await execFileAsync("git", ["add", "."], { cwd: repo });
	await execFileAsync("git", ["commit", "-m", "feat: promote feature-v2 to GA"], { cwd: repo });

	await writeNote(
		notes,
		"flags.md",
		{ name: "flags", description: "Feature flags", type: "reference" },
		"- Owner: `shared/registry.ts`\n- Migration: `supabase/migrations/20261125100000_feature_v2_preview.sql`\n",
	);

	const audit = await auditNotes(notes, repo, { sinceMs: Date.now() - 60_000 });
	assert.ok(audit.repoDriftHints.some((h) => h.reason === "newer-sibling-migrations" && h.changedFiles[0].includes("feature_v2_ga.sql")));
	assert.ok(audit.repoDriftHints.some((h) => h.reason === "referenced-file-changed" && h.referencedPath === "shared/registry.ts"));
	assert.ok(audit.repoDocSkillIndex.some((s) => s.startsWith(".agents/skills/local-ci/SKILL.md")));
});

test("isNonEnglishNote and gradual migration pacing respect MAX_MIGRATION_TARGET_TOTAL", async (t) => {
	const { notes } = await setup(t);
	assert.equal(isNonEnglishNote("Write all notes in concise plain English with quoted \"错误\"."), false);
	assert.equal(isNonEnglishNote("这是一篇完整的中文笔记，用来记录线上排障经验和各种边界条件以及注意事项，长度超过四十字符。"), true);

	for (let i = 0; i < 8; i++) {
		await writeNote(
			notes,
			`cn-${i}.md`,
			{ name: `cn-${i}`, description: "中文笔记说明", type: "project" },
			"这是一篇完整的中文笔记，用来测试渐进英文迁移的限流策略是否严格按上限分批处理，避免单次整理任务过重。",
		);
	}
	const audit = await auditNotes(notes);
	assert.equal(audit.totalNonEnglishCount, 8);
	assert.equal(audit.nonEnglishNotes.length, 6);
});

test("2-level subdirectory notes pass frontmatter and link checks while catching bad names and broken links", async (t) => {
	const { notes } = await setup(t);
	await writeNote(
		notes,
		"tooling/pi-gateway.md",
		{ name: "tooling/pi-gateway", description: "Gateway setup", type: "reference" },
		"See sibling [browser](browser-cua.md) and root [prefs](prefs.md).",
	);
	await writeNote(
		notes,
		"tooling/browser-cua.md",
		{ name: "browser-cua", description: "Browser and Cua", type: "reference" },
		"See [gateway](tooling/pi-gateway.md) and [missing](tooling/gone.md).",
	);
	await writeNote(notes, "prefs.md", { name: "prefs", description: "User prefs", type: "user" }, "Keep it crisp.");
	await writeNote(
		notes,
		"tooling/bad-stem.md",
		{ name: "something-else", description: "Bad name", type: "reference" },
		"Body.",
	);

	const audit = await auditNotes(notes);
	assert.deepEqual(
		audit.frontmatterIssues,
		[{ note: "tooling/bad-stem.md", issue: "name 'something-else' != 'tooling/bad-stem'" }],
	);
	assert.deepEqual(audit.danglingLinks, [{ note: "tooling/browser-cua.md", targets: ["tooling/gone.md"] }]);
});

test("50-byte tolerance applies to both tiers, including automatic hygiene, without moving hard caps", async (t) => {
	const { notes } = await setup(t);
	for (const [type, soft, hard] of [["project", 2600, 2850], ["feedback", 3400, 3700]] as const) {
		for (const size of [soft, soft + 50, soft + 51, hard, hard + 1]) {
			for (const name of ["one", "two", "three"]) {
				const head = `---\nname: ${name}\ntype: ${type}\ndescription: test\n---\n中`;
				await writeFile(join(notes, name + ".md"), head + "x".repeat(size - Buffer.byteLength(head)));
			}
			const audit = await auditNotes(notes, undefined, { localOnly: true });
			assert.equal(audit.oversizedNotes.length, size > soft + 50 ? 3 : 0);
			assert.equal(needsHygienePass(audit), size > soft + 50);
			assert.equal(hasHardViolations(audit), size > hard);
		}
	}
});
