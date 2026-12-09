/**
 * SoA-Web server entry.
 *
 * HTTP serves the static browser bundle (web/public) + a tiny health API.
 * WebSocket at /ws owns the realtime channel: frames go through the shared
 * ./protocol.js schema, and every connected socket is bound to one Session
 * holding that browser's PTY pool.
 *
 * There is no login. Every visitor gets a fresh auto-provisioned session
 * (same cookie on return visits). Intended for local runtimes and personal
 * tunnels — anyone who can reach this URL can use the shell, by design.
 *
 * Configuration:
 *   SOA_WEB_HOST       bind host (default 127.0.0.1; set 0.0.0.0 for LAN/cloud)
 *   SOA_WEB_PORT       bind port (default 7332)
 *   SOA_WEB_SIGN_KEY   HMAC key for the session cookie (random per-process if unset)
 *   SOA_WEB_SHELL      shell binary; defaults to $SHELL or /bin/bash
 *   SOA_WEB_SESSION_TTL_MS  idle timeout for sessions (default 6h)
 *   SOA_WEB_DEV=1      dev mode — sends cache-control: no-store on static assets
 *   SOA_WEB_AUTOPAIR   '0' disables auto-starting the Cloudflare tunnel on boot.
 *                      Default auto-starts so a fresh install is ready to pair
 *                      with no manual step — safe because the tunnel is now
 *                      QR-holder-only (see tunnelGate / SOA_WEB_OPEN_TUNNEL).
 *   SOA_WEB_OPEN_TUNNEL '1' restores the pre-hardening OPEN tunnel (any visitor
 *                      to the URL gets a shell). Never auto-starts on boot in
 *                      this mode — exposing an open shell must be deliberate.
 *   SOA_WEB_SESSION_TOKEN  when set, every /api/* and /ws request must carry
 *                          ?t=<this-token> (or Authorization: Bearer <token>
 *                          on /api/*). Used by scripts/selfhost.js to gate a
 *                          tunneled backend so only the operator's browser can
 *                          reach it.
 */

const http = require('http');
const path = require('path');
const fs   = require('fs');

const WebSocket = require('ws');
const express   = require('express');

const consoleLogs      = require('./consoleLogs');

const { MSG, INPUT_KIND, frame, parse } = require('./protocol');
const { SessionStore } = require('./sessionStore');
const { TabManager }   = require('./tabManager');
const { streamBackgroundReplay } = require('./terminalReplay');
const { TermBatcher } = require('./termBatch');
const termGeometry = require('./termGeometry');
const auth             = require('./auth');
const clientAuth       = require('./clientAuth');
const sysinfo          = require('./sysinfo');
const claudeUsage      = require('./claudeUsage');
const codexUsage       = require('./codexUsage');
const pairing          = require('./pairing');
const tabPersist       = require('./tabPersist');
const procMem          = require('./procMem');
const claudeSessions   = require('./claudeSessions');
const contextCanvas    = require('./contextCanvas');
const notesStore       = require('./notesStore');
const tabApi           = require('./tabApi');
const fleetRestore     = require('./fleetRestore');
const codexSessions    = require('./codexSessions');
const sessionIdentity  = require('./sessionIdentity');
const workspaceTransfer = require('./workspaceTransfer');
const envStore         = require('./envStore');
const autoCompact      = require('./autoCompact');
const autoPilot        = require('./autoPilot');
const automations      = require('./automations');
const agentTasks       = require('./agentTasks');
const preview          = require('./preview');
const pasteImage       = require('./pasteImage');
const tts              = require('./tts');
const agentBrowser     = require('./agentBrowser');
const { DesktopStream } = require('./desktopStream');
const desktopStream    = new DesktopStream();
const windowControl    = require('./windowControl');
const sessionManager   = require('./sessionManager');
const meetings         = require('./meetings');
const tunnelGate       = require('./tunnelGate');
const localHost        = require('./localHost');
const entitlements     = require('./entitlements');
const userProfile      = require('./userProfile');
const cloudAccount     = require('./cloudAccount');
const voice            = require('./voice');
const { dbg, agg }     = require('./debug');
const { STATE_DIR, MODE } = require('./stateDir');
const instanceLock     = require('./instanceLock');

const HOST = process.env.SOA_WEB_HOST || '0.0.0.0';
const PORT = parseInt(process.env.SOA_WEB_PORT || '7332', 10);
let activePort = PORT;

// One daemon per state dir — a second instance pointed at the same dir would
// clobber tabs.json/scrollback.json (the 2026-06 corruption incidents). Must
// run before any state is read or written; exits with a clear message if the
// dir is owned by a live daemon.
instanceLock.acquireOrExit(PORT);
const DEV  = process.env.SOA_WEB_DEV === '1';
const SESSION_TTL_MS = parseInt(process.env.SOA_WEB_SESSION_TTL_MS || String(1000 * 60 * 60 * 6), 10);

// Saved scrollback replayed on restore can carry terminal-STATE sequences the
// prior TUI left armed — mouse tracking (1000/1002/1003/1006/1015), the alt
// screen (1049), bracketed paste (2004). Replaying those verbatim re-arms the
// mode in xterm, and then stray mouse moves stream coordinate reports into the
// fresh shell AS INPUT — the 2026-07-13 "random typing" flood. Bracketing every
// replay with this reset makes the terminal end in a sane mode. (Cursor shown,
// keypad normal too, belt-and-suspenders.)
const SANE_TERM_RESET =
    '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1049l\x1b[?2004l\x1b[?25h\x1b>';

const SIGN_KEY   = auth.resolveSignKey();
const SECURE_COOKIE = process.env.SOA_WEB_SECURE_COOKIE === '1';
const SESSION_TOKEN = process.env.SOA_WEB_SESSION_TOKEN || '';
// QR-holder-only tunnel: a request arriving over the tunnel (not local) must
// present a valid per-session pairing token — otherwise the tunnel would be an
// open, unauthenticated shell for anyone who found the URL. Local requests are
// unaffected. SOA_WEB_OPEN_TUNNEL=1 restores the old open behavior; it is a
// no-op under SESSION_TOKEN mode (that already gates every request upstream).
const OPEN_TUNNEL = process.env.SOA_WEB_OPEN_TUNNEL === '1';

function constantTimeEq(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    try {
        return require('crypto').timingSafeEqual(Buffer.from(a), Buffer.from(b));
    } catch (_) { return false; }
}

function extractPresentedToken(req) {
    const url = new URL(req.url || '/', 'http://localhost');
    const fromQuery = url.searchParams.get('t');
    if (fromQuery) return fromQuery;
    const authz = req.headers && req.headers.authorization;
    if (authz && /^bearer /i.test(authz)) return authz.slice(7).trim();
    return '';
}

// When the static SPA is served from a different origin (e.g. Vercel) and
// this backend sits behind a Cloudflare Quick Tunnel, the browser needs CORS
// on /api/* and a SameSite=None cookie. A default allowlist covers the
// common case: the deployed frontend at www.s0a.app auto-upgrading to a
// freshly installed 127.0.0.1:4010 backend. Extend via SOA_WEB_ALLOWED_ORIGINS.
const DEFAULT_ALLOWED_ORIGINS = [
    'https://www.s0a.app',
    'https://s0a.app',
    'http://localhost:' + PORT,
    'http://127.0.0.1:' + PORT,
    // Native app shells (Capacitor). The iOS/Android "Son of Anton" app serves
    // its bundled web client from a local scheme, so its WS/CORS Origin is a
    // fixed capacitor:// (iOS) / http://localhost (Android) — not the backend's
    // own origin. Trust them so the native app's /ws upgrade isn't 403'd.
    'capacitor://localhost',
    'ionic://localhost',
    'http://localhost',
    ...pairing.lanAddresses(PORT, 'http'),
];
const ALLOWED_ORIGINS = Array.from(new Set([
    ...DEFAULT_ALLOWED_ORIGINS,
    ...(process.env.SOA_WEB_ALLOWED_ORIGINS || '')
        .split(',').map(s => s.trim()).filter(Boolean),
]));
const CROSS_SITE = ALLOWED_ORIGINS.some(o => !/^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(o));
// isLocalRequest trusts a loopback caller only when its Origin (if any) is a
// loopback page or one of these — by reference, so the tunnel origin pushed on
// later counts too. Anything else is a third-party page reaching for 127.0.0.1.
localHost.setTrustedOrigins(ALLOWED_ORIGINS);

const sessions = new SessionStore({ idleTtlMs: SESSION_TTL_MS });

// Self-heal a clobbered fleet BEFORE anything reads tabs.json: if the tab list
// was lost (empty/missing, and not an intentional close-all) but scrollback.json
// still holds the per-tab cwds, rebuild tabs.json from it. restore-on-connect +
// auto-resume below then rehydrate the fleet automatically — no manual
// soa-relaunch. No-op when tabs are intact or the user cleared them.
try {
    const _rec = tabPersist.reconcileTabsFromScrollback();
    if (_rec.action === 'recovered') {
        console.log(`tabPersist: RECOVERED ${_rec.count} tab(s) from ${_rec.from || 'backup'} — tabs.json had collapsed to ${_rec.over || 0} (self-heal)`);
    } else if (_rec.action === 'error') {
        console.log('tabPersist: fleet reconcile failed:', _rec.reason);
    }
} catch (_) { /* best-effort — never block boot on recovery */ }

// Boot-time restore: re-seat the previously persisted session under its
// original token so any browser cookie still in the wild keeps working
// after a server restart. Tab cwds and scrollback are restored lazily on
// the first WS connect (see onWsConnect) so we don't spawn PTYs for a
// session no one is actually visiting.
const _persistedSession = tabPersist.loadSession();
// Health checks and unauthenticated local API polls create empty cookie
// sessions. They must not rotate the persisted primary token: paired phones
// use that token to reconnect after a daemon restart.
function savePrimarySessionIfNeeded(session) {
    const saved = tabPersist.loadSession();
    if (!saved || !sessions.get(saved.id)) tabPersist.saveSession({ id: session.id, token: session.token });
}
// Truth flag for "the saved fleet was actually rehydrated somewhere this
// process". Boot-resume keys off THIS — not off "some session has tabs",
// which a client's own fresh tab used to satisfy, cancelling rehydration.
let _diskRestoreRan = false;
if (_persistedSession) {
    try { sessions.create({ id: _persistedSession.id, token: _persistedSession.token }); }
    catch (_) { /* corrupted state — fall through, fresh session minted on first hit */ }
}

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

// CORS: only reply with the exact Origin header if it's in the allowlist. No
// wildcard because the browser refuses credentialed requests with `*`.
//
// Private Network Access: Chrome blocks public→private fetches unless the
// preflight also confirms `Access-Control-Allow-Private-Network: true`. We
// echo the request header on allowed preflights; without this, the deployed
// SPA can't auto-detect a freshly installed localhost backend.
app.use((req, res, next) => {
    const origin = req.headers.origin;
    const allowed = origin && ALLOWED_ORIGINS.includes(origin);
    if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        // Echo the preflight's requested headers (credentialed CORS can't use '*')
        // so custom headers the SPA adds — e.g. `ngrok-skip-browser-warning` on the
        // backend probe — pass preflight instead of being rejected (which dropped the
        // deployed s0a.app into sandbox mode). Falls back to the known set off-preflight.
        res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'content-type, ngrok-skip-browser-warning');
        res.setHeader('Access-Control-Max-Age', '600');
        // Send on every allowed response (not just preflight) — Chrome requires
        // the PNA header on the actual response too, not only on OPTIONS.
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    if (req.method === 'OPTIONS' && origin) {
        return res.status(allowed ? 204 : 403).end();
    }
    next();
});

// Optional session token gate. When SOA_WEB_SESSION_TOKEN is set, every
// /api/* call (except the /api/ping discovery endpoint) must present the
// token via ?t= or Authorization: Bearer. /api/ping stays open so the
// client can probe for a reachable backend without yet knowing the token.
app.use((req, res, next) => {
    if (!SESSION_TOKEN) return next();
    if (!req.path.startsWith('/api/')) return next();
    if (req.path === '/api/ping') return next();
    // The password unlock is the entry point for opt-in password login.
    // It validates the password itself and must work before a token exists.
    if (req.path === '/api/pair/unlock') return next();
    // Loopback-trusted endpoints (/api/sessions, /api/tts) carry their OWN
    // tunnel-aware local-only gate and are driven by local CLIs (soa-sessions /
    // soa-msg) that don't know the session token. Exempt them ONLY for genuinely
    // local callers — a tunneled request still fails the endpoint's loopback gate.
    // Without this, token mode (selfhost) would 401 the manager + the TTS hook.
    if ((req.path === '/api/sessions' || req.path === '/api/tts') && sessionManager.isLocalRequest(req)) return next();
    // Workspace-transfer bundle download: the RECEIVING daemon on another
    // device can't know this install's session token — the one-time 256-bit
    // bundle token in the path (constant-time checked, short TTL) is the auth.
    if (req.path.startsWith('/api/workspace/bundle/')) return next();
    const presented = extractPresentedToken(req);
    if (!constantTimeEq(presented, SESSION_TOKEN)) {
        return res.status(401).json({ ok: false, error: 'invalid session token' });
    }
    next();
});

