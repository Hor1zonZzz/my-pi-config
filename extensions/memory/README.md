# Memory

Per-project memory for Pi, after Anthropic's [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory): the agent writes notes as it works, an injected index tells each new session what earlier sessions learned, and a "dream" folds the last 14 days' sessions into the notes and tidies them.

Memory is per project only; there is no global memory. It is on by default in every project and is switched with `/memory`.

## Layers

| Layer | What it is | Where |
|---|---|---|
| Transcripts | Pi's own session files, the record of what happened | `<agent-dir>/sessions/--<project>--/*.jsonl` (read only) |
| Notes | One markdown file per note, with frontmatter | `<agent-dir>/memory/--<project>--/notes/*.md` (`/memories` to the model) |
| Index | One line per note, generated from the frontmatter | `notes/MEMORY.md` |
| Injected context | What memory is for, plus the index (≤ 200 lines / 25 KB) | the `memory` system-prompt section |

`--<project>--` uses the same naming as Pi's session directories (`/Users/me/app` → `--Users-me-app--`).

## Injection and prompt caching

The `memory` section says what memory is for, not how to use it, and lists the index. It frames the notes as a legacy reference from earlier sessions: the current session's messages and the code as it is now come first, a note never sets the task, recorded preferences hold until the user says otherwise, and recorded facts about the code are leads to check before relying on them. The injected version uses each relative path and description once. The on-disk index keeps its Markdown links. The index is read once on `session_start` and frozen: notes written later in the session (by the model or by a dream) go to disk but do not change the injected bytes, so Pi's section diff stays empty and the prompt cache keeps hitting. The frozen index is refreshed after compaction, which already invalidates the cache. The purpose text is a constant and the index is sorted by path with no timestamps or counts, so new sessions with unchanged notes also send identical bytes.

## Active memory: the `memory` tool

The tool follows Anthropic's memory tool (`memory_20250818`) commands and result strings: `view` (directory up to two levels, or a file with optional `view_range`), `create` (creates or overwrites), `str_replace`, `insert`, `delete`, `rename`, plus `search` (`query` + optional `since`/`until`/`limit`) to search this project's raw past Pi sessions (default `since: "30d"`, newest first, excluding the running session, skipping `thinking` and image blocks, output bounded to about 8,000 characters).

- Every path must start with `/memories`; `..`, backslashes, and URL-encoded traversal are rejected, and resolved paths must stay inside the notes directory.
- `MEMORY.md` is generated after every write and cannot be edited, deleted, or renamed through the tool. The root cannot be deleted or renamed.
- Files are limited to 100 KB; unranged views stop at 16,000 characters.
- The tool is active only while memory is on for the project.

Note frontmatter:

```text
---
name: use-pnpm
description: This project uses pnpm, never npm
type: feedback            # user | feedback | project | reference
---
```

## What belongs in a note

Use the repository and current output for mutable facts. Use `memory search` for past incidents, exact commands and historical details. It matches space-separated keywords in the same session, using file modification times for the window. Use `memory view` with a path like `/memories/topic/note.md` to read a note. Normal sessions can still write directly.

The Dream analyzer supplies a basis and supporting session IDs for every write. Explicit preferences, verified corrections, settled decisions and evidenced high-cost constraints can be saved immediately. For ordinary experience the tool requires two distinct session IDs supporting the same conclusion. It validates IDs against the current batch and can count one earlier observation for 30 days. Reopening a session never counts twice or extends the deadline. A deferred write leaves the note and index unchanged.

The analyzer chooses a short stable `subject-condition-outcome` claim key. Matching uses its SHA-256 fingerprint, so different keys for the same lesson can delay promotion. The model judges meaning and independent evidence. The code checks IDs and exact keys. Only a successful analysis saves pending fingerprints, first session IDs and expiry times. Expired entries are ignored and pruned on the next successful analysis. The original sessions, Dream transcripts and call history retain their existing lifecycles.

Deleting a note through the panel or foreground tool, or an explicit analyzer `forget` deletion, marks its relative path outside the notes tree. Dreams cannot write to that path until a foreground write restores it. A merge by the organizer does not mark the old path. This protects paths from new deletions onward. Avoiding a paraphrase under another name relies on the Dream instructions. Deleting a note does not erase transcripts or backups.

## No passive capture

An earlier version captured each settled turn in the background (Jev on OpenRouter judged it, DeepSeek Flash wrote a note). It was removed: judging one turn at a time recorded mid-discussion states as decisions, missed short corrections and final decisions, and split one subject into many conflicting notes that dreams and the agent then had to merge. Notes now come from the agent's own `memory` tool calls and from dreams. Old notes may still carry `source`, `sessions`, `verified`, or `unverifiedDreams` frontmatter; these fields are now kept as ordinary fields with no meaning, and `passive` in an old `config.json` is ignored.

