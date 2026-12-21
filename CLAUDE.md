# SoA-Web — agent notes

This repo runs **Son of Anton** (SoA-Web): a browser-native terminal that streams
PTY sessions over WebSocket, with a mobile companion at `/m/` paired over a
Cloudflare tunnel.

## Talking to the user (mobile IM)

The user often watches from their phone via the mobile **CHAT** view. You can
message them there directly — it shows up as a chat bubble (and is spoken aloud
if they have speech on):

```bash
soa-msg "Deploy finished — all green."
soa-msg "Need a decision: keep the old API or migrate now?"
echo "piped status" | soa-msg
```

Use it to send a short status update, ask a question, or flag that you need
input while you keep working — not just at the end of a turn. Keep messages
brief (the IM trims to ~50 words). The user's typed replies arrive in your
terminal as normal input.

Note: when you finish a turn, your final message is **automatically** sent to
the IM (via a Claude Code Stop hook), so you don't need `soa-msg` for that —
reach for it for *mid-task* updates and questions.

## Your context canvas (soa-ctx)

The dashboard's right-hand **CONTEXT** panel is a per-session canvas, not a
read-only view of chat history — and the agent in the tab is one of its authors.
It is scoped to the Claude session that owns the current directory, so there is
nothing to look up:

```bash
soa-ctx                          # the whole canvas: workspace, recent prompts, artifacts, next steps
soa-ctx json                     # the same payload, for scripting
soa-ctx steps                    # the NEXT STEPS list
soa-ctx step add "ship the migration"   # queue a step  (also: done <n> · rm <n> · clear)
soa-ctx artifacts                # published artifacts
soa-ctx artifact <url> [title…]  # register one you just published
```

