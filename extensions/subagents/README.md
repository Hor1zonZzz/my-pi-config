# subagents

Lets Pi delegate work to three subagents through one `subagent` tool. Each subagent is a separate `pi --mode json` process with its own context, model and tools. It replaces the external [`pi-subagent`](https://github.com/badlogic/pi-subagent) package.

| Agent | Model | Thinking | Tools | Use it for |
|---|---|---|---|---|
| `explore` | `deepseek/deepseek-flash` | high | `read`, `grep`, `find`, `ls` | Read-only investigation; answers carry `path:line` evidence |
| `worker` | `openai/gpt-6.3-astra` | medium | every tool your Pi has | One well-scoped change, tested |
| `reviewer` | `google-ai-ultra/gemini-4-carbon` | high | `read`, `grep`, `find`, `ls`, `bash` | Reviewing a diff, commit or files; reports real defects only |

The definitions live in `agents/*.md` as `key: value` frontmatter: `name`, `description`, `model`, `thinking` and `tools`. `inherit`, or leaving a key out, takes the dispatching session's value. The shipped agents add nothing to the child's system prompt: a child gets Pi's own prompt and the task. Text after the frontmatter, if you add any, is appended with `--append-system-prompt`. Edit the files here and reinstall; every `.md` file in that directory becomes an agent.

## Changing models and thinking levels

`/subagents` opens a menu: pick an agent, then change its model (Pi's own `/model` search box; Ctrl+R there resets just the model) or its thinking level, or reset it to the agent file's values. Rows marked 已改 differ from the file. The choice is saved in `<agent-dir>/subagents.json` (`{ "agents": { "worker": { "thinking": "high" } } }`, only changed fields), applies to every session and project from the next dispatch on, and survives reinstalling. Runs already going keep the settings they started with. The model that dispatches cannot pick a model or thinking level itself, and Claude Code's `pi-explore` is unaffected.

## Tools

- `subagent { agent, task, background?, cwd?, sessionId? }`
  - By default it waits and returns the answer. While the child runs, the tool row shows its current tool and its token use.
  - `background: true` returns a job id (`sa-N`) at once. When the child finishes, its answer arrives as a message that wakes the session. Print and JSON modes always run in the foreground, because they exit once the agent settles.
  - Every run is saved as a normal Pi session. The answer ends with its session id; passing that id back as `sessionId` sends a follow-up that keeps the child's context. Use the same agent and cwd.
- `subagent_job { id?, action? }` lists background jobs and shows one (`status`), waits for it (`wait`) or stops it (`cancel`).

Workers may run concurrently in the same directory, so give parallel workers disjoint files. Nothing stops the reviewer from changing files through `bash`; ask it only to review. Children cannot dispatch further subagents: `PI_SUBAGENT_CHILD=1` keeps the tool out of them. Each child's usage is added to the parent session's totals with `pi.appendUsage`. Running children are stopped on reload, session replacement and quit.

## pi-board

A Pi process started with `PI_BOARD_OWNER` in its environment writes its live state to `<agent-dir>/board/<session-id>.json`: status, current tool, tokens and cost. Every child this extension starts gets that variable, and so does every Pi that Claude Code's `pi-explore` mod starts. When Pi runs interactively inside Rex and `~/.local/bin/pi-board` exists, the first dispatch opens the board in a pane on the right. Quitting Pi writes `<agent-dir>/board/ended-<session-id>`, and the board exits when it sees that file. Without Rex or `pi-board`, nothing opens. The record files are runtime-only state.

## Tests

```bash
node --test extensions/subagents/*.test.ts
```

They cover the agent file format and the shipped agent choices, and the JSON event stream runner against a stand-in `pi` process: usage totals, split records, failures, model errors and abort.
