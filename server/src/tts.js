/**
 * Text-to-speech relay.
 *
 * Claude Code has no spoken output. To give SoA a "talk to me" mode we install
 * a Claude Code **Stop hook** (scripts/soa-tts-hook.mjs) that fires when Claude
 * finishes a turn, reads the final assistant message from the transcript, and
 * POSTs it here. We then push a `tts` frame to every browser in the session;
 * the client speaks it with the Web Speech API (speechSynthesis).
 *
 * Per-tab wiring: each PTY gets SOA_WEB_TTS_URL and SOA_WEB_TAB in its env (see
 * envFor), so the hook — which runs as a child of the shell — knows where to
 * post and which tab it belongs to. The client uses the tab id to decide
 * whether to speak (active tab only, or all tabs, per a user setting).
 */

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MSG, frame } = require('./protocol');
const localKey = require('./localKey');
const localHost = require('./localHost');

let _port = null;
const replyHistory = new WeakMap();
let replySequence = 0;
const replyEpoch = require('node:crypto').randomUUID();

function repliesFor(session, tabId) {
    const tab = session?.tabMgr?.get(tabId);
    if (!tab) return [];
    return (replyHistory.get(session) || []).filter(r => r.tab === tabId && r.historyId === tab.historyId);
}

// Discovery file so the Stop hook and `soa-msg` can find us even when a shell
// missed the SOA_WEB_TTS_URL env injection (restored tabs, tabs that predate
// the feature, env not inherited). This is what makes "the agent texts you"
// reliable rather than dependent on per-PTY env.
const stateDir = require('./stateDir');
const BRIDGE_FILE = stateDir.stateFile('bridge.json');
function setPort(p) {
    _port = p;
    try {
        fs.mkdirSync(path.dirname(BRIDGE_FILE), { recursive: true });
        fs.writeFileSync(BRIDGE_FILE, JSON.stringify({
            port: p,
            ttsUrl: `http://127.0.0.1:${p}/api/tts`,
            updatedAt: Date.now(),
        }));
    } catch (_) { /* best-effort */ }
}

// Env injected into every PTY so the Stop hook can reach us. Empty until the
// server is listening (no port yet) — the hook no-ops when the URL is absent.
function envFor(tabId) {
    if (!_port) return {};
    return {
        SOA_WEB_TAB: String(tabId),
        SOA_WEB_TTS_URL: `http://127.0.0.1:${_port}/api/tts`,
        // Per-daemon local secret — proves to /api/sessions + /api/tts that a
        // request came from a tab this daemon spawned (see localKey.js).
        SOA_WEB_LOCAL_KEY: localKey.LOCAL_KEY,
        // The state dir WE resolved, so shell-side tools agree with us instead of
        // re-deriving it. soa-bus/soa-work/soa-meet fall back to
        // `~/.soa-web-local/a2a` when this is unset while stateDir.js falls back
        // to `~/.soa-web` — a daemon started without SOA_WEB_STATE_DIR would then
        // read and write a DIFFERENT bus than its own agents, silently splitting
        // every shared ledger in half.
        SOA_WEB_STATE_DIR: stateDir.STATE_DIR,
    };
}

function isLoopback(req) {
    // The public tunnel re-originates from localhost (cloudflared dials 127.0.0.1),
    // so a socket-IP-only check is bypassable by any internet caller — same class as
    // the /api/sessions fix. Accept positive proof first (the per-daemon secret the
    // local hook/CLI carries), else require a loopback socket with NO tunnel/proxy
    // forwarding header (absent on a genuine local POST). Fail closed.
    const h = req.headers || {};
    if (localKey.matches(h['x-soa-local-key'])) return true;
    if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h['x-real-ip'] || h['forwarded']) return false;
    // Same DNS-rebinding guard as sessionManager.isLocalRequest (see localHost.js).
    if (!localHost.isLoopbackHost(h.host) || !localHost.isTrustedOrigin(h.origin)) return false;
    const ip = (req.ip || (req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function mount(app, sessions) {
    // The hook posts from localhost only. No session token is required — we
    // bind to loopback. A numbered reply belongs to one session's terminal;
    // unnumbered local announcements retain their broadcast behavior.
    app.post('/api/tts', express.json({ limit: '512kb' }), (req, res) => {
        if (!isLoopback(req)) return res.status(403).json({ ok: false, error: 'loopback only' });
        const body = req.body || {};
        let text = typeof body.text === 'string' ? body.text : '';
        text = text.replace(/\s+/g, ' ').trim().slice(0, 4000);
        if (!text) return res.json({ ok: true, skipped: 'empty' });
        const tab = body.tab != null ? Number(body.tab) : null;
        let recipients = [...sessions.sessions.values()];
        if (tab != null) {
            if (!Number.isInteger(tab) || tab < 1) return res.status(400).json({ ok: false, error: 'invalid terminal' });
            recipients = recipients.filter(s => s.tabMgr?.get(tab));
            // Terminal numbers are session-local. Never guess across two owners.
            if (recipients.length !== 1) return res.json({ ok: true, skipped: 'terminal missing or ambiguous', delivered: 0 });
        }
        const reply = { text, tab, id: `${replyEpoch}:${++replySequence}`, at: Date.now() };
        const payload = frame(MSG.TTS, reply);
        let delivered = 0;
        for (const s of recipients) {
            const target = tab != null && s.tabMgr?.get(tab);
            if (target) {
                const history = replyHistory.get(s) || [];
                history.push({ ...reply, historyId: target.historyId });
                if (history.length > 100) history.shift();
                replyHistory.set(s, history);
            }
            if (s.send(payload)) delivered++;
        }
        res.json({ ok: true, delivered });
    });
}

module.exports = { mount, setPort, envFor, repliesFor };