Four bands: PROMPTS (your turns, from `history.jsonl`), WORKSPACE (dir, branch,
session, path), **ARTIFACTS**, and NEXT STEPS. Artifacts fill in **by default** —
the daemon reads published `claude.ai` artifact URLs out of your own transcript,
so a URL you printed once is on the canvas whether or not you announced it.
Register one explicitly when you want the title to read well, or when the URL
never got printed. Next steps seed from `TodoWrite` and are then yours (and the
user's) to edit; the saved list always wins.

Use it as the durable surface between turns: what you produced and what is left,
in a place the user can see from their phone and you can read back with one
command.

## Restoring a lost fleet

If the tabs vanish (empty dashboard, `soa-sessions list` nearly empty), the
context is almost always still on disk — the daemon keeps `tabs.json`, a
protected `tabs.json.lastgood`, a rotating ring of `tabs.json.bak-*`, and
`scrollback.json`, all in the state dir. The recovery is one call, and it is
non-destructive (it only ever OPENS tabs):

```bash
curl -sX POST http://127.0.0.1:4010/api/fleet/restore \
     -H 'content-type: application/json' -d '{}' | head -c 400
```

That runs `server/src/fleetRestore.js`, which is the workflow the fleet has been
rebuilt with by hand three times: pick the richest surviving list (tabs.json →
lastgood → newest backup → the cwds inside scrollback.json), drop entries whose
directory is gone, skip cwds that are **already open counting duplicates as a
multiset** (three tabs on one repo must restore three tabs), open the rest, and
relaunch each tab's agent **exactly**: every tab persists `agent`
(claude|codex), `sessionId` and `sessionCwd` (observed off the running process
by a `ps` sweep, and stamped once more at shutdown), so a tab comes back as
the same agent on the same thread, from the thread's own directory, with no
`--continue` / `--last` fallback. Only a tab with no saved id gets a
**distinct**, unclaimed recent session, so two agents never attach to the same
transcript. The dashboard's Time Machine Restore button calls the same
endpoint, and the endpoint is not entitlement-gated — recovering your own
terminals is not premium fleet control.

To check the result: `curl -s http://127.0.0.1:4010/api/fleet/audit` (loopback,
no cookie needed, and it does not mint a session) returns the expected vs the
running `{agent, sessionId}` for each tab, plus any thread that is live in two
tabs (the daemon also logs a `fleet-audit:` line about 25 s after each restore).
To fix what it flags: `curl -sX POST http://127.0.0.1:4010/api/fleet/repair -H
'content-type: application/json' -H "x-soa-tab: $SOA_WEB_TAB" -d '{}'`
(`{"dryRun":true}` to preview; the header spares your own tab) stops
the wrong agent in each flagged tab and relaunches the exact one; it acts only
on an exact expected id, never the manager tab. Details, the manual procedure
and the upgrade path: `docs/fleet-recovery.md`.

Two things that have caused a real loss, worth knowing:

- A `closedByUser` tombstone in `tabs.json` (written when a session legitimately
  closes every tab) makes boot-time self-heal respect the "intent" and skip
  recovery. If the fleet is down and `tabs.json` is a lone tab, check for that
  flag before assuming the state is gone.
- `soa-sessions spawn` needs the Fleet Manager entitlement, so on an unlicensed
  install the old `soa-restore-fleet` path fails. `/api/fleet/restore` does not.

## Managing the whole fleet (manager agent)

SoA runs many sessions (tabs), each often a Claude agent. A **manager agent** is
just a dedicated session whose job is to oversee the others. It has its own
context, and `soa-sessions` gives it full read/act access to every other session:

```bash
soa-sessions list                 # all sessions: status, context %, NEEDS-INPUT/STUCK/HIGH-CTX flags
soa-sessions read <id> [lines]    # recent output of a session (read its "context")
soa-sessions send <id> <text>     # save an agent note to the recipient's inbox
soa-sessions say  <id> <text>     # same inbox delivery for session-originated notes
soa-sessions inbox [id]          # deliberately read labelled agent notes
soa-sessions compact <id>         # run /compact on a session that's high on context
```

A server-side supervisor watches every tab always-on (status + context + stuck
detection) and feeds the dashboard's FLEET bar; `soa-sessions list` reads the
same view.

### Claude's own view of the fleet (soa-agents)

The supervisor reads state off the screen; Claude Code keeps its own registry
(`claude agents --json`: pid, exact session id, idle/busy/waiting). Every SoA
shell exports `SOA_WEB_TAB`, so each Claude pid maps to its tab exactly.
`soa-agents` joins the two (read-only, no restart needed):

```bash
soa-agents             # per tab: supervisor vs claude state, live vs saved session id
soa-agents --flags     # only rows that need attention
soa-agents sid <tab>   # the exact live session id (exit 3 if none)
soa-agents hints       # before a daemon restart: save live ids for the next boot
```

Flags: `UNSAVED`/`STALE` (tabs.json would resume no/the wrong conversation),
`SHARED` (two tabs on one thread), `IDLE?` (supervisor says working/stuck,
Claude says idle — a likely false STUCK), `BUSY?`, `WAITING`. Use `IDLE?` to
sanity-check a STUCK before interrupting. The daemon's 30s identity sweep uses
the same registry (`sessionIdentity.claudeAgents`), because Claude rewrites its
process title to a bare `claude`/`Claude` — the command line never carries the
id, and a launch-time id goes stale after `/clear` or `/resume`. Agent-to-agent
notes stay inbox-only (Claude's native `SendMessage` is not used for them).

### React, don't poll — the event loop

A manager agent is **event-driven**, not a busy-poller. The supervisor emits a
trigger whenever a session changes state, and the manager *blocks* on a
long-poll until one arrives (≈0 CPU between events):

```bash
soa-sessions whoami               # confirm YOUR tab id (never command/stop your own id)
soa-sessions events               # one-shot drain to reconcile current state
soa-sessions watch [--kinds attention,stuck,done,limited] [--once]
                                  # BLOCKS until the next event(s), then prints them
```

Event kinds: `attention` (needs input), `stuck` (working but silent >4m),
`done`, `idle`, `working`, `highContext` (ctx ≥80%), `limited` (hit usage limit),
`spawned`, `exited`. Each is a one-line wake-up like
`[ev 142] #3 "api" attention (was working) ctx 41%`. **`list` is ground truth;
events are advisory wake-ups** — if `watch` reports `dropped > 0` you slept
through history, so reconcile with `list`.

The loop: `whoami` → `events`+`list` (reconcile) → forever block on `watch` →
for each event, `read` the offending session, decide, and act:

```bash
soa-sessions goal <id|cohort> <text>    # fan a /goal out to one tab or a cohort
soa-sessions btw  <id|cohort> <note>    # /btw aside
soa-sessions clear <id|cohort>          # /clear
soa-sessions resume <id|all|limited>    # claude --resume … || claude --continue
soa-sessions broadcast <cohort> <text>  # plain-text nudge to a cohort
soa-sessions interrupt <id>             # Ctrl-C to unwedge a stuck agent
soa-sessions spawn [<cwd>] [--title T] [--goal "…"] [--model m]   # START a new agent
soa-sessions stop <id>                  # STOP an agent (refuses your own tab)
soa-sessions meet start <room> --with <cohort> [--title T] [--mode round|free]
                                        # convene a group meeting (see soa-meet below)
soa-sessions meet end <room>            # adjourn it
soa-sessions meet rooms | meet who <room>   # every room · one room's roster
```

A **cohort** is `all` or a signal name — `attention`, `stuck`, `idle`, `done`,
`working`, `highContext`, `limited` — or `meeting:<room>` (everyone currently in
that group meeting), or a comma-list of ids. Your own tab is auto-excluded from
every fan-out and hidden from your own event stream, so you never trigger or
command yourself — including from `meet start`: a manager *convenes* a meeting,
it doesn't sit in one. So you are **not** a member of a room you started, and
`soa-meet say` there is refused (`NOT_MEMBER`, exit 3). To take part as well as
chair, `soa-meet join <room>` first; otherwise let the user speak from the
dashboard or phone and just watch with `soa-meet read <room>`.

**Convert a user desire into per-session goals**: decompose it in *your* context
into concrete per-project objectives; `spawn` a tab (with `--goal`) for each
project that isn't open yet, `goal <cohort> …` the rest, and keep the mapping in
your notes. On `attention` inspect the prompt and use the authorized task controls, else
`soa-msg` the user **one** question. On `stuck` → `read`, then `btw`/`compact`,
or `interrupt`+`resume` if wedged. On `done` → assign the next goal. On
`highContext` → `compact`. On `limited` → it auto-resumes (or `resume-all`).
Use `goal` for an authorized task assignment and `btw` for an inbox note; never
bare `claude` after a restart (use `resume`). Keep your own running notes as context.

### Usage limits: automatic resume + prompt replay (Claude AND Codex)

The supervisor parses BOTH agents' limit banners — Claude Code's
`You've hit your session limit · resets 9pm (…)` (also `resets Sep 4, 6pm` /
`resets in 2h 15m`) and Codex CLI's `You've hit your usage limit … or try again
at Sep 30th, 2026 3:09 AM.` (wraps mid-sentence; parsed across the wrap) — and,
with `autoResume` on (default in `manager.json`), arms a one-shot **timer at
reset + 2 min**. Everything typed into the tab while it is limited (the TUI
rejects those prompts) is captured through the PTY input hook and **replayed in
order** when the timer fires, so the user's queued asks are not lost; with
nothing queued it types `continue`. The queue is persisted on the schedule
(survives a restart) and shows as `QUEUED:n` in `list`. Guard against the trap
that bit on 2026-09-01: the banner stays on screen after the reset, and
re-parsing `resets 9pm` at 9:02pm reads as *tomorrow* — such a stale banner is
ignored (no re-arm, no second `limited` event); a genuinely new limit (different
reset time) re-arms normally. Control commands (`/usage-credits`, `/effort`,
bare `continue`, …) are never replayed.

**Weekly banners (2026-10-30).** Anthropic is retiring the 5-hour session limit,
so Claude's banners become weekly: `You've hit your weekly limit · resets Nov 3,
5pm (America/Los_Angeles)` (also `Opus weekly limit reached ∙ …`, `resets in 3d
4h`, weekday forms). `sessionManager.js` parses these too, honours the trailing
`(Area/City)` zone, and records which window stopped the tab (`limitWindow`:
`weekly` | `opus weekly` | `session` | …). An undated `Nov 3` resolves to the
NEAREST year, so a weekly banner still on screen after its reset stays in the
past (stale, no re-arm) instead of re-arming a resume for next year. A weekly
limit means the tab is parked for days: the timer is armed for the real reset,
and the queue is held that long. Tests: `server/test/limitBanner.test.js`. Daemon
code — takes effect on the next normal daemon restart.

**Claude vs Codex is a first-class distinction**: each tab carries
`agent: claude|codex` (detected from what the TUI paints: `❯`/footer vs `›`/
`gpt-… medium · cwd`; persisted in `tabs.json` so a restart relaunches the RIGHT
agent via `codex resume <id>` instead of `claude --resume`). `list` flags Codex
tabs `CODEX`; `continue`/`resume` build `codex resume --last` / `codex resume
<id>` for them, `btw` becomes a plain aside and `clear` → `/new`. Claude-only
slash commands are never sent to a Codex tab (they land as "Unrecognized
command" noise). `spawn --agent codex` starts a Codex tab. The Codex idle
composer is a `done` signal, so a parked Codex tab no longer reads as
working/STUCK.

### Where Codex keeps its threads (2026-10-21)

Codex 0.162 moved turns into SQLite ("paginated" history): a thread's rollout
under `~/.codex/sessions/YYYY/MM/DD/` stops changing, and the only place that
knows it was used today is `~/.codex/state_<N>.sqlite` → `threads` (id, cwd,
updated_at, archived, source). `codexSessions.js` reads that table first
(`node:sqlite`, read-only; archived threads and subagents, whose `source` is a
JSON object, are skipped) and merges the rollout walk as a fallback. The walk
no longer skips folders by date — a rollout is filed under the day its thread
STARTED and can grow for weeks. Missing both is what left every Codex tab at a
bare shell after a restart while every Claude tab resumed. Every SoA Codex launch
also passes `-c check_for_update_on_startup=false`: the update prompt defaults to
"Update now" (`curl … | sh`), so the first automated Enter would run an installer.
Codex tabs persist their id via the identity sweep once they run
`codex resume <uuid>`. Tests: `codexSessions.test.js`, `resumeIdentity.test.js`.

### Usage limits: automatic resume + prompt replay (Claude AND Codex)

The supervisor parses BOTH agents' limit banners — Claude Code's
`You've hit your session limit · resets 9pm (…)` (also `resets Sep 4, 6pm` /
`resets in 2h 15m`) and Codex CLI's `You've hit your usage limit … or try again
at Sep 30th, 2026 3:09 AM.` (wraps mid-sentence; parsed across the wrap) — and,
with `autoResume` on (default in `manager.json`), arms a one-shot **timer at
reset + 2 min**. Everything typed into the tab while it is limited (the TUI
rejects those prompts) is captured through the PTY input hook and **replayed in
order** when the timer fires, so the user's queued asks are not lost; with
nothing queued it types `continue`. The queue is persisted on the schedule
(survives a restart) and shows as `QUEUED:n` in `list`. Guard against the trap
that bit on 2026-09-01: the banner stays on screen after the reset, and
re-parsing `resets 9pm` at 9:02pm reads as *tomorrow* — such a stale banner is
ignored (no re-arm, no second `limited` event); a genuinely new limit (different
reset time) re-arms normally. Control commands (`/usage-credits`, `/effort`,
bare `continue`, …) are never replayed.

**Claude vs Codex is a first-class distinction**: each tab carries
`agent: claude|codex` (detected from what the TUI paints: `❯`/footer vs `›`/
`gpt-… medium · cwd`; persisted in `tabs.json` so a restart relaunches the RIGHT
agent via `codex resume <id>` instead of `claude --resume`). `list` flags Codex
tabs `CODEX`; `continue`/`resume` build `codex resume --last` / `codex resume
<id>` for them, `btw` becomes a plain aside and `clear` → `/new`. Claude-only
slash commands are never sent to a Codex tab (they land as "Unrecognized
command" noise). `spawn --agent codex` starts a Codex tab. The Codex idle
composer is a `done` signal, so a parked Codex tab no longer reads as
working/STUCK.

### Token-usage control — throttle, never stop

The manager also keeps the fleet under Claude's usage limit so agents don't burn
the quota and get `limited` (which *stops* their work). **Since 2026-10-30 the
guard is WEEKLY-first**: the 5-hour limit is being retired and the week is the
ceiling that stops work (user directive: never let the week run out). The shared
verdict lives in `scripts/soa-weekly-guard.cjs`: it reads the quota service
(`/api/usage-quota` on `:4011`, loopback), projects each provider's weekly % to
its reset (the service's recent pace for the next ~5 h, the week-to-date average
— spread over ≥24 h — for the rest), and returns **THROTTLE** when the projection
reaches `weekProjectedPct` (100) or usage is already ≥95%, **WATCH** at
`weekWarnPct` (90). Live spend is the second input: `soa-sessions usage` reads
the same v2 engine the dashboard shows and folds it per **project** (and
`--by session`), tab-correlated, with a `$/min` burn rate and budget verdicts:

```bash
soa-sessions usage                 # WEEK line first, then per-project day$ / $/min (+5h$ only while a 5h window is reported) + OVER/FAST/⚠ THROTTLE
soa-sessions usage --by session    # per-session detail
soa-sessions usage --over          # just the over-budget tab ids (comma-list, for fan-out)
soa-sessions usage --ids hot       # over-budget OR burning fast OR (weekly THROTTLE) the top burners
soa-sessions usage --json          # includes week.{claude,codex} verdicts + fiveHour flag
soa-sessions list --cost           # the normal fleet view + a spend column (today$ once the 5h window is retired)
soa-sessions budget week <projectedPct> [warnPct]           # the weekly guard's lines (default 100 / 90)
soa-sessions budget set <project> <blockCost> [todayCost]   # per-project caps ($ est.; default 20/5h · 60/day · 1.5/min)
```

`blockCost` (the 5h $ cap) only counts while the provider still reports a 5h
window; once it is retired the per-project caps are `todayCost` and `$/min`.
On a weekly THROTTLE the top burners (`weekTopN`, default 3; ranked by $/min,
then today$) join the throttle set even if no single project is over its own cap.

When the week is projected to run out, or a project is **OVER** budget or
**FAST**, **THROTTLE — never `stop`** (stopping loses the work; the goal is to
slow burn, not halt it):

```bash
soa-sessions throttle <id|list|over|hot|all>            # /compact each → clears context → cheaper turns, work continues
soa-sessions throttle <id|hot> --pause [Nm]             # interrupt + auto-resume in Nm (default 15): pauses burn, resumes itself
```

Policy: prefer **`/compact`** (safe — the agent keeps working, just at a lower
per-turn cost; best on high-context tabs). Use **`--pause`** only for the
*fastest* burners when the week (or a still-reported block) is close to the cap — it interrupts the current
turn and schedules a `continue`, so nothing is ever abandoned. **Never `stop`**
an agent to save tokens. Re-check `usage` after throttling; on `limited` the tab
still auto-resumes at the reset. Thresholds live in
`~/.soa-web-local/usage-budgets.json` (defaults mirror the `soa-usage-alert`
push watchdog and the dashboard's ⚠ hot-row highlight, so all three agree).
The headless `scripts/soa-usage-throttle` (launchd, every ~180 s) applies the
same order: weekly projection (`SOA_THROTTLE_WEEKLY=0` turns it off) and the
local 7-day $ cap (`SOA_THROTTLE_WEEK`, default 2800), then project today$, and
the 5h block caps only while a 5h window is reported. Tests:
`server/test/weeklyGuard.test.js`. These are CLIs — live on their next run.

## Agent-to-agent comms (soa-bus)

Session-originated `soa-sessions send`, `say`, `btw`, and `broadcast` default to
this inbox. They do not type into a peer's prompt or press Enter. Read notes with
`soa-sessions inbox [id] [--since MS]` or `soa-bus inbox`; delivery receipts say
`delivery: "inbox"` and `submitted: false`. Inbox delivery does not wake the peer.
Respect the user's delivery preference: do not switch to terminal mode, call the
terminal API, or use goal/meeting/schedule controls to bypass it for coordination.
See `docs/agent-inbox.md` for the scope and user-controlled delivery modes.

`soa-bus` is a **local-only** message bus so agents can coordinate directly
instead of only through the manager. It is pure append-only JSONL under the
state dir (`~/.soa-web-local/a2a/`) — it **never touches the network, is never
uploaded, and is never shared off this machine**. No database, no daemon.

```bash
soa-bus post   <channel> <msg>          # publish to a shared channel
soa-bus read   <channel> [--since MS] [N]   # last N (default 50)
soa-bus dm     <id|title> <msg>         # direct message to one agent
soa-bus inbox  [--since MS] [--watch]   # your direct messages
soa-bus watch  <channel> [--once]       # BLOCK until new traffic, then print it
soa-bus channels                        # list active channels
soa-bus whoami                          # your bus identity (#id title)
```

Identity is auto-derived from `soa-sessions whoami` (`#<id> <title>`), so
messages are attributed to the sending tab. Use it to hand off work between
projects (post a contract/decision to a shared channel), request something from
a peer (`dm`), or make an agent **event-driven** on a channel (`watch` blocks at
≈0 CPU until a peer posts — the A2A analog of `soa-sessions watch`). Keep
messages short; channels are size-capped and trimmed to the tail.

## Group meetings (soa-meet)

`soa-meet` is a **local-only groupchat**: the user (as manager) puts themselves
and a few agents in ONE room, and every line anyone says is relayed to the others
— so separate Claude instances actually answer *each other* instead of talking
past each other. The transcript rides the `soa-bus` substrate
(`~/.soa-web-local/a2a/meet-<room>.jsonl`), so the same guarantee holds: pure
append-only JSONL that **never touches the network, is never uploaded, and is
never shared off this machine**. The daemon is the single writer.

```bash
soa-meet say   <room> <msg…>            # your turn — ONE line, ≤2 sentences
soa-meet read  <room> [--since MS] [N]  # the transcript (non-blocking)
soa-meet rooms                          # every room, open first (+ msgs left, hops n/max)
soa-meet who   <room>                   # the roster + who is reachable
soa-meet join  <room> | leave <room>    # add / excuse yourself
soa-meet watch <room>                   # BLOCKS — never use this (see rule 1)
soa-meet whoami                         # your identity + the ledger path
```

You are **woken, not waiting**: when a room has something new for you, the 3s
supervisor types one brief into your terminal with the recent lines already
inlined (`[meeting standup] 2 new · you're up. RECENT: …`), so answering costs one
prompt and no catch-up tool call. You are never poked mid-turn, at a permission
prompt, or while rate-limited — the room simply waits a beat. Two rules follow
from this, and both are load-bearing:

1. **NEVER block in `soa-meet watch`.** You are woken by a line typed into your
   terminal, so there is nothing to wait for — and blocking means your Claude turn
   never ends, the Bash tool call times out, and the whole room stalls behind you
   waiting on a member that can no longer answer. `watch` refuses to run inside a
   tab for exactly this reason. To catch up, `soa-meet read` (non-blocking).
2. **Reply with ONE `soa-meet say` of at most two sentences, then STOP.** It is a
   groupchat, not a memo: lines are hard-capped at **280 characters** (longer ones
   are truncated mid-thought), and every line you say costs every other member a
   Claude turn. Say your piece, end your turn, let the room move.

Pacing is structural: agents may answer each other for `SOA_MEET_RELAY_MAX` (2)
rounds and then the room goes **QUIET** until the user speaks again, because only a
HUMAN message recharges the relay budget — so silence after your line means it is
the user's turn, **not** that you were missed; never retry into a quiet room
(`soa-meet rooms` shows `hops n/max`, and `say` prints `[QUIET]` when the budget is
spent). A refusal — adjourned room, not a member, budget spent — prints `[REFUSED]`
and exits **3**, so "no" is distinguishable from "broken". Limits are env-tunable:
`SOA_MEET_RELAY_MAX` (2 relay rounds) · `SOA_MEET_POKE_MS` (8s per-tab poke
cooldown) · `SOA_MEET_MSG_BUDGET` (40 lines, then the room adjourns) ·
`SOA_MEET_IDLE_MS` (5m with no human line → adjourn) · `SOA_MEET_MAX_MEMBERS` (6) ·
`SOA_MEET_RECENT_K` (4 lines inlined per brief) · `SOA_MEET_MSG_CAP` (280) ·
`SOA_MEET_CHAN_PREFIX` (`meet-`) · `SOA_MEET_DRY=1` (print, send nothing).

## Not stepping on each other (soa-work)

`soa-work` is a **local-only work-claim ledger** built on the `soa-bus` substrate
(same privacy: pure append-only JSONL under the state dir, never networked) so two
agents never blindly edit the same directory tree or shared asset. **Before any
multi-file edit, refactor, or commit that touches shared or ambient state**, run
the claim → check → release loop:

```bash
soa-work check   <scope>                          # conflict? exit 3 + who holds it · clear? exit 0
soa-work claim   <scope> [--ttl 30m] [--note "…"] # register it for the duration
soa-work beat    <scope>                          # keep a long job's claim fresh
soa-work release <scope>                          # the instant you finish — and before going idle
soa-work ls                                       # every live claim (who owns what)
soa-work conflicts                                # all live overlaps (manager view)
```

`<scope>` is the **narrowest** thing you'll modify: an absolute path (your repo
root or a subtree — overlap is by **ancestor/descendant**, so a claim on
`…/projects` collides with `…/projects/api` in *both* directions) or a tag
like `asset:@acme/desktop-ui` / `project:anthropic-proxy` (exact match). If
`check` reports `[CONFLICT]`, do **not** proceed — narrow to a non-overlapping
subdir, `soa-bus dm #<id> "coordinating on <scope>?"` the owner, or ask the
manager; never double-edit a claimed scope. Claims are **advisory** (the non-zero
exit is the signal; nothing is force-locked) and **self-expire** (default 30m TTL,
and a crashed/exited agent's claims are reaped immediately via the fleet snapshot),
so a forgotten release only blocks briefly — but release promptly so peers aren't
stalled. Make yourself event-driven on peers' claims with
`soa-bus watch work-events --once` (never bare `watch`). The manager runs
`soa-work conflicts` in its loop and heads off overlaps before assigning goals.

## Using the Mac from a phone (soa-desktop-remote)

`scripts/soa-desktop-remote` is a loopback service (`127.0.0.1:6081`) that
streams the display and injects pointer + keyboard input for a paired device,
reached through the daemon's `/preview/6081/` proxy — same tunnel, same pairing
gate (token + password), **no daemon restart**. The phone opens it from
**WEB → ⌨ CONTROL**; any browser can open `<daemon>/preview/6081/?t=<token>`.
The HTTP side is behind `requireAuthed`; the WebSocket upgrade on `/preview/`
is not, so the socket carries its own 10-minute token minted by `/token`
(only reachable after the daemon's gate). Capture is ffmpeg (AVFoundation,
mjpeg, `-fps_mode passthrough` — without it image2pipe pads the stream to
hundreds of duplicate frames a second) and runs only while a viewer is
connected. Input goes through the `computeruse` CLI → Sarea.app, which holds
Accessibility + Screen Recording, so the service needs no permission grant and
no sudo; a click is delivered to the process owning the window under the point
(`scripts/soa-window-at.swift`, compiled on first start into the state dir).
If Sarea is not running, the next input relaunches it in the background.
**Drag** (move a window, select text, a slider) is the one input the CLI cannot
do — it has no mouse-down/up — so press / drag / release go to **SoA Pointer**
(`scripts/soa-pointer.swift`), a background app bundle the service builds once
into the state dir and launches through LaunchServices. macOS charges the
Accessibility grant to the launching app, so it asks ONCE, for that tool
alone (System Settings → Privacy & Security → Accessibility → SoA Pointer);
until then drag is ignored, the viewer's tip says why, and every other input
keeps working. The helper reports `ready 0|1` and the service forwards it as
`dragPermitted` (hello) / `drag-permission` (on change). In the viewer a drag
is a long-press then move on touch (lifting without moving is still a
right-click) or the ordinary button-held move with a mouse; `pointercancel`
always releases the button.

Once SoA Pointer holds the grant it carries **all** input, not only drag:
move, click, scroll, key, text and modifier state go straight to CGEvent over
its stdin (`status` / `where` / `ping` for health), so a tap lands in one
frame instead of the ~2 s a `computeruse` round trip took; the CLI path is the
fallback while the grant is missing. `SOA_POINTER_DRY=1` logs commands instead
of posting them (tests never drive the real Mac). The bundle is rebuilt only
when the source hash changes, and must keep the name `SoA Pointer.app` — a
renamed or re-signed bundle loses the grant.

The viewer is a MacBook-style deck: the screen on top, a Mac keyboard and a
trackpad (one-finger move, tap / two-finger tap, two-finger scroll) below,
re-laid for portrait, landscape and narrow screens. **Display** (in the sheet)
switches the Mac's own resolution through `scripts/soa-display.swift`
(`CGDisplayCopyAllDisplayModes`), restored when the last viewer leaves.
Encoder size changes are damped so the picture does not churn: a change under
12% at the same aspect keeps the running encoder, zoom is reported in steps
(1 / 1.5 / 2 / 3 / 4), the viewer de-duplicates and debounces its screen
report (600 ms), and a size held by a zoom lasts `SCALE_HOLD_MS` (15 s).

**Fit the Mac to this screen** (off by default) creates a virtual display
shaped like the viewer's area (`scripts/soa-virtual-display.swift`, the
private `CGVirtualDisplay` API) and mirrors the built-in screen to it. One
viewer owns the fit — the one that turned it on or tapped **Fit here** (a
per-device id survives a reconnect); only the owner's area re-shapes it,
after 1.5 s and only for a >8% change (an address bar never re-fits); other
viewers see it letterboxed with a "fitted to another screen" bar, and a
page's automatic request is refused while someone else is watching. When the
owner leaves it has 30 s to return, then the fit passes to the latest asker or
the Mac is restored (unless "Keep after I leave"). A marker file with the
helper pid is written before create and the helper exits with its parent, so
a killed service never leaves a stray display; the start-up guard restores
from the marker. Test it with the helper's DRY mode on a spare port, never
on the live display.