const PUBLIC_DIR = path.resolve(__dirname, '../../web/public');
// Single source of truth for the mobile companion lives under web/public/m
// so that both this Node backend and the Vercel static deploy serve the same
// client. (mobile/dist/ used to be a separate copy and drifted out of sync.)
const MOBILE_DIR = path.resolve(__dirname, '../../web/public/m');
// What this build IS, resolved once at startup.
//
// The client has always had a `version` field and it has always been 'dev' on a
// self-hosted install, because the only thing that ever filled it in was the
// Vercel build script — the daemon's own config snippet did not carry the field
// at all, so every reader fell through to its fallback. The boot screen, the
// settings BUILD row and the update check were therefore all reporting 'dev'
// while running a tagged release.
//
// package.json is the source, with the short commit appended when the checkout
// is a git working copy — the same `<version>+<sha>` shape
// scripts/vercel-build.js produces, so the two builds report alike. Read from
// .git directly rather than shelling out to git: this runs on every daemon
// start, and a subprocess at boot to learn a string we can read from a file is
// not a trade worth making.
function _buildVersion() {
    let version = '0.0.0';
    try { version = require('../../package.json').version || version; } catch (_) {}
    try {
        const gitDir = path.join(__dirname, '..', '..', '.git');
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        const sha = head.startsWith('ref:')
            ? fs.readFileSync(path.join(gitDir, head.slice(4).trim()), 'utf8').trim()
            : head;
        if (/^[0-9a-f]{7,40}$/.test(sha)) version += '+' + sha.slice(0, 7);
    } catch (_) { /* not a git checkout (an installed copy) — the version alone */ }
    return version;
}
const BUILD_VERSION = _buildVersion();
const CONFIG_SNIPPET = `window.__SOA_WEB__ = ${JSON.stringify({
    protocol: 1, backend: '', version: BUILD_VERSION,
})};`;

// ── Middleware: attach session ──────────────────────────────────────────
function currentSession(req) {
    const raw = auth.readCookie(req.headers.cookie || '', auth.COOKIE_NAME);
    if (!raw) return null;
    const decoded = auth.verify(raw, SIGN_KEY);
    if (!decoded) return null;
    try {
        const payload = JSON.parse(Buffer.from(decoded, 'base64url').toString('utf8'));
        if (!payload || !payload.sub) return null;
        return sessions.getByToken(payload.sub);
    } catch (_) { return null; }
}

// Auto-provisions a session so the browser has a stable identity. No login —
// every visitor gets a fresh session on first contact, then the signed cookie
// keeps them on the same one across reloads.
function requireAuthed(req, res, next) {
    // Optional second factor, ahead of everything else. When a pairing password
    // is set on this instance, a REMOTE caller must have unlocked this device
    // once — holding the pairing token is no longer enough, which is the whole
    // point (the token travels in a URL; the password does not). Local callers
    // and an instance with no password set never reach the branch, so this is a
    // no-op for every existing install. /api/pair/unlock and /api/ping are not
    // wrapped in requireAuthed, so the door to get IN is never locked behind it.
    if (!clientAuth.isUnlocked(req, { isLocal: sessionManager.isLocalRequest(req), signKey: SIGN_KEY })) {
        return res.status(401).json({ ok: false, error: 'password required', passwordRequired: true });
    }
    let s = currentSession(req);
    // Sliding expiry: re-issue a cookie older than a day so an active browser
    // never crosses the hard Max-Age. Crossing it silently re-provisions the
    // browser onto a fresh EMPTY session (see auth.COOKIE_RENEW_AFTER_MS).
    if (s) {
        const raw = auth.readCookie(req.headers.cookie || '', auth.COOKIE_NAME);
        if (raw && auth.shouldRenew(auth.issuedAt(raw, SIGN_KEY))) {
            res.setHeader('Set-Cookie', auth.makeCookie(auth.issue(s.token, SIGN_KEY), { secure: SECURE_COOKIE, crossSite: CROSS_SITE }));
        }
    }
    // Pairing-token attach: a request carrying a valid per-session token (?t= or
    // Bearer) binds to that session even with no cookie — this is how a phone
    // that scanned the QR authenticates. Mint the cookie so its later
    // same-origin calls are authed too (the mobile client also re-sends ?t=).
    if (!s) {
        const presented = extractPresentedToken(req);
        const byTok = presented && sessions.getByToken(presented);
        if (byTok) {
            s = byTok;
            const token = auth.issue(s.token, SIGN_KEY);
            res.setHeader('Set-Cookie', auth.makeCookie(token, { secure: SECURE_COOKIE, crossSite: CROSS_SITE }));
        }
    }
    if (!s) {
        // No session and no valid token. A remote (tunnel) caller must pair with
        // a token first — never hand an anonymous internet visitor a fresh shell.
        // Local callers still get one for free (no login on your own machine).
        if (!tunnelGate.httpMayProvision({ isLocal: sessionManager.isLocalRequest(req), openTunnel: OPEN_TUNNEL, sessionTokenMode: !!SESSION_TOKEN })) {
            return res.status(401).json({ ok: false, error: 'pairing required — scan the QR' });
        }
        s = sessions.create();
        const token = auth.issue(s.token, SIGN_KEY);
        res.setHeader('Set-Cookie', auth.makeCookie(token, { secure: SECURE_COOKIE, crossSite: CROSS_SITE }));
        savePrimarySessionIfNeeded(s);
    }
    req.session = s;
    s.touch();
    next();
}

// ── API ─────────────────────────────────────────────────────────────────
app.get('/api/ping', (req, res) => {
    // Remote callers now need the per-session pairing token too, so advertise
    // tokenRequired to a tunnel visitor with no token — the mobile client shows
    // "re-scan the QR" instead of looping on a doomed tokenless /ws upgrade.
    const isLocal = sessionManager.isLocalRequest(req);
    const remoteNeedsPair = !tunnelGate.httpMayProvision({ isLocal, openTunnel: OPEN_TUNNEL, sessionTokenMode: !!SESSION_TOKEN });
    res.json({
        ok: true, name: 'soa-web', protocol: 1,
        tokenRequired: !!SESSION_TOKEN || remoteNeedsPair,
        // How the client knows to draw the password prompt BEFORE it burns a
        // WS upgrade that would only be 401'd. False once this device has
        // unlocked, so a returning phone goes straight back to the terminal.
        passwordRequired: !clientAuth.isUnlocked(req, { isLocal, signKey: SIGN_KEY }),
        // Login mode: the password alone can fetch the pairing token, so a client
        // with no token can offer "connect with password" instead of "re-scan".
        passwordLogin: clientAuth.loginEnabled(),
        // The optional account layer's PUBLIC half (project URL + anon key — the
        // anon key is public by design; RLS is the boundary). The phone caches
        // it so that, with the tunnel dead and this endpoint unreachable, it
        // can still sign in and look this desktop's new door up.
        cloud: cloudAccount.instance.publicConfig() || undefined,
    });
});

app.get('/api/me', requireAuthed, (req, res) => {
    // `capabilities` tells the client which premium features to surface. Bundled
    // into /api/me so the client learns its entitlements in the same round-trip
    // it already makes on load (no extra request needed to hide/show the DASH).
    res.json({ ok: true, authed: true, capabilities: entitlements.capabilities({ req, user: entitlements.getUserContext(req) }) });
});

// Standalone capabilities probe (same data as /api/me.capabilities) — a stable
// endpoint the client/CLI can hit to decide whether to show the manager UI.
// Per-context, so it becomes per-user automatically once accounts exist.
app.get('/api/capabilities', requireAuthed, (req, res) => {
    res.json({ ok: true, capabilities: entitlements.capabilities({ req, user: entitlements.getUserContext(req) }) });
});

app.get('/api/devices', requireAuthed, (req, res) => {
    const s = req.session;
    const devices = [];
    for (const ws of s.sockets) {
        if (!ws || ws.readyState !== 1) continue;
        devices.push({
            connectedAt: ws._connectedAt || null,
            userAgent: ws._userAgent || '',
            // The grid this viewer has declared it can render, and whether it is
            // on screen. The PTY is sized to the smallest VISIBLE viewer, so
            // when a terminal is leaving a black strip down its right this is
            // the answer to "which window is holding it narrow" — without it,
            // the only way to find out was to close windows one at a time.
            viewport: ws._viewport
                ? { cols: ws._viewport.cols, rows: ws._viewport.rows, hidden: ws._viewport.hidden === true }
                : null,
        });
    }
    res.json({ ok: true, count: devices.length, devices });
});

// Approximate location of every connected client, for the WorldView globe's
// multiuser pins. One entry per DISTINCT public IP (city-level, from ipinfo) —
// LAN/localhost clients collapse into a single "local" cluster at the server's
// own egress location. Raw IPs are never returned: only lat/lon/city/country +
// a device count, so a peer can be pinned without being identified.
app.get('/api/geo/peers', requireAuthed, async (req, res) => {
    const byIp = new Map();   // public IP -> live-socket count
    let localCount = 0;       // LAN/localhost sockets (server's own location)
    for (const s of sessions.sessions.values()) {
        for (const ws of s.sockets) {
            if (!ws || ws.readyState !== 1) continue;
            const ip = ws._remoteIp || '';
            if (!ip || sysinfo.isPrivateIp(ip)) { localCount++; continue; }
            byIp.set(ip, (byIp.get(ip) || 0) + 1);
        }
    }
    const peers = [];
    if (localCount > 0) {
        try {
            const g = await sysinfo.geoInfo();
            if (g && g.lat != null) {
                peers.push({ lat: g.lat, lon: g.lon, city: g.city, region: g.region, country: g.country, count: localCount, self: true });
            }
        } catch (_) { /* server geo unavailable — skip the local cluster */ }
    }
    // Cap the distinct-IP fan-out so a flood of connections can't spray the
    // upstream; per-IP results are cached 6h so this is cheap in steady state.
    const ips = [...byIp.keys()].slice(0, 64);
    const geos = await Promise.all(ips.map(ip => sysinfo.geoForIp(ip).catch(() => null)));
    geos.forEach((g, i) => {
        if (g && g.lat != null) {
            peers.push({ lat: g.lat, lon: g.lon, city: g.city, region: g.region, country: g.country, count: byIp.get(ips[i]) });
        }
    });
    const total = peers.reduce((n, p) => n + (p.count || 1), 0);
    res.json({ ok: true, data: { peers, total, locatable: peers.length } });
});

// Aggregate per-user stats for the profile panel. /api/devices only ever sees
// the CALLER's own session sockets (and a browser's WS may bind to the primary
// session, not its cookie session — so that endpoint reads 0 for an API caller).
// This one reports the GLOBAL live client count, a fleet token estimate (sum of
// each tab's context% × the context window), and the egress country for a flag.
// Cheap enough to be polled by the open profile pane for a live readout.
app.get('/api/user/stats', requireAuthed, async (req, res) => {
    let connectedClients = 0;
    for (const s of sessions.sessions.values()) {
        for (const ws of s.sockets) {
            if (ws && ws.readyState === 1) connectedClients++;
        }
    }
    const CONTEXT_WINDOW = parseInt(process.env.SOA_WEB_CONTEXT_WINDOW || '200000', 10);
    let estTokens = 0, activeTabs = 0, ctxSum = 0, ctxTabs = 0;
    try {
        const primary = _findPrimarySession() || req.session;
        if (primary) {
            const snap = sessionManager.ensure(primary).snapshot();
            activeTabs = snap.sessions.length;
            for (const t of snap.sessions) {
                if (typeof t.ctxPct === 'number') {
                    estTokens += Math.round((t.ctxPct / 100) * CONTEXT_WINDOW);
                    ctxSum += t.ctxPct; ctxTabs++;
                }
            }
        }
    } catch (_) { /* supervisor not ready — return zeros */ }
    let country = null, city = null;
    try {
        const g = await sysinfo.geoInfo();
        if (g) { country = g.country || null; city = g.city || null; }
    } catch (_) { /* geo unavailable — flag falls back client-side */ }
    res.json({
        ok: true,
        connectedClients,
        estTokens,
        activeTabs,
        avgCtxPct: ctxTabs ? Math.round(ctxSum / ctxTabs) : 0,
        contextWindow: CONTEXT_WINDOW,
        country,
        city,
    });
});

