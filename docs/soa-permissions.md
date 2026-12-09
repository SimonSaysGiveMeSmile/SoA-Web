# soa-permissions — what Son of Anton is allowed to do, read-only

`scripts/soa-permissions` answers one question for the dashboard's
**PERMISSIONS** panel and the phone's **⋯ → Permissions** sheet: which of the
permissions SoA holds or relies on are switched on right now, for the parts the
daemon's own API cannot see — launchd jobs that act on your behalf, the Claude
Code and Codex permission modes, the sibling services a paired device can
reach, the tunnel door and the push notifier.

It is a standalone loopback service (`127.0.0.1:6086`), reached by browsers
through the daemon's authed `/preview/6086/` proxy, so it needs **no daemon
restart**, no sudo and no new macOS permission. It is **read-only**: GET and
HEAD only, no mutating route, so there is no action token. Every control the
panel offers goes through a daemon endpoint that already exists; rows whose
setting lives in another tool (launchd jobs, Claude/Codex settings files) only
show status and "How to change" steps. The service never writes any settings
file, its own included.

## Running it

```bash
nohup node scripts/soa-permissions serve >/dev/null 2>&1 &     # by hand
cp deploy/launchd/com.soa-web.permissions.plist ~/Library/LaunchAgents/ &&
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.soa-web.permissions.plist
launchctl bootout gui/$(id -u)/com.soa-web.permissions                  # stop the job
```

Loading the job touches neither the daemon (`app.s0a.web.local`) nor the
tunnel. Log: `~/.soa-web-local/logs/permissions.log` (startup and refusals
only; no payload is ever logged).

## HTTP API

| Route | What |
|---|---|
| `GET /health` | liveness; direct loopback only (a request carrying any proxy header is refused) |
| `GET /permissions` | the payload below; cached 10 s, `?fresh=1` rebuilds it |
| `GET /` | a small read-only debug page showing the same payload |
| anything else | `405` (`POST`, `PUT`, `OPTIONS` …) or `404` |

Request guard (identical to soa-health): a loopback peer, a loopback `Host` for
this port (DNS-rebinding guard), and a cross-site request only when its
`Origin` is the public front end **and** it arrived through a forwarding proxy
the daemon treats as an internet caller (`cf-connecting-ip`, `x-forwarded-for`,
`x-real-ip`, `forwarded`). The service sends no CORS headers of its own; the
daemon in front answers CORS for its allowlisted origins and has already
required the pairing token (and the password unlock, when one is set).
`viewer.proxied` is `true` when the request carries one of those forwarding
headers, so the panel can disable controls that would cut the viewer's own
connection.

## Payload

```json
{ "ok": true, "version": "1.0.0", "generatedAt": 1793731745758,
  "viewer": { "proxied": false },
  "services": [{ "port": 6081, "name": "Mac control", "label": "com.soa-web.desktop-remote", "up": true }],
  "remote": { "input": { "path": "direct", "reason": "" }, "capturing": false, "frames": 0, "captureError": null },
  "health": { "enabled": true, "mode": "notify" },
  "tunnelDoor": { "fixed": false, "provider": null, "source": null },
  "claude": { "mode": "default", "allow": 3, "deny": 0, "ask": 0, "skipDangerousPrompt": false },
  "codex": { "approvalPolicy": "on-request", "sandboxMode": null },
  "supervisors": [{ "label": "com.soa-web.nudge-stale-4010", "installed": true, "loaded": true, "running": false,
                    "disabled": false, "lastExit": 0, "flags": {}, "status": "attention", "caption": "decides for you" }],
  "notify": { "configured": true, "provider": "ntfy", "serverHost": "ntfy.sh" },
  "quota": { "oauthPoll": "on" },
  "selfUpdate": { "installed": true, "loaded": true, "enabled": true },
  "errors": [{ "source": "service:6083", "error": "down" }] }
```

Every field may be `null`. A source that fails becomes `null` plus an
`errors[]` entry naming the source and a short code (`ENOENT`, `EACCES`,
`EBADJSON`, `ETIMEDOUT`, `down`, `http 500`) — never a message or a path. One
failing source never fails the response.