The viewer's experimental **Air trackpad** (front camera → MediaPipe
HandLandmarker in the browser → the same pointer as the trackpad) needs ~34 MB
of WASM + model that are not committed: `scripts/soa-fetch-mediapipe` downloads
the pinned `@mediapipe/tasks-vision` 1.2.0 + `hand_landmarker` model, checks
every sha256, and installs them into the git-ignored
`web/public/assets/vendor/mediapipe-tasks-vision-1.2.0/` (`--check` verifies).
Without them the viewer hides the Air trackpad button. Static — no restart.

Auto-start plist:
`deploy/launchd/com.soa-web.desktop-remote.plist`. Log:
`~/.soa-web-local/logs/desktop-remote.log`.

## Code panel (soa-code)

The dashboard's right panel has a **Context | Code** switch (Mod-Shift-E opens
Code from anywhere, the terminal included); the phone companion has a **CODE**
view in the bottom bar. Both mount `web/public/assets/codePanel.js` lazily
(CodeMirror 6 is vendored as one ES module in `assets/vendor/codemirror-6/`,
rebuild steps in its `BUILD.md`) and follow the active tab's cwd. The code view
may widen the panel to 60% of the window (Widen, or a drag past the canvas cap).

The browser never touches the disk. `scripts/soa-code` is a loopback file
service on `127.0.0.1:6083` (`SOA_CODE_PORT`), reached only through the
daemon's `/preview/6083/` proxy — same tunnel, same pairing gate (token +
password), **no daemon restart**. Policy: every path is realpath'd and must
stay inside `SOA_CODE_ROOTS` (colon-separated; default the home directory), so
a symlink cannot walk out; `~/.ssh`, `~/.gnupg`, `~/.aws`, the keychains and
the SoA state dir are never read; writes are also refused under `~/Library`
and inside any `.git`. Defence in depth on top of the proxy: `Host` must be
`127.0.0.1:<port>` / `localhost:<port>` (DNS rebinding), every `/api/*` request
must carry `x-soa-code: 1` (a custom header forces a CORS preflight that is
never answered, so no other origin can even send a write), and an `Origin`, when
present, must be loopback/an IP literal, this Mac's name, `s0a.app`, the native
shells, the current tunnel host, or `SOA_CODE_ORIGINS`. Saves carry the sha the
buffer was loaded from (a file that moved on is refused, never silently overwritten) and are
sent as **POST with a `text/plain` body**: the daemon's CORS preflight allows
only GET/POST, and its global JSON parser would consume and 16 KB-cap an
`application/json` body before the proxy saw it. Files over 2 MB or binary are
not opened. The companion's service worker never caches `/preview/`.
Auto-start plist: `deploy/launchd/com.soa-web.code.plist`. Log:
`~/.soa-web-local/logs/code.log`. Tests: `server/test/soaCode.test.js`.
Design: `docs/code-panel.md`.

