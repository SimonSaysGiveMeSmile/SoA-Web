# Agent notes and terminal input

Previously, `soa-sessions send 6 "..."` wrote the message into tab 6's terminal
and pressed Enter. The Sunday feature agent used this command for coordination,
so its notes appeared in Codex as if the user had typed them. The terminal's
automation divider could be repainted by the TUI and did not separate input.

For calls originating inside a SoA session (`SOA_WEB_TAB` is a positive tab ID),
`send`, `say`, `btw`, and `broadcast` now default to a local inbox. The CLI reads
the session list to resolve recipients and appends an attributed agent note to
the existing `soa-bus` direct-message file. It never requests terminal input for
these deliveries. Failed resolution or storage does not fall back to typing.

Read your inbox with `soa-sessions inbox`, or another tab's inbox with
`soa-sessions inbox 6`. `--since <epoch milliseconds>` filters the most recent
50 notes; `--json` returns the records. Existing `soa-bus inbox` readers remain
compatible. Notes persist locally and do not wake, submit to, or interrupt the
recipient. Agents should check their inbox at task boundaries when coordinating.

The user can choose the delivery mode:

```sh
soa-sessions message-mode          # current mode
soa-sessions message-mode inbox    # default: store labelled notes
soa-sessions message-mode block    # reject session-originated CLI notes
soa-sessions message-mode terminal # explicitly restore the old typing behavior
```

The policy is `agent-message-policy.json` under `SOA_WEB_STATE_DIR`, otherwise
the existing `~/.soa-web-local` directory, otherwise `~/.soa-web`. Invalid or
absent policy defaults to `inbox`. Notes use `SOA_BUS_DIR` when set, otherwise
`a2a/dm/<recipient ID>.jsonl` within that state directory. Each accepted note is
at most 12,000 UTF-8 bytes; reads examine at most the last 1 MiB of a file.

This is a CLI delivery preference, not a server-wide input restriction. Direct
API clients, browser typing, explicit goal/resume controls, meeting relays,
schedules, and supervisors without `SOA_WEB_TAB` retain their existing behavior.
Agents must not use those paths to bypass the user's preference for peer notes.
Already submitted or queued terminal text is not removed by this change.

Install `scripts/agent-inbox.cjs` alongside `scripts/soa-sessions`. New CLI
invocations pick up the change immediately; no terminal daemon restart is needed.

Validation: `node --test scripts/test-agent-inbox.cjs`. The tests execute the
actual CLI against a disposable HTTP stub and inbox, covering note attribution,
complete text, cohort filtering, invalid selectors, blocked delivery, concurrent
appends, inbox reads, unavailable servers/storage and explicit legacy behavior.
They never connect to a live terminal. Set `TEST_SOA_SESSIONS` to an installed
CLI path to run the same checks on that installation.