| Field | Source (read-only, 2 s timeout each) |
|---|---|
| `services[]` | `GET 127.0.0.1:<port>/health` for 6081 Mac control, 6082 dictation, 6083 MCP, 6084 system health, 6085 artifact library, and `/api/usage-quota` on 4011 — up/down only |
| `remote` | the 6081 body: `input.path`, `input.reason`, `capturing`, whether frames > 0, a capture error clipped to 120 chars |
| `health` | the 6084 body: `enabled`, `mode` |
| `tunnelDoor` | `<state>/tunnel-config.json` (provider + whether a fixed door is set), else a cloudflared named-tunnel config with an ingress `hostname:` |
| `claude` | `~/.claude/settings.json`: `permissions.defaultMode`, the **counts** of `allow` / `deny` / `ask`, `skipDangerousModePermissionPrompt` |
| `codex` | `~/.codex/config.toml`: top-level `approval_policy` and `sandbox_mode` only (a value under a `[table]` is not the default) |
| `supervisors[]` | `launchctl print gui/<uid>/<label>` (state, pid, last exit code), one `launchctl print-disabled gui/<uid>`, `installed` = the plist exists in `~/Library/LaunchAgents`, `flags` = whitelisted `EnvironmentVariables` via `plutil -extract` |
| `notify` | `<state>/notify.json` (or `SOA_NOTIFY_TOPIC`): configured?, provider, the server's host |
| `quota`, `selfUpdate` | derived from the `app.s0a.usage-quota` and `com.soa-web.selfupdate` rows (`SOA_QUOTA_OAUTH=0` → off, `SOA_UPDATE_ENABLE=0` → off) |

Jobs listed: the daemon's supervisors (`automations.js` `SUPERVISOR_LABELS`)
plus `com.soa-web.fleet-restore-4010`, `com.soa-web.selfupdate`,
`com.soa-web.permissions` and `app.s0a.usage-quota`. The retired `:7332` jobs
are never listed. Supervisor `status`: `off` when not loaded (caption
`disabled`, `not installed` or `not loaded`), `attention` when the last exit
code is non-zero or for `nudge-stale-4010` (it answers agents' questions on
its own), else `on`.

## What never leaves the process

- Pairing tokens, unlock tokens, OAuth credentials, cloud tokens — none of
  these sources are read at all.
- The ntfy topic (only `configured`, the provider and the server host).
- Tunnel hostnames, domains and authtokens (only the provider and `fixed`).
- Claude allow/deny/ask rule strings and every other `settings.json` key
  (hooks, env, apiKeyHelper …) — only the mode and the counts.
- Any plist environment value except these flags, each ≤16 chars of
  `[A-Za-z0-9_.-]`: `SOA_FLEETLOOP_COMPACT`, `SOA_FLEETLOOP_ENABLE`,
  `SOA_THROTTLE_WEEKLY`, `SOA_THROTTLE_EFFORT_ENABLE`, `SOA_UPDATE_ENABLE`,
  `SOA_FLEET_RESTORE_ENABLE`, `SOA_QUOTA_OAUTH`, `SOA_QUOTA_CLAUDE_SESSION`,
  `SOA_USAGE_WEEK_ALERT`. `launchctl print` lists the job's environment; only
  the state, pid and exit-code lines are parsed.
- Any sibling service's body beyond the fields named above.

Two layers enforce it: `buildPayload()` copies named fields into a fresh
object, then `redactPayload()` rebuilds the result from a fixed schema
(unknown keys dropped) and replaces any string that contains a secret value
the build saw (topic, tunnel host/token, rule strings, secret-named plist env
values) or has a credential shape (`sk-…`, `ghp_…`, `xox?-…`, a JWT, an AWS
key id, a private-key header) with `[redacted]`.

## CLI

```bash
soa-permissions [serve]            # run the service
soa-permissions status [--json]    # what the panel would show (from the service, else built in-process)
soa-permissions doctor             # port, guard (POST 405, foreign Host 403, cross-site 403,
                                   # proxied /health 403), payload has no secret shape, launchd job
```

## Env

`SOA_PERMS_PORT` (6086), `SOA_WEB_STATE_DIR` (`~/.soa-web-local`),
`SOA_PERMS_LOG`, `SOA_PERMS_CACHE_MS` (10000),
`SOA_PERMS_ALLOWED_ORIGINS` (extra cross-site front ends, comma list).

## Tests

`server/test/permissionsService.test.js`: the `launchctl print` /
`print-disabled` / plist-flag / settings / config.toml / notify / tunnel
parsers, status derivation, a `buildPayload` run against a fake fs, exec and
HTTP client seeded with secrets (none may appear in the JSON), a down sibling,
corrupt or unreadable sources, `redactPayload`, the request guard, and the
HTTP surface (GET/HEAD only, 405 otherwise, no CORS headers).