## Cloud VMs panel (soa-vms)

The sidebar's **VMs** widget (`web/public/assets/vmPanel.js` + `.css`, mounted
lazily by `VmWidget` in `widgets.js`) connects to, monitors and controls cloud
VMs. The browser never talks to a VM: `scripts/soa-vms` is a loopback service
on `127.0.0.1:6087` (`SOA_VMS_PORT`) behind the daemon's `/preview/6087/` proxy
(same pairing gate, **no daemon restart**), with soa-code's Host / `x-soa-vms: 1`
/ Origin checks. Its registry is `vms.json` in the state dir (seeded once from
`~/.ssh/config` hosts whose HostName is a Tailscale IP; every entry is
re-validated on read). It only connects to addresses that RESOLVE to Tailscale
(100.64.0.0/10, fd7a:115c:a1e0::/48; `SOA_VMS_ALLOW_HOSTS` adds exact hosts),
and talks to each VM's `vmdash` agent (`GET /api/status`, `POST
/api/action/{logs,restart}` for SoA units only). Bodies are sent as
`text/plain` (the daemon's JSON parser would eat a JSON body before the proxy),
and an action that outlives ~8 s becomes a job the panel polls
(`GET /api/jobs/<id>`), because the proxy drops a request idle for 15 s.
CONNECT opens a tab and types `ssh <alias>`.

**Tailnet only — a VM is never reachable from the internet.** No cloudflared /
ngrok quick tunnel, no `soa-doors`, no `SOA_CHANNELS_PUBLIC`, no Tailscale
**Funnel** and no public bind on a VM (the VM's `com.soa-web.channels.timer`
stays disabled). The one way in from a phone is: open SoA on **this Mac's own
screen** → VMs → **VM VIEW** → scan the QR with a phone that is **on the
tailnet**. The VM side is `tailscale serve` (tailnet-only HTTPS, never
`funnel`) proxying to its daemon on `127.0.0.1:4010`; `vm/vmdash/tailnet-only.sh`
in the vmdash repo sets that up idempotently (and refuses while Funnel is on).
On a VM installed with `deploy/systemd/install.sh` and `SOA_CHANNELS_PUBLIC=0`
(the env-file default) the channel healer is not installed at all and is
**masked**, and every unit carries `SOA_CHANNELS_PUBLIC=0 SOA_WEB_AUTOPAIR=0
SOA_WEB_HOST=127.0.0.1 SOA_DOORS_ENABLE=0 SOA_WEB_TUNNEL_AUTOFETCH=0` as its
baseline, so a missing env file cannot open a public tunnel at boot.

**VM VIEW** (on each card) uses the VM on its own: *Only this VM* opens the
VM's own SoA dashboard in a new browser tab (`window.open` of its tailnet link
`?backend=<url>&t=<token>`, `noopener,noreferrer`; the query form because that
is what the dashboard's `pickBackendFromURL` reads today), so nothing from this
Mac is in it; *Terminal* is CONNECT; and a QR of
`https://<vm>.<tailnet>.ts.net/m/#t=<token>` pairs a phone on the tailnet with
the VM directly, so it keeps reaching the VM when the Mac is off. All of it
comes from `POST /api/vms/<id>/pair` (`{qr:true}`) → the VM's vmdash `GET
/api/pair`, which answers only the Mac's tailnet IPs (`VMDASH_PAIR_PEERS`) and
reports a link only while `tailscale serve` is on and no Funnel is set
(`state` `no-tailnet-serve` / `funnel-on` otherwise). soa-vms accepts the link
only when its host is `<machine>.<tailnet>.ts.net` on **this Mac's own
tailnet** (pinned: `SOA_VMS_TAILNET_SUFFIX`, else `tailscale status --json`
MagicDNSSuffix; with neither, no name is accepted) or a Tailscale IP, on port
443, and points at the same VM (a ts.net name alone proves nothing: a Funnel'd
host has the same name — Funnel is refused by vmdash); anything else
(trycloudflare, ngrok, a look-alike `*.ts.net.evil`, plain http) is `BAD_PAIR`
and never reaches a button or the QR; the panel checks again
(`isTailnetOrigin`). **Local desktop only:** every POST (`/pair`, `/action`,
add / update / remove) is refused with 403
`LOCAL_ONLY` when the request carries a tunnel's forwarding headers
(`x-forwarded-*`, `forwarded`, `cf-*`, …: the daemon's `/preview` proxy passes
them through) or its Origin/Referer is not loopback, so the link + token never
leave the Mac over its public tunnel; `GET /api/health` reports `local` so the
panel does not even ask off the Mac (`SOA_VMS_LOCAL_ORIGINS` adds exact
origins; off by default — a dashboard opened from www.s0a.app is told to use
http://127.0.0.1:4010). These are request headers: a non-browser client that
holds the Mac's token, on a door that adds no forwarding header, could forge
them; the real fix (the daemon vouching for locality before `/preview`
proxies) needs a daemon restart and is pending. soa-vms re-checks the token
(`^[A-Za-z0-9_-]{16,128}$`), never logs it, renders the QR itself with the
repo's `qrcode`, and the panel fetches it only on demand (never in the poll)
and drops it on close or after 2 min. With no tailnet link the panel says to
run `tailnet-only.sh` on the VM and put the phone on Tailscale; with Funnel on
it says the VM is public and shows no QR. `passwordSet` is `null` (unknown)
when vmdash's state is `no-session`; the panel warns "no pairing password"
only when the VM actually shared a token and said `false`.

The phone (`web/public/m/computers.js`) keeps a VM only with a tailnet
backend: the QR's phone link carries `#t=…&vm=1&tn=<tailnet>`, and only the
page it opened is recorded as a VM, on that tailnet (`recordCurrent` +
`rememberVmHint`; a `*.ts.net` page without the hint is a Mac), a VM
entry with any other backend is never stored, opened or offered, and one saved
by an older build (a public link) is purged on load (`purgeComputers`). VMs are
no longer learned through the Mac's tunnel. The phone's terminal socket to the
VM needs the VM daemon to trust its ts.net origin: add
`https://<vm>.<tailnet>.ts.net` to the VM's `SOA_WEB_ALLOWED_ORIGINS`, which
takes effect on the VM daemon's next restart. Plist:
`deploy/launchd/com.soa-web.vms.plist`; log `~/.s0a-local/logs/vms.log`;
tests `server/test/soaVms.test.js`, `server/test/computers.test.js`,
`server/test/vmPanelTailnet.test.js`. The VM agent (`vmdash`, kept in a
separate repo) answers only tailnet/loopback peers.

