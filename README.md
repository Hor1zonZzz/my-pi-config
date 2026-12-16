# my-pi-config

My public, reproducible configuration for [Pi Coding Agent](https://github.com/earendil-works/pi).

English | [中文文档](README.zh-CN.md)

## Included

- `settings.json` — the default thinking level, theme, and installable Pi packages (no default model: the installer keeps the one already chosen locally), including the Herdr tool integration, Pi Voice (local speech-to-text with a recording shortcut and the `transcribe_file` tool), [`pi-cliproxyapi-provider`](https://www.npmjs.com/package/@router-for-me/pi-cliproxyapi-provider) (registers CLIProxyAPI models; configure it with `/login cliproxyapi`). MCP support is built into Pi 0.99.0 and later; the separate MCP adapter is no longer included.
- `extensions/` — local extensions
- `prompts/` — local general-purpose prompt templates, including `/understand` and `/explore-understand` for manually controlled requirement alignment
- `skills/` — remote-managed skill caches; Herdr is refreshed from its upstream
  Git repository during installation
- `install.sh` + `install-cli.mjs` — interactive multi-select and CLI-driven backup/installer into `~/.pi/agent`

## Reply styling

[`pi-emphasis`](https://github.com/johnlindquist/pi-emphasis) is installed as an external package and requires Pi 1.5 or newer. It adds colored status pills, icons, and bold-text emphasis to terminal replies. Defaults are unchanged, including reply-style guidance (about 1,500 prompt tokens); set `PI_EMPHASIS_GUIDANCE=0` before starting Pi to disable that guidance while keeping rendering. Nerd Font symbols are needed for icons and rounded caps; set `PI_EMPHASIS_PILL_ICONS=0` and `PI_EMPHASIS_ROUND_CAPS=0` for plain chips.

## Local extensions

- `questionnaire.ts` — Pi's official interactive multi-question tool example
- `notify.ts` — terminal notification after the full run settles (`agent_settled`)
- `esc-clear/` — pressing Escape twice within 500 ms clears a draft in the idle input editor; the editor's undo (`ctrl+-`) restores it. Escape keeps its other jobs: aborting a run, closing autocomplete and selectors, and Pi's own double Escape on an empty editor
- `herdr/` — owns the local Herdr integration checker, asynchronous `herdr_agent prompt` monitor, and `herdr-pi-reference` skill source; it keeps explicit `wait: false` calls non-blocking and injects session-scoped completion follow-ups
- `background-task/` — gives each session a scratchpad under `~/.pi/agent/scratchpad/<session-id>/` and adds the `background_task` tool, which runs long shell commands without blocking the agent and steers their exit code and log tail back into the session (and asks the model to check a task every 10 minutes while it runs), the `wait` tool, which parks waiting for a specific or any running background task (including `bash` commands and `grep` searches that moved to the background) and wakes immediately on completion, a new user steering message (leaving tasks running), or a 4m30s cache-friendly progress window, plus the `monitor` tool, which delivers each stdout line of a watch script as an event (and reports a monitor still silent after 5 minutes once); in TUI and RPC sessions it also takes over `bash` and `grep` so a call still running after 3 seconds (`PI_BASH_BACKGROUND_AFTER_MS`, `0` disables) or when a new user steering message arrives moves to the background without being stopped and its result is reported later; `/bg` and the focusable `bg`/`mon` footer entries list, stop, or show the output of tasks and monitors ([details](extensions/background-task/README.md))
- `memory/` — per-project memory with a compact index frozen at session start. The `memory` tool reads and edits notes under `/memories` and searches past project sessions. A detached Dream worker reviews recent sessions, saves preferences, corrections, decisions and safety constraints immediately, and waits for a second session before adding ordinary experience. `/memory` manages notes, switches, dreams and call history ([details](extensions/memory/README.md)).
- `schedule-task/` — session-scoped scheduled inspections and one-shot reminders aligned with Claude Code's `/loop` and `CronCreate`/`CronList`/`CronDelete`: `cron_create`, `cron_list`, `cron_delete`, `/loop <when> <prompt>` (`5m …`, `every weekday at 9 …`, `每天 9 点 …`), and `/cron`, a task manager in Pi's own selector style (keyboard and mouse) that shows each task's latest results (✓ ✗) and adds a task from one sentence, with a quiet clickable line below the editor ([details](extensions/schedule-task/README.md))
- `codex-statusline/` — automatically shows the current Codex account and weekly quota remaining in the TUI, and for the `openai` ChatGPT login its account, the matching Codex login's weekly quota, and a reached usage limit; sessions sharing an agent directory reuse a five-minute per-account/user quota cache ([details](extensions/codex-statusline/README.md))
- `subagents/` — the `subagent` tool over [`pi-subagent`](https://github.com/badlogic/pi-subagent) (each run is a Pi in its own tmux session): `explore` (DeepSeek Flash), `worker` (GPT-6.3 Astra) and `reviewer` (Gemini 4 Carbon), in the foreground (a user message or Esc moves a waiting call to the background, so it never holds up the conversation) or in the background with a wake-up message on completion; a working run can be steered, finished transcripts are kept as Pi sessions, live state goes to pi-board, and `/subagents` changes each agent's model or thinking level for every session. Claude Code's `pi-explore` uses the same layer ([details](extensions/subagents/README.md))

## Pi compatibility

The local extensions target Pi 0.87.0. Every provider, including `openai-codex`, uses Pi's built-in compaction.

## Install

Review the repository before running the installer. Extensions execute with the same permissions as Pi.

```bash
git clone https://github.com/Hor1zonZzz/my-pi-config.git
cd my-pi-config
./install.sh
```

Running `./install.sh` in an interactive terminal opens a space-to-toggle multi-select menu (starting with nothing checked, marking already-installed items, and bundling tightly coupled components together):

- **Bundled components**:
  - `herdr` — `extensions/herdr/`, `npm:@ogulcancelik/pi-herdr`, and the `herdr` + `herdr-pi-reference` skills
  - `inline-chart` — `extensions/inline-chart/` and the Rust `inline-chart-engine` binary
- **Standalone components**: each remaining local extension (`background-task`, `btw`, `codex-statusline`, `esc-clear`, `memory`, `notify`, `questionnaire`, `schedule-task`, `tps`), external package (`pi-annotate`, `pi-voice`, `pi-cliproxyapi-provider`, `pi-emphasis`), and prompt (`understand`, `explore-understand`) can be selected individually.
- **TUI shortcuts**: `↑`/`↓` or `j`/`k` to move, `Space` to toggle, `a` to select/clear all, `i` to load currently installed items, `Enter` to confirm (asks before removing any currently installed item), `q`/`Esc` to cancel.

CLI flags are supported for non-interactive or scripted installs (running `./install.sh` without a TTY defaults to `--all`):

```bash
./install.sh --list                               # List components, bundles, and installed status
./install.sh --all                                # Install everything (sync mode)
./install.sh --only memory,btw,esc-clear          # Sync to only these items (unselected repo items are backed up and removed)
./install.sh --add inline-chart,subagents        # Incrementally install/update without touching other installed items
./install.sh --all --exclude herdr,pi-voice       # Install all except excluded items
./install.sh --remove pi-emphasis                 # Remove only the specified repo-managed items (after backup)
```

Comma-separated lists also accept group aliases: `all`, `extensions`, `packages`, and `prompts`.

The installer creates a timestamped backup under `~/.pi/agent/backups/` before
replacing or removing managed files. It keeps every local `settings.json` key this repository does not set (such as `defaultTools` or `codemode`), including Pi's runtime `deviceId` for ChatGPT login, the locally chosen
default provider and model (which this repository does not set), any user-added third-party entries in `settings.json.packages`,
and leaves the credential vaults of the retired `/codex-accounts` extension untouched. It sets no model overrides and
never modifies the local `models.json`. When `herdr` is selected, it refreshes the Herdr skill from upstream `master`, installs it
to `~/.pi/agent/skills/herdr/`, and installs the Herdr-owned `herdr-pi-reference`
skill to `~/.pi/agent/skills/herdr-pi-reference/`; an existing Herdr cache is
used when the remote is temporarily unavailable. When Pi starts inside Herdr,
the local integration checker warns if Herdr's Pi integration is missing or
outdated; it never installs or updates the Herdr-managed integration
automatically. In every mode (sync, add, and remove), the installer also backs up and removes the
retired `extensions/plan-mode/`, `extensions/code-mode/`, `extensions/hairline/`,
`extensions/codex-fast-toggle/`, `extensions/codex-server-compaction/`, and
`extensions/codex-accounts/`, the former global `codex-fast.json` state file, and the retired external
`pi-openai-server-compaction` Git package checkout, as well as the former local
subagent extension with its installed agents (`planner`, `reviewer`, `scout`,
`worker`) and workflow prompts. When `subagents` is selected, it also installs the `pi-subagent` package and links
`~/.pi/agent/bin/subagent` to its CLI; `pi-subagent` needs tmux and Node.js 22.19 or newer. For each selected latest-tracking package (`pi-subagent` with `subagents`, Pi Voice, `pi-cliproxyapi-provider`, and `pi-emphasis`), the installer runs
`pi update --extension`, which installs it if missing and otherwise moves it to its newest
release; a failed update only prints a warning. Restart Pi or run:

```text
/reload
```

When `inline-chart` is selected, the installer also copies (or builds via `cargo` when needed) the local `inline-chart` Rust rendering binary into `~/.pi/agent/extensions/inline-chart/bin/inline-chart-engine`, and removes the retired `mpl` extension if present.

Package dependencies declared in `settings.json` are installed by Pi on startup. Authenticate separately; credentials are intentionally not included.

## Useful commands

```text
/understand [requirement]
/explore-understand [requirement]
```

`/understand` clarifies the requirement directly. `/explore-understand` explicitly begins with focused, read-only repository exploration. Both wait for confirmation before implementation.

## Security

This repository intentionally excludes credentials, sessions, MCP configuration,
trust decisions, caches, history, `node_modules`, and Herdr-managed integration
files. Never commit `~/.pi/agent/auth.json` or the raw local `models.json`.

## Attribution and licenses

Several extensions are adapted from Pi's official examples. Pi's license is included at `licenses/pi-LICENSE`.