// ── Sidebar + mobile-pairing routes ─────────────────────────────────────
consoleLogs.mount(app, requireAuthed);
sysinfo.mount(app, requireAuthed);
contextCanvas.mount(app, requireAuthed);
claudeUsage.mount(app, requireAuthed);
codexUsage.mount(app, requireAuthed);
notesStore.mount(app, requireAuthed);

// Manual daemon restart from the ⋯ MORE menu (authed — the paired user can fire
// it from their phone over the tunnel). Graceful: launchd `kickstart -k` sends
// SIGTERM → our shutdown() flushes tabs + scrollback and DETACHES the tunnel
// (re-adopted on boot), then KeepAlive brings us right back and boot-resume
// rehydrates the fleet (respawns PTYs + auto-resumes Claude). We spawn kickstart
// DETACHED so it outlives our own termination; a 4s fallback self-exits (so a
// KeepAlive supervisor restarts us) if kickstart is unavailable (non-launchd dev
// run). Idempotent-safe: double shutdown() is guarded.
app.post('/api/daemon/restart', requireAuthed, (req, res) => {
    console.log('daemon: manual restart requested via /api/daemon/restart');
    res.json({ ok: true, restarting: true });
    const uid = (process.getuid && process.getuid()) || 501;
    const label = process.env.SOA_WEB_LAUNCHD_LABEL || 'app.s0a.web.local';
    setTimeout(() => {
        try {
            const { spawn } = require('child_process');
            const p = spawn('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`],
                            { detached: true, stdio: 'ignore' });
            p.unref();
        } catch (e) {
            console.log('daemon restart: kickstart spawn failed:', e && e.message);
        }
        // Fallback in case kickstart didn't SIGTERM us (e.g. not under launchd):
        // flush + exit and let the supervisor restart us. Harmless if kickstart
        // already fired — shutdown() is a no-op the second time.
        setTimeout(() => { try { shutdown(0); } catch (_) { process.exit(0); } }, 4000).unref();
    }, 200);
});
// ── Pairing password ────────────────────────────────────────────────────
// The password that a remote client must enter once per device before its
// pairing token is honoured. Set from the desktop's MOBILE LINK widget.
//
// /api/pair/unlock is deliberately NOT behind requireAuthed: it is the door
// you knock on when you are locked out, so gating it behind the lock it opens
// would be a deadlock. It reveals nothing — a wrong password returns the same
// shape as a right one minus the token, and repeated guesses are throttled
// per-IP inside clientAuth.
app.post('/api/pair/unlock', (req, res) => {
    const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
    const r = clientAuth.attempt((req.body && req.body.password) || '', { ip, signKey: SIGN_KEY });
    if (!r.ok) return res.status(401).json({ ok: false, error: r.error, retryAfter: r.retryAfter });
    // Both carriers: the cookie covers same-origin fetches, the token in the
    // body covers the WS upgrade and any context where the browser dropped the
    // cookie (an iOS PWA on a tunnel origin is the usual suspect).
    res.setHeader('Set-Cookie', clientAuth.makeCookie(r.token, { secure: SECURE_COOKIE, crossSite: CROSS_SITE }));
    const out = { ok: true, unlockToken: r.token };
    // Login mode (opt-in on the desktop): a correct password is also handed the
    // pairing token — the same one the QR embeds — so a device that lost its
    // token gets back in from the desktop's link alone. Off, the reply is
    // unchanged and the token still has to come from a scan.
    if (clientAuth.loginEnabled()) {
        const sess = tabPersist.loadSession();
        if (SESSION_TOKEN || sess?.token) out.pairToken = SESSION_TOKEN || sess.token;
    }
    res.json(out);
});

app.get('/api/pair/password', requireAuthed, (req, res) => {
    res.json({ ok: true, ...clientAuth.status(), local: sessionManager.isLocalRequest(req) });
});

// Set or clear it. Authed, which (once a password exists) means the caller is
// either local or already unlocked — so only someone already inside can rotate
// it. Setting a NEW password invalidates every device's unlock at once, which
// is how a lost phone is revoked.
app.post('/api/pair/password', requireAuthed, (req, res) => {
    // Only the Mac itself. A paired remote device (token, no password yet)
    // must not be able to set one and lock the owner out, nor remove one.
    if (!sessionManager.isLocalRequest(req)) {
        return res.status(403).json({ ok: false, error: 'Change the pairing password on the Mac itself.', local: false });
    }
    const body = req.body || {};
    // `{ login: true|false }` alone toggles login mode on the existing password.
    if (body.clear !== true && body.password == null && typeof body.login === 'boolean') {
        const r = clientAuth.setLogin(body.login);
        if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
        console.log(`pairing password: login mode ${body.login ? 'ON — a correct password alone can fetch the pairing token' : 'OFF — the token must come from a scan again'}`);
        return res.json({ ok: true, ...clientAuth.status(), local: true });
    }
    if (body.clear === true) {
        clientAuth.clear();
        res.setHeader('Set-Cookie', clientAuth.clearCookie({ secure: SECURE_COOKIE, crossSite: CROSS_SITE }));
        console.log('pairing password: cleared — remote clients need only the pairing token again');
        return res.json({ ok: true, ...clientAuth.status() });
    }
    const r = clientAuth.setPassword(body.password, { login: typeof body.login === 'boolean' ? body.login : undefined });
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
    console.log('pairing password: set — every previously unlocked device must re-enter it');
    // Keep the setter itself unlocked: a remote desktop that just rotated the
    // password would otherwise 401 itself out on its very next request.
    const fresh = clientAuth.attempt(body.password, { ip: 'self', signKey: SIGN_KEY });
    if (fresh.ok) res.setHeader('Set-Cookie', clientAuth.makeCookie(fresh.token, { secure: SECURE_COOKIE, crossSite: CROSS_SITE }));
    res.json({ ok: true, ...clientAuth.status(), unlockToken: fresh.ok ? fresh.token : undefined });
});

// bindHost matters: a loopback-bound daemon (the curl|sh install default)
// must not advertise LAN interface IPs in the pairing widget — they
// connection-refuse from a phone, a dead link dressed up as an option.
const pair = new pairing.PairingManager({ port: PORT, bindHost: HOST });
pairing.mount(app, requireAuthed, pair, {
    onTunnelUp: (url) => {
        if (!ALLOWED_ORIGINS.includes(url)) ALLOWED_ORIGINS.push(url);
    },
});
tabApi.mount(app, requireAuthed, sessions);
// Provider-neutral context handoff (Claude ↔ Codex) — save / switch per tab.
require('./agentHandoff').mount(app, requireAuthed, sessions);
fleetRestore.mount(app, requireAuthed, sessions);
workspaceTransfer.mount(app, requireAuthed, sessions, { pair });
envStore.mount(app, requireAuthed);
autoCompact.mount(app, requireAuthed);
autoPilot.mount(app, requireAuthed);
automations.mount(app, requireAuthed, { autopilot: () => autoPilot.instance.getState() });
// /preview is a proxy to arbitrary localhost ports, including services that
// may accept WebSocket commands. Require a paired session before proxying an
// internet caller, even when the general tunnel's open mode is enabled.
function previewAccess(req) {
    const origin = req.headers.origin;
    if (origin) {
        let sameOrigin = false;
        try { sameOrigin = new URL(origin).host === req.headers.host; } catch (_) {}
        if (!sameOrigin && !ALLOWED_ORIGINS.includes(origin)) return 403;
    }
    const isLocal = sessionManager.isLocalRequest(req);
    if (isLocal) return 200;
    if (!clientAuth.isUnlocked(req, { isLocal: false, signKey: SIGN_KEY })) return 401;
    const presented = extractPresentedToken(req);
    if (SESSION_TOKEN) return constantTimeEq(presented, SESSION_TOKEN) ? 200 : 401;
    return currentSession(req) || sessions.getByToken(presented) ? 200 : 401;
}
function requirePreviewAuthed(req, res, next) {
    const status = previewAccess(req);
    if (status !== 200) return res.status(status).json({ ok: false, error: 'preview access denied' });
    requireAuthed(req, res, next);
}
preview.mount(app, requirePreviewAuthed);
pasteImage.mount(app, requireAuthed);
tts.mount(app, sessions);
agentBrowser.mount(app, requireAuthed, sessions, { isLocal: sessionManager.isLocalRequest });
sessionManager.mount(app, requireAuthed, sessions);
meetings.mount(app, requireAuthed, sessions);
userProfile.mount(app, requireAuthed);
cloudAccount.mount(app, requireAuthed);
// Keep the account row's doors current (no-op until a project is configured
// AND the desktop has signed in): the tunnel URL from the pairing manager, or
// tunnel.json when the channel healer owns the tunnel; the LAN URLs; the
// persisted session token (the same one the QR embeds); and whether a pairing
// password additionally gates remote devices. Never the password itself.
cloudAccount.instance._version = BUILD_VERSION;
cloudAccount.instance.start({
    snapshot: () => {
        const snap = pair.snapshot();
        let publicUrl = snap.state === 'online' ? snap.publicUrl : null;
        if (!publicUrl) {
            try { publicUrl = JSON.parse(fs.readFileSync(require('./stateDir').stateFile('tunnel.json'), 'utf8')).url || null; }
            catch (_) { publicUrl = null; }
        }
        const sess = tabPersist.loadSession();
        return {
            publicUrl,
            lanUrls: snap.lan || [],
            pairToken: SESSION_TOKEN || (sess && sess.token) || null,
            passwordRequired: clientAuth.enabled(),
            state: { port: PORT, protocol: 1 },
        };
    },
}).catch(() => {});
voice.mount(app, requireAuthed, sessions, { allowedOrigins: ALLOWED_ORIGINS });

// ── Static ──────────────────────────────────────────────────────────────
app.get('/_config.js', (req, res) => {
    res.type('application/javascript; charset=utf-8');
    if (DEV) res.set('cache-control', 'no-store');
    res.send(CONFIG_SNIPPET);
});

// Serve /protocol.js to the browser so the client can reuse the same schema.
app.get('/_protocol.js', (req, res) => {
    const file = path.join(__dirname, 'protocol.js');
    fs.readFile(file, 'utf8', (err, src) => {
        if (err) { res.status(500).end(); return; }
        res.type('application/javascript; charset=utf-8');
        if (DEV) res.set('cache-control', 'no-store');
        // Convert the CommonJS module into a tiny ES-module-like global so the
        // browser can `import('./_protocol.js')`.
        const esm = src.replace(/module\.exports\s*=\s*\{([\s\S]*?)\};?\s*$/m, (_m, body) => `export { ${body.trim()} };`);
        res.send(esm);
    });
});

app.use((req, res, next) => {
    if (DEV) res.set('cache-control', 'no-store');
    next();
});

// install.sh hit logger. One JSON line per fetch — most reliable conversion
// signal we have, since this is the command on the welcome gate. Writes to
// SOA_WEB_INSTALL_LOG (default ~/.soa-web/install-log.jsonl). Best-effort:
// any I/O error is swallowed so a broken disk can't take the page down.
const INSTALL_LOG_PATH = process.env.SOA_WEB_INSTALL_LOG
    || require('./stateDir').stateFile('install-log.jsonl');
