# subagents

Lets Pi, and Claude Code through its `pi-explore` mod, delegate work to three subagents. Every run goes through [`pi-subagent`](https://github.com/badlogic/pi-subagent) by badlogic: it is a separate Pi in its own tmux session (`tmux attach -t pi-subagent-<handle>` shows it live). This extension wraps that CLI with fixed roles, steering, wake-up messages, usage accounting and pi-board.

| Agent | Model | Thinking | Tools | Use it for |
|---|---|---|---|---|
| `explore` | `deepseek/deepseek-flash` | high | every tool your Pi has | Investigation; answers carry `path:line` evidence |
| `worker` | `openai/gpt-6.3-astra` | medium | every tool your Pi has | One well-scoped change, tested |
| `reviewer` | `google-ai-ultra/gemini-4-carbon` | high | every tool your Pi has | Reviewing a diff, commit or files; reports real defects |

The definitions live in `agents/*.md` as `key: value` frontmatter: `name`, `description`, `model`, `thinking` and `tools`. `inherit`, or leaving a key out, takes the dispatching session's value. A child gets Pi's own system prompt and the task, nothing more. Edit the files here and reinstall; every `.md` file in that directory becomes an agent.

## Changing models and thinking levels

`/subagents` opens a menu: pick an agent, then change its model (Pi's own `/model` search box; Ctrl+R there resets just the model) or its thinking level, or reset it to the agent file's values. Rows marked 已改 differ from the file. The choice is saved in `<agent-dir>/subagents.json` (`{ "agents": { "worker": { "thinking": "high" } } }`, only changed fields), applies to every session and project from the next dispatch on, and survives reinstalling. Runs already going keep the settings they started with. The model that dispatches cannot pick a model or thinking level itself, and Claude Code's `pi-explore` always uses DeepSeek Flash, high.

## Tools

- `subagent { agent, task, background?, cwd? }`
  - By default it waits and returns the answer. While the run works, the tool row shows its current tool and its token use.
  - A waiting call never holds up the user. Pi delivers a message typed during a run only after the running tool calls return, so when the user sends one (or one is already queued when the call starts), the call returns at once and the run continues as background job `sa-N`; the model answers the user first and the run's answer arrives later as a message. Esc does the same: it stops waiting, not the run (cancel it with `subagent_job cancel`). There is no time limit that moves a call to the background.
  - `background: true` returns a job id (`sa-N`) at once. When the run finishes, its answer arrives as a message that wakes the session. Print and JSON modes always run in the foreground, because they exit once the agent settles; there an abort stops the run.
- `subagent_job { id?, action?, message? }` lists jobs and shows one (`status`), waits for it (`wait`), stops it (`cancel`) or steers it (`steer` with `message`). A `wait` also ends when the user sends a message, leaving the job running and its answer still to be delivered.

Each answer reaches the session exactly once. Pi's TUI empties its message queue on Esc and on the dequeue key (Alt+↑ by default, restoring queued messages to the editor), which also drops an answer queued there; such an answer is sent again when the run settles. An answer that finishes while Esc is aborting a run waits until the run has settled. When Esc moved a call to the background inside a tool host such as codemode, which may report the call as cancelled, the answer says the run kept working. The dequeue key also clears the "user message waiting" mark, so a later follow-up alone does not move a call to the background.

Messages to a subagent are steering only: `steer` reaches a run that is still working (pi-subagent delivers it after the run's current step), and a finished run is refused. There is no follow-up after a run ends. When a run finishes, its transcript is copied into Pi's sessions (`<agent-dir>/sessions/--<cwd>--/<time>_<id>.jsonl`, also shown in `/resume`), then the run is stopped, which deletes pi-subagent's run directory. Its usage is added to the dispatching session with `pi.appendUsage`. Running jobs are stopped the same way on reload, session replacement and quit.

Workers may run concurrently in the same directory, so give parallel workers disjoint files. No agent is limited to reading: every one can change files, so ask explore and reviewer only to look. pi-subagent refuses to start a run from inside another, and this extension registers no tool in a run.

pi-subagent's own `subagent` skill, which teaches the raw CLI, is removed from the main Pi's system prompt so the model uses the `subagent` tool. Its `/subagent` command and footer widget stay available.

## Claude Code

`cli.ts` is the same layer as a command line for callers outside Pi; Claude Code's `pi-explore` mod runs `node ~/.pi/agent/extensions/subagents/cli.ts start|wait|steer|stop`, each printing one JSON object.

## pi-board

Right after spawning, the wrapper writes `board.json` (owner, parent, name, task) into the run directory. A run reads it and writes its live state to `<agent-dir>/board/<session-id>.json`: status, current tool, tokens and cost. The owner is the dispatching Pi session, or the Claude Code session for `pi-explore`. When Pi runs interactively inside Rex and `~/.local/bin/pi-board` exists, the first dispatch opens the board in a pane on the right. Quitting Pi writes `<agent-dir>/board/ended-<session-id>`, and the board exits when it sees that file. The record files are runtime-only state.

## Tests

```bash
node --test extensions/subagents/*.test.ts
```

They cover the agent file format and the shipped agent choices, `/subagents` overrides, the job table (`jobs.ts`: moving a waiting call to the background on a user message or Esc, interrupted waits, delivering each answer once), answer delivery around Esc and the dequeue key (`delivery.ts`), and the wrapper against a stand-in pi-subagent CLI: spawn arguments, the board tag, wait results, steering only a working run, and keeping the transcript before stopping.
