# Cloud account: "find my desktop"

An optional account layer so a phone can get back to its desktop when the
pairing QR and the tunnel are both gone. Lifted from an earlier app's account layer
(local-first, Supabase Auth, one row per identity, Row-Level Security as the
boundary, cloud sync that switches itself off when unconfigured).

## The one decision

**The desktop owns the data.** The cloud row is a *cache of a fact the daemon
already knows* — its own doors. Nothing is ever read back into the daemon from
the cloud; losing the cloud loses nothing, and the row is republished on the
next tick. Everything else follows from that:

- **Off until configured.** No project URL + anon key (env or state file) →
  every function is a no-op, no account UI is offered anywhere, `/api/ping`
  does not mention it. An existing install cannot change by this existing.
- **RLS is the boundary, not app code.** The anon key is public by design (it is
  in every Supabase web app). Four policies on `auth.uid() = user_id` are the
  wall; a signed-in phone can only ever see its own account's installs.
- **No service key exists anywhere.** The daemon holds a *user* session (a
  refresh token, `0600`, in `cloud-account.json` in the state dir). Sign-out
  revokes it and deletes the row.
- **The pairing password is never published.** The row carries what the QR
  carries (tunnel URL, LAN URLs, pairing token). The password
  (`server/src/clientAuth.js`) stays the factor no URL and no row can carry, so
  a leaked account still cannot open a password-gated desktop.

## How the original structure maps

| Original app | SoA-Web |
|---|---|
| Browser owns the journal | Daemon owns the fleet; the row is a cache of its doors |
| Supabase Auth, email + password | Same (GoTrue REST, no SDK, no new dependency) |
| `health_states`: one JSONB row per account | `soa_instances`: one row per **install** (a user may have several desktops) |
| `stripImages()` before upload | The password never leaves; the token is a switch (`publishToken`) |
| Two-clock merge on sign-in | Not needed: the desktop is the single writer of its row; the phone only reads |
| `getSupabase()` returns null without env | `project()` returns null without `SOA_CLOUD_URL` + `SOA_CLOUD_ANON_KEY` or the state file |
| Owner marker kept outside the synced payload | `installId` (primary key) and `publishToken` live in the state file, never in the row |

## Where every byte lives

| Place | Holds |
|---|---|
| `~/.soa-web-local/cloud-account.json` (0600) | project URL, anon key, `installId`, email, user id, **refresh token**, `publishToken` |
| daemon memory | the access token (never on disk) |
| `soa_instances` row | `install_id`, `user_id`, `host`, `agent`, `version`, `public_url`, `lan_urls`, `pair_token` (nullable), `password_required`, `state` (free JSONB for later), `updated_at` |
| phone `localStorage` | `soa.m.cloud` (project URL + anon key, cached from `/api/ping`), `soa.m.cloud.session` (refresh token + email) |

`updated_at` doubles as a heartbeat: the daemon republishes an unchanged row
every 10 minutes, and the phone flags a desktop not heard from in 15 as
"may be offline".

## The loop

1. `cloudAccount.instance.start({ snapshot })` in `index.js`. Every 30 s the
   snapshot is taken: tunnel URL from the pairing manager (or `tunnel.json`
   when the channel healer owns the tunnel), LAN URLs, the persisted session
   token (`session.json` — the same one the QR embeds), `clientAuth.enabled()`.
2. The row is upserted (`POST /rest/v1/soa_instances?on_conflict=install_id`,
   `Prefer: resolution=merge-duplicates`) only when it changed, or when the
   heartbeat is due. A 401 refreshes the access token once and retries; a dead
   refresh token signs the desktop out instead of looping.
3. `/api/ping` advertises `cloud: { url, anonKey }` (the public half). The
   phone caches it on every successful ping — so it is available exactly when
   the ping is not.

On the phone: the welcome screen gains **Sign in to find your desktop**; the
reconnect overlay gains **FIND MY DESKTOP** when the diagnosis is
"server unreachable" and a project is cached. Sign in → the account's installs
are listed (host · address · last seen · flags) → tap one → the ordinary pairing
flow takes over (`_connectFromScan` with a `/m/?backend=…&t=…#alt=…` URL).