function logInstallHit(req) {
    try {
        const dir = path.dirname(INSTALL_LOG_PATH);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const url = new URL(req.url || '/install.sh', 'http://localhost');
        const entry = {
            ts: new Date().toISOString(),
            ip: (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim(),
            country: req.headers['cf-ipcountry'] || '',
            ua: (req.headers['user-agent'] || '').slice(0, 200),
            ref: url.searchParams.get('ref') || (req.headers['referer'] || ''),
        };
        fs.appendFile(INSTALL_LOG_PATH, JSON.stringify(entry) + '\n', () => {});
    } catch (_) { /* best-effort */ }
}
app.get('/install.sh', (req, res, next) => {
    res.set('cache-control', 'no-store');
    logInstallHit(req);
    next();
});

app.use(express.static(PUBLIC_DIR, { index: 'index.html', extensions: ['html'] }));

// Mobile companion PWA served at /m/
app.use('/m', express.static(MOBILE_DIR, { index: 'index.html', extensions: ['html'] }));
app.get('/m/*', (req, res) => {
    res.sendFile(path.join(MOBILE_DIR, 'index.html'));
});

// Read-only share links (feature-flagged). Registered before the SPA fallback so
// /share/:id serves the viewer instead of the app shell. Additive route subtree.
if (process.env.SOA_WEB_SHARE === '1') {
    try { require('./shareLinks').mount(app, { requireAuthed, publicDir: PUBLIC_DIR, closeViewersForShare }); }
    catch (e) { console.error('share mount failed:', e && e.message); }
}

// SPA fallback — any unknown GET serves index.html so client-side routes work.
app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/_') || req.path.startsWith('/m') || req.path.startsWith('/share')) return next();
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// ── HTTP + WS server ────────────────────────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

// ── Read-only per-tab share links (feature-flagged; default OFF) ──────────────
const shareRegistry = require('./shareRegistry');
const SHARE_ENABLED = process.env.SOA_WEB_SHARE === '1';

server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    const ua = (req.headers['user-agent'] || '').slice(0, 80);
    const origin = req.headers.origin || '(none)';
    dbg('ws-upgrade', 'incoming', url.pathname, 'origin=' + origin, 'hasCookie=' + !!req.headers.cookie, 'hasToken=' + !!url.searchParams.get('t'), 'ua=' + ua);
    // Preview upgrades bypass Express middleware; apply the same gate here.
    if (url.pathname.startsWith('/preview/')) {
        const status = previewAccess(req);
        if (status !== 200) {
            socket.write(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Unauthorized'}\r\n\r\n`);
            socket.destroy();
            return;
        }
        if (preview.proxyUpgrade(req, socket, head)) return;
    }
    if (url.pathname !== '/ws') { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }

    // ── Share-link viewer: a scoped, read-only socket bound to ONE tab. The
    // share token is its own authorization, so this branch runs BEFORE the
    // session-token / origin / cookie gates and hands off to a restricted
    // connect handler that never joins session.sockets.
    if (SHARE_ENABLED && (url.searchParams.get('share') || url.searchParams.get('st'))) {
        const rec = shareRegistry.resolve(url.searchParams.get('share'), url.searchParams.get('st'));
        if (!rec) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
        // A share token is a bearer capability, but still refuse a cross-origin WS
        // from an arbitrary third-party page (embedding/clickjacking). In cross-
        // site (tunnel) mode only the served origin + tunnel origin may open it.
        const _shareOrigin = req.headers.origin;
        if (CROSS_SITE && _shareOrigin && !ALLOWED_ORIGINS.includes(_shareOrigin)) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
        }
        const shareSession = sessions.get(rec.sessionId);
        if (!shareSession || !shareSession.tabMgr || !shareSession.tabMgr.get(rec.tabId)) {
            socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return;
        }
        wss.handleUpgrade(req, socket, head, ws => onShareConnect(ws, shareSession, rec, req));
        return;
    }

    // Pairing password (when set): a remote socket must carry an unlock, as the
    // `u=` query param the mobile client appends or the unlock cookie. The
    // HTTP side answers 401 with passwordRequired so the client can prompt;
    // a WS upgrade has no body, so 401 is all we can say — the client learns
    // the reason from /api/ping, which it probes before every open anyway.
    if (!clientAuth.isUnlocked(req, { isLocal: sessionManager.isLocalRequest(req), signKey: SIGN_KEY })) {
        dbg('ws-upgrade', 'REJECT 401: pairing password not unlocked for this device');
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
    }

    if (SESSION_TOKEN) {
        const presented = url.searchParams.get('t') || '';
        if (!constantTimeEq(presented, SESSION_TOKEN)) {
            dbg('ws-upgrade', 'REJECT 401: session token mismatch (presented len=' + presented.length + ')');
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
        }
    }

    // When the allowlist is configured, enforce it on WS upgrades too so a
    // random page can't open an authenticated shell against this backend.
    // Skip this check when a valid SESSION_TOKEN was presented — the token
    // already proves authorization (covers mobile via tunnel URLs that
    // aren't in the static allowlist).
    const tokenValid = SESSION_TOKEN && constantTimeEq(url.searchParams.get('t') || '', SESSION_TOKEN);
    if (CROSS_SITE && !tokenValid) {
        const origin = req.headers.origin;
        const sameOrigin = !origin; // curl / non-browser clients
        if (!sameOrigin && !ALLOWED_ORIGINS.includes(origin)) {
            dbg('ws-upgrade', 'REJECT 403: origin not in allowlist:', origin, '— allowed:', ALLOWED_ORIGINS.join(','));
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
        }
    }

    const existing = ((req) => {
        const raw = auth.readCookie(req.headers.cookie || '', auth.COOKIE_NAME);
        if (!raw) return null;
        const decoded = auth.verify(raw, SIGN_KEY);
        if (!decoded) return null;
        try {
            const payload = JSON.parse(Buffer.from(decoded, 'base64url').toString('utf8'));
            return sessions.getByToken(payload.sub);
        } catch (_) { return null; }
    })(req);

    // A phone that scanned the QR presents the desktop session's per-session
    // token as ?t=. Possessing it authorizes sharing THAT session — this is the
    // pairing capability, and it's what a remote caller needs to get in.
    const presentedTok = url.searchParams.get('t') || '';
    const tokenSession = presentedTok ? sessions.getByToken(presentedTok) : null;

    // Share the primary desktop session (the one with live tabs) whenever a
    // *trusted* connection doesn't already own a non-empty session. Mobile picks
    // up its OWN empty cookie-session from authed /api/* polls; honoring that
    // cookie would bind it to an empty session and show a dead terminal while
    // the desktop streams to the primary — the "different state per device"
    // divergence. Only a session that already has tabs is trusted over primary.
    const existingHasTabs = existing && existing.tabMgr && existing.tabMgr.order.length > 0;
    const isLocal = sessionManager.isLocalRequest(req);
    const tokenSessionHasTabs = !!(tokenSession && tokenSession.tabMgr && tokenSession.tabMgr.order.length > 0);
    const decision = tunnelGate.decideWsBind({
        tokenSession, tokenSessionHasTabs, existingHasTabs, isLocal, openTunnel: OPEN_TUNNEL, sessionTokenMode: !!SESSION_TOKEN,
        primaryExists: !!_findPrimarySession(),
    });

    if (decision.action === 'reject') {
        // Anonymous tunnel visitor: no pairing token, no populated session of
        // its own. Never hand it the primary desktop shell.
        dbg('ws-upgrade', 'REJECT 401: remote /ws without a valid pairing token');
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
    }

    let session, via = decision.via;
    if (decision.source === 'token') {
        session = tokenSession;
    } else if (decision.source === 'cookie') {
        session = existing;
    } else { // primary-or-new (trusted callers only)
        const primary = _findPrimarySession();
        if (primary && primary !== existing) {
            if (existing) dbg('ws-upgrade', 'cookie session', existing.id.slice(0, 8), 'is empty — sharing primary', primary.id.slice(0, 8));
            if (tokenSession) dbg('ws-upgrade', 'token session', tokenSession.id.slice(0, 8), 'is empty — sharing primary', primary.id.slice(0, 8));
            session = primary;
            via = tokenSession ? decision.via : (existing ? 'primary-over-empty-cookie' : 'primary-share');
        } else if (existing) {
            session = existing; via = 'cookie-empty';
        } else {
            session = sessions.create();
            savePrimarySessionIfNeeded(session);
            via = 'new';
            dbg('ws-upgrade', 'bound to NEW empty session', session.id.slice(0, 8), '(no cookie match, no primary found — mobile will see no tabs)');
        }
    }
    const tabCount = session.tabMgr ? session.tabMgr.order.length : 0;
    dbg('ws-upgrade', 'bound to session', session.id.slice(0, 8), 'via', via, '— tabs=' + tabCount, 'existingSockets=' + session.sockets.size, 'local=' + isLocal);
    wss.handleUpgrade(req, socket, head, ws => onWsConnect(ws, session, req));
});

function _findPrimarySession() {
    for (const s of sessions.sessions.values()) {
        if (s.tabMgr && s.tabMgr.order.length > 0) return s;
    }
    return null;
}

function _broadcastDeviceCount(session, excludeWs) {
    const count = session.sockets.size;
    const payload = frame(MSG.SNAPSHOT, {
        tabs: session.tabMgr ? session.tabMgr.list() : [],
        activeId: session.activeTab || 0,
        graveyard: session.tabMgr ? session.tabMgr.graveyardList() : [],
        connectedDevices: count,
    });
    for (const ws of session.sockets) {
        if (ws === excludeWs) continue;
        if (!ws || ws.readyState !== 1) continue;
        try { ws.send(payload); } catch (_) {}
    }
}

// Bring ONE tab's PTY to the grid every attached viewer can actually render,
// and tell the clients what that grid is. See termGeometry.js for why the
// smallest viewer wins: a PTY wider than the emulator showing it does not get
// clipped, it gets soft-wrapped, and the wrapped tail lands on top of the next
// row's left-hand columns.
//
// Called from the three places the answer can change: an inbound resize, a tab
// becoming active (which is when a background tab's stale size finally
// matters), and a socket closing (which is how a window that no longer exists
// used to go on pinning every PTY to its width).
function syncTabGeometry(session, tabId) {
    const mgr = session && session.tabMgr;
    const tab = mgr && mgr.get(tabId);
    if (!tab) return null;
    const size = termGeometry.agreedSize(termGeometry.liveViewports(session.sockets));
    if (!size) return null;
    if (tab.cols === size.cols && tab.rows === size.rows) return size;
    dbg('geometry', 'tab=' + tabId, tab.cols + 'x' + tab.rows, '→', size.cols + 'x' + size.rows,
        '(min across ' + session.sockets.size + ' socket(s))');
    tab.resize(size.cols, size.rows);
    const f = frame(MSG.TERM_SIZE, { id: tabId, cols: size.cols, rows: size.rows });
    session.send(f);
    if (SHARE_ENABLED && session.shareViewers.size) session.sendToShareViewers(tabId, f);
    return size;
}

function restoreSavedTabsIntoSession(session) {
    // The pairing gate can bind a saved token to a different, already-live
    // primary session. Restore into the session it actually selected; the
    // multiset plan skips shells already live in any session.
    if (_diskRestoreRan || session._diskRestored) return;
    // Seed each new shell's
    // scrollback with the bytes saved by the prior run so the user sees
    // the conversation/work that was on screen before the restart. The
    // PTY itself is fresh — divider makes that explicit so nobody
    // mistakes the seeded text for a live process. Match scrollback to
    // tab by index; cwd doubles as a sanity check so a desync between the
    // two files doesn't cross-paste history.
    //
    // Runs even when the session already holds tab(s): the old
    // "order.length === 0" gate meant any client that got a tab in first
    // (a mobile view binding right at boot) cancelled rehydration
    // entirely and its tiny list then persisted over the saved fleet —
    // the 2026-07-08 fleet loss. Saved entries already represented live
    // (same cwd, multiset) are skipped, and the per-session latch stops
    // a second pass, so nothing double-opens.
    const saved = tabPersist.load();
    if (saved && Array.isArray(saved.tabs) && saved.tabs.length > 0 && !session._diskRestored) {
        session._diskRestored = true;
        // Live conversation ids captured just before this restart win over
        // the ids the previous daemon flushed (see sessionIdentity.applyHints).
        try {
            const h = sessionIdentity.applyHints(saved.tabs, STATE_DIR);
            if (h.reason !== 'none') console.log(`identity: session hints ${h.reason}, ${h.applied} tab id(s) corrected`);
        } catch (_) { /* never block a restore on hints */ }
        _diskRestoreRan = true;
        tabPersist.saveSession({ id: session.id, token: session.token });
        const shellEnv = envStore.getEnvForShell();
        const savedSb = tabPersist.loadScrollback();
        const sbList = (savedSb && Array.isArray(savedSb.tabs)) ? savedSb.tabs : [];
        // Live cwd multiset across EVERY session (tabPersist.liveCwdCounts):
        // a saved tab is re-opened only when no session at all has a live
        // shell for it. Counting just this session re-launched the whole
        // running fleet into an empty session on 2026-08-25.
        const plan = tabPersist.planRestore(saved.tabs, tabPersist.liveCwdCounts(sessions.sessions.values()));
        const restoredTabs = [];
        const skipped = plan.skipped;
        plan.open.forEach(({ entry, index: i }) => {
            const cwd = entry.cwd && fs.existsSync(entry.cwd) ? entry.cwd : undefined;
            const sb = sbList[i];
            const prior = (sb && sb.cwd === entry.cwd && typeof sb.scrollback === 'string') ? sb.scrollback : '';
            const label = entry.userRenamed && entry.title ? entry.title : (cwd || 'tab');
            // The reset is NOT conditional on having scrollback to replay.
            // A tab with no saved scrollback still inherits whatever mode
            // the dead TUI left armed in the client's xterm (that state
            // lives in the browser and survives the reconnect).
            const seed = prior
                ? SANE_TERM_RESET + prior + `\r\n\x1b[2m── ${label} · context restored from previous session (fresh shell) ──\x1b[0m\r\n` + SANE_TERM_RESET
                : SANE_TERM_RESET;
            const tab = session.tabMgr.open({
                title: entry.userRenamed ? entry.title : undefined,
                cwd,
                env: shellEnv,
                silent: true,
                seedScrollback: seed || undefined,
                agent: entry.agent || null,
            });
            if (tab && cwd) {
                // Carry the tab's own conversation across the restart, so the
                // allocator below can honour identity before recency.
                if (entry.sessionId) tab.sessionId = entry.sessionId;
                restoredTabs.push({ tab, cwd, agent: entry.agent || null, sessionId: entry.sessionId || null });
            }
        });
        console.log(`restore-on-connect: rehydrated ${restoredTabs.length}/${saved.tabs.length} saved tab(s)`
            + (skipped ? ` (${skipped} already live in some session)` : ''));
        desktopStream.rebindToRestoredSession(session);
        // A fresh daemon respawns dead shells, so each tab's Claude
        // conversation is gone unless we resume it. Auto-resume the tabs
        // whose cwd has a recent transcript (SOA_WEB_NO_AUTO_RESUME=1 off).
        if (restoredTabs.length && automations.enabled('autoResume')) {
            scheduleAutoResume(restoredTabs, session.tabMgr);
        }
    }

}