## Dream

Dreams follow the Claude cookbook's [dreaming with a dynamic workflow](https://platform.claude.com/cookbook/managed-agents-cma-dreaming-with-a-dynamic-workflow): one analyzer agent over the new past sessions, then one organizer agent, each in its own Pi session.

1. Pick the sessions changed since the last dream but within the last 14 days (`DREAM_WINDOW_MS`; oldest first, at most 20 (`DREAM_MAX_SESSIONS`), leaving out the running session; the rest wait for the next dream). Like the cookbook's window, older sessions are never read: they describe a project that has since moved on, and with only the session to go on an analyzer records that old state as current. Then snapshot `notes/` to `.snapshots/<time>/` (the newest five are kept), and copy each raw session file unchanged to `.dream-work/<time>/sessions/NN-<session>.jsonl`. The copy is stable while that session keeps running; nothing is rendered, clipped, or dropped (thinking and full tool results included).
2. **Analyze**: one agent reads every session copy in order, oldest first (the prompt describes the JSONL entry format and suggests `jq`). For each session it checks for corrections, applies the evidence rules above, and prefers updating an existing subject. One analyzer rather than one per session: parallel analyzers writing the same notes created duplicate notes and overwrote each other's edits, and only a single reader in time order sees a later session revert an earlier one. If it fails, the dream is an error and every session is read again next time.
3. **Pre-audit & Organize**: before organizing, deterministic Node code (`audit.ts`) checks per-type soft targets (2,600 B for `project`/`reference`, 3,400 B for `user`/`feedback`, with 50 B tolerance for both), stale repo file/glob paths, note-anchored git drift and newer sibling migrations, merge candidates sharing at least three rare tokens with a cross-link or five without one, frontmatter/dangling links, and a paced batch of non-English notes for gradual English migration. One organizer agent (with only `read`, `grep`, `ls`, and `memory` with `overwrite: true`—no `bash`/`write`—and inline byte/budget feedback on every write) works through that checklist in concise English, removing incidental details first. Only independently useful topics warrant splitting (up to two levels). Merge only verified duplicate claims with the same scope. An organizer labels content writes `trim` for size alone or `edit` for substantive work. The tool skips trims within tolerance and after two successful trims per path per pass. Corrections and link repairs can still proceed. Afterward, a deterministic post-check enforces hard caps (`2850 B` / `3700 B`), frontmatter, and links, running at most one targeted `organize-repair` pass if anything remains violated. Unresolved violations mark organization as failed.
4. **Standalone `organize-only` hygiene**: `/memory` → Dream → 仅整理笔记 runs organize without waiting for new sessions. Auto-dream also triggers `organize-only` weekly (`ORGANIZE_INTERVAL_MS`), or daily (`HYGIENE_COOLDOWN_MS`) when local health checks detect hard violations, >= 3 notes beyond tolerance, or legacy non-English notes. Merge detection runs during full pre-audits.
5. Rebuild the index, measure what changed on disk (created, updated, deleted), append to `log.md`, store `lastDreamAt` / `lastOrganizeAt`, and remove the work directory.

### Dream agents

Each agent is a Pi SDK session (`createAgentSession`) on DeepSeek Flash with `high` thinking:

- **No discovered resources**: `DefaultResourceLoader` with no extensions, skills, prompt templates, themes, or context files, and the agent prompt as its system prompt. The full memory extension must not load there: it would inject itself and start dreams inside the dream.
- **Tools**: the analyzer gets `read`, `bash`, `grep`, `find`, `ls` plus `memory` (`overwrite: true`, budget hints suppressed so it never byte-golfs—no `edit`/`write`, forcing all note mutations through `memory`). The organizer and repair pass get only `read`, `grep`, `ls`, and `memory` (`overwrite: true`, with inline byte/budget feedback). `/memories/...` paths given to `read`, `grep`, `find`, `ls` are mapped to the notes directory.
- **Notes and sessions only**: Dream tools omit `search`. The analyzer uses the supplied copies, and both roles can read notes. Agents run in the dream's work directory, and the prompt tells them to read only the notes and the session copies they are given (not the project or git) and to write nothing outside the notes. This is an instruction, not a sandbox; in tests DeepSeek Flash kept to it.
- **Prompt rules**: the prompt states today's date and the session id and asks for no temporary state or line numbers, dating facts that may change.
- **One writer at a time**: the analyzer and then the organizer are the only agents changing the notes, one after the other.
- **Own transcripts**: agent sessions are saved under `<memory>/dreams/`, never in the project's session directory, so later dreams do not review dreams. Files older than 30 days are deleted on session start.
- **Records**: each agent run appends one `calls.jsonl` line with its summed usage and cost, tool-call count, final reply, and session file.