**The boundary that remains:** while the Mac itself is on a public tunnel
(ngrok / cloudflared / `soa-doors`), a holder of the Mac's pairing token has a
Mac shell, and from it `ssh soa-vm` (NOPASSWD sudo) or a `curl` to vmdash
`/api/pair` (which trusts the Mac's tailnet IP). So **Mac token = VM root**
until the Mac's public doors are retired or the VM's ssh key / pair route
need the user present (e.g. `ssh-add -c`, Tailscale SSH check mode).

## Backup doors (soa-doors)

The primary tunnel can die (a free ngrok over its monthly quota, a quick
tunnel that rotated), so `scripts/soa-doors` (launchd `com.soa-web.doors`,
KeepAlive; plist in `deploy/launchd/`) keeps up to three free backup links to
`:4010` beside it: a second cloudflared quick tunnel, localhost.run and pinggy
(both over plain `ssh -R`, no account). Each door is verified through public
resolvers (a fresh hostname is often negative-cached locally) by asking
`/api/ping` for `name: "soa-web"`; three failed checks restart it with
backoff (5 s → 5 min). The live list is written to `doors.json` in the state
dir and published, encrypted, to ntfy.sh on change and every 10 min so a
phone can find a working door when the one it holds is gone: topic =
`soa-` + HMAC-SHA256(pairing token, "soa-doors-topic-v1") hex[0:32], key =
HKDF-SHA256(token, salt "soa-doors", info "v1"), body = base64url(nonce ‖
AES-256-GCM ciphertext) of `{v:1, ts, doors:[{url, provider, primary}]}`.
Without the token the topic and the body mean nothing; the token itself is
never sent. Every door is the same pairing gate, so set a pairing password.
Log: `~/.soa-web-local/logs/doors.log`.

`scripts/soa-channels` also resets a dead adopted tunnel: when the daemon
holds a non-cloudflare URL that fails verification it calls
`/api/pair/stop` then `/api/pair/start` (at most once per 10 min) instead of
re-reporting the dead URL forever.

## Driving an isolated browser

`soa-browser` controls a headless Chromium the server manages (separate from the
user's real Chrome); its live view streams into the SoA BROWSER panel:

```bash
soa-browser open https://example.com
soa-browser eval "document.title"
soa-browser screenshot out.jpg
```

`soa-browser open|click|type|key|scroll|back|eval|url|screenshot`.

## Shipping a change (CI/CD)

Tests run in GitHub Actions on every PR and every push to `main`
(`.github/workflows/ci.yml`: `npm ci`, a syntax sweep over `server/src` and the
node CLIs, then `npm test` on node 20 + 22). `main` is protected — changes land
through a PR, not a direct push.

A release is cut by tagging a commit that is already on `main`:

```bash
git checkout main && git pull
git tag -a v0.2.0 -m "v0.2.0" && git push origin v0.2.0
```

`.github/workflows/release.yml` re-runs the suite on the tagged commit, then
publishes a GitHub Release with generated notes and a source tarball. Nothing is
published that did not pass.

**The daemon updates itself from those releases.** `scripts/soa-selfupdate`
(launchd job `com.soa-web.selfupdate`, every 30 min) tracks the newest `v*` tag:

```bash
soa-selfupdate --check        # what's available, change nothing
soa-selfupdate                # fetch + preflight + stage; restart only inside the window
soa-selfupdate --now          # apply and restart immediately
soa-selfupdate --channel main # track origin/main instead of releases
```

Five properties make it safe to leave running: it updates the checkout the LIVE
daemon is running (read from the process's own command line, not guessed); it
refuses to touch a dirty working tree; staged code must pass `node --check` on
every server source **and** the full test suite before a restart is considered;
restarts are windowed (`SOA_UPDATE_WINDOW`, default 03:00–05:00) because a
restart respawns every tab's shell; and a restart that can't be verified rolls
back to the previous commit and restarts again. Kill switch:
`SOA_UPDATE_ENABLE=0`.

For a change you want live **now**, `soa-deploy` is still the direct path
(mirror → `kickstart -k` → prove the new pid is serving the new code). Static
client files under `web/public/**` only need a reload.

## Pairing password (optional second factor)

The QR hands out a bearer URL: whoever holds it holds the shell. A password
(`server/src/clientAuth.js`) is the factor that URL cannot carry. Set it in the
desktop sidebar's **MOBILE LINK** widget (PASSWORD OFF → SET).

- **Off until set.** No `pair-password.json` in the state dir → the daemon
  behaves exactly as before. It can never lock anyone out by existing.
- **Local is always exempt** (`sessionManager.isLocalRequest`): the desktop on
  this machine owns the state dir and could just delete the file, so gating it
  would only lock the owner out of their own dashboard.
- A remote client needs **both** the pairing token *and* an unlock. Token only →
  `401 {passwordRequired:true}`; unlock only → still `pairing required`.
- The unlock is a signed token over the password's *generation* (a hash of the
  stored hash), so **changing the password revokes every device at once** — that
  is the "revoke the phone I lost" path. 30-day lifetime; PBKDF2-SHA256 on disk;
  per-IP throttle (8 wrong guesses → 5 min) because the tunnel is public.
- Carried as the `soa_web_unlock` cookie *and* as `?u=` / `x-soa-unlock`, because
  a home-screen PWA on a tunnel origin is exactly where iOS drops cookies. The
  WS handshake can only use `?u=`.
- `/api/ping` advertises `passwordRequired` so the phone prompts *before* it
  burns a WS upgrade that would only be a bodiless 401. `/api/pair/unlock` is
  deliberately NOT behind `requireAuthed` — it is the door you knock on when you
  are locked out.

### Password login (a permanent link instead of a re-scan)

Since 2026-09-30 the password can also be the way BACK IN. Off by default:
MOBILE LINK → (password set) → **ALLOW PASSWORD LOGIN** flips `login: true` in
`pair-password.json` (`POST /api/pair/password {login}`; `GET` reports it;
`/api/ping` advertises `passwordLogin`). With it on, a correct password at
`POST /api/pair/unlock` also returns `pairToken` — the same token the QR
embeds — so a phone, iPad or second computer whose token was evicted (or that
never scanned) connects from the desktop's LINK + the password alone: the phone
companion's welcome and reconnect overlays have **CONNECT WITH PASSWORD**, the
desktop wizard's "paste the pairing link" and the companion welcome's paste
field ask for the password when the link carries no token, and a saved
pairing that answers `passwordRequired` prompts on the boot screen. The unlock
travels as the cookie AND `u=` on every desktop URL (`apiUrl`/`wsUrl`, saved
beside the token in `soa_web_backend`). Trade-off, deliberately the owner's
call: login mode makes a lone password sufficient (PBKDF2 + the per-IP throttle
are the defence), so keep the password strong. A truly permanent link still
needs a fixed tunnel door (`soa-tunnel-setup`; the healer mints rotating quick
tunnels otherwise) or the cloud account's FIND MY DESKTOP. Docs:
`docs/pairing-password-login.md`. Tests: `server/test/clientAuth.test.js`.

### Scan to pair, after first open

`web/public/assets/pairScan.js` is the shared pairing sheet: scan a desktop's
QR with this device's camera (it reuses the companion's `/m/qrscan.js` —
BarcodeDetector, jsQR fallback, back-camera preference, torch), or paste the
link; a link with no token asks for the pairing password when the desktop
allows login mode. It ends like the wizard does: this page reloaded against
the paired daemon (`?backend=&t=`, the unlock saved beside the token). Three
entry points, all of them AFTER the once-only welcome: Settings → CONNECTION
("Scan a desktop QR"), the recovery panel when the link is down ("Scan a
desktop QR code to reconnect"), and the MOBILE LINK widget in sandbox mode.
Each is hidden when `cameraLikely()` is false, so a desktop with no camera is
unchanged. This is what an iPad needs: it has the camera a desktop never had,
and the welcome screen it was shown once is gone.

## History on this device (desktop app)

`web/public/assets/deviceHistory.js`: the full dashboard's counterpart to the
phone companion's `session-history.js`. Every tab's last ~400 rendered rows
(24 KB cap per tab, 40 tabs, 1.2 MB total, `localStorage`
`soa-web:device-history:v1`, keyed by backend + tab + cwd) are snapshotted
when the socket closes, on `pagehide`/`beforeunload`/hidden, and every 60 s for
the active tab. Read it from the recovery panel (**Read history saved on this
device**) or the welcome wizard when the desktop cannot be reached; entries are
copyable, and "Forget all" clears it. Nothing leaves the browser; no tokens are
stored with it. `navigator.storage.persist()` is requested best-effort.

## Cloud account (optional "find my desktop")

`server/src/cloudAccount.js` is an OPTIONAL account layer lifted from an earlier
app's structure (Supabase Auth + one row per identity behind RLS, off until
configured): the desktop signs in (sidebar **ACCOUNT** widget, or
`SOA_CLOUD_URL` + `SOA_CLOUD_ANON_KEY`) and keeps ONE `soa_instances` row per
install current with its doors — tunnel URL, LAN URLs, the pairing token
(switchable), `password_required` — republished on change and every 10 min as
a heartbeat. The phone caches the project's public half from `/api/ping`, and
when the QR and the tunnel are both gone it signs in to the same account
(welcome screen / reconnect overlay → **FIND MY DESKTOP**), lists the installs,
and hands the chosen one to the ordinary pairing flow. Nothing is ever read
back into the daemon; the pairing PASSWORD is never published; no service key
exists (the daemon holds a user refresh token, 0600, in
`cloud-account.json`). Schema: `deploy/supabase/soa_instances.sql` (run once
in the project's SQL editor). Design + setup: `docs/cloud-account.md`.
Routes: `/api/cloud/{status,config,signin,signout,settings,publish}`.

## Agent context handoff (Claude ↔ Codex)

When one provider runs out of usage, the work in that tab can move to the other
without starting cold. `server/src/agentHandoff.js` folds what is already on
disk — open Claude Code to-dos, the canvas NEXT STEPS + ARTIFACTS, the last
prompts and replies from the Claude transcript OR the Codex rollout, and the
last screen of the terminal — into ONE provider-neutral markdown document,
`~/.soa-web-local/handoff/<tabId>.md` (+ `.json` sidecar; last 10 copies under
`handoff/history/`). The supervisor saves one AUTOMATICALLY at the usage-limit
banner (`limited` detection → `autoSave`), so the context is captured the
instant the provider stopped; it never switches on its own.

```bash
soa-handoff save [id] | show [id] | status [id]
soa-handoff switch <id> --to codex     # or --to claude
```

The CONTEXT panel's HANDOFF band has SAVE NOW and SWITCH TO CODEX/CLAUDE (with a
confirm). A switch saves, quits the running TUI in the SAME tab (Ctrl-C ×2),
re-labels the tab for the new agent (persisted, so a restart relaunches the
right one), clears the old limit episode + auto-resume, and launches
`codex '<prompt>'` / `claude '<prompt>'` with a prompt that points at the file.
Routes: `GET|POST /api/tabs/:id/handoff`, `POST /api/tabs/:id/handoff/switch`.
Read-only against `~/.claude` / `~/.codex`, no credentials touched; works with
either directory missing. Design: `docs/agent-handoff.md`. Server side needs a
daemon restart to take effect.

## Terminal history across reloads (rendered replay)

Since 2026-09-29 a browser reload replays each tab's RENDERED history, not
the last 256 KiB of raw PTY bytes. `server/src/tabHistory.js` keeps a headless
xterm per tab (`@xterm/headless`, 3000 rows, `SOA_WEB_HISTORY_LINES`; `0` =
raw ring only) fed by `Tab.record()` alongside the raw ring; `tabMgr.scrollback(id)`
now returns a serialised snapshot (text + SGR, soft wraps re-joined, cursor +
DEC modes restored) plus any bytes xterm has not parsed yet, so the replay is
exact and small (a TUI's repaint churn overwrites in place instead of flushing
the buffer — measured: 325 KB of agent output → 7 KB replay that starts at line 1,
where the old ring held only the final screen). The raw ring stays for the
stream parsers (`tab.scrollback.snapshot()`), `scrollback.json` persists the
rendered form (256 KiB cap), the client buffer is 3000 rows / 512 KB replay cap
(`web/public/assets/app.js`). Cost: ~12 bytes per cell, ≈6 MB per tab at 160 cols.
Tests: `server/test/tabHistory.test.js`; the ring-mechanics tests pin
`SOA_WEB_HISTORY_LINES=0`. Needs a daemon restart to take effect.

## Token usage widget (official quota)

The sidebar TOKEN USAGE rings come from the separate quota service
(`server/src/usageQuota.js`, launchd `app.s0a.usage-quota`, `:4011`, proxied to
the browser as `/preview/4011/api/usage-quota`; restart it alone with
`launchctl kickstart -k gui/$(id -u)/app.s0a.usage-quota` — it never touches
the PTYs). Claude (`claudeQuota.js`) merges two sources newest-first: a LIVE
60 s poll of the official usage endpoint using the Claude Code OAuth credential
already in the keychain (read-only, in memory, never logged; opt out with
`SOA_QUOTA_OAUTH=0`) and the status-line records the
`~/.claude/hooks/soa-usage-statusline.cjs` hook writes to `claude-quota/*.json`.
Before 2026-09-29 only the hook fed it, so an idle fleet showed "Cached · 2h ago"
and a session window that had expired into "Not reported". Codex
(`codexQuota.js`) polls `codex app-server` every 15 s; its plan may report only a
weekly window. The widget draws an unreported window as an empty 0% ring with the
caption "Not reported" (never hides a ring — except a RETIRED 5h window, see
weekly-first below). Layout (user directive 2026-09-29):
BOTH providers on ONE row (`.usage-dials` 2 columns, 46 px rings, labels `5H`/`7D`),
each card with a burn line (local 1-minute token rate from the activity
collectors' `series`) and a range line (time to 100% at the quota service's
recent `pace`, `server/src/quotaPace.js`). Two front ends serve this widget: the
install (`~/.soa-web/web/public`, what `:4010` serves) and the public SPA at
`www.s0a.app` (a Vercel prebuilt deploy: `vercel deploy --prebuilt --prod` from a
staging dir holding `.vercel/output/static`; the last one was
`/private/tmp/soa-burn-range-20260929/public`). They have diverged, so keep the
usage widget identical in both or phone and desktop show different layouts.
Tests: `server/test/claudeQuota.test.js`.

**Weekly-first (2026-10-30).** Anthropic is retiring Claude's 5-hour session
limit (`/usage` shows only "Current week (all models)"); Codex already reports
weekly only. The feed contract (`/api/usage-quota` → `data.<provider>`):
`primaryWindow: 'weekly'` always; `windows.session` may be null;
`windowStatus.session` ∈ `reported` | `not-reported` | `retired`. Claude reads
`retired` when the NEWEST report (last OAuth payload vs newest status-line
record) carries no `five_hour` at all; a `five_hour` that is present but whose
`resets_at` has passed is never shown as current (`not-reported`), and a poll
outage alone never retires it. `SOA_QUOTA_CLAUDE_SESSION=off` forces `retired`,
`=on` never retires it (default auto; echoed as `sessionMode`). `quotaPace.js`
reports `{state:'retired'}` for a retired window. Range reads the WEEKLY pace
(a still-reported 5h window that would run out sooner is mentioned in its
tooltip); Burn stays the local 1-minute token rate. Quota-service code — live once `app.s0a.usage-quota` is
kickstarted (done 2026-10-30). **Install only so far:** the public
`www.s0a.app` build still carries the 5h-first `widgets.js` (session outer,
four cost rows, Range on the soonest window). It tolerates the new feed (every
field is optional-chained; a retired session just reads "Not reported" and
`pace.session = {state:'retired'}` is filtered out of Range), but the two
front ends now differ until the public build is updated and deployed.

## First open on a tablet / second computer (pairing instead of installing)

The welcome gate (`web/public/index.html`, pre-paint) and `isPhone()` in
`assets/app.js` decide who gets the phone-style companion welcome (camera
scan → pair) and who gets the desktop install wizard. Since 2026-09-30 the test
is a **touch-only pointer at any width** (`pointer: coarse` + `hover: none`)
plus the iPadOS tell (`navigator.platform` "Mac" with `maxTouchPoints > 1` —
iPadOS asks for the desktop site by default and reports a Mac user agent),
not "viewport ≤ 820 px": an iPad Air/Pro used to fall through to the wizard,
which had nothing to scan with. On a wide touch screen the companion welcome
shows an "Open as: Full dashboard / Phone companion" switch (default: full
dashboard → this page with `?backend=&t=`, the deep link the QR carries for a
second computer; phones keep going to `/m/`). The desktop wizard's step 1
gained a "Scan its QR code / paste the pairing link" block (`.wiz-pair`) that
reuses `/m/qrscan.js`, so a laptop or a tablet stuck on the desktop site can
still pair. Strings live in the wizard `DICT` (`wiz_pair_*`, five languages).
Same files in both front ends (install + `www.s0a.app`).

## Desktop theme packs (macOS 27 · Windows 11 · Neumorphism)

`web/public/assets/desktop-packs.css` paints the three desktop design packs
(`data-ui` = `macos27` / `windows11` / `neumorphism`; the shell owns every
control and layout, the packs only paint). Since 2026-09-29 each one is matched
to its real counterpart, not to the other two (user directive: "identical to
their original counterparts"):

- **macOS 27** — the Tahoe line: traffic lights (decorative, `.brand::before`),
  a Liquid Glass toolbar of capsules (backdrop blur + specular rim), a vibrancy
  sidebar of white inset-grouped cards, SF Pro, window `#ECECEC` / dark `#282828`,
  systemBlue `#007AFF` / `#0A84FF`, NSSwitch 26 × 15 that turns **blue** (not iOS
  green), overlay scrollers, Terminal.app "Basic" (`#FFFFFF` / `#1E1E1E` + its ANSI).
- **Windows 11** — WinUI 3 / Fluent: Mica (`#F3F3F3` / `#202020`, painted
  `fixed` on `.stage`/`.topbar` so panes are transparent), the Windows Terminal
  tab strip attached to the title bar (8 px top corners) — the painted caption
  buttons were removed 2026-10-03 at the user's request (they looked clickable
  and weren't); don't re-add them — Settings cards at 4 px,
  NavigationView items with the 3 × 16 accent pill, buttons with the darker bottom
  edge, text boxes with the accent underline, ToggleSwitch 40 × 20, thin scrollbar
  rail that widens on hover, accent `#005FB8` / `#60CDFF`, Segoe UI Variable with
  self-hosted Open Sans (`vendor/fonts/open-sans-latin.woff2`, Matteson's open
  sibling of Segoe) as the fallback; terminal "Campbell" (dark) / "One Half Light".
- **Neumorphism** — Soft UI: one slab `#E0E5EC` (dark `#2C3038`) lifted or
  pressed by the canonical `#A3B1C6` / `#FFFFFF` dual shadows (9/16 cards, 5/10
  controls, inset 3/6 fields, 8/16 for the terminal well), pills, embossed
  dividers, **no strokes anywhere**, Nunito (`vendor/fonts/nunito-latin.woff2`).

The xterm palettes live in `theme.js` (`TERMINAL_APP_BASIC`, `WT_CAMPBELL`,
`WT_ONE_HALF_LIGHT`); pack captions in `design-packs.js`; picker miniatures at the
top of `desktop-packs.css`. The usage rings keep the shared one-row layout. The
terminal frame is only painted, never re-sized (the refit ResizeObserver watches
`.terms`, not `.term`). Both front ends (install and the `www.s0a.app` Vercel
build, see above) must carry the same files. Cache-bust tag: `desktop-packs-<date>`
on `desktop-packs.css`, `design-packs.css`, `app.js` (index.html), and the
`theme.js` / `settings.js` / `design-packs.js` imports.

### One health ring per provider (2026-09-30)

Each provider is ONE illustration, not two gauges: concentric rings in a single
`<svg class="usage-ring">` — weekly outside (r=44, the PRIMARY window since
2026-10-30), session inside (r=31) while the provider still reports one, a
real gap between them, rounded caps. The readings sit INSIDE the stack
(`.usage-legend`, absolutely positioned at `inset: 27%`, one `.usage-metric` row
per window: window label left, percentage right, each coloured to the ring it
reports) so the gauge is one object and costs no extra height — user directive
2026-09-30, after a legend-beneath version was tried and rejected. The interior
is tight, so the rows run at line-height 1 with no colour dot and the gauge is
92 px. If you change the radii or the type size, re-check that the row corners
clear the inner stroke: clear radius = (r_inner − stroke/2)/100 × gauge width.
An unreported window keeps its EMPTY track (`.usage-ring .ring.none .val`
hides only the value arc, not the whole group), so a provider missing one quota
still reads as the same two-ring object instead of a single ring.

**Retired 5h window → one ring (2026-10-30).** When `windowStatus.session` is
`retired`, the card is the weekly ring ALONE (`.usage-gauge[data-layout=
"single"]`): no empty inner track, no 5H row, no "Not reported" caption, and
the reading sits larger in the middle. A provider that merely does not report
a session window (Codex) follows its neighbour (`_cardLayout` in `widgets.js`),
so the two cards stay the same object side by side — both two-ring while
Claude still has a 5h window, both one-ring once it is gone. The faint
projection arc (`proj`, `.over` past 100%) is on the weekly ring: the week
would run out before it resets at the recent pace — the same straight-line
pace Range uses. It is NOT the fleet's THROTTLE verdict: `soa-weekly-guard.cjs`
blends that pace (next ~5 h) with the week-to-date average and also throttles
at ≥95% used, so the arc can read `.over` on a short burst while the guard says
ok, and vice versa. Cache-bust tag: `weekly-quota-20261030` on `sidebar.css`,
`app.js` (index.html), the `widgets.js` imports in `app.js` + `app-wc.js`, and
the `app-wc.js` imports. Static — live on reload.

Three refinements live with it: the window label is a caption
(`--soa-accent-dim`) and only the percentage carries the ring colour, so each
row reads value-first; the inner arc's fill transition is delayed 140 ms so the
pair resolves as one gauge rather than two racing bars; and at >=95% the arc
breathes (`@keyframes soa-ring-crit`) so a quota about to stop the work is
legible without separating red from yellow. Both motions are off under
`prefers-reduced-motion`, and a `forced-colors` block keeps the ring two-tone
(`GrayText` track / `Highlight` arc) — SVG stroke colour is not auto-forced, so
without it the gauge flattened into one shape in high-contrast mode.

**This regressed once because the two front ends forked.** The public
`widgets.js` was a different build that created one `.usage-gauge` PER metric
inside the window loop, so `sidebar.css`'s concentric rules matched no markup
and the site showed four flat rings. Neither file was a superset: the install
had the dual gauge, the public had tooltip copy explaining how each number is
derived. The merge kept both (`patch-tooltips.cjs`). Keep `widgets.js` and the
`usage-*` rules in `sidebar.css` identical in both trees. Cache-bust tag:
`health-ring-20260930` on `sidebar.css` (index.html) and the `widgets.js`
imports in `app.js` + `app-wc.js`.

### Spend on the card (2026-10-01)

Three rows under Burn and Range — `COST 5H` · `TODAY` · `7D` (two —
`COST TODAY` · `7D` — once the 5h window is retired, see below) — built by
`_costFor(src, activity)` in `widgets.js` from `block.cost` (only while
`block.active`; outside a live block 5H reads `—`, never 0, which would imply
the window was free), `today.cost` and `week.cost`.

**It is an estimate at API list prices, not a bill** — a subscription does not
charge these amounts and other devices are not counted. The tooltip says so
outright and the values keep the `≈`; preserve both on any rewrite. Codex
reports a percentage quota and NO cost, so all three rows read `—` (or the
single-value credits form when `credits.has_credits` is set) — never
synthesise a figure for it. Both providers keep the same three rows even
though codex can never fill them: the cards sit side by side and unequal
drive heights knock them out of alignment.

Layout notes, each one load-bearing at ~100 px card width: a 3-column grid
clips (cells land at ~21 px, `≈$1.3k` needs ~38), so it is one row per window,
label left / figure right, matching Burn and Range. The strip spans both
tracks of `:root[data-ui] .usage-drive > div` (`grid-column: 1 / -1`), and the
standalone "Cost" heading is hidden in grid mode — the first row's label
carries it — which needs a `:root` prefix to out-specify
`:root[data-ui] .usage-drive-label`. `_fmtUsdTight` drops cents above $10 and
collapses thousands to `k` for the card only; tooltips keep `_fmtUsd`. The 5H
value turns `--soa-yellow` past `HOT_COST.block` ($20), the same threshold
`soa-usage-alert` and the TOP SESSIONS highlight use.

**Block row removed when the 5h window is retired (2026-10-30).** The 5H row
shows only while every card on screen is two-ring (`_blockRowShown`: Claude's
layout is `dual`, and Codex's too once Codex is shown — Codex has no session
window of its own but follows Claude's layout); otherwise it is hidden on BOTH cards so the drives keep the
same height, and `TODAY` takes the heading (`Cost today`). The Claude detail
then leads with today's activity instead of the 5h block, and TOP SESSIONS
ranks by today.

## Deploy model

The production instance is the **consolidated daemon**: launchd label
`app.s0a.web.local`, port `:4010`, code `~/.soa-web/server/src`, static
`~/.soa-web/web/public`, state dir `~/.soa-web-local` (`SOA_WEB_STATE_DIR`).

Edit this repo (your dev checkout), then mirror changed files
to the install dir (`~/.soa-web`) — that is the code the live daemon runs (it
reads code only at startup). Static client files (`web/public/**`) take effect
on reload (bump the SW `VERSION` in `web/public/m/sw.js`). Server changes
(`server/src/**`) need a restart: run **`scripts/soa-restart`** (not a raw
`kill`/`kickstart`). It snapshots each tab's agent + session id into
`session-hints.json`, kickstarts the label (SIGTERM → the shutdown flush),
waits for the new pid and the restore's audit, then `POST /api/fleet/repair`s
any tab on the wrong agent or thread; exit 0 all ok, 2 mismatches left, 1 the
restart failed, 3 restarted but no audit. `--dry-run` prints the snapshot only,
`--no-repair` skips the repair. Run from a tab, it detaches and exits 0 at
once: the real outcome is in `<state>/soa-restart.last.json` (log
`<state>/logs/soa-restart.log`). For a manual restart, `soa-agents hints`
writes the same snapshot by hand: the next boot applies those live
conversation ids once (≤30 min old, matched by position + cwd), so a daemon
whose remembered ids went stale can't resume the wrong threads. Tabs
and tunnel re-adopt. The tunnel URL is persisted to `~/.soa-web-local/tunnel.json` (the
**state dir**, not `~/.soa-web`) and re-adopted across restarts, so it stays
stable.

## Self-healing (no more manual restores)

The supervision plists are tracked in `deploy/launchd/` in the **canonical
repo** (`<dev-checkout>/deploy/launchd/`; the install dir
`~/.soa-web` has no copy, and the daemon's own `app.s0a.web.local.plist` lives
only in `~/Library/LaunchAgents`). Layers of supervision (all `gui/501`
launchd jobs):

1. `app.s0a.web.local` itself has unconditional **`KeepAlive = true`** — any
   exit → restart in ≤10s. On restart the daemon re-adopts the tunnel +
   persisted tabs.
2. `com.soa-web.watchdog-4010` — every 60s runs `scripts/soa-watchdog`: pings
   `:4010` and `kickstart -k`s `app.s0a.web.local` if it's **hung or down**
   (the case KeepAlive can't see). It is load-tolerant — it re-probes over
   ~30-65s before acting (`SOA_WATCHDOG_PROBES`); while the HOST is
   overloaded (load1 ≥ 4 × ncpu) it keeps waiting, up to
   `SOA_WATCHDOG_LOADED_MAX_S` (180 s), as long as the daemon still gets CPU
   (3 probes with no CPU progress = hung), so a load-starved (not dead)
   daemon isn't restarted — and runs with
   `SOA_WEB_MANAGE_TUNNEL=0` so it never touches the tunnel. Before it
   SIGTERMs a hung daemon it runs `soa-restart --hints-only` (writes
   `session-hints.json` from the process table, so the next boot resumes every
   tab exactly even if the daemon never flushes), then gives it
   `SOA_WATCHDOG_TERM_GRACE` (45 s, was 8) to save its tabs before
   `kickstart -k`. Why: 2026-11-25 23:19, at load ~350 the daemon was
   SIGKILLed 8 s after SIGTERM with no hints and 26 tabs came back guessed
   (`~/.s0a-local/logs/incident-2026-11-25-fleet-lost-on-restart.md`).
3. `com.soa-web.manager-watchdog-4010` — every 90s ensures a manager tab
   exists (resumes a wedged one, respawns it if missing).
4. `com.soa-web.channels` — every 60s owns/heals the public tunnel
   (provider-agnostic: it has switched between cloudflare and ngrok) and
   persists the active channel (`tunnel.json`/`channels.json` in the state
   dir). **Stable URL (no churn):** by default it mints *ephemeral* quick
   tunnels, so the public URL rotates on every restart (a phone bookmark dies).
   To pin a FIXED URL, run **`soa-tunnel-setup`** once — a per-install,
   provider-agnostic config (`tunnel-config.json` in the state dir) that works
   for **any** user with **their own** free tunnel: `soa-tunnel-setup ngrok
   --domain <your>.ngrok-free.app` (a free ngrok account's one reserved
   subdomain — no domain of your own needed) **or** `soa-tunnel-setup cloudflare
   --hostname <host>` (a named tunnel on a domain you delegate; wraps
   `soa-named-tunnel-setup`). The healer then PREFERS that fixed door
   (`ch_ngrok` runs `ngrok http … --domain=…`; `ch_named` for cloudflare),
   upgrades a rotating door to it, and never churns under it. `soa-tunnel-setup
   status|disable` to inspect/revert. Note: the real healer log is
   `~/.soa-web-local/logs/channels.log` (state dir) — **not**
   `~/.soa-web/logs/channels.log`, a stale pre-`SOA_WEB_STATE_DIR` leftover.
5. `com.soa-web.heartbeat` — every 600s produces the fleet blocker digest.
6. `com.soa-web.nudge-stale-4010` — every **900s (15 min)** runs
   `scripts/soa-nudge-stale` (FLEET-CONTINUE): keeps the whole fleet moving.
   Finds PARKED tabs (idle/done/attention/stuck) that still carry an UNFINISHED
   Claude Code todo list — todo state read from the on-disk task store, **not**
   the terminal: per tab cwd → newest `~/.claude/projects/<enc(cwd)>/<sid>.jsonl`
   → `~/.claude/tasks/<sid>/*.json` (one file per task, `status`
   pending|in_progress|completed), reliable even after the widget scrolls off.
   Then: a tab that just stopped → types `continue`; a tab **waiting on a
   decision** (attention/stuck, or a question in its tail) → a fast headless
   `claude -p` (haiku) reads its context + todos and **AUTONOMOUSLY makes the
   best call**, typing the answer in (a digit for numbered menus). It does NOT
   escalate to the user (per standing directive — see memory
   `fleet-autonomy-decide`). Guardrails: prefer safe/reversible actions; never
   auto-authorize spending money, deleting data, or destructive deploys, and for
   human-only secrets (API keys/logins) tell the agent to proceed with all
   non-blocked todos and defer that item. Skips manager tabs + caller; ~14m
   per-tab cooldown; a tab making NO progress backs off to hourly (never
   abandoned). Log: `~/.soa-web/logs/nudge-stale.log`.
7. `com.soa-web.usage-alert` — every 120s runs `scripts/soa-usage-alert`: polls
   `/api/claude-usage` (loopback, no auth) and pushes the user when a SINGLE
   session is "using too much token" — heavy today (≥ $60), suddenly burning
   fast (cost-**velocity** ≥ $1.5/min, derived by diffing successive polls; the
   piece the stateless snapshot engine lacks), or — only while a 5h window is
   still reported — leaning hard in the active 5h block (≥ $20 est.). Since
   2026-10-30 it also pushes once per provider per 6 h (`SOA_USAGE_WEEK_COOLDOWN`;
   re-fires when used% rises `SOA_USAGE_WEEK_STEP`=10 points) when the WEEKLY
   quota is projected to run out before its reset (`soa-weekly-guard.cjs`, the
   same verdict as `soa-sessions usage`; off with `SOA_USAGE_WEEK_ALERT=0`).
   Edge-triggered with a 30-min
   per-session cooldown (never spams), re-fires on a 2× escalation, resets on a
   new block. Correlates each Claude session → tab (`#N title`) via `/api/tabs`.
   Delivers via `soa-notify` (ntfy OS push) + in-app CHAT, as ONE digest push
   (top `SOA_USAGE_DIGEST_TOP`=3 sessions, then "+k more"), at most one per
   `SOA_USAGE_DIGEST_GAP` s (600); alerts held by the gap, left unnamed, or
   deferred by the push budget stay due for the next digest. Read-only over
   loopback — never touches the daemon/tabs/agents; **no restart needed**.
   Thresholds env-tunable (`SOA_USAGE_BLOCK_COST`/`_TODAY_COST`/`_BURN_COST`/
   `_COOLDOWN`). The dashboard TOP SESSIONS widget flags the same sessions with a
   ⚠ red row. Log: `$SOA_WEB_STATE_DIR/logs/usage-alert.log` — on the live
   install `~/.s0a-local/state/logs/usage-alert.log` (its launchd stdout/err stay
   in `~/.s0a-local/logs/`; legacy `~/.soa-web/logs/` only when the env is unset,
   and stops updating after the deploy; soa-usage-throttle likewise).
   **Shared push budget:** `soa-notify` allows `SOA_NOTIFY_BUDGET` (4) pushes per
   `SOA_NOTIFY_BUDGET_WINDOW` s (600) across every SoA script, and on an ntfy 429
   opens a breaker (Retry-After, else 5 → 15 → 30 min) that `soa-doors` honours
   too. A held-back push exits **75** and callers log "push deferred (rate
   limited)" and retry later (soa-health re-queues it, soa-version-nag skips its
   SEEN stamp); the `--also-msg` CHAT copy still goes out. The budget fails open
   (a corrupt state file is dropped), and a network error gives its slot back. State:
   `$SOA_WEB_STATE_DIR/.push-budget.json`.
8. `com.soa-web.fleet-loop` — a PERSISTENT daemon (KeepAlive, not a timer) running
   `scripts/soa-fleet-loop`: blocks on `soa-sessions watch` (≈0 CPU between events)
   and reacts the INSTANT a session changes state — the always-on complement to the
   manager AGENT's event loop (works even with no manager alive) and to the timer
   watchdogs. SAFE BY DEFAULT: journals every event (the only persistent fleet-event
   log) + notifies you on `limited` (an agent hit its cap and stopped) and an
   unexpected `exited` (a working agent's process died), each with a 30m per-tab
   cooldown; skips the manager tab; NEVER interrupts a working agent or stops
   anything. Immediate high-context `/compact` of PARKED tabs is OPT-IN
   (`SOA_FLEETLOOP_COMPACT=1` in the plist; usage-throttle otherwise owns compaction).
   Kill switch `SOA_FLEETLOOP_ENABLE=0`; dry-run `SOA_FLEETLOOP_DRY=1`. On a watch-
   stream end launchd restarts it (5s sleep guards against hot-looping). Log:
   `~/.soa-web/logs/fleet-loop.log`.
10. `com.soa-web.fleet-restore-4010` — every 60s runs
    `scripts/soa-fleet-restore-watch`: self-recovery for a fleet **collapse**. The
    daemon's boot-resume rehydrates on restart, but a boot race (a fresh client
    binding before rehydrate) or a reconcile that fails to stick can leave the
    daemon **healthy yet holding only the lone default tab** while the real fleet
    is gone — "all tabs gone" (2026-08-06, and again 2026-08-14: `boot-resume[1]:
    no saved tabs on disk` logged while `tabs.json.lastgood` + `scrollback.json`
    still held 16 tabs). The other supervisors watch liveness/context/usage; none
    watched "healthy daemon, fleet vanished" — so a collapse sat until the user
    noticed. This closes that gap: it compares the LIVE fleet (`/api/tabs`,
    loopback) against `tabs.json.lastgood`, and when the daemon is up + answering
    but the live fleet has collapsed to ≤1 tab while lastgood holds a real fleet
    (≥2, **not** `closedByUser`), it runs `soa-restore-fleet` (respawns each
    project tab + `claude --resume`) and pushes the user. SAFE: never touches the
    daemon (liveness stays watchdog-4010's job); only respawns already-known
    project cwds via the idempotent restore (skips open cwds). **Debounced** (the
    collapse must persist ~45s across two checks), **boot-window-gated** (ignored
    until the daemon is >90s old, so a mid-rehydrate blip is left alone), and
    **cooldowned** (10m between restores). Kill switch `SOA_FLEET_RESTORE_ENABLE=0`;
    dry-run `SOA_FLEET_RESTORE_DRY=1`. Its log also captures the exact live/lastgood
    state at each collapse — the forensic trail to pin the daemon-side root cause.
    Log: `~/.soa-web/logs/fleet-restore.log`. (Time Machine gained the browser-side
    complement the same day: snapshots now record per-tab cwd, and Restore reopens
    closed terminals at their project folder + `claude --continue` via the
    cookie-authed tab API — works from mobile.)

The old `:7332` jobs (`com.soa-web.server`, `com.soa-web.watchdog`,
`com.soa-web.manager-watchdog`) were retired on 2026-06-28 (their logs end
then; the `-4010` replacements were installed minutes later) and are
launchctl-**disabled**; their plists remain in `~/Library/LaunchAgents` but
must **not** be re-enabled. To stop the daemon by hand, bootout
`com.soa-web.watchdog-4010` **first** (else it revives the daemon). Action
logs: `~/.soa-web-local/logs/watchdog.log` (watchdog) and
`~/.soa-web/logs/heartbeat.log` (heartbeat).