function onWsConnect(ws, session, req) {
    ws._isLocalDesktop = sessionManager.isLocalRequest(req);
    ws._connectedAt = Date.now();
    ws._userAgent = (req && req.headers && req.headers['user-agent']) || '';
    // Real client IP for the WorldView peer map. Behind cloudflared the visitor
    // IP arrives as CF-Connecting-IP; LAN/localhost clients keep their private
    // address (geolocated to the server's egress in /api/geo/peers).
    const _h = (req && req.headers) || {};
    ws._remoteIp = (_h['cf-connecting-ip'] || (_h['x-forwarded-for'] || '').split(',')[0]
        || (req && req.socket && req.socket.remoteAddress) || '').toString().trim();
    session.attachSocket(ws);
    session.touch();
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    if (!session.tabs) session.tabs = [];
    if (!session._termBatcher) {
        session._termBatcher = new TermBatcher({
            sockets: () => session.sockets,
            activeTab: () => session.activeTab,
            onShare: SHARE_ENABLED
                ? (tabId, f) => { if (session.shareViewers.size) session.sendToShareViewers(tabId, f); }
                : null,
        });
    }
    if (!session.tabMgr) {
        session.tabMgr = new TabManager({
            onData: (tabId, data) => {
                agg('term-out', 'session=' + session.id.slice(0, 8) + ' tab=' + tabId, data.length, '→ ' + session.sockets.size + ' socket(s)');
                // Queued, not sent: many tabs producing at once collapse into
                // one frame per tick instead of one frame per chunk per tab.
                // See termBatch.js — the client's cost stops scaling with the
                // number of running agents.
                session._termBatcher.push(tabId, data);
                // The supervisor is in-process and cheap, so it still sees
                // every chunk the instant it lands — batching is a wire
                // concern, not a bookkeeping one.
                try { sessionManager.ensure(session).feed(tabId, data); } catch (_) {}
            },
            // Every byte typed INTO a tab (keys, mobile line, manager send) — the
            // supervisor reassembles prompts so ones rejected by a usage-limit
            // banner can be replayed at the reset.
            onInput: (tabId, data) => {
                try { sessionManager.ensure(session).feedInput(tabId, data); } catch (_) {}
            },
            onTabsChange: list => {
                // If the active tab just went away, pick the next available
                // one so HELLO after a reload doesn't point at a dead id.
                if (session.activeTab && !list.some(t => t.id === session.activeTab)) {
                    session.activeTab = (list[0] && list[0].id) || 0;
                }
                session.send(frame(MSG.SNAPSHOT, {
                    tabs: list,
                    activeId: session.activeTab || 0,
                    graveyard: session.tabMgr.graveyardList(),
                    connectedDevices: session.sockets.size,
                }));
                tabPersist.save(session.tabMgr);
            },
            onExit: (tabId, code) => {
                // Before the tab is forgotten and the shrunken list saved: lets
                // tabPersist tell one shell exiting from the fleet dying at once.
                try { tabPersist.noteShellExit(); } catch (_) {}
                try { agentBrowser.teardown(tabId); } catch (_) {}
                // Emit a clean 'exited' manager event + forget stale tab state
                // (status, stuck latch). forget() was never called before — a
                // latent leak the event/stuck machinery would otherwise inherit.
                try { sessionManager.ensure(session).noteExit(tabId); } catch (_) {}
                const _ef = frame(MSG.TERM_EXIT, { id: tabId, code });
                session.send(_ef);
                if (SHARE_ENABLED && session.shareViewers.size) session.sendToShareViewers(tabId, _ef);
            },
        });

        // Periodic cwd poll: catches directory changes from running programs
        // (scripts, subshells) that don't trigger the Enter-key poll path.
        session._cwdInterval = setInterval(() => {
            for (const id of session.tabMgr.order) {
                session.tabMgr.pokeCwd(id);
            }
        }, 3000);
        if (session._cwdInterval.unref) session._cwdInterval.unref();

        // Deliver queued messages the moment their agent is back at its input
        // box. Deliberately NOT on the manager tick below: that one is
        // entitlement-gated and never runs on a free install, and a message you
        // queued for your own terminal must not silently never arrive. It polls
        // readiness rather than waiting for a status event, for the same reason
        // meetings do — an agent already at its input box can finish a turn
        // without emitting anything to wake us. Costs one array-length check
        // per tick while the queue is empty, which is nearly always.
        session._queueInterval = setInterval(() => {
            try { sessionManager.ensure(session).tickQueues(); } catch (_) {}
        }, 2000);
        if (session._queueInterval.unref) session._queueInterval.unref();

        // Supervisor tick: refresh stuck/idle derivations and push a MANAGER
        // snapshot to the dashboard. Always-on (independent of connected clients)
        // — but ONLY when the manager feature is entitled. On a free install this
        // premium supervision loop never runs, so there's zero overhead and no
        // manager frames leak to the client. (Install-wide today; filter per
        // connection here once entitlement is per-user.)
        session._managerInterval = setInterval(() => {
            if (!entitlements.isEnabled('manager')) return;
            try {
                const m = sessionManager.ensure(session);
                m.emitStuckSweep();   // time-derived 'stuck' → manager event
                // Advance any open group meeting: relay new lines into the
                // members that are ready for a turn. Rides this tick rather than
                // its own timer so there is nothing extra to unref or tear down,
                // and so it inherits the manager entitlement check above.
                m.tickMeetings();
                m.broadcast();
            } catch (_) {}
        }, 3000);
        if (session._managerInterval.unref) session._managerInterval.unref();

        autoPilot.instance.attach(session.tabMgr, (tabId) => session._agentStatus && session._agentStatus.get(tabId) || 'idle');
    }

    restoreSavedTabsIntoSession(session);

    try {
        const tabList = session.tabMgr.list();
        const activeId = (session.activeTab && tabList.some(t => t.id === session.activeTab))
            ? session.activeTab
            : (tabList[0] && tabList[0].id) || 0;
        // Replay scrollback so a reloading browser catches up on everything it
        // missed — tabs, which one was active, and accumulated output — before
        // any new term-data frames arrive. This is what makes a refresh
        // non-destructive.
        //
        // Send ONLY the active tab's scrollback inline with HELLO; stream every
        // other tab's scrollback as separate REPLAY frames afterwards. With
        // ~17 tabs × up to 256 KiB each, a single all-tabs HELLO is multiple MB.
        // A WebSocket frame is atomic on the wire: while that one frame crawls
        // over a slow mobile/tunnel link, NO ping/pong control frame can
        // interleave, so both the client's 9 s app-heartbeat and the server's
        // 5 s ws.ping() watchdog fire and tear the socket down — which
        // reconnects and resends the same giant frame: an endless reconnect
        // loop that also makes the terminal take "a minute" to appear. Split
        // into per-tab frames so heartbeats interleave → stable socket, and the
        // tab the user actually lands on paints immediately.
        const helloReplay = [];
        const activeData = session.tabMgr.scrollback(activeId);
        if (activeData && activeData.length) helloReplay.push({ id: activeId, data: activeData });
        ws.send(frame(MSG.HELLO, {
            serverVersion: 1,
            serverTime: Date.now(),
            tabs: tabList,
            activeId,
            replay: helloReplay,
            graveyard: session.tabMgr.graveyardList(),
            connectedDevices: session.sockets.size,
        }));
        dbg('ws-hello', 'sent to', ws._userAgent.slice(0, 40), '— tabs=' + tabList.length, 'activeId=' + activeId, 'activeReplayBytes=' + (activeData ? activeData.length : 0), 'devices=' + session.sockets.size);
        // Stream the remaining tabs' scrollback (active tab excluded — it went
        // out in HELLO). Best-effort, off the connect path.
        streamBackgroundReplay(ws, session, tabList, activeId);
        // Notify other clients that a new device joined
        _broadcastDeviceCount(session, ws);
    } catch (_) { /* ignore */ }

    ws.on('message', raw => {
        session.touch();
        // Any inbound frame proves the peer is alive — credit it the same way a
        // WS pong does. The mobile client app-pings every 4s, so a live socket
        // stays marked alive even when the browser's automatic control-frame
        // pong is momentarily queued behind a burst of terminal output.
        ws.isAlive = true;
        const msg = parse(raw.toString());
        if (!msg) return;
        switch (msg.t) {
            case MSG.PING:
                try { ws.send(frame(MSG.PONG, { ts: Date.now() })); } catch (_) {}
                break;
            case MSG.REQUEST:
                if (msg.d && msg.d.what === 'snapshot') {
                    session.send(frame(MSG.SNAPSHOT, {
                        tabs: session.tabMgr.list(),
                        graveyard: session.tabMgr.graveyardList(),
                        connectedDevices: session.sockets.size,
                    }));
                }
                break;
            case MSG.INPUT:
                handleInput(session, msg.d || {}, ws);
                break;
            default: /* forward-compat: ignore unknown types */ break;
        }
    });

    ws.on('close', () => {
        try { agentBrowser.unsubscribeAll(ws); } catch (_) {}
        desktopStream.disconnect(session, ws);
        session.detachSocket(ws);
        // A window that has gone away must stop constraining the grid. Only the
        // tab on screen is re-sized now; the rest pick the new size up when they
        // are next activated, so closing a laptop lid is not 22 SIGWINCHes.
        try { if (ws._viewport && session.activeTab) syncTabGeometry(session, session.activeTab); } catch (_) {}
        _broadcastDeviceCount(session);
    });
    ws.on('error', () => { /* close handler will fire too */ });
}

// A read-only share socket: bound to ONE tab, receives only that tab's output,
// accepts NO input. Deliberately NOT added to session.sockets, so it never sees
// the full broadcast (other tabs, manager frames, snapshots, device counts).
function onShareConnect(ws, session, rec, req) {
    const tabId = Number(rec.tabId);
    ws._shareMode = true;
    ws._shareTabId = tabId;
    ws._shareId = rec.shareId;   // so revoke/expiry can find + close THIS socket
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    session.addShareViewer(tabId, ws);
    try {
        const meta = (session.tabMgr.list() || []).find(t => t.id === tabId);
        const scroll = session.tabMgr.scrollback(tabId);
        ws.send(frame(MSG.HELLO, {
            serverVersion: 1,
            serverTime: Date.now(),
            tabs: meta ? [meta] : [],
            activeId: tabId,
            replay: (scroll && scroll.length) ? [{ id: tabId, data: scroll }] : [],
            graveyard: [],
            connectedDevices: 1,
            shareMode: 'read',
        }));
    } catch (_) {}
    ws.on('message', raw => {
        // Read-only: honor keepalive ping only; drop everything else (no input).
        const msg = parse(raw.toString());
        if (msg && msg.t === MSG.PING) { try { ws.send(frame(MSG.PONG, { ts: Date.now() })); } catch (_) {} }
    });
    ws.on('close', () => { try { session.removeShareViewer(tabId, ws); } catch (_) {} });
    ws.on('error', () => {});
}

// Revocation/expiry must cut the LIVE socket, not just flip a registry flag —
// else a connected viewer keeps streaming the terminal forever. Close every
// viewer socket carrying this shareId across all sessions.
function closeViewersForShare(shareId) {
    let closed = 0;
    for (const s of sessions.sessions.values()) {
        if (!s.shareViewers) continue;
        for (const set of s.shareViewers.values()) {
            for (const ws of set) {
                if (ws._shareId === shareId) { try { ws.close(1008, 'share revoked'); closed++; } catch (_) {} }
            }
        }
    }
    return closed;
}