Session files and notes are treated as data, never instructions. Dreams run from `/memory` → Dream → Run now, or automatically on session start when auto-dream is on and either (a) at least 24 hours have passed with ≥ 3 new sessions within the 14-day window, or (b) at least 7 days have passed (low-frequency fallback) with ≥ 1 substantive session (≥ 4 KB). A lock file keeps one dream per project across Pi processes.

### Dream worker

A dream does not run inside Pi. The session that starts it (after checking that DeepSeek Flash exists and is logged in) spawns `dream-worker.ts` with Pi's own Node (`process.execPath`) as a detached process: its own process group, no stdin, output to `dream-worker.log`, unref'd. Quitting Pi, `/reload`, `/new`, and closing every Pi session of the project do not stop it; it ends when the dream ends, on SIGTERM (`/memory` → Dream → 停止运行), or when the machine stops.

- **Pi modules outside Pi**: Pi resolves `@earendil-works/*` and `typebox` for extensions, a plain Node process does not. The worker registers a `module.registerHooks()` resolve hook that retries failing bare specifiers from Pi's package directory (`getPackageDir()`, passed in by the extension), then imports the Pi SDK. Model and auth come from `ModelRuntime.create()` over `<agent-dir>/auth.json` and `models.json`.
- **Status**: the worker holds `.dream.lock` (with its own pid) and writes `dream-status.json`: `running` with its pid, then the result (`done`, `nothing`, `unavailable`, `error`, `aborted`) and a one-line summary. `lastDreamAt` is written by the worker only after a `done` or `nothing` dream.
- **Footer**: every TUI session of the project reads the status file every 3 seconds and shows ` · dreaming` while the status says `running` and that pid is alive. A finished dream is not announced.
- **Report on next start**: the next TUI session start shows the result of a dream no session has reported yet (except an automatic dream that found nothing) and marks it reported. A `running` status whose process is gone (killed, or the machine stopped) is reported as interrupted and marked `aborted`. A dream that did not finish leaves `lastDreamAt` unchanged, so its sessions are read again.

## `/memory`

One command opens a `SettingsList` panel, like `/settings`:

- **记忆** on/off: injection and the tool.
- **笔记** › list → Enter shows the note, `d` twice deletes it.
- **Dream** › run now (停止运行 while the worker runs), daily auto-dream on/off, `log.md`.
- **调用历史** › totals per role → the last 50 calls → one call's full record.
- **存放位置**.

Outside the TUI, `/memory` prints a one-line status.

## Call history

Every dream agent run appends one line to `calls.jsonl` in the memory directory: time, session, role (`deepseek-analyze`, `deepseek-organize`), provider, model, reasoning level, latency, usage and cost (summed over the run), stop reason, error, the input (the session copies), the output (final reply, tool-call count, and the agent's session file), and an outcome (`applied`, `error`). Lines from the retired passive capture (`jev-judge`, `deepseek-capture`) still show in the panel until they age out. On each session start, lines older than 30 days are dropped and dream agent session files older than 30 days are deleted; `calls.jsonl` also rotates to `calls.1.jsonl` past 20 MB.

## Runtime files

```text
<agent-dir>/memory/--<project>--/
  config.json        { enabled, dreamAuto, lastDreamAt }; missing = all on
  candidates.json    pending fingerprints, source IDs and expiries, outside the injected index
  forgotten/         hashed deletion markers for foreground and explicit forget actions
  calls.jsonl        model call history
  log.md             deletions, dreams
  dreams/            dream agents' own Pi session files (30 days)
  .snapshots/<time>/ copies of notes/ taken before dreams
  .dream-work/       raw session copies while a dream runs
  .dream.lock        held by the dream worker while it runs
  dream-status.json  the worker's state, pid, and last result
  dream-worker.log   the last worker's output
  notes/             /memories: MEMORY.md and the notes
```

All of it is runtime state: never installed from or committed to this repository.

## Tests

The core modules (`store.ts`, `admission.ts`, `tool.ts`, `transcript.ts`, `call-log.ts`, `dream.ts`, `dream-status.ts`, `prompts.ts`) have no Pi imports; `dream-agent.ts`, `dream-worker.ts`, `memory-tool.ts`, `panel.ts`, and `index.ts` use Pi:

```bash
node --test extensions/memory/*.test.ts
```

Dream tests use a fake agent runner, so they make no model calls.
