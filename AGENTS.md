# AGENTS.md

## Project Purpose

This repository is the source-controlled, reproducible version of a personal Pi Coding Agent configuration. It contains user-level settings, local extensions, and reusable prompt templates that are installed into the Pi agent directory (normally `~/.pi/agent`).

This is a configuration repository, not the Pi Coding Agent source tree and not a standalone npm package. There is no project-level `package.json`, build system, or unified test command; individual extensions have focused Node tests. Pi itself provides the runtime and the extension host dependencies.

## Repository Map

- `settings.json` — global Pi defaults and Pi package dependencies, including the `pi-cliproxyapi-provider` npm package that registers CLIProxyAPI models.
- `install.sh` + `install-cli.mjs` — interactive space-to-toggle multi-select and CLI-driven (`--all`, `--only`, `--add`, `--remove`, `--exclude`, `--list`) installer that backs up the current user configuration, refreshes the Herdr skill cache when `herdr` is selected, merges `settings.json`, and installs/removes selected components and bundles into the Pi agent directory.
- `prompts/` — local general-purpose prompt templates installed as global slash commands.
- `skills/` — remote-managed skill caches; `install.sh` refreshes Herdr from
  its upstream Git repository and installs it to the target Pi skills directory.
- `extensions/` — user-level TypeScript extensions loaded by Pi.
  - `questionnaire.ts` — registers the TUI-only `questionnaire` tool for one or more interactive questions.
  - `notify.ts` — emits a terminal notification after an agent run ends.
  - `esc-clear/` — clears a draft in the idle input editor when Escape is pressed twice within 500 ms.
  - `herdr/` — owns the repository-managed Herdr integration checker, the asynchronous official `herdr_agent prompt` monitor, and the source for the installed `herdr-pi-reference` skill. It uses the public Herdr CLI and does not modify Herdr-managed integration files.
    - `prompts/` — the upstream slash-command workflow templates.
  - `background-task/` — creates a per-session scratchpad under `<agent-dir>/scratchpad/<session-id>/`, adds it to the system prompt, and registers the `background_task`, `wait`, and `monitor` tools and the `/bg` command, which run shell commands without blocking the agent loop and steer their exit (or, for monitors, each stdout line as a batched event) back into the owning session. In TUI and RPC sessions it overrides the built-in `bash` and `grep` tools so a call still running after `PI_BASH_BACKGROUND_AFTER_MS` milliseconds (default 3000; `0` disables) or when a new user steering message arrives moves to the background without being stopped, and its exit or result is reported later; `wait` lets the model resume interruptible waiting for a specific or any running background task (consuming its completion without duplicate exit messages, waking immediately on a new user steer message, and returning a cache-friendly progress snapshot at 4m30s); print and JSON modes keep plain `bash` and `grep` and deactivate `background_task`, `wait`, and `monitor`.
  - `memory/` — per-project memory under `<agent-dir>/memory/--<project>--/`: a `memory` system-prompt section (purpose plus an index frozen at session start and refreshed after compaction), the `memory` tool (Anthropic memory tool commands over `/memories`), dreams in which DeepSeek Flash agent sessions (one analyzer over the raw session JSONL copies from the last 14 days, oldest first, then organizer) read only the notes and session copies and change notes through the `memory` tool, `calls.jsonl` model call history, and the `/memory` panel.
  - `subagents/` — wraps the external `pi-subagent` CLI (badlogic) with the `subagent` tool (foreground, or background with a steer-and-wake message on completion), `subagent_job` (status, wait, cancel, steer-only messages), and the `/subagents` menu that saves per-agent model and thinking overrides to `<agent-dir>/subagents.json`. Roles come from `agents/*.md` (`explore`, `worker`, `reviewer`). `runs.ts` is the shared layer (spawn, wait, steer, keep the transcript, stop) and `cli.ts` exposes it to Claude Code's `pi-explore` mod. Runs report live state to `<agent-dir>/board/` for the out-of-repo `pi-board` view, which the first interactive dispatch inside Rex opens in a pane.
  - `schedule-task/` — session-scoped scheduled tasks aligned with Claude Code's `/loop` and `CronCreate`/`CronList`/`CronDelete`: registers `cron_create` (5-field local vixie-cron or relative `delay`), `cron_list`, `cron_delete`, `/loop`, and `/cron`, with a clickable below-editor `setWidget` line and a `/cron` manager drawn like Pi's own selectors in the editor's place, 4m45s prompt-cache alignment for `*/5 * * * *` coordinated with `cache_warming_decision`, and branch-scoped `appendEntry` persistence.
  - `codex-statusline/` — displays the current Codex account and weekly quota in the TUI (and, for the `openai` ChatGPT login, its `/v1/me` email, the same-email Codex login's weekly quota, and a reached usage limit), with a credential-free five-minute cache and cross-process query lock shared within one Pi agent directory.
- `licenses/`, `LICENSE`, and `THIRD_PARTY_NOTICES.md` — project and upstream licensing information.

## Important Relationships

Some files must be maintained together:

- The `subagents` component bundles `extensions/subagents/`, the `git:github.com/badlogic/pi-subagent` package (listed in `settings.json` with `"skills": []`, updated on every install) and the `<agent-dir>/bin/subagent` link that `install.sh` creates; keep the package path in `settings.json`, `install-cli.mjs`, `install.sh` and `runs.ts` in sync.
- `extensions/subagents/` shares the board contract (`board.json` in a pi-subagent run directory, `<agent-dir>/board/<session-id>.json`, `board/ended-<owner>`) and `cli.ts`'s commands and JSON output with the out-of-repo `pi-board` view and Claude Code's `pi-explore` mod; change them together.
- `install-cli.mjs` `COMPONENTS` is the single source of truth for all installable local extensions, external packages (including `updateLatest` entries: `subagents`' `pi-subagent`, Pi Voice, `pi-cliproxyapi-provider`, `pi-emphasis`), and prompts; `install.test.ts` checks that every extension, prompt, and `settings.json` package is registered in `COMPONENTS`.
- `extensions/herdr/` owns `integration-check.ts`, the background-monitor modules, and `skills/herdr-pi-reference/`; `install.sh` must install that skill into the target skills directory and remove the former standalone extension paths. `herdr-agent-state.ts` is installed and overwritten by Herdr. The local extension may use documented Herdr CLI behavior but must not vendor, import, modify, install, or update the Herdr-managed integration. The background monitor is session-scoped and must not deliver a completion to a replacement Pi session.

## Upstream-Derived Code

Several files are copied from or adapted from Pi's official extension examples. Treat the upstream examples as references, not as files that can always be copied over blindly.

The following areas closely track official examples:

- `extensions/notify.ts`
- `extensions/questionnaire.ts`

When importing or substantially adapting more upstream code, keep the relevant license, update `THIRD_PARTY_NOTICES.md`, and document the derivation in the nearest README when appropriate.

## Pi Version Compatibility

Custom configuration and extension code may become incompatible when Pi Coding Agent changes. Do not assume that an extension that loaded on one Pi version will continue to load or behave correctly after an upgrade.

Before adapting code for a new Pi version:

1. Record the installed version with `pi --version`.
2. Read Pi's `CHANGELOG.md`, paying special attention to breaking changes and changes to extensions, the TUI, model/provider handling, sessions, tools, and JSON mode.
3. Read the installed version's relevant documentation, especially `docs/extensions.md`, `docs/tui.md`, `docs/prompt-templates.md`, and `docs/packages.md`.
4. Compare upstream example files under Pi's `examples/extensions/` with their local counterparts.
5. Inspect Pi's source code when documentation and changelog entries do not fully define runtime behavior. This is especially important for provider request payloads, event ordering, autocomplete behavior, session persistence, subprocess JSON events, and TUI component contracts.
6. Port upstream changes selectively and reapply the local behavior listed above.

The installed package normally contains `CHANGELOG.md`, `docs/`, and `examples/`. Locate it through the package manager used to install Pi; do not add machine-specific absolute package paths to this repository. The canonical upstream source is the Pi repository linked from `README.md`.

Prefer public exports from `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, and `@earendil-works/pi-tui`. Avoid deep imports into Pi internals unless there is no public API. If an internal dependency is unavoidable, comment on why it is needed and expect to revisit it on every Pi upgrade.

### High-Risk Compatibility Areas

- `subagents` depends on the unpinned `pi-subagent` package and its observable CLI contract: `node <agent-dir>/git/github.com/badlogic/pi-subagent/subagent.ts` (Node.js 22.19+, tmux), `spawn` with `--name/--provider/--model/--thinking/--cwd/--tools/--prompt` printing `Spawned <name> (<handle>)` as its first line, refusing to run when `PI_SUBAGENT_RUN_DIR` is set and recording `PI_SESSION_ID` as the parent; `status <handle>` printing `<name> (<handle>): <state> (...)`; `send <handle> <message>` steering a busy run; `wait <handle> --timeout <s>` printing `<handle> finished` then the answer, or `Timed out…`/errors on stderr with exit 1; `stop` deleting the run directory; and `<agent-dir>/subagents/<handle>/metadata.json` fields `sessionFile`, `childSessionId`, `cwd`, `createdAt`. Runs see `PI_SUBAGENT_RUN_DIR`, which switches this extension to board reporting only. Removing pi-subagent's skill depends on `before_agent_start` `systemPromptOptions.skills` being mutable and the skill keeping the name `subagent` under a `pi-subagent` path. It also depends on `pi.sendMessage()` `steer`/`triggerTurn` delivery, on Pi delivering a user steer only after the running tool calls return and the `input` event's `streamingBehavior: "steer"` with `ctx.hasPendingMessages()` (which move a waiting `subagent` call to the background), on a tool call's abort signal (Esc) leaving the run working, on the TUI emptying Pi's message queues (custom messages included) on Esc and on `app.message.dequeue` and the low-level loop consuming every queued steer before `agent_end` (which `delivery.ts` uses to resend a dropped answer exactly once), `ctx.ui.onTerminalInput` with pi-tui's `getKeybindings().matches(data, "app.message.dequeue")`, `agent_end` assistant `stopReason`, `ctx.mode`, `pi.appendUsage()`, `pi.exec()`, `ctx.hasUI` being false in print and JSON modes, `getAgentDir()`, and `session_shutdown`. Agent models are provider ids from the user's Pi (`deepseek`, `openai` ChatGPT login, `google-ai-ultra`); a renamed model breaks only that agent. `/subagents` depends on `ctx.ui.select()`, `ctx.ui.custom()` with the public `ModelSelectorComponent` (constructor arguments as in `btw`), `matchesKey`, `ctx.modelRegistry.getAvailable()`/`find()`/`getError()`, and `ctx.scopedModels`. The board opener depends on the `rex` CLI (`block ls --json`, `split`) and `REX_BLOCK`. Its `agents.ts`, `config.ts`, `delivery.ts`, `jobs.ts` and `runs.ts` must stay free of Pi imports so `node --test` can run them.
- `pi-cliproxyapi-provider` is an unpinned external npm package updated on every install. It stores its `baseUrl`/`apiKey` in `<agent-dir>/cliproxyapi.json` and its model catalog in `<agent-dir>/cliproxyapi-models.json`; both are runtime-only, ignored by git, and never installed. It also ships its own TPS status extension alongside `extensions/tps.ts`.
- `extensions/herdr/` background monitoring depends on the official `herdr_agent` tool-result shape, Herdr's public `agent get` JSON response and lifecycle states, Pi session IDs, cancellable `pi.exec`, and `agent_settled` follow-up delivery. It must remain separate from the Herdr-managed Pi state extension and cannot provide prompt-level attribution when multiple Pi sessions share one target pane.
- `codex-statusline` depends on public Pi auth resolution, Codex JWT account/profile claims, the `/wham/usage` response shape, session/model lifecycle events, and atomic local filesystem operations; for the `openai` ChatGPT login also the `api.openai.com/v1/me` `email` field, the token's `sub`/`client_id` claims, `after_provider_response` firing only on success, and the `subscription_sharing_usage_limit_exceeded` code (with optional `resets_at`) in the assistant `errorMessage`. Preserve account/user cache isolation, the shared five-minute failure cooldown, no polling outside Codex or `openai` ChatGPT-login TUI sessions, borrowing Codex quota only for a matching email, and rejection of late account/session results. It is not an account manager.
- `background-task` depends on the public `createLocalBashOperations()` backend (shell resolution, `PATH`, detached process groups tracked and killed by Pi on exit), `getAgentDir()`, `before_agent_start` `systemPromptOptions.sections`, `pi.sendMessage()` `steer`/`triggerTurn` delivery, and `session_shutdown` on reload and session replacement. The `bash` takeover depends on overriding a built-in tool by name with renderer inheritance, `createBashToolDefinition()` with custom `operations` (its error messages `aborted` and `timeout:<seconds>`, `details.fullOutputPath` rendering), `registerTool()` from `session_start` activating the tool, `ctx.hasUI` being false only in print and JSON modes, and print mode disposing the session once the agent settles. The `grep` takeover depends on `createGrepToolDefinition()` returning a text result, its `execute()` honoring the abort signal, and its `renderResult` for unpromoted searches. Monitors also depend on a POSIX shell for the stderr redirect around the command. Its rendering depends on `renderCall`/`renderResult` with the built-in bash `renderResult` (and its `context.state.interval` timer) for unpromoted commands, `registerMessageRenderer` with `customMessageBg`, `TUI.terminal.rows` for the output viewer's height, and Pi's main-screen renderer fully redrawing (clearing scrollback) when a line above the viewport changes, which is why tool rows and messages must stay static. The focusable footer entries depend on `ctx.ui.onTerminalInput` running before the focused component (editor or built-in selector), a `setWidget` factory receiving the `TUI` whose `getFocusedComponent()` (absent from the public `TUI` interface since Pi 1.5, so probed at runtime) is the main editor (the only component with `getText()`) only while no selector or dialog replaces it, the editor's `getLines()`/`getCursor()`/`isShowingAutocomplete()` and optionally its private `isOnLastVisualLine()`/`historyIndex`, `ctx.ui.getEditorText()`, ANSI-styled `setStatus()` text with statuses ordered by key (the fallback), `setFooter` with Pi's built-in footer instance found in the TUI tree by its `getSessionStats()`/`setAutoCompactEnabled()` methods and rendering the stats line as its second line with the model name right-aligned after a run of spaces inside one dim span, the `selectedBg` theme token, and `ctx.ui.custom()` with the `tui.select.*` keybindings. Its core modules must stay free of Pi imports so `node --test` can run them.
- `memory` depends on `before_agent_start` `systemPromptOptions.sections` diffing (an unchanged section sends nothing, so the frozen index keeps prompt caches), `session_compact`, Pi's session file naming and `getSessionDir()` for transcripts, `ctx.modelRegistry.find("deepseek", "deepseek-flash")` and `getProviderAuthStatus()` before starting a dream, `SettingsList` submenus with `getSettingsListTheme()`, and `ctx.ui.custom()` with the `tui.select.*` keybindings. Dream agents depend on the Pi SDK inside an extension: `createAgentSession()` with `model`, `thinkingLevel`, a `tools` allowlist, `SessionManager.create(cwd, sessionDir)` writing into `<memory>/dreams/`, `SettingsManager.inMemory()`, and `DefaultResourceLoader` with `noExtensions`/`noSkills`/`noPromptTemplates`/`noThemes`/`noContextFiles`, `systemPrompt`, and named `extensionFactories` that still load under `noExtensions`; on in-place `tool_call` `event.input` mutation (mapping `/memories` paths), the base tool names `read`/`bash`/`grep`/`find`/`ls`, and Pi's session JSONL entry format described in the analyzer prompt; and on `message_end` assistant `usage`, `session.messages` `stopReason`/`errorMessage`, `session.sessionFile`, `abort()`, and `dispose()`. Dreams start only when `ctx.hasUI`. Dreams run in a detached `dream-worker.ts` process that outlives Pi: it depends on Pi running under Node (`process.execPath`) with `module.registerHooks()`, on `getPackageDir()` to resolve Pi's packages outside the extension loader, on `import.meta.url` in extensions, and on `ModelRuntime.create({ authPath, modelsPath })`, `getModel()`, and `getProviderAuthStatus()`. Its core modules must stay free of Pi imports so `node --test` can run them.
- `schedule-task` depends on `agent_settled` `aborted` (a 5 s delivery cooldown after Escape), `ctx.isIdle()`, `ui_prompt_start`/`ui_prompt_end`, `session_compact`/`session_compact_failed`, `session_tree`, `pi.sendMessage()` `followUp` with `triggerTurn` on the last of several due tasks (Pi defers a `triggerTurn` sent from `agent_settled` until every settled handler finishes), `cache_warming_decision` returning `{ action: "stop" }` and Pi's CacheWarmer deciding 4m30s after a request is sent, an observe-only `before_provider_request` (the 4m45s `*/5` cadence counts from the last request of the settled run), `pi.appendEntry()` with `ctx.sessionManager.getBranch()` scoped to `originSessionId`, `setWidget` with `placement: "belowEditor"` and mouse input that Pi delivers only in fullscreen mode, `ctx.ui.custom()` without an overlay (the panel replaces the editor, gets focus and fullscreen mouse events in local coordinates) with injected `KeybindingsManager` (`tui.select.*`, `getKeys()`), pi-tui `isKeyRelease` (the Enter that submits `/cron` sends its release to the panel under the Kitty keyboard protocol), the `border`/`accent`/`muted`/`dim`/`warning`/`success` theme tokens and `customMessageBg`/`customMessageLabel`/`customMessageText` for the firing message, `terminal.rows` for sizing, `pi.setActiveTools()` and `ctx.hasUI` in print and JSON modes, `ctx.mode`, and `PI_SUBAGENT_RUN_DIR` (it stays off inside subagent runs). Cron times use the local time zone with vixie-cron DST rules. Its `cron.ts`, `scheduler.ts` and `hit-test.ts` must stay free of Pi imports so `node --test` can run them.
- `esc-clear` depends on `ctx.ui.onTerminalInput` running before the focused component and its `{ consume: true }` result, a `setWidget` factory receiving the `TUI` whose `getFocusedComponent()` (probed at runtime, as in `background-task`) is the main editor (the only component with `getText()`), the editor's `isShowingAutocomplete()`, `ctx.isIdle()` being false during a run or a compaction, `setEditorText()` pushing an undo snapshot, pi-tui's `isKeyRelease`/`isKeyRepeat`/`matchesKey`, and Pi's Escape doing nothing for a non-blank draft in an idle editor (its own double Escape, `doubleEscapeAction`, applies only to a blank editor with the same 500 ms window). Its core module must stay free of Pi imports so `node --test` can run it.
- `questionnaire` depends on TUI component, key handling, autocomplete, theming, and invalidation contracts.

## Editing Guidelines

- Make the smallest focused change and read the relevant extension and adjacent configuration before editing.
- Preserve TypeScript extension entry points as default exports.
- Keep tool schemas strict and use Pi's documented schema helpers, including `StringEnum` when required for provider compatibility.
- Keep TUI rendering width-safe, request a render after state changes, and invalidate cached themed output correctly.
- Preserve session-state compatibility where practical. If a persisted entry shape changes, either support the previous shape or clearly accept that old sessions will not restore it.
- Keep custom tool output bounded. Follow Pi's current output truncation guidance for potentially large results.
- Do not edit installed copies under `~/.pi/agent` as the primary change. Edit this repository, test it, and then install it.
- Update `README.md` and extension-specific READMEs when commands, installation behavior, user-visible state, or included resources change.

## Installer and State Boundaries

`install.sh` is intentionally state-aware:

- The target directory is `PI_CODING_AGENT_DIR`, then legacy `PI_AGENT_DIR`, then `~/.pi/agent`.
- Existing managed paths are backed up under `backups/my-pi-config-<timestamp>/` before copying.
- The installer merges the repository's `settings.json` over the local one: keys the repository sets take its values (in add/remove modes the local `theme` and `defaultThinkingLevel` win), `packages` follows the plan, keys of retired components (`RETIRED_SETTINGS_KEYS`) are dropped, and every other local key survives, including Pi-managed `lastChangelogVersion`, the ChatGPT OAuth installation `deviceId`, the user's local `defaultProvider`/`defaultModel`, and local choices such as `defaultTools` and `codemode`. `settings.json` must not set a default model.
- It does not set a default model or model overrides and never modifies the target `models.json`.
- In every mode (sync, add, remove) it removes obsolete extension paths and state, including the former standalone Preset extension and skill, the retired `extensions/tools.ts` `/tools` example, `extensions/plan-mode/`, `extensions/code-mode/`, `extensions/hairline/`, `extensions/codex-fast-toggle/`, `extensions/codex-server-compaction/`, and `extensions/codex-accounts/`, the former local `extensions/subagent/` with its installed `planner`/`reviewer`/`scout`/`worker` agents and `implement`/`implement-and-review`/`scout`/`scout-and-plan` prompts, `subagent-settings.json`, the retired `explore-and-gather` prompt, the former global `codex-fast.json` state, and the retired `git/github.com/algal/pi-openai-server-compaction` package checkout before copying the current settings, local extensions, local general-purpose prompts, and refreshed Herdr-owned skills.
- It links `<agent-dir>/bin/subagent` to `../git/github.com/badlogic/pi-subagent/subagent.ts` when `subagents` is selected; the link dangles until Pi installs the package.
- It then runs `pi update --extension <source> --no-approve` with the target `PI_CODING_AGENT_DIR` for each `LATEST_PACKAGES` entry, installing missing packages and moving unpinned ones to their newest release. A missing `pi` or a failed update prints a warning and does not fail the install.
- `install.sh` removes the retired `extensions/mpl/` and installs `extensions/inline-chart/` together with its Rust `inline-chart-engine` binary (building it with `cargo build --release` when no prebuilt binary exists).
- It merges copied directory contents into the target; unrelated target files are not a reliable part of this repository's desired state.

The installer backs up and removes the former global `codex-fast.json` left by the retired Fast extension.

`codex-accounts.json` and `openai-accounts.json` are sensitive credential vaults left by the retired `/codex-accounts` extension. The installer must leave them untouched; never copy them into the repository or session history. `auth.json` is the only authority for each provider's globally active login.

`background-task` keeps per-session scratchpads (including background task and monitor logs and metadata) under `<agent-dir>/scratchpad/`. They are runtime-only, pruned after 14 days without use, and must not be installed from or committed to this repository.

`memory` keeps per-project notes, `config.json`, `calls.jsonl` (full model inputs and outputs), `log.md`, dream agent sessions (`dreams/`, pruned after 30 days), the dream worker's `dream-status.json` and `dream-worker.log`, and snapshots under `<agent-dir>/memory/`. They are runtime-only and must not be installed from or committed to this repository.

`subagents` runs write live board records and `ended-<owner>` markers under `<agent-dir>/board/`. They are runtime-only (the board prunes records of dead processes after 7 days) and must not be installed from or committed to this repository. pi-subagent keeps each live run under `<agent-dir>/subagents/<handle>/` until the wrapper stops it; finished transcripts are copied into `<agent-dir>/sessions/`. `<agent-dir>/subagents.json` holds the user's `/subagents` choices; it is user state the installer never writes, and must not be committed.

`codex-statusline` intentionally shares quota snapshots and query coordination under `<agent-dir>/cache/codex-statusline/`. This cache is runtime-only, contains no credentials or email labels, and must not be installed from or committed to this repository.

Never commit credentials or machine-local Pi state. In particular, keep `auth.json`, `models.json`, `mcp.json`, `trust.json`, sessions, caches, logs, backups, package installation directories, and environment files out of version control. Check `.gitignore` before adding any file copied from `~/.pi/agent`.

## Validation

There is no single test command. Run the checks relevant to the files changed.

Basic repository checks:

```bash
bash -n install.sh
node -e 'JSON.parse(require("node:fs").readFileSync("settings.json", "utf8"))'
git diff --check
```

For installer changes, `node --test install.test.ts` checks stable ChatGPT device
identity, runtime settings, and the retired credential vaults using a disposable install.

For upstream-derived extension changes, diff against the same installed Pi version's example before and after editing. Distinguish upstream changes from intentional local changes instead of replacing an entire file.

Smoke-test extensions through Pi's extension loader. For an individual extension, prefer an isolated invocation such as:

```bash
pi --no-extensions -e ./extensions/<extension-file-or-directory>
```

For installer or cross-extension changes, use a disposable agent directory rather than overwriting the live configuration immediately:

```bash
TEST_AGENT_DIR="$(mktemp -d)/agent"
PI_CODING_AGENT_DIR="$TEST_AGENT_DIR" ./install.sh
PI_CODING_AGENT_DIR="$TEST_AGENT_DIR" pi
```

Perform applicable interactive checks:

- Pi starts without extension load errors and `/reload` succeeds.
- `background-task` returns immediately, steers a normal exit into a busy or idle session, reports deliberate `SIGTERM`/`/bg stop` exits without waking the model, keeps tasks alive across Esc, and kills them silently on reload, session replacement, and quit. `bash` returns normally for commands under the threshold, Esc aborts it before the threshold, a slower command returns its output so far and a `bg-N` task whose exit wakes the model, Esc no longer stops it afterwards, its `timeout` still kills it, a `grep` search still running after 3 s or a steer becomes a `bg-N` task whose result is reported (or returned by `wait`), and `pi -p` runs it synchronously without `background_task` or `monitor`. `monitor` delivers batched stdout events while running, keeps stderr out of events, reports exit, expiry, and flood stops, reports a monitor without stdout after 5 minutes once, and reports `kill`/`/bg stop` quietly. A task still running is reported for a check every 10 minutes until it ends. The `bg`/`mon` footer entries take focus with `↓` only with the cursor on the editor's last line (not in autocomplete or history browsing) and never while a selector such as `/login` is open, highlight, switch with `←`/`→`, open their list with Enter, open the selected item's output with Enter (it follows the log, scrolls back with ↑/↓, and returns with Esc), stop the selected item with `x`, return to the editor on `↑`/`Esc`/typing, and stay width-safe in narrow terminals.
- `memory` loads with `mem N` in the footer, `/memory` opens the panel (switches apply on the next turn, notes view and `d`-twice delete, Dream submenu, call history), the injected section stays byte-identical across turns, the `memory` tool rejects paths outside `/memories` and edits of `MEMORY.md`, a dream keeps running in its worker after every Pi session of the project closes (footer ` · dreaming` in each open session, 停止运行 stops it), and the next session start reports its unreported result once. `node --test extensions/memory/*.test.ts` covers the core modules with a fake dream agent runner.
- `subagents` runs each agent on its own model through pi-subagent (a `pi-subagent-<handle>` tmux session appears while it works; check the kept transcript's `provider`/`model`), waits in the foreground with live progress on the tool row, moves a waiting call to the background (returning `sa-N` at once) when the user sends a message or presses Esc so the model answers the user first and the run's answer arrives later, ends a `subagent_job wait` on a user message, delivers an answer exactly once when Esc or the dequeue key (Alt+↑) empties Pi's queue around it, returns a background job at once and wakes a busy or idle session with its answer, delivers a `subagent_job steer` message to a working run (it appears as a second user message in the kept transcript) and refuses one for a finished run, does not deliver a job already returned by `subagent_job wait`, keeps every finished run's transcript under `<agent-dir>/sessions/` and leaves no run directory or tmux session behind, stops runs on `subagent_job cancel`, reload and quit (and on an abort under `pi -p`), hides pi-subagent's `subagent` skill from the main Pi, runs `background: true` in the foreground under `pi -p`, applies a `/subagents` model or thinking change to the next dispatch, and inside Rex opens one `pi-board` pane that exits when Pi quits. `node --test extensions/subagents/*.test.ts` covers the agent files, overrides, the job table, answer delivery, and the wrapper against a stand-in CLI.
- `esc-clear` clears a draft on two Escape presses within 500 ms and `ctrl+-` restores it; a slow second press, an edit between the presses, an open autocomplete menu or selector, and a running agent leave the draft alone; double Escape on an empty editor still opens `/tree`.
- `questionnaire` handles single, multiple, custom-text, cancellation, narrow-terminal, and non-TUI cases.
- `extensions/herdr/` background monitoring is a no-op outside Herdr; tracks only successful explicit `herdr_agent prompt` calls with `wait: false`; delivers grouped, bounded follow-ups to the owning session after `done`, post-working `idle`, or `blocked`; and cancels cleanly on session replacement, reload, and shutdown.
- `schedule-task` creates recurring 5-field cron and relative `delay` one-shot tasks via `cron_create` / `/loop`, lists and cancels via `cron_list` / `cron_delete` / `/cron`, shows the 1-line clickable `setWidget` bar below the editor (without touching `background-task`'s `setFooter`), opens `/cron` in the editor's place in Pi's selector style without running a task on the Enter that opened it, handles clicks (double-click runs), wheel and keys (Enter runs, X twice deletes, letters never run) acting on the task the user selected even after the list re-sorts or a one-shot fires, and fits short and narrow terminals, coalesces missed fires while busy, suppresses `CacheWarmer` near a due task, restores non-expired tasks from `getBranch()` scoped to `originSessionId`, and deactivates in print/JSON/subagent modes. `node --test extensions/schedule-task/*.test.ts` covers cron parsing (including DST transitions under `TZ=America/New_York`), scheduling, persistence reconstruction, panel sizing, and mouse hit-testing.
- `codex-statusline` displays full email (or a short account ID) and ordinary weekly remaining percentage only in Codex TUI sessions, and for the `openai` ChatGPT login the `/v1/me` email, `plan weekly … (via Codex)` only when the legacy Codex login has the same email, and `limit reached` only after the usage-limit error until a successful response; multiple processes sharing an agent directory issue one quota attempt per identity per five minutes, including failures; dead query owners are recoverable; stale/absent data is not shown as fresh or fabricated; account changes and lifecycle cleanup reject late results; other footer statuses remain intact.
- terminal notifications do not corrupt terminal output on supported terminals.

After testing in isolation, install into the live agent directory only when the diff and generated backup location have been reviewed.

## Completion Checklist

Before finishing a maintenance change:

1. Confirm that no secret or runtime-only file was added.
2. Recheck coupled files and user-facing documentation.
3. Run syntax/JSON checks and `git diff --check`.
4. Run the smallest relevant Pi smoke test.
5. Review the final diff for lost local changes from upstream-derived files.
6. Report the Pi version used for compatibility testing and any untested interactive behavior.