// Belt-and-braces: periodically close any viewer whose share is no longer live
// (revoked or past its TTL), so expiry is enforced on the wire too.
if (SHARE_ENABLED) {
    const _shareSweep = setInterval(() => {
        for (const s of sessions.sessions.values()) {
            if (!s.shareViewers) continue;
            for (const set of s.shareViewers.values()) {
                for (const ws of set) {
                    if (ws._shareId && !shareRegistry.isLive(ws._shareId)) {
                        try { ws.close(1008, 'share expired'); } catch (_) {}
                    }
                }
            }
        }
    }, 5000);
    if (_shareSweep.unref) _shareSweep.unref();
}

// Auto-resume Claude in tabs restored after a daemon restart. The respawned
// shells are fresh (dead), so each tab's conversation is lost unless we resume
// it. For every restored tab whose cwd has a recent Claude transcript, type
//   claude --resume <latest-session> || claude --continue
// once the shell has had a moment to print its prompt, staggered so N claudes
// don't all cold-start at once. The project scan is deferred off the connect
// path. Disable with SOA_WEB_NO_AUTO_RESUME=1.
function scheduleAutoResume(restoredTabs, tabMgr) {
    setTimeout(() => {
        let map, codexMap = new Map();
        try { map = claudeSessions.latestSessionByCwd(72); }
        catch (e) { dbg('auto-resume', 'scan failed', String((e && e.message) || e)); return; }
        try { codexMap = codexSessions.latestSessionByCwd(72); } catch (_) {}

        // DISTINCT threads for tabs that share a directory.
        //
        // The maps above are one-id-per-cwd, which is wrong the moment two tabs
        // sit on the same project: every one of them resumes the newest thread,
        // so all but one abandon their own conversation. It bit Codex hardest —
        // three tabs on ~/Desktop, six separate threads there, all collapsing
        // onto the same id on every restart. fleetRestore has solved this for
        // Claude since the shared-cwd hijack of 2026-07-10; the boot path never
        // got the same treatment, and Codex had no list allocator at all.
        //
        // Each (agent, cwd) gets a queue of its recent threads, newest first,
        // and every tab takes the next unclaimed one. Running out falls back to
        // the newest id — today's behaviour — so this can only ever match or
        // improve on what happened before, never regress.
        const queues = new Map();   // "agent\0cwd" -> [sessionId…]
        try {
            const wanted = new Set(restoredTabs.map(r => r.cwd).filter(Boolean));
            const cl = fleetRestore.recentSessionsByCwd(wanted, 168);
            for (const [cwd, list] of cl) queues.set('claude\0' + cwd, list.map(x => x.sessionId));
        } catch (_) { /* fall back to the single-id map below */ }
        try {
            for (const [cwd, list] of codexSessions.recentSessionsByCwd(168)) {
                queues.set('codex\0' + cwd, list.map(x => x.sessionId));
            }
        } catch (_) { /* ditto */ }
        // A tab's OWN thread is claimed first, and removed from its queue so no
        // sibling can be handed it. Only tabs with no remembered conversation
        // draw from what is left — identity first, recency only as a filler.
        const claimed = new Set();
        for (const r of restoredTabs) {
            if (!r.sessionId) continue;
            const key = (r.agent || 'claude') + '\0' + r.cwd;
            const q = queues.get(key);
            if (q) {
                const i = q.indexOf(r.sessionId);
                if (i !== -1) q.splice(i, 1);
            }
            claimed.add(r.sessionId);
        }
        // Every id handed to a tab in this pass. One conversation, one tab:
        // two agents resuming the same transcript interleave their writes and
        // each overwrites the other's context.
        const handed = new Set();
        const takeDistinct = (kind, cwd, fallback) => {
            const q = queues.get(kind + '\0' + cwd);
            while (q && q.length) {
                const id = q.shift();
                if (!claimed.has(id) && !handed.has(id)) return id;   // never hand out a tab's own thread
            }
            // The queue ran dry. The newest-for-cwd fallback is only safe when
            // nobody owns it. On 2026-11-16 it was not: three tabs on
            // ~/Desktop/Side-Proj all landed on one stray "hi" transcript, and
            // a tab on ~/.soa-web took the .soa-web tab's own thread. Better a
            // bare shell the user can resume by hand than a hijacked thread.
            return (fallback && !claimed.has(fallback) && !handed.has(fallback)) ? fallback : null;
        };

        let n = 0;
        for (const { tab, cwd, agent } of restoredTabs) {
            if (cwd === require('./voiceChat').CWD) continue;
            // Relaunch the agent the tab was actually running (persisted in
            // tabs.json); an unknown tab follows whichever transcript is newer.
            const ch = map.get(cwd), cx = codexMap.get(cwd);
            const kind = agent || (cx && (!ch || cx.mtime > ch.mtime) ? 'codex' : 'claude');
            const hit = kind === 'codex' ? cx : ch;
            // `hit` exists only to supply a FALLBACK id from the cwd, so a tab
            // that remembers its own thread needs no hit at all. Requiring one
            // stranded precisely the tabs whose identity we DO know — a thread
            // older than the lookup window, or a project whose transcripts have
            // been pruned — leaving them sitting at a bare shell.
            if (!hit && !tab.sessionId) continue;
            // Identity beats every guess: a tab that remembers its own thread
            // resumes exactly that, and takes nothing from the shared pool.
            // A persisted id that a sibling already took (tabs.json can carry
            // duplicates written by an earlier bad restore) is not identity.
            if (tab.sessionId && handed.has(tab.sessionId)) {
                console.log(`auto-resume: tab #${tab.id} shares ${tab.sessionId.slice(0, 8)} with another tab — not resuming it twice`);
                tab.sessionId = null;
            }
            const sessionId = tab.sessionId || takeDistinct(kind, cwd, hit && hit.sessionId);
            if (!sessionId) {
                console.log(`auto-resume: tab #${tab.id} (${kind}, ${cwd}) has no conversation of its own left — leaving a shell`);
                continue;
            }
            handed.add(sessionId);
            const wait = n * 1500; // stagger cold-starts
            n++;
            setTimeout(() => {
                // Shared launch helper: reliable split-write submit + the same
                // resume-vs-fresh chain the manager's `spawn` action uses, so
                // boot-restore and agent-spawn can't drift apart. No-op if the
                // PTY already exited.
                automations.announce(tabMgr, tab.id, 'auto-resume');
                try { sessionManager.launchClaude(tab, cwd, { resume: true, sessionId, coldFallback: false, agent: kind }); } catch (_) {}
            }, wait);
        }
        if (n) dbg('auto-resume', `armed ${n}/${restoredTabs.length} restored tab(s)`);
    }, 1200);
}

function handleInput(session, d, ws) {
    const mgr = session.tabMgr;
    if (d.kind === INPUT_KIND.TERM_RESIZE) {
        dbg('input', 'TERM_RESIZE from device — tab=' + d.id, d.cols + 'x' + d.rows, '(shared pty takes the MIN across live viewers)');
    } else if (d.kind === INPUT_KIND.TERM_KEYS) {
        dbg('input', 'TERM_KEYS tab=' + d.id, JSON.stringify((d.text || '').slice(0, 16)));
    } else if (d.kind) {
        dbg('input', d.kind, 'tab=' + (d.id != null ? d.id : '-'));
    }
    // Debounce cwd polling per tab: a typed `cd /foo && cd /bar` bursts
    // several CRs within a few ms, and we only want one lsof/readlink per
    // burst. The timer is stored on the session so it's GC'd with it.
    const schedulePokeCwd = (id) => {
        const poll = session._cwdPoll || (session._cwdPoll = new Map());
        clearTimeout(poll.get(id));
        poll.set(id, setTimeout(() => {
            poll.delete(id);
            mgr.pokeCwd(id);
        }, 120));
    };
    switch (d.kind) {
        case INPUT_KIND.NEW_TAB: {
            const cwd = (typeof d.cwd === 'string' && d.cwd && fs.existsSync(d.cwd)) ? d.cwd : undefined;
            const t = mgr.open({ cols: d.cols, rows: d.rows, cwd, silent: true, env: envStore.getEnvForShell() });
            session.activeTab = t.id;
            session.send(frame(MSG.SNAPSHOT, { tabs: mgr.list(), activeId: t.id, connectedDevices: session.sockets.size }));
            break;
        }
        case INPUT_KIND.SWITCH_TAB: {
            if (mgr.get(d.id) && session.activeTab !== d.id) {
                session.activeTab = d.id;
                // The moment a tab goes on screen is the moment its geometry
                // has to be right. Doing it here rather than for all 22 tabs on
                // every window resize is deliberate: a PTY resize is a SIGWINCH
                // and a SIGWINCH makes the agent repaint its entire TUI.
                syncTabGeometry(session, d.id);
                session.send(frame(MSG.SNAPSHOT, { tabs: mgr.list(), activeId: d.id, connectedDevices: session.sockets.size }));
            }
            break;
        }
        case INPUT_KIND.CLOSE_TAB:
            // Explicit user intent — lets the persist shrink-guard tell a real
            // "close my tabs" apart from a boot-race clobber.
            tabPersist.noteUserClose();
            mgr.close(d.id);
            break;
        case INPUT_KIND.MOVE_TAB:
            mgr.move(d.id, d.before);
            break;
        case INPUT_KIND.RENAME_TAB: {
            const title = typeof d.title === 'string' ? d.title.slice(0, 64) : '';
            mgr.rename(d.id, title);
            break;
        }
        case INPUT_KIND.SET_TITLE: {
            // OSC 0/2 title sequences from programs (zsh prompt, Claude Code
            // status line, etc.) are intentionally ignored for tab naming.
            // Tab names follow the cwd folder name exclusively, unless the
            // user manually renames. This prevents noisy programs from
            // constantly overriding the clean folder-based label.
            break;
        }
        case INPUT_KIND.RESTORE_TAB: {
            // Pop the chosen entry (or the most-recent one) from the graveyard
            // and spawn a fresh shell at its saved cwd. The new tab's scrollback
            // is pre-seeded with the archived bytes + a divider — the client
            // will receive those bytes as normal TERM_DATA from onData once it
            // switches in, via the next HELLO/reconnect, or via the new-tab
            // SNAPSHOT below. Replay the seed now to the live socket so the
            // user sees the context without needing a reload.
            const t = mgr.restore({ id: d.id != null ? +d.id : null, cols: d.cols, rows: d.rows });
            if (t) {
                session.activeTab = t.id;
                session.sendTerminalData(t.id, frame(MSG.TERM_DATA, { id: t.id, data: mgr.scrollback(t.id) }));
                session.send(frame(MSG.SNAPSHOT, {
                    tabs: mgr.list(),
                    activeId: t.id,
                    graveyard: mgr.graveyardList(),
                    connectedDevices: session.sockets.size,
                }));
            }
            break;
        }
        case INPUT_KIND.TERM_KEYS: {
            const tab = mgr.get(d.id);
            if (tab) {
                // A client that fans input out (broadcast / CAST) marks the
                // first frame with `via`, so the divider names the source
                // instead of the text impersonating local typing.
                if (typeof d.via === 'string' && d.via) automations.announce(mgr, d.id, d.via.slice(0, 40));
                const text = d.text || '';
                // What comes back from this write is ECHO. Tell the batcher, so
                // it stops holding this tab's output for the batching window
                // while somebody is typing into it.
                try { if (session._termBatcher) session._termBatcher.noteInput(d.id); } catch (_) {}
                tab.write(text);
                // Enter (CR/LF) is the only keystroke that plausibly ends
                // a `cd` command — poll the shell's cwd on a short delay
                // so node-pty has time to flush and the shell has time to
                // chdir. Throttled per-tab to keep lsof off the hot path.
                if (/[\r\n]/.test(text)) schedulePokeCwd(d.id);
            }
            break;
        }
        case INPUT_KIND.TERM_RESIZE: {
            if (!mgr.get(d.id)) break;
            // The viewport belongs to the SOCKET, not the tab: every tab in a
            // session shares one terminal area on screen, so one measurement
            // describes all of them — including tabs this client has never
            // opened, which is how a background agent used to sit at the 120x32
            // spawn size until you happened to visit it.
            // `hidden` is the client telling us it is not on screen. A viewer
            // nobody is looking at must not be the one that decides the grid —
            // see termGeometry.js. Absent from an older client = visible.
            const vp = termGeometry.normalizeViewport(d.cols, d.rows, d.hidden === true);
            if (ws && vp) ws._viewport = vp;
            syncTabGeometry(session, d.id);
            break;
        }
        case INPUT_KIND.CLIENT_CAPS: {
            // What this socket can decode. Absent = the original one-frame-per
            // chunk wire, which every client understands.
            if (ws) ws._caps = Object.assign({}, ws._caps, (d.caps && typeof d.caps === 'object') ? d.caps : {});
            break;
        }
        case INPUT_KIND.HOTKEY: {
            const tab = mgr.get(d.id);
            if (!tab) break;
            const combo = (d.combo || '').toLowerCase();
            const map = {
                'ctrl+c': '\x03', 'ctrl+d': '\x04', 'ctrl+z': '\x1a',
                'ctrl+l': '\x0c', 'ctrl+a': '\x01', 'ctrl+e': '\x05',
                'ctrl+k': '\x0b', 'ctrl+u': '\x15', 'ctrl+w': '\x17',
                'esc':    '\x1b',
                'enter':  '\r', 'tab': '\t', 'backspace': '\x7f',
                'up':     '\x1b[A', 'down': '\x1b[B', 'right': '\x1b[C', 'left': '\x1b[D',
            };
            if (map[combo]) tab.write(map[combo]);
            break;
        }
        case INPUT_KIND.SHELL_COMMAND: {
            // Only CLI tooling (soa-relaunch etc.) sends this kind — never a
            // human keystroke — so it is always attributed.
            const tab = mgr.get(d.id);
            if (tab && typeof d.line === 'string') {
                automations.announce(mgr, d.id, (typeof d.via === 'string' && d.via) ? d.via.slice(0, 40) : 'api · shell-command');
                tab.write(d.line + '\r');
            }
            break;
        }
        case INPUT_KIND.CTX_REPORT: {
            const pct = Number(d.pct);
            if (Number.isFinite(pct) && d.id) {
                autoCompact.reportCtx(mgr, d.id, pct);
                try { sessionManager.ensure(session).reportCtx(d.id, pct); } catch (_) {}
            }
            break;
        }
        case INPUT_KIND.BROWSER_SUBSCRIBE:
            // d.id '*' = the monitor grid (watch every instance); otherwise watch
            // one tab's browser, defaulting to this device's active tab.
            if (d.id === '*') agentBrowser.subscribeAll(ws).catch(() => {});
            else agentBrowser.subscribe(d.id != null ? d.id : session.activeTab, ws).catch(() => {});
            break;
        case INPUT_KIND.BROWSER_UNSUBSCRIBE:
            if (d.id === '*') agentBrowser.unsubscribeAll(ws);
            else agentBrowser.unsubscribe(d.id != null ? d.id : session.activeTab, ws).catch(() => {});
            break;
        case INPUT_KIND.BROWSER_CLICK:
            agentBrowser.command(d.id != null ? d.id : session.activeTab, 'click', { x: Number(d.x), y: Number(d.y) }).catch(() => {});
            break;
        case INPUT_KIND.DESKTOP_START:
            if (ws._isLocalDesktop) desktopStream.start(session, ws);
            else ws.send(frame(MSG.DESKTOP_STATUS, { state: 'error', message: 'Start screen sharing from the Mac desktop.' }));
            break;
        case INPUT_KIND.DESKTOP_STOP:
            if (ws._isLocalDesktop) desktopStream.stop(session);
            else ws.send(frame(MSG.DESKTOP_STATUS, { state: 'error', message: 'Stop persistent sharing from the Mac desktop.' }));
            break;
        case INPUT_KIND.DESKTOP_RESTART:
            desktopStream.restart(session, ws);
            break;
        case INPUT_KIND.DESKTOP_SUBSCRIBE:
            desktopStream.subscribe(session, ws);
            break;
        case INPUT_KIND.DESKTOP_UNSUBSCRIBE:
            desktopStream.unsubscribe(ws);
            break;
        case INPUT_KIND.DESKTOP_STATUS:
            desktopStream.status(session, ws);
            break;
        case INPUT_KIND.WINDOW_CONTROL:
            windowControl.applyPreset(String(d.preset || ''))
                .then(() => session.send(frame(MSG.NOTICE, { level: 'info', text: `Desktop window → ${d.preset}` })))
                .catch(err => session.send(frame(MSG.NOTICE, { level: 'warn', text: 'Window control: ' + (err && err.message || 'failed') })));
            break;
        default: /* ignore */ break;
    }
}