One honest limit: a page served from a **dead** tunnel origin cannot connect
cross-origin to the new one (the daemon trusts only its own origins on `/ws`
and CORS), so in that case the phone navigates to the new door instead of
connecting in place. From a home-screen PWA that opens the system browser —
the same trade-off the QR has. A fixed tunnel URL (`soa-tunnel-setup`) removes
it entirely; the account layer is the fallback for when there is none.

## Setup (once, ~5 minutes)

1. Create a free Supabase project. Settings → API: copy the **Project URL** and
   the **anon (public) key**.
2. SQL editor → paste `deploy/supabase/soa_instances.sql` → Run.
3. Desktop sidebar → **ACCOUNT** widget → CONNECT PROJECT → paste both →
   SIGN IN (or CREATE). The row publishes within a second; the widget shows
   `published just now · <tunnel host>`.
   Alternatively set `SOA_CLOUD_URL` + `SOA_CLOUD_ANON_KEY` in the daemon's
   environment; the widget then shows "(from env)".
4. Phone: connect once normally (QR), so it caches the project from `/api/ping`
   — or paste the URL + key once under FIND MY DESKTOP. Sign in with the same
   account.

Keep email confirmation enabled. Set the Supabase Site URL to your public
`/m/?account=1` entry. After confirming the email, sign in with the same
email and password. For production email delivery, configure your SMTP provider.

## API

| Route | Does |
|---|---|
| `GET /api/cloud/status` | configured · source (`env`/`file`) · signed in · email · `publishToken` · last publish |
| `POST /api/cloud/config` `{url, anonKey}` / `{clear:true}` | set / forget the project (refused when it comes from env) |
| `POST /api/cloud/signin` `{email, password, signup?}` | sign in (or create); publishes at once |
| `POST /api/cloud/signout` | delete the row, revoke the session, forget the tokens |
| `POST /api/cloud/settings` `{publishToken}` | keep the pairing token off the row (the phone must then have paired once) |
| `POST /api/cloud/publish` | force a publish now |

All behind `requireAuthed` (local, or a remote device already holding token +
unlock): only someone already inside can bind this desktop to an account, and
binding it gives them nothing they lack.

## What to change on the way out

- **Google sign-in (PKCE)** as in the original app needs a browser redirect; the desktop
  widget could open the OAuth URL and finish on `/api/cloud/callback`. Email +
  password was chosen because the daemon is headless.
- **`state` JSONB** is deliberately free-form so per-user settings (theme,
  voice, widget layout) can ride the same row later — that is where the original app's
  two-clock merge would come back, because then two devices write.
- **Sharing** (a read-only viewer for someone else) is *not* this: no public
  policy exists, on purpose.


## Login completion (2026-10-05)

The landing page now links to **Sign in to your account** at `/m/?account=1`.
The mobile entry shows Sign in first; QR and desktop-password pairing remain
available. The desktop Account widget binds the running desktop to that account.
Polling preserves a form's values, focus and caret. Submissions are locked while
pending; an unsuccessful login retains the email and offers a retry. Signup
with confirmation enabled returns to the sign-in form after the email is sent.

The daemon serves its public project at `/m/cloud-config.js`, so new devices
need not copy configuration when opening the desktop's URL. For a static Vercel
release, supply `SOA_CLOUD_URL` and `SOA_CLOUD_ANON_KEY` to:

```sh
node scripts/build-cloud-config.cjs /path/to/stage/.vercel/output/static/m/cloud-config.js
```

Run the schema in your **Son of Anton** Supabase project before signing in.
The static release and desktop must use that same project. No project is
created by this command; a null configuration means account setup is still
required. Only public publishable/anon keys are accepted. Never copy a user
refresh token or a secret/service-role key into the static deployment.

Refresh tokens are bound to the project that issued them. Browser refreshes
are serialized across tabs with Web Locks where available. Legacy browser
sessions without a project binding require one new sign-in. Late auth
responses are discarded after changing project or signing out. Sign-out uses
[Supabase's local scope](https://supabase.com/docs/guides/auth/signout), preserving
sessions on other devices; the desktop waits for a pending publish before
removing its discovery row.

Checks (all use temporary state and fixture accounts):

```sh
npm test
node scripts/test-account-login.cjs
```

The browser test requires the project's Playwright dev dependency and Chromium.
`SOA_TEST_ARTIFACT_DIR` optionally saves screenshots. These checks validate the
application and REST contract; live email delivery and database RLS still need
a configured project and a real test account. Server changes require a graceful
daemon restart; static files need the new mobile service-worker version.
