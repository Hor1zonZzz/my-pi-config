# Third-party notices

## Pi Coding Agent examples

Files adapted or copied from Pi's official extension examples include:

- `extensions/notify.ts`
- `extensions/questionnaire.ts`

Upstream project: <https://github.com/earendil-works/pi>

License: see `licenses/pi-LICENSE`.

## pi-subagent

`settings.json` installs [`pi-subagent`](https://github.com/badlogic/pi-subagent)
as a Pi git package; `install.sh` links its `subagent.ts` CLI into
`<agent-dir>/bin/`, and `extensions/subagents/` calls that CLI. This repository
does not vendor its source.
