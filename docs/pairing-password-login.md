# Pairing password login — a permanent link back to the desktop

## The problem it solves

A phone or tablet pairs by scanning the desktop's QR. The QR is a bearer link:
tunnel URL + a per-session token. When the link drops and the token is gone
(iOS evicted the PWA's storage, the tunnel rotated, the app was reinstalled)
the only way back used to be another scan *at the desktop* — useless when you
are not next to it.

## What login mode does

With a pairing password set, **ALLOW PASSWORD LOGIN** in the desktop's MOBILE
LINK widget turns on login mode. Then:

- `/api/ping` says `passwordLogin: true`.
- `POST /api/pair/unlock {password}` returns the usual `unlockToken` **and**
  `pairToken` — the same token the QR embeds.
- Every client offers a password path: the phone companion's welcome and
  reconnect overlays (CONNECT WITH PASSWORD), the desktop wizard's "paste the
  pairing link" (a link without a token asks for the password), the companion
  welcome's paste field, and the boot screen when a saved pairing answers
  `passwordRequired`.

So the desktop's link (`https://<your-tunnel>` or `http://<lan-ip>:4010`) plus
the password is enough to get back in, on any device, from anywhere the link
resolves.

## The trade-off

Off, the password is a second factor (token AND password). On, a correct
password alone obtains the token — one factor, over a public tunnel. The
defence is what already exists: PBKDF2-SHA256 at 210 000 iterations, a per-IP
throttle (8 wrong guesses → 5 minutes), and unlocks that expire in 30 days and
are revoked wholesale by changing the password. Use a long password. Turn the
mode off again with REQUIRE QR; nobody is logged out by the toggle (the unlock
generation derives from the password hash, not the mode).

## Making the link actually permanent

Login mode removes the token problem, not the URL problem. A quick tunnel's
hostname rotates on every restart. For a fixed door run `soa-tunnel-setup`
(a reserved ngrok domain or a Cloudflare named tunnel — see the Deploy model
notes in CLAUDE.md), or configure the cloud account so FIND MY DESKTOP looks the
current door up for you. A LAN address (`http://<mac>.local:4010`) is stable
at home and needs no tunnel at all.

## Reconnecting from a phone or iPad, step by step

1. Open the app (home-screen icon or `https://www.s0a.app`).
2. On the welcome or the RECONNECTING overlay tap **CONNECT WITH PASSWORD**.
3. Enter the desktop's link (prefilled from the last pairing when known) and
   the pairing password. Connect.
4. If the app says the desktop has not allowed password login, turn on ALLOW
   PASSWORD LOGIN in MOBILE LINK on the desktop (once), then retry.

Saved history is available the whole time: READ SAVED HISTORY on the phone,
"Read history saved on this device" on the desktop's recovery panel and
welcome wizard.

## Files

`server/src/clientAuth.js` (`login`, `setLogin`, `loginEnabled`),
`server/src/index.js` (`/api/ping`, `/api/pair/unlock`, `/api/pair/password`),
`web/public/assets/widgets.js` (MOBILE LINK), `web/public/m/app.js`
(`_promptPasswordLogin`), `web/public/assets/app.js` (`ensureAccess`,
`bootUnlockPrompt`, `unlockWithPassword`), `web/public/index.html` (wizard).
Server changes need a daemon restart (`soa-deploy`).
