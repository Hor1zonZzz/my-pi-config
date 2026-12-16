# Schedule Task

Session-scoped scheduled tasks for Pi Coding Agent, aligned with Claude Code's `/loop` and `CronCreate` / `CronList` / `CronDelete` semantics, with native Pi 1.10.0 mouse + keyboard TUI interaction.

## Tools

- `cron_create({ cron?, delay?, prompt, recurring? })` — schedule a recurring 5-field local-timezone vixie-cron task (default `recurring: true`, auto-expires after 30 days) or a one-shot delayed reminder (`delay`, e.g. `"3m"`, `"45m"`, `"2h"`, auto-deletes after firing). Up to 50 active tasks per session.
- `cron_list()` — list active scheduled tasks in the current session along with the current local wall-clock time.
- `cron_delete({ id })` — cancel an active task by its 8-character ID.

All three tools declare `outputSchema` and `structuredContent` so they work cleanly under `codemode: { mode: "only" }`.

## Commands & Mouse / Keyboard UI

- `/loop <interval> <prompt>` — quickly schedule a recurring task (e.g. `/loop 5m check CI status`). Supports `s`, `m`, `h`, `d` units (seconds round up to whole minutes; non-clean steps round to the nearest clean cron step). Bare `/loop` or `/loop list` opens `/cron`.
- `/cron` — opens the floating interactive manager overlay:
  - **Mouse (Pi fullscreen mode)**: click the 1-line `cron N` widget below the editor to open `/cron`; inside the overlay, click any task row to select, scroll with the mouse wheel, or click `[Run]`, `[Del]`, `[r Run]`, `[x Delete]`, `[Esc Close]`, or `[×]`.
  - **Keyboard (fullscreen & regular modes)**: `↑`/`↓` (`j`/`k`) to move, `r` or `Enter` to run now, `x` / `d` / `Delete` to cancel, `Esc` or `q` to close.

## Delivery, Prompt Cache, and Lifecycle Rules

- **Between-turn delivery only**: the scheduler ticks every second; due tasks are queued in memory while Pi is busy, compacting, showing a modal UI prompt, or within 5 seconds after an Escape abort, and coalesce (no catch-up storm for missed intervals). Multiple due tasks are delivered together in one turn.
- **5-minute prompt cache alignment**: `*/5 * * * *` runs 4m45s after turn settlement (15s before a 5-minute cache expires) and suppresses Pi's built-in 4m30s `CacheWarmer` via `cache_warming_decision` when a scheduled task is due within 35s.
- **Session persistence**: task create/delete events are stored with `pi.appendEntry()` and reconstructed from `ctx.sessionManager.getBranch()` scoped to `originSessionId`, so `/reload` and `pi --resume` restore non-expired tasks (without catching up missed runs), `/tree` respects branches, and `/fork` does not clone live loops.
- **Mode & safety boundaries**: disabled automatically in print/JSON modes (`!ctx.hasUI`), inside `pi-subagent` child sessions (`PI_SUBAGENT_RUN_DIR`), or when `PI_DISABLE_CRON=1` is set. Uses `ctx.ui.setWidget(..., { placement: "belowEditor" })` instead of `setFooter()` so it coexists cleanly with `background-task`.

## Tests

```bash
node --test extensions/schedule-task/*.test.ts
```
