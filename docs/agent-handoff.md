# Agent context handoff (Claude Code ↔ Codex CLI)

A tab's agent runs out of usage and the work stops until the reset. The other
provider could take over in the same directory, but its context lives in the
first provider's own transcript format, which the second cannot read. The
handoff closes that gap: the daemon writes the tab's working context as ONE
provider-neutral markdown document, and can hand the SAME tab to the other
agent with that document as its first prompt.

## What is saved

`~/.soa-web-local/handoff/<tabId>.md` (plus `<tabId>.json` with `savedAt`,
`cwd`, `fromAgent`, `sessionId`, `reason`), and a copy under
`handoff/history/<tabId>-<timestamp>.md` — the last 10 per tab are kept.

The document is assembled from what both agents already keep on disk, read-only:

| Section | Source |
| --- | --- |
| Workspace | tab cwd, title, git branch (`<cwd>/.git/HEAD`), agent kind, session id |
| What is left | open Claude Code to-dos (`~/.claude/tasks/<sid>/*.json`) + the canvas NEXT STEPS (`soa-ctx`), completed ones listed as done |
| Artifacts | the canvas ARTIFACTS list (published `claude.ai` URLs) |
| Recent conversation | last 8 user prompts + last 3 assistant replies from the Claude transcript (`~/.claude/projects/<enc-cwd>/<sid>.jsonl`) or the Codex rollout (`~/.codex/sessions/…/rollout-*-<id>.jsonl`), capped at ~6 KB, tool traffic and environment scaffolding removed |
| Terminal | the last 40 rendered lines of the tab, colour stripped |

Missing `~/.claude` or `~/.codex` is fine: the document then carries the
workspace facts and the terminal tail. Files are written `0600`; no credential
is ever read. Nothing is written into either agent's own directories.

## When it is saved

- **Automatically at the usage-limit banner.** The supervisor's `limited`
  detection (`sessionManager.js`) calls `agentHandoff.autoSave` the moment it
  parses either agent's banner, so the context is captured at the instant the
  provider ran out — before anything scrolls away. One save per limit episode.
- **On demand**: the CONTEXT panel's HANDOFF band (SAVE NOW), the CLI, or the API.

## Switching

`SWITCH TO CODEX` / `SWITCH TO CLAUDE` in the HANDOFF band (with a confirm —
it ends the running agent's turn), `soa-handoff switch <id> --to codex`, or
`POST /api/tabs/:id/handoff/switch {to}`. The daemon then, in the same tab:

1. saves a fresh handoff;
2. quits the running TUI (Ctrl-C twice, a beat apart — both agents ask for the
   second press);
3. re-labels the tab for the new agent (`tab.agent`, persisted in `tabs.json`
   so a restart relaunches the right one), clears the old agent's limit episode
   and its auto-resume timer, forgets the old session id;
4. launches `codex '<prompt>'` or `claude '<prompt>'`, where the prompt tells
   the agent to read the handoff file first and continue from **What is left**.
   The document stays on disk; only its path travels through the PTY.

The tab keeps its id, cwd, scrollback and place in the fleet. Switching back
later works the same way — the handoff is symmetric.

## CLI

```bash
soa-handoff save [id]               # write the document now
soa-handoff show [id]               # print the latest saved one
soa-handoff status [id]             # agent, LIMITED?, last save
soa-handoff switch <id> --to codex  # or --to claude
```

`id` defaults to your own tab (`SOA_WEB_TAB`, else `soa-sessions whoami`).

## API

| Route | Effect |
| --- | --- |
| `GET /api/tabs/:id/handoff[?doc=1]` | `{agent, limited, exited, saved}` (+ `doc`) |
| `POST /api/tabs/:id/handoff {reason?}` | save now → `{path, saved, doc}` |
| `POST /api/tabs/:id/handoff/switch {to?}` | save + quit + relaunch → `{from, to, path, submitted}` (`to` defaults to the other agent) |

All three sit behind `requireAuthed` like the rest of the tab API (cookie /
pairing token from the dashboard and phone, `x-soa-local-key` from the CLIs).

Code: `server/src/agentHandoff.js`; tests: `server/test/agentHandoff.test.js`.
Server-side pieces need a daemon restart (`soa-deploy`) to go live; the panel
band is static and appears on reload.