// Liveness watchdog. A socket is reaped only after it stays SILENT across
// several cycles — not after a single missed pong. On a high-latency mobile/
// tunnel link a pong can lag many seconds behind a burst of terminal output
// without the socket being dead; terminating on the first miss false-killed
// those laggy-but-live mobile sockets, which then reconnected and re-replayed
// every tab's scrollback — the "streaming is unstable, try again" symptom.
// `isAlive` is reset to true by EITHER a WS pong (ws.on('pong')) or any inbound
// message (ws.on('message')), so a genuinely live peer never accrues misses.
const HEARTBEAT_MS = 5000;
const MAX_MISSED_BEATS = 3; // ~15s of unbroken silence before we give up
const heartbeat = setInterval(() => {
    wss.clients.forEach(ws => {
        if (ws.isAlive === false) {
            ws._missedBeats = (ws._missedBeats || 0) + 1;
            if (ws._missedBeats >= MAX_MISSED_BEATS) { try { ws.terminate(); } catch (_) {} return; }
        } else {
            ws._missedBeats = 0;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch (_) {}
    });
}, HEARTBEAT_MS);
if (heartbeat.unref) heartbeat.unref();

// Persist scrollback to disk every 30s so even a *hard* crash (SIGKILL from
// the watchdog's `kickstart -k`, OOM, panic — none of which run the graceful
// shutdown flush below) loses at most ~30s of on-screen context. Metadata
// (titles, cwds) is already saved on every change; this captures the live PTY
// output — the actual session "memory" — for each tab. The write is a capped
// (128 KiB/tab) atomic tmp+rename, ~a few MB total (measured ~50ms p99 on a
// 30-tab fleet), so the tighter cadence is negligible I/O. Bump it up on slow
// network storage (e.g. SOA_WEB_SCROLLBACK_FLUSH_MS=120000) to reduce churn.
const SCROLLBACK_FLUSH_MS = parseInt(process.env.SOA_WEB_SCROLLBACK_FLUSH_MS || String(30 * 1000), 10);
// Flush only the session that actually owns tabs. Flushing every session
// last-writer-wins into the same two files, so an empty tabMgr (e.g. a WS
// client that bound while no session had tabs) iterated last would erase the
// real state on disk — this is what clobbered tabs.json on 2026-06-11.
// Intentional close-all still persists via the debounced onTabsChange save.
function persistableSession() {
    let best = null;
    for (const s of sessions.sessions.values()) {
        if (!s.tabMgr || s.tabMgr.order.length === 0) continue;
        if (!best || s.tabMgr.order.length > best.tabMgr.order.length) best = s;
    }
    return best;
}
const scrollbackFlush = setInterval(() => {
    const s = persistableSession();
    if (s) tabPersist.saveAll(s.tabMgr);
}, SCROLLBACK_FLUSH_MS);
if (scrollbackFlush.unref) scrollbackFlush.unref();

// Per-tab memory sampler. Every ~10s take ONE `ps` snapshot of all processes
// and sum each tab's process-tree RSS from its PTY pid (the shell + the agent
// running under it), then push a compact {id:bytes} frame to that session's
// clients for the tab hover tooltip. Resource-frugal by design: skip the ps
// call entirely when NO client is connected (nobody to show it to), and one
// snapshot serves every tab/session. memBytes is also stamped on each tab so a
// fresh HELLO/SNAPSHOT carries the last value immediately (tabManager.list).
const MEM_SAMPLE_MS = parseInt(process.env.SOA_WEB_MEM_SAMPLE_MS || String(10 * 1000), 10);
const memSample = setInterval(() => {
    try {
        let anyClients = false;
        for (const s of sessions.sessions.values()) {
            if (s.sockets && s.sockets.size) { anyClients = true; break; }
        }
        if (!anyClients) return; // nobody watching → don't spend a ps
        const snap = procMem.snapshot();
        for (const s of sessions.sessions.values()) {
            const mgr = s.tabMgr;
            if (!mgr || mgr.order.length === 0) continue;
            const mem = {};
            for (const id of mgr.order) {
                const t = mgr.tabs.get(id);
                if (!t || t.exited || !t.pty || !t.pty.pid) continue;
                const bytes = procMem.subtreeBytes(t.pty.pid, snap);
                t.memBytes = bytes;
                mem[id] = bytes;
            }
            if (s.sockets && s.sockets.size && Object.keys(mem).length) {
                try { s.send(frame(MSG.TAB_MEM, { mem })); } catch (_) {}
            }
        }
    } catch (_) { /* sampling is best-effort; never crash the daemon */ }
}, MEM_SAMPLE_MS);
if (memSample.unref) memSample.unref();

// Per-tab background-subagent sampler. Every few seconds resolve each live
// tab's cwd → newest Claude session transcript → launched-but-unfinished
// background tasks (agentTasks.js reads the transcript incrementally; the
// screen can't tell "parked on subagents" from "finished"). Pushed as a
// TAB_AGENTS frame so the client can render the breathing `delegating` state.
// Zero counts are sent too — they're what clears the state when tasks finish.
const AGENT_SAMPLE_MS = parseInt(process.env.SOA_WEB_AGENT_SAMPLE_MS || '4000', 10);
const agentSample = setInterval(() => {
    try {
        let anyClients = false;
        for (const s of sessions.sessions.values()) {
            if (s.sockets && s.sockets.size) { anyClients = true; break; }
        }
        if (!anyClients) return; // nobody watching → don't touch the disk
        const byCwd = new Map(); // one transcript scan per cwd per sweep, however many tabs share it
        for (const s of sessions.sessions.values()) {
            const mgr = s.tabMgr;
            if (!mgr || mgr.order.length === 0 || !s.sockets || !s.sockets.size) continue;
            const agents = {};
            for (const id of mgr.order) {
                const t = mgr.tabs.get(id);
                if (!t || t.exited || !t.cwd) continue;
                if (!byCwd.has(t.cwd)) {
                    let n = 0;
                    try { n = agentTasks.runningFor(t.cwd).running; } catch (_) {}
                    byCwd.set(t.cwd, n);
                }
                agents[id] = byCwd.get(t.cwd);
            }
            if (Object.keys(agents).length) {
                try { s.send(frame(MSG.TAB_AGENTS, { agents })); } catch (_) {}
            }
        }
    } catch (_) { /* sampling is best-effort; never crash the daemon */ }
}, AGENT_SAMPLE_MS);
if (agentSample.unref) agentSample.unref();

// Session-identity sweep. Every ~30s read each live tab's agent + thread id off
// the RUNNING process's command line and stamp it on the tab, so `tab.sessionId`
// reflects what is actually attached rather than only what we launched.
//
// Unlike the mem/agent samplers this does NOT skip when no client is connected:
// its whole purpose is to have identity on the tab at the moment the daemon goes
// down, and a restart is exactly when nobody is watching. One `ps` per sweep for
// the entire fleet, and a sweep that learns nothing new writes nothing. The
// live process wins over a remembered id (see sessionIdentity.stampTabs).
const IDENTITY_SWEEP_MS = parseInt(process.env.SOA_WEB_IDENTITY_SWEEP_MS || String(30 * 1000), 10);
// Claude's own registry (`claude agents --json`, async) supplies the exact live
// conversation per pid; the ps table maps those pids to tabs. The last registry
// answer is cached so shutdown can stamp synchronously before its final flush.
let _identityBusy = false;
let _lastAgents = null;
function stampIdentity(agents) {
    try {
        const table = sessionIdentity.processTable();
        if (!table) return 0;
        let stamped = 0;
        for (const s of sessions.sessions.values()) {
            const mgr = s.tabMgr;
            if (!mgr || mgr.order.length === 0) continue;
            const tabs = mgr.order.map(id => mgr.tabs.get(id)).filter(Boolean);
            const r = sessionIdentity.stampTabs(tabs, { table, agents });
            stamped += r.stamped + r.agents;   // a kind change clears the id: persist that too
        }
        // Only persist when something was actually learned — the sweep is
        // frequent and tabs.json should not be rewritten for nothing.
        if (stamped) {
            const s = persistableSession();
            if (s) tabPersist.save(s.tabMgr);
            console.log(`identity: stamped ${stamped} tab session id(s)`);
        }
        return stamped;
    } catch (_) {
        return 0; // best-effort; never crash the daemon over identity
    }
}
function sweepIdentity() {
    if (_identityBusy) return;
    _identityBusy = true;
    sessionIdentity.claudeAgents((agents) => {
        if (agents) _lastAgents = agents;
        try { stampIdentity(agents || _lastAgents); } finally { _identityBusy = false; }
    });
}
const identitySweep = setInterval(sweepIdentity, IDENTITY_SWEEP_MS);
if (identitySweep.unref) identitySweep.unref();

function shutdown(code = 0) {
    console.log('\nshutting down…');
    clearInterval(heartbeat);
    clearInterval(scrollbackFlush);
    clearInterval(memSample);
    clearInterval(identitySweep);
    // Last chance to record WHICH conversation each tab is attached to: the
    // PTYs are about to die, taking their command lines (the only exact source
    // of that id) with them. Without this the next boot re-guesses identity
    // from the cwd, which is how tabs sharing a directory swapped threads.
    // Synchronous, from the last registry answer (≤ one sweep old).
    stampIdentity(_lastAgents);
    // Persist tabs + scrollback before killing PTYs so the next boot can
    // seed each tab with what was on screen.
    const flushS = persistableSession();
    if (flushS) {
        tabPersist.saveAll(flushS.tabMgr);
        tabPersist.saveSession({ id: flushS.id, token: flushS.token });
    }
    // From here on the PTYs die one by one, and each exit would persist a
    // smaller fleet. That final flush above is the fleet; freeze it.
    tabPersist.beginShutdown();
    // A note typed in the last 300ms must survive a graceful restart.
    try { notesStore.flushNow(); } catch (_) {}
    // Detach (don't kill) the tunnel so it survives the restart and the next
    // boot re-adopts the same public URL — the mobile bridge stays reachable.
    try { pair.detach(); } catch (_) {}
    try { wss.close(); } catch (_) {}
    try { sessions.shutdown(); } catch (_) {}
    instanceLock.release();
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 5000).unref();
}
process.on('SIGINT',  () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// SIGHUP — re-read the persisted tunnel state and trust its CURRENT public URL
// for WS origin checks, WITHOUT a restart (which would kill every PTY). The
// soa-watchdog respawns cloudflared out-of-band when the tunnel zombies, minting
// a new random *.trycloudflare.com host each time; it then signals us so browsers
// on the new host stop getting 403'd on the /ws upgrade (the recurring "I only
// see a dead terminal after the URL changed"). Cheap + idempotent — safe to send
// on every watchdog cycle.
process.on('SIGHUP', () => {
    try {
        const f = require('./stateDir').stateFile('tunnel.json');
        const url = JSON.parse(fs.readFileSync(f, 'utf8')).url;
        if (url && !ALLOWED_ORIGINS.includes(url)) {
            ALLOWED_ORIGINS.push(url);
            console.log('SIGHUP: registered current tunnel origin for WS', url);
        } else {
            console.log('SIGHUP: tunnel origin already trusted', url || '(none)');
        }
    } catch (e) {
        console.log('SIGHUP: could not read tunnel.json:', e && e.message);
    }
});

// Self-heal on an in-process crash. An uncaughtException / unhandledRejection
// would otherwise tear the daemon down *without* running the flush above —
// losing up to SCROLLBACK_FLUSH_MS of on-screen session memory — and leave no
// trace of why it died. We can't safely keep serving from a corrupted state,
// so on a detected crash we: (1) best-effort synchronous flush so the next
// boot re-seeds every tab from what was on screen, (2) detach (not kill) the
// tunnel so the same public URL survives the restart, (3) append the reason to
// crash.log so the bounce is diagnosable, then (4) exit non-zero. launchd's
// unconditional KeepAlive (with the soa-watchdog as backstop) restarts the
// daemon in seconds, and tab/tunnel state is re-adopted on the way up.
let _crashing = false;
function crashFlush(kind, err) {
    if (_crashing) { try { process.exit(1); } catch (_) {} return; } // never loop
    _crashing = true;
    try { clearInterval(scrollbackFlush); } catch (_) {}
    try { clearInterval(heartbeat); } catch (_) {}
    try { clearInterval(memSample); } catch (_) {}
    try {
        const s = persistableSession();
        if (s) tabPersist.saveAll(s.tabMgr);            // sync atomic tmp+rename
    } catch (_) { /* already crashing — best effort */ }
    try { pair.detach(); } catch (_) {}
    try {
        const line = `${new Date().toISOString()} ${kind}: ${(err && err.stack) || err}\n`;
        fs.appendFileSync(path.join(STATE_DIR, 'logs', 'crash.log'), line);
    } catch (_) {}
    try { console.error(`SoA-Web ${kind} — flushed scrollback, exiting for supervised restart:`, err); } catch (_) {}
    process.exit(1);
}
process.on('uncaughtException',  (err) => crashFlush('uncaughtException', err));
process.on('unhandledRejection', (err) => crashFlush('unhandledRejection', err));

// Boot-time self-heal: a daemon restart only rehydrates the fleet (respawn PTYs
// + claude --resume) when a client connects to the primary session — so a restart
// with NO browser leaves the saved tabs dead on disk until someone connects (the
// "self-heal recovered tabs.json but the fleet is still down" gap). Here the
// daemon connects an internal loopback WS to ITSELF a few seconds after boot,
// carrying the persisted session's own cookie so it binds to THAT exact session,
// which drives the SAME battle-tested restore-on-connect path (open tabs, arm
// auto-resume). It then closes — tabs/PTYs live on the session, not the socket,
// so they persist. No-op if a real client already rehydrated, tabs.json is empty,
// or SOA_WEB_NO_BOOT_RESUME=1. Cookie targeting is what prevents a double-restore:
// a later browser using the same cookie binds to the same (now non-empty) session
// and skips restore.
function scheduleBootResume() {
    if (!automations.enabled('bootResume')) return;
    const delay = parseInt(process.env.SOA_WEB_BOOT_RESUME_DELAY_MS || '4000', 10);
    const MAX_ATTEMPTS = 5;
    // UNCONDITIONAL rehydration: the only thing that cancels an attempt is
    // proof the restore actually ran (_diskRestoreRan — set inside
    // restore-on-connect itself). The old heuristic — "the persisted session
    // has >0 tabs, so a client must have rehydrated" — was satisfied by a
    // client's own fresh tab and silently skipped the whole fleet
    // (2026-07-08). Every skip now says why, and failed attempts retry with
    // backoff instead of giving up for the life of the process.
    const attempt = (n) => {
        const scheduleRetry = () => {
            if (n < MAX_ATTEMPTS) {
                const r = setTimeout(() => { if (!_diskRestoreRan) attempt(n + 1); }, delay * 2 * n);
                if (r.unref) r.unref();
            }
        };
        try {
            if (_diskRestoreRan) { console.log(`boot-resume[${n}]: restore-on-connect already ran — nothing to do`); return; }
            // Self-heal a collapsed tabs.json HERE, at rehydrate time — not only at
            // module-eval (line ~153). A restart landing inside a collapse window,
            // or a runtime collapse that happened AFTER the early reconcile ran,
            // would otherwise leave tabs.json at 0/1 the instant boot-resume reads
            // it, and the fleet would stay dead on disk even though tabs.json.lastgood
            // (immune to the same collapse that clobbered tabs.json) still holds the
            // full list. reconcile prefers lastgood, then scrollback, respects an
            // intentional close-all (closedByUser), and no-ops on an already-healthy
            // list — so it is safe to call on every attempt.
            const rec = tabPersist.reconcileTabsFromScrollback();
            if (rec && rec.action === 'recovered') {
                console.log(`boot-resume[${n}]: self-healed ${rec.count} tab(s) from ${rec.from} (tabs.json had collapsed to ${rec.over || 0}) before rehydrate`);
            }
            const saved = tabPersist.load();
            if (!saved || !Array.isArray(saved.tabs) || saved.tabs.length === 0) {
                // NOT terminal. This used to `return` outright, which skipped the
                // retry scheduler at the tail of attempt() — so a tabs.json that
                // read empty/unreadable at this one instant (a collapse window, or
                // a closedByUser tombstone that made reconcile noop) abandoned the
                // fleet for the LIFE of the process. The 2026-09-24 logs show
                // exactly that: `boot-resume[1]` three boots running, never [2].
                // Retry instead — reconcile re-runs each attempt and may recover.
                console.log(`boot-resume[${n}/${MAX_ATTEMPTS}]: no saved tabs on disk yet — retrying`);
                scheduleRetry();
                return;
            }
            console.log(`boot-resume[${n}/${MAX_ATTEMPTS}]: fleet not rehydrated yet — self-connecting to rehydrate ${saved.tabs.length} tab(s)`);
            const headers = {};
            if (_persistedSession && _persistedSession.token) {
                // Bind to the persisted primary session so the restored tabs
                // land where the user's existing cookie points.
                headers.Cookie = `${auth.COOKIE_NAME}=${encodeURIComponent(auth.issue(_persistedSession.token, SIGN_KEY))}`;
            } else {
                console.log(`boot-resume[${n}]: no persisted session — rehydrating into a fresh primary session`);
            }
            const url = `ws://127.0.0.1:${activePort}/ws` + (SESSION_TOKEN ? `?t=${encodeURIComponent(SESSION_TOKEN)}` : '');
            const probe = new WebSocket(url, { headers });
            probe.on('open', () => {
                // restore-on-connect runs synchronously inside onWsConnect; hold the
                // socket open briefly so the first auto-resume tick can fire, then close.
                setTimeout(() => { try { probe.close(); } catch (_) {} }, 4000);
            });
            probe.on('error', e => console.log(`boot-resume[${n}] self-connect failed:`, e && e.message));
        } catch (e) { console.log(`boot-resume[${n}] failed:`, e && e.message); }
        scheduleRetry();
    };
    const t = setTimeout(() => attempt(1), delay);
    if (t.unref) t.unref();
}

function onListening() {
    activePort = server.address().port;
    sysinfo.setSoaPort(activePort);
    tts.setPort(activePort);
    // Refresh the lock with the port we actually bound (may have hopped).
    instanceLock.acquireOrExit(activePort);
    console.log(`SoA-Web ready: http://${HOST}:${activePort}  [${MODE} · state: ${STATE_DIR}]`);

    // Headless self-heal: rehydrate the fleet even if no browser reconnects.
    scheduleBootResume();

    // Mirror the skill library (presets included) into ~/.claude/skills and
    // the Codex skills dir so new agents pick it up. Detached, best effort.
    const skillSync = setTimeout(() => { try { require('./presetSync').startPresetSync(); } catch (_) {} }, 5000);
    if (skillSync.unref) skillSync.unref();

    const registerTunnel = (url) => {
        if (url && !ALLOWED_ORIGINS.includes(url)) ALLOWED_ORIGINS.push(url);
    };
    // Try to re-adopt a tunnel that outlived the previous process first; only
    // mint a fresh one if there's nothing healthy to take over. Adoption keeps
    // the same public URL across restarts so the mobile client never loses it.
    //
    // Adoption runs UNCONDITIONALLY — AUTOPAIR only gates minting a FRESH
    // tunnel. On AUTOPAIR=0 installs (curl|sh default) the user's clicked
    // START spawned a detached cloudflared that survives our restart; if we
    // skipped resume() here its origin would never be re-registered and the
    // paired phone would 403 on /ws until the user clicked START again.
    pair.resume().then(snap => {
        if (snap.state === 'online' && snap.publicUrl) {
            registerTunnel(snap.publicUrl);
            console.log(`SoA-Web tunnel:  ${snap.publicUrl}  (re-adopted — survived restart)`);
            return;
        }
        // Auto-start so a fresh install is ready to pair with no manual step —
        // but only a HARDENED tunnel. Open mode (SOA_WEB_OPEN_TUNNEL=1, no
        // SESSION_TOKEN) is an unauthenticated shell, so it must never come up
        // by itself; the user clicks START to expose it deliberately.
        if (!tunnelGate.shouldAutoStartTunnel({ autopairEnv: process.env.SOA_WEB_AUTOPAIR, openTunnel: OPEN_TUNNEL, sessionTokenMode: !!SESSION_TOKEN })) {
            if (OPEN_TUNNEL && !SESSION_TOKEN) {
                console.log('SoA-Web tunnel:  auto-start skipped — SOA_WEB_OPEN_TUNNEL makes the tunnel an open shell; click START to expose it deliberately.');
            }
            return;
        }
        return pair.start().then(snap2 => {
            if (snap2.state === 'online' && snap2.publicUrl) {
                registerTunnel(snap2.publicUrl);
                console.log(`SoA-Web tunnel:  ${snap2.publicUrl}  (QR in the sidebar)`);
            } else if (snap2.state === 'error') {
                console.log(`SoA-Web tunnel:  unavailable — ${snap2.error}`);
            }
        });
    }).catch(() => {});
}

function tryListen(port) {
    server.listen(port, HOST);
}

server.on('listening', onListening);
server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        const next = (activePort === PORT ? PORT : activePort) + 1;
        if (next > PORT + 20) {
            console.error(`SoA-Web: ports ${PORT}–${next - 1} all occupied, giving up.`);
            process.exit(1);
        }
        console.log(`SoA-Web: port ${err.port || activePort} in use, trying ${next}…`);
        activePort = next;
        tryListen(next);
    } else {
        console.error('SoA-Web server error:', err);
        process.exit(1);
    }
});

tryListen(PORT);

module.exports = { app, server };
