# Schedule Task

Session-scoped scheduled tasks for Pi Coding Agent, aligned with Claude Code's `/loop` and `CronCreate` / `CronList` / `CronDelete` semantics, with a TUI drawn in Pi's own selector style for keyboard and mouse.

## Tools

- `cron_create({ cron?, delay?, prompt, recurring? })` — schedule a recurring 5-field local-timezone vixie-cron task (default `recurring: true`, auto-expires after 30 days) or a one-shot delayed reminder (`delay`, e.g. `"3m"`, `"45m"`, `"2h"`, auto-deletes after firing). Up to 50 active tasks per session.
- `cron_list()` — list active scheduled tasks in the current session along with the current local wall-clock time.
- `cron_delete({ id })` — cancel an active task by its 8-character ID.

All three tools declare `outputSchema` and `structuredContent` so they work cleanly under `codemode: { mode: "only" }`.

## Commands & Mouse / Keyboard UI

- `/loop <interval> <prompt>` — quickly schedule a recurring task (e.g. `/loop 5m check CI status`). Supports `s`, `m`, `h`, `d` units (seconds round up to whole minutes; non-clean steps round to the nearest clean cron step). Day-or-longer intervals (`Nd`, `24h`+, `1440m`+) round to the nearest exact cadence cron can express: daily (`1d`, `M H * * *`) or weekly (`7d`, `M H * * <today>`) at the current time; `4d` and shorter become daily, `5d` and longer weekly. Bare `/loop` or `/loop list` opens `/cron`.
- `/cron` — opens the task manager in the editor's place, like Pi's `/model` selector: border rules above and below, one row per task (its prompt, a cadence such as `every 30m` or `daily 17:49`, and when it runs next, aligned after the longest prompt), the selected task's ID, cron expression, run count and expiry under the list, and a dim key-hint line. Narrow terminals drop the cadence column, and terminals under 16 rows drop the blank rows.
  - **Keyboard (fullscreen & regular modes)**: `↑`/`↓` (`j`/`k`) to move, `Enter` to run now, `X` (or `d`/`Delete`) twice to delete (the first press asks for the second), `Esc` or `q` to close. Letters never run a task, so typing into the panel by mistake is harmless, and the key release of the Enter that submitted `/cron` is ignored.
  - **Mouse (Pi fullscreen mode)**: click the line below the editor to open `/cron`; inside it, click a row to select it, double-click to run it, scroll with the wheel, or click `Enter to run now`, `X to delete` or `Esc to close` in the hint line.
  - The selection follows its task while the list re-sorts by next run time; when the selected task fires or is deleted, the task now in its row is selected. The list shows as many tasks as fit in 75% of the terminal height.
- **Below the editor**, while any task exists, one quiet line shows the next task's prompt and when it runs, and how many are scheduled. A firing appears as Pi's custom-message box: `◷ Scheduled task · every 30m · run 3` and the prompt.

## Delivery, Prompt Cache, and Lifecycle Rules

- **Between-turn delivery only**: the scheduler ticks every second; due tasks are queued in memory while Pi is busy, compacting, showing a modal UI prompt, or within 5 seconds after an Escape abort, and coalesce (no catch-up storm for missed intervals). Multiple due tasks are delivered together in one turn.
- **5-minute prompt cache alignment**: `*/5 * * * *` runs 4m45s after the start of the settled run's last provider request (observed with `before_provider_request`; settlement time when no request was seen), which is where Pi's `CacheWarmer` starts the 5-minute cache clock, so it fires 15s before that cache expires. When that request started more than 4m45s before settlement, the task runs on the next tick. It suppresses Pi's built-in 4m30s `CacheWarmer` refresh via `cache_warming_decision` when a scheduled task is due within 35s.
- **DST (vixie-cron rules)**: jobs whose minute or hour field starts with `*` follow real elapsed time (they run in both passes of a repeated hour and resume after a skipped hour); jobs with a fixed minute and hour run once in a repeated hour and, when their time falls in a spring-forward gap, once at the first minute after it. A day-of-month or day-of-week field starting with `*` (e.g. `*/2`) counts as unrestricted for the DOM/DOW OR rule.
- **Session persistence**: task create/delete events are stored with `pi.appendEntry()` and reconstructed from `ctx.sessionManager.getBranch()` scoped to `originSessionId`, so `/reload` and `pi --resume` restore non-expired tasks (without catching up missed runs), `/tree` respects branches, and `/fork` does not clone live loops.
- **Mode & safety boundaries**: disabled automatically in print/JSON modes (`!ctx.hasUI`), inside `pi-subagent` child sessions (`PI_SUBAGENT_RUN_DIR`), or when `PI_DISABLE_CRON=1` is set. Uses `ctx.ui.setWidget(..., { placement: "belowEditor" })` instead of `setFooter()` so it coexists cleanly with `background-task`.

## Tests

```bash
node --test extensions/schedule-task/*.test.ts
```
