/**
 * Permissions — one place that says what can reach this Mac, what runs without
 * asking, what this browser allows and what data leaves the machine, with the
 * switch for each.
 *
 * Shared by the desktop sidebar (assets/widgets.js PermissionsWidget, imported
 * from /m/ like health.js) and the phone companion (m/app.js, ⋯ → Permissions).
 * It has no imports, so it also loads under node for the tests.
 *
 * Where the facts come from:
 *   - the daemon's own read endpoints (/api/pair/status, /api/pair/password,
 *     /api/user/stats, /api/shares, /api/automations, /api/autopilot,
 *     /api/voice/config, /api/cloud/status);
 *   - soa-permissions, a read-only loopback service on the Mac (:6086), reached
 *     through the daemon's authed /preview/6086/ proxy, for launchd, files and
 *     the sibling services;
 *   - this browser's own permission APIs (microphone, camera, notifications,
 *     persistent storage), which work with no backend at all.
 *
 * Every source is fetched with Promise.allSettled: one that fails turns only
 * its own rows to "Unknown · couldn't check". The pairing token that
 * /api/pair/status carries is deleted the moment the reply is parsed.
 *
 * Every control maps through the static ACTIONS table below, so the panel can
 * never build an arbitrary request. A control that another widget already
 * owns (the pairing password, the manager switches, autopilot, auto-stop) is a
 * "Go to" jump instead of a second copy. Settings files of Claude Code and
 * Codex are read-only here: those rows explain how to change them.
 *
 * Strings: English lives in PERM_EN. A host with a translation layer passes
 * `t`; any key it does not know falls back to PERM_EN.
 */

export const PERMS_PORT = 6086;
export const PERMS_PREFIX = '/preview/' + PERMS_PORT;

const TIMEOUT_MS = 8000;
const CONFIRM_MS = 8000;
const GROUPS_KEY = 'soa-web:perm-groups';

// ── strings ────────────────────────────────────────────────────────────

export const PERM_EN = Object.freeze({
    'perm.title': 'Permissions',
    'perm.g.remote': 'Who can reach this Mac',
    'perm.g.mac': 'This Mac’s permissions',
    'perm.g.browser': 'This browser',
    'perm.g.auto': 'Runs without asking you',
    'perm.g.data': 'Data that leaves this Mac',
    'perm.chip.on': 'On',
    'perm.chip.off': 'Off',
    'perm.chip.attention': 'Needs attention',
    'perm.chip.unknown': 'Unknown',
    'perm.attention_n': '{n} need attention',
    'perm.howto': 'How to change',
    'perm.goto': 'Go to',
    'perm.revoke': 'Revoke',
    'perm.allow': 'Allow',
    'perm.ask': 'Ask',
    'perm.confirm': 'Confirm',
    'perm.cancel': 'Cancel',
    'perm.copy': 'Copy',
    'perm.copied': 'Copied',
    'perm.turn_off': 'Turn off',
    'perm.sign_out': 'Sign out',
    'perm.revoke_any': 'Revoke any open link',
    'perm.cant_check': 'couldn’t check',
    'perm.will_ask': 'will ask',
    'perm.source': 'Source',
    'perm.at_mac_only': 'Can only be changed at the Mac: it would cut this connection.',
    'perm.sandbox_note': 'Install the desktop backend to see and control what can reach this Mac.',
    'perm.away': 'Pair with your Mac to see what can reach it. This phone’s own permissions are below.',
    'perm.refused': 'The Mac’s permission service did not accept this page.',
    'perm.refused_link': 'Open the Mac’s own companion',
    'perm.hidden_target': 'That widget is hidden. Turn it on in Customize.',
    'perm.on_mac': 'Change it on the Mac’s dashboard: {target}',
    'perm.voice_controls': 'Open voice controls',
    'perm.failed': 'That did not go through. Try again.',
    'perm.only_viewing': 'Only known while someone is viewing',
    'perm.last_failed': 'last run failed',
    'perm.n_connected': '{n} connected',
    'perm.n_live': '{n} live',
    'perm.n_schedules': '{n} schedules',
    'perm.no_status': 'no status to read',
    'perm.paused': 'paused',
    'perm.quick_connect': 'Include pairing token',

    'perm.tunnel.label': 'Mobile link (internet address)',
    'perm.tunnel.explain': 'Lets your phone and other computers reach this Mac over a public URL. Anyone holding the pairing link gets a shell.',
    'perm.tunnel.confirm': 'Phones and other computers lose access until you turn it back on in CONNECT.',
    'perm.door.label': 'Permanent address',
    'perm.door.explain': 'A fixed tunnel URL instead of one that changes on every restart.',
    'perm.password.label': 'Pairing password',
    'perm.password.explain': 'A second lock. A remote device needs both the link and this password. Changing it signs out every device.',
    'perm.login.label': 'Sign in with the password alone',
    'perm.login.explain': 'Lets a device with only the desktop’s link and the password get in, without scanning a QR.',
    'perm.devices.label': 'Connected devices',
    'perm.devices.explain': 'Browsers and phones attached right now. A new pairing password signs every other device out.',
    'perm.shares.label': 'Read-only terminal shares',
    'perm.shares.explain': 'Links that let someone watch one tab.',
    'perm.shares.confirm': 'Anyone watching is cut off.',
    'perm.export.label': 'Workspace export link',
    'perm.export.explain': 'A one-time download link for your tabs and transcripts.',
    'perm.preview.label': 'Local services reachable from paired devices',
    'perm.preview.explain': 'Paired devices can open any web service on this Mac through /preview/<port>: dev servers, Mac control, dictation, health.',
    'perm.accessibility.label': 'Control mouse and keyboard',
    'perm.accessibility.explain': 'Used by ⌨ CONTROL (Mac remote) to click and type on this Mac.',
    'perm.screen.label': 'See the screen',
    'perm.screen.explain': 'Used by ⌨ CONTROL to stream this Mac’s display.',
    'perm.healthAuto.label': 'Stop heavy apps automatically',
    'perm.healthAuto.explain': 'System Health may stop your own apps that stay over the limits, without asking.',
    'perm.mic.label': 'Microphone',
    'perm.mic.explain': 'Voice commands and dictation hear you through this browser.',
    'perm.camera.label': 'Camera',
    'perm.camera.explain': 'Scans a desktop’s QR code to pair.',
    'perm.notify.label': 'Notifications',
    'perm.notify.explain': 'Alerts when an agent finishes or needs you.',
    'perm.storage.label': 'Keep history on this device',
    'perm.storage.explain': 'Saved terminal history survives the browser clearing space.',
    'perm.claudeMode.label': 'Claude Code permission mode',
    'perm.claudeMode.explain': 'How much Claude agents may do before asking you. This panel only reads it.',
    'perm.codexMode.label': 'Codex approval policy',
    'perm.codexMode.explain': 'How much Codex agents may do before asking you. This panel only reads it.',
    'perm.autoResume.label': 'Auto-resume agents',
    'perm.autoResume.explain': 'After a fleet restore, types claude --resume into the restored tabs.',
    'perm.bootResume.label': 'Restore tabs at startup',
    'perm.bootResume.explain': 'Reopens the saved fleet when the daemon boots.',
    'perm.attribution.label': 'Label injected commands',
    'perm.attribution.explain': 'Prints a dim divider when anything other than your typing sends input.',
    'perm.autopilot.label': 'Autopilot schedules',
    'perm.autopilot.explain': 'Sends scheduled messages into tabs.',
    'perm.managerCli.label': 'Fleet Manager CLI',
    'perm.managerCli.explain': 'soa-sessions spawn and fleet control (licensed feature).',
    'perm.voiceInterpret.label': 'Voice fallback to Claude',
    'perm.voiceInterpret.explain': 'A spoken command the phrase list misses is sent, with your tab and project names, to Claude (Haiku) through your Claude Code login.',
    'perm.vision.label': 'Photo hand-off',
    'perm.vision.explain': 'New photos in a watched folder are given to an agent.',
    'perm.vision.confirm': 'New photos will no longer be handed to an agent.',
    'perm.cloud.label': 'Find-my-desktop account',
    'perm.cloud.explain': 'Publishes this Mac’s addresses to your account so a phone can find it.',
    'perm.cloud.confirm': 'Phones can no longer find this Mac from the account.',
    'perm.cloud.confirm_token': 'Phones signed in to the account get this Mac’s pairing token.',
    'perm.push.label': 'Push notifications (ntfy)',
    'perm.push.explain': 'Alerts go through a public push service. Anyone who knows the topic name can read them.',
    'perm.quotaPoll.label': 'Live usage check with your Claude login',
    'perm.quotaPoll.explain': 'The usage service reads your Claude Code sign-in (read-only, in memory) every 60 s to fetch your quota.',
    'perm.selfUpdate.label': 'Automatic updates',
    'perm.selfUpdate.explain': 'Downloads and installs new SoA releases.',

    'perm.sup.nudge-stale-4010.label': 'Answers agents’ questions for you (every 15 min)',
    'perm.sup.usage-throttle.label': 'Compacts or pauses heavy agents to save quota',
    'perm.sup.fleet-loop.label': 'Reacts to agent events (journal and alerts)',
    'perm.sup.fleet-restore-4010.label': 'Reopens tabs if the fleet vanishes',
    'perm.sup.selfupdate.label': 'Installs new releases (03:00–05:00)',
    'perm.sup.usage-alert.label': 'Warns you about heavy spending',
    'perm.sup.watchdog-4010.label': 'Restarts the daemon if it hangs',
    'perm.sup.manager-watchdog-4010.label': 'Keeps a manager tab alive',
    'perm.sup.heartbeat.label': 'Writes the fleet blocker digest',
    'perm.sup.channels.label': 'Keeps the internet address open',

    // Widget names used by the "Go to" jumps (the desktop translates these
    // through its own dictionary; the phone shows them as they are).
    'widget.connect': 'CONNECT',
    'widget.manager': 'MANAGER',
    'widget.autopilot': 'AUTO-PILOT',
    'widget.health': 'SYSTEM HEALTH',
});

function interpolate(str, vars) {
    if (!vars) return str;
    return String(str).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
}

/** A translator that falls back to PERM_EN for anything the host lacks. */
export function makeT(hostT) {
    return (key, vars) => {
        if (typeof hostT === 'function') {
            try {
                const v = hostT(key, vars);
                if (v != null && v !== key) return v;
            } catch (_) {}
        }
        return interpolate(PERM_EN[key] != null ? PERM_EN[key] : key, vars);
    };
}

// ── supervisors ────────────────────────────────────────────────────────

// launchd jobs worth a row, in display order, with notes. Anything not here
// (and the retired :7332 jobs above all) is never offered.
export const SUPERVISORS = Object.freeze([
    { label: 'com.soa-web.nudge-stale-4010', short: 'nudge-stale-4010', decides: true },
    { label: 'com.soa-web.usage-throttle', short: 'usage-throttle' },
    { label: 'com.soa-web.fleet-loop', short: 'fleet-loop' },
    { label: 'com.soa-web.fleet-restore-4010', short: 'fleet-restore-4010' },
    { label: 'com.soa-web.selfupdate', short: 'selfupdate' },
    { label: 'com.soa-web.usage-alert', short: 'usage-alert' },
    { label: 'com.soa-web.watchdog-4010', short: 'watchdog-4010', note: 'Stop this one first before stopping the daemon by hand.' },
    { label: 'com.soa-web.manager-watchdog-4010', short: 'manager-watchdog-4010' },
    { label: 'com.soa-web.heartbeat', short: 'heartbeat' },
    { label: 'com.soa-web.channels', short: 'channels', note: 'Stopping it lets the mobile link stay closed; the link itself is in CONNECT.' },
]);
const RETIRED = new Set(['com.soa-web.watchdog', 'com.soa-web.manager-watchdog', 'com.soa-web.server']);
const FLAG_KEYS = new Set(['SOA_FLEETLOOP_COMPACT', 'SOA_FLEETLOOP_ENABLE', 'SOA_THROTTLE_WEEKLY', 'SOA_THROTTLE_EFFORT_ENABLE',
    'SOA_UPDATE_ENABLE', 'SOA_FLEET_RESTORE_ENABLE', 'SOA_QUOTA_OAUTH', 'SOA_QUOTA_CLAUDE_SESSION', 'SOA_USAGE_WEEK_ALERT']);

const LCTL = 'launchctl';
const supSteps = (label) => [
    { text: 'Pause until next login:', cmd: `${LCTL} bootout gui/$(id -u)/${label}` },
    { text: 'Keep it off: also run', cmd: `${LCTL} disable gui/$(id -u)/${label}` },
    { text: 'Turn it back on:', cmd: `${LCTL} enable gui/$(id -u)/${label} && ${LCTL} bootstrap gui/$(id -u) ~/Library/LaunchAgents/${label}.plist` },
];

// ── the action table ───────────────────────────────────────────────────

// `${rowId}:${action}` → what it does. Nothing outside this table can run.
export const ACTIONS = Object.freeze({
    'tunnel:off': { post: '/api/pair/stop', body: () => ({}) },
    'shares:revoke': { post: '/api/share/revoke', body: id => ({ shareId: id }), arg: v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) },
    'export:revoke': { post: '/api/workspace/export/revoke', body: () => ({}) },
    'voiceInterpret:on': { post: '/api/voice/config', body: () => ({ interpret: true }) },
    'voiceInterpret:off': { post: '/api/voice/config', body: () => ({ interpret: false }) },
    'vision:off': { post: '/api/voice/config', body: () => ({ vision: { enabled: false } }) },
    'cloud:token-on': { post: '/api/cloud/settings', body: () => ({ publishToken: true }) },
    'cloud:token-off': { post: '/api/cloud/settings', body: () => ({ publishToken: false }) },
    'cloud:signout': { post: '/api/cloud/signout', body: () => ({}) },
    'mic:allow': { local: 'mic' },
    'camera:allow': { local: 'camera' },
    'notify:allow': { local: 'notify' },
    'storage:ask': { local: 'storage' },
});

// ── network ────────────────────────────────────────────────────────────

function sameOrigin(url) {
    try { return typeof location !== 'undefined' && new URL(url, location.href).origin === location.origin; } catch (_) { return false; }
}

class SourceError extends Error {
    /** kind: down | auth | forbidden | http | bad */
    constructor(kind, message, status) { super(message); this.kind = kind; this.status = status || 0; }
}

// Daemon sources: [model key, path].
const DAEMON_SOURCES = [
    ['pair', '/api/pair/status'],
    ['password', '/api/pair/password'],
    ['stats', '/api/user/stats'],
    ['shares', '/api/shares'],
    ['automations', '/api/automations'],
    ['autopilot', '/api/autopilot'],
    ['voice', '/api/voice/config'],
    ['cloud', '/api/cloud/status'],
];
const SOURCE_NAME = { pair: 'pair/status', password: 'pair/password', stats: 'user/stats', shares: 'shares',
    automations: 'automations', autopilot: 'autopilot', voice: 'voice/config', cloud: 'cloud/status', svc: 'soa-permissions', browser: 'browser' };

/** Only the facts the panel uses; everything else in a reply is dropped here. */
export function sanitize(key, j) {
    if (!j || typeof j !== 'object') return null;
    const host = (u) => { try { return u ? new URL(u).host : null; } catch (_) { return null; } };
    switch (key) {
        case 'pair': {
            const d = (j.data && typeof j.data === 'object') ? j.data : {};
            delete d.pairToken;   // never kept, never rendered
            return { state: String(d.state || 'idle'), host: host(d.publicUrl), provider: d.provider || null, error: d.error ? String(d.error).slice(0, 120) : null };
        }
        case 'password': return { enabled: !!j.enabled, login: !!j.login, updatedAt: Number(j.updatedAt) || null };
        case 'stats': return { connectedClients: Math.max(0, Number(j.connectedClients) || 0) };
        case 'shares': return { shares: (Array.isArray(j.shares) ? j.shares : []).slice(0, 20).map(s => ({
            shareId: String(s.shareId || ''), tabId: s.tabId, mode: s.mode === 'control' ? 'control' : 'view', expiresAt: Number(s.expiresAt) || null })) };
        case 'automations': return {
            toggles: { autoResume: !!(j.toggles && j.toggles.autoResume), bootResume: !!(j.toggles && j.toggles.bootResume), attribution: !!(j.toggles && j.toggles.attribution) },
            entitled: !!(j.manager && j.manager.entitled),
            supervisors: (Array.isArray(j.supervisors) ? j.supervisors : []).filter(x => typeof x === 'string'),
        };
        case 'autopilot': {
            const scheds = (Array.isArray(j.schedules) ? j.schedules : []).filter(s => s && s.enabled);
            return { paused: !!j.paused, orchestrator: !!(j.orchestrator && j.orchestrator.enabled),
                schedules: scheds.map(s => ({ tabId: s.tabId, intervalMs: Number(s.intervalMs) || 0, lastFired: Number(s.lastFired) || 0 })) };
        }
        case 'voice': {
            const c = j.config || {};
            const dir = c.vision && c.vision.watchDir ? String(c.vision.watchDir).replace(/[\\/]+$/, '').split(/[\\/]/).pop() : null;
            return { interpret: !!c.interpret, vision: !!(c.vision && c.vision.enabled), folder: dir };
        }
        case 'cloud': return { configured: !!j.configured, signedIn: !!j.signedIn, email: j.signedIn && j.email ? String(j.email).slice(0, 120) : null, publishToken: !!j.publishToken };
        case 'svc': return j;   // already redacted by the service; read field by field below
        default: return null;
    }
}

async function getJson(url, fetchImpl) {
    if (!url) throw new SourceError('down', 'no backend');
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), TIMEOUT_MS) : null;
    const headers = {};
    // ngrok's free tier answers a cross-origin browser request with an HTML
    // warning page unless this header is present.
    if (!sameOrigin(url)) headers['ngrok-skip-browser-warning'] = '1';
    let r;
    try {
        r = await fetchImpl(url, { credentials: 'include', cache: 'no-store', headers, signal: ac ? ac.signal : undefined });
    } catch (_) { throw new SourceError('down', 'unreachable'); }
    finally { if (timer) clearTimeout(timer); }
    if (r.status === 502 || r.status === 503 || r.status === 504) throw new SourceError('down', 'not running', r.status);
    if (r.status === 401) throw new SourceError('auth', 'pairing required', 401);
    if (r.status === 403) throw new SourceError('forbidden', 'forbidden', 403);
    if (!r.ok) throw new SourceError('http', 'error ' + r.status, r.status);
    try { return await r.json(); } catch (_) { throw new SourceError('bad', 'bad reply', r.status); }
}

// ── this browser ───────────────────────────────────────────────────────

async function queryPerm(name) {
    try {
        if (!navigator.permissions || !navigator.permissions.query) return 'unknown';
        const s = await navigator.permissions.query({ name });
        return s && s.state ? s.state : 'unknown';
    } catch (_) { return 'unknown'; }
}

export async function browserState() {
    if (typeof navigator === 'undefined') return null;
    const camLikely = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    const [mic, camera] = await Promise.all([queryPerm('microphone'), camLikely ? queryPerm('camera') : 'unknown']);
    let notify = 'unknown';
    try { if (typeof Notification !== 'undefined') notify = Notification.permission || 'unknown'; } catch (_) {}
    let storage = 'unknown';
    try { if (navigator.storage && navigator.storage.persisted) storage = (await navigator.storage.persisted()) ? 'granted' : 'off'; } catch (_) {}
    const ua = navigator.userAgent || '';
    const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const safari = !ios && /Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
    return { mic, camera, cameraLikely: camLikely, notify, storage, browser: ios ? 'ios' : safari ? 'safari' : 'chromium' };
}

async function runLocal(what) {
    if (what === 'mic' || what === 'camera') {
        const s = await navigator.mediaDevices.getUserMedia(what === 'mic' ? { audio: true } : { video: true });
        s.getTracks().forEach(tr => { try { tr.stop(); } catch (_) {} });
        return;
    }
    if (what === 'notify') { await Notification.requestPermission(); return; }
    if (what === 'storage') { await navigator.storage.persist(); return; }
    throw new Error('unknown local action');
}

// ── the client ─────────────────────────────────────────────────────────

export class PermissionsClient {
    /**
     * svc(p):  a service path ('/permissions') → URL under /preview/6086 (with t/u)
     * api(p):  a daemon path ('/api/…') → URL (with t/u)
     * post(p, body): JSON POST to the daemon, resolving to the reply (throws on failure)
     * sandbox: no backend at all — only this browser is read, nothing is fetched
     */
    constructor({ svc, api, post, sandbox = false, away = false, fetchImpl = null, browser = browserState, modelOpts = {} }) {
        this.svc = svc; this.api = api; this.post = post;
        this.modelOpts = modelOpts || {};
        this.sandbox = !!sandbox; this.away = !!away;
        this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
        this.browser = browser;
    }

    get offline() { return this.sandbox || this.away; }

    /** Every source at once; never throws. → { src, errors, browser } */
    async fetchSources() {
        const src = {};
        const errors = {};
        if (!this.offline) {
            const jobs = DAEMON_SOURCES.map(([k, p]) => getJson(this.api(p), this.fetchImpl).then(j => [k, j]));
            jobs.push(getJson(this.svc('/permissions'), this.fetchImpl).then(j => ['svc', j]));
            const keys = [...DAEMON_SOURCES.map(([k]) => k), 'svc'];
            const settled = await Promise.allSettled(jobs);
            settled.forEach((s, i) => {
                const k = keys[i];
                if (s.status === 'fulfilled') {
                    const v = sanitize(k, s.value[1]);
                    if (v) src[k] = v; else errors[k] = 'bad';
                } else errors[k] = (s.reason && s.reason.kind) || 'down';
            });
        }
        let browser = null;
        try { browser = this.browser ? await this.browser() : null; } catch (_) { browser = null; }
        return { src, errors, browser };
    }

    async snapshot(opts = {}) {
        const s = await this.fetchSources();
        return buildModel(s.src, s.browser, { ...this.modelOpts, ...opts, sandbox: this.sandbox, away: this.away, errors: s.errors });
    }

    /** Run one control. Only `${rowId}:${action}` pairs in ACTIONS exist. */
    async act(rowId, action, arg) {
        const key = `${rowId}:${action}`;
        const a = Object.prototype.hasOwnProperty.call(ACTIONS, key) ? ACTIONS[key] : null;
        if (!a) throw new Error('unknown control: ' + key);
        if (a.arg && !a.arg(arg)) throw new Error('bad argument for ' + key);
        if (a.local) return runLocal(a.local);
        if (this.offline) throw new Error('no backend');
        return this.post(a.post, a.body(arg));
    }
}

// ── the model ──────────────────────────────────────────────────────────

const fmtIn = (ms) => {
    if (!(ms > 0)) return 'now';
    const m = Math.round(ms / 60000);
    if (m < 60) return `${Math.max(1, m)}m`;
    const h = Math.round(m / 60);
    return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
};

const BROWSER_STEPS = {
    mic: {
        chromium: 'Chrome / Edge: the site icon in the address bar → Site settings → Microphone.',
        safari: 'Safari: Settings → Websites → Microphone → this site.',
        ios: 'iPhone / iPad: Settings → Apps → Safari → Microphone.',
    },
    camera: {
        chromium: 'Chrome / Edge: the site icon in the address bar → Site settings → Camera.',
        safari: 'Safari: Settings → Websites → Camera → this site.',
        ios: 'iPhone / iPad: Settings → Apps → Safari → Camera.',
    },
    notify: {
        chromium: 'Chrome / Edge: the site icon in the address bar → Site settings → Notifications.',
        safari: 'Safari: Settings → Websites → Notifications → this site.',
        ios: 'iPhone / iPad: add the companion to the Home Screen, then Settings → Notifications → SoA.',
    },
};

/**
 * The normalized model the panel renders. Pure: `src` holds sanitized
 * sources (absent = failed), `browser` the browserState(), `opts.errors` the
 * failed source keys.
 *
 * Row: { id, state, caption?, controls: [...], list?, detail?, source, labelKey?, explainKey? }
 * Control kinds: toggle {action pair, value, confirmOn?, confirmOff?} · button {action, arg?, label, confirm?, tone?}
 *                howto {steps:[{text, cmd?}]} · goto {target, label} · note {text}
 */
export function buildModel(src = {}, browser = null, opts = {}) {
    const errors = opts.errors || {};
    const now = opts.now || Date.now();
    const offline = !!(opts.sandbox || opts.away);
    const svc = src.svc || null;
    const groups = [];
    const cant = (k) => ({ k: 'perm.cant_check', suffix: SOURCE_NAME[k] || k });
    const unknownRow = (id, k, extra = {}) => ({ id, state: 'unknown', caption: cant(k), controls: [], source: SOURCE_NAME[k] || k, ...extra });

    const pair = src.pair, pw = src.password;
    const tunnelOn = !!(pair && pair.state === 'online');
    const pwOn = !!(pw && pw.enabled);
    const sups = svc && Array.isArray(svc.supervisors) ? svc.supervisors : null;
    const supLoaded = (label) => {
        if (sups) { const r = sups.find(x => x && x.label === label); if (r) return !!r.loaded; }
        if (src.automations) return src.automations.supervisors.includes(label);
        return null;
    };
    const viewerProxied = svc && svc.viewer && typeof svc.viewer.proxied === 'boolean' ? svc.viewer.proxied : null;
    const proxied = opts.proxied === true || viewerProxied === true || (viewerProxied == null && opts.assumeProxied === true);
    const services = svc && Array.isArray(svc.services) ? svc.services.filter(s => s && Number(s.port)) : null;

    if (!offline) {
        // ── A: who can reach this Mac ──
        const remote = [];
        if (!pair) remote.push(unknownRow('tunnel', 'pair'));
        else {
            const state = tunnelOn ? (pwOn ? 'on' : 'attention') : pair.state === 'error' ? 'unknown' : 'off';
            const healer = supLoaded('com.soa-web.channels');
            const controls = [];
            if (tunnelOn) {
                if (proxied) controls.push({ kind: 'note', text: 'perm.at_mac_only' });
                else if (healer) controls.push({ kind: 'howto', steps: [
                    { text: 'The healer reopens a closed link within about a minute. Stop it first:', cmd: `${LCTL} bootout gui/$(id -u)/com.soa-web.channels` },
                    { text: 'Then turn the link off here or in CONNECT. To bring the healer back:', cmd: `${LCTL} bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.soa-web.channels.plist` },
                ] });
                else controls.push({ kind: 'button', action: 'off', label: 'perm.turn_off', confirm: 'perm.tunnel.confirm', tone: 'danger' });
            }
            controls.push({ kind: 'goto', target: 'connect.pair', label: 'widget.connect' });
            remote.push({ id: 'tunnel', state, source: 'pair/status', controls,
                caption: tunnelOn ? [pair.provider, pair.host].filter(Boolean).join(' · ') || null : (pair.error || null) });
        }

        if (!svc || !svc.tunnelDoor) remote.push(unknownRow('door', 'svc'));
        else remote.push({ id: 'door', state: svc.tunnelDoor.fixed ? 'on' : 'off', source: 'soa-permissions',
            caption: svc.tunnelDoor.fixed && svc.tunnelDoor.provider ? String(svc.tunnelDoor.provider) : null,
            controls: [{ kind: 'howto', steps: [
                { text: 'Pin a fixed address with your own free tunnel:', cmd: 'soa-tunnel-setup ngrok --domain <you>.ngrok-free.app' },
                { text: 'or a Cloudflare named tunnel on a domain you own:', cmd: 'soa-tunnel-setup cloudflare --hostname <host>' },
                { text: 'Go back to a rotating address:', cmd: 'soa-tunnel-setup disable' },
            ] }] });

        if (!pw) remote.push(unknownRow('password', 'password'));
        else {
            remote.push({ id: 'password', state: pwOn ? 'on' : (tunnelOn ? 'attention' : 'off'), source: 'pair/password',
                controls: [{ kind: 'goto', target: 'connect.password', label: 'widget.connect' }] });
            if (pwOn) remote.push({ id: 'login', state: pw.login ? 'attention' : 'off', source: 'pair/password',
                controls: [{ kind: 'goto', target: 'connect.password', label: 'widget.connect' }] });
        }

        if (!src.stats) remote.push(unknownRow('devices', 'stats'));
        else {
            const n = src.stats.connectedClients;
            remote.push({ id: 'devices', state: n > 0 ? 'on' : 'off', source: 'user/stats',
                caption: { k: 'perm.n_connected', vars: { n } },
                controls: pwOn || !pw
                    ? [{ kind: 'goto', target: 'connect.password', label: 'widget.connect' }]
                    : [{ kind: 'howto', steps: [{ text: 'Set a pairing password first: setting a new one signs every other device out.' }] },
                        { kind: 'goto', target: 'connect.password', label: 'widget.connect' }] });
        }

        if (!src.shares) remote.push(unknownRow('shares', 'shares'));
        else {
            const live = src.shares.shares.filter(s => !s.expiresAt || s.expiresAt > now);
            remote.push({ id: 'shares', state: live.length ? 'on' : 'off', source: 'shares',
                caption: live.length ? { k: 'perm.n_live', vars: { n: live.length } } : null,
                list: live.map(s => ({ text: `Tab #${s.tabId} · ${s.mode}${s.expiresAt ? ' · expires in ' + fmtIn(s.expiresAt - now) : ''}`,
                    control: { kind: 'button', action: 'revoke', arg: s.shareId, label: 'perm.revoke', confirm: 'perm.shares.confirm', tone: 'danger' } })),
                controls: [] });
        }

        remote.push({ id: 'export', state: 'unknown', source: 'none', caption: { k: 'perm.no_status' },
            controls: [{ kind: 'button', action: 'revoke', label: 'perm.revoke_any', tone: 'ghost' }] });

        if (!pair && !services) remote.push(unknownRow('preview', 'svc'));
        else {
            const exposed = (services || []).filter(s => s.up && [6081, 6082, 6083].includes(Number(s.port)));
            const state = tunnelOn ? (exposed.length ? 'attention' : 'on') : (pair ? 'off' : 'unknown');
            const steps = [{ text: 'Close the mobile link to stop all remote access, or stop one service:' }];
            for (const s of (services || []).filter(x => x.up && x.label && /^[A-Za-z0-9_.-]+$/.test(x.label))) {
                steps.push({ text: `${s.name || ':' + s.port}:`, cmd: `${LCTL} bootout gui/$(id -u)/${s.label}` });
            }
            remote.push({ id: 'preview', state, source: services ? 'pair/status · soa-permissions' : 'pair/status',
                caption: services ? null : cant('svc'),
                list: services ? services.map(s => ({ text: `${s.name || 'service'} · :${s.port}`, dot: s.up ? 'up' : 'down' })) : null,
                controls: [{ kind: 'howto', steps }] });
        }
        groups.push({ id: 'remote', rows: remote });

        // ── B: this Mac's system permissions ──
        const mac = [];
        const remoteSvc = svc && svc.remote ? svc.remote : null;
        const rcUp = services ? services.some(s => Number(s.port) === 6081 && s.up) : null;
        if (!svc) mac.push(unknownRow('accessibility', 'svc'));
        else {
            const inp = remoteSvc && remoteSvc.input ? remoteSvc.input : null;
            let state = 'unknown', caption = null;
            if (inp && inp.reason === 'not-permitted') state = 'attention';
            else if (inp && (inp.path === 'direct' || inp.path === 'sarea') && !inp.reason) { state = 'on'; caption = inp.path; }
            else if (rcUp === false) caption = 'Mac control is not running';
            mac.push({ id: 'accessibility', state, caption, source: 'soa-permissions (6081)', controls: [{ kind: 'howto', steps: [
                { text: 'System Settings → Privacy & Security → Accessibility → turn on SoA Pointer and Sarea.' },
                { text: 'Keep the app name “SoA Pointer.app”. Renaming or rebuilding it voids the grant.' },
            ] }] });
        }
        if (!svc) mac.push(unknownRow('screen', 'svc'));
        else {
            let state = 'unknown', caption = { k: 'perm.only_viewing' };
            if (remoteSvc && remoteSvc.captureError) { state = 'attention'; caption = String(remoteSvc.captureError).slice(0, 120); }
            else if (remoteSvc && remoteSvc.capturing && (remoteSvc.frames === true || Number(remoteSvc.frames) > 0)) { state = 'on'; caption = null; }
            mac.push({ id: 'screen', state, caption, source: 'soa-permissions (6081)', controls: [{ kind: 'howto', steps: [
                { text: 'System Settings → Privacy & Security → Screen & System Audio Recording → Sarea.' },
            ] }] });
        }
        if (!svc || !svc.health) mac.push(unknownRow('healthAuto', 'svc', { controls: [{ kind: 'goto', target: 'health', label: 'widget.health' }] }));
        else {
            const hl = svc.health;
            mac.push({ id: 'healthAuto', state: hl.mode === 'auto' ? 'attention' : hl.enabled ? 'on' : 'off',
                caption: hl.enabled ? (hl.mode === 'auto' ? 'auto-stop' : 'notify only') : null, source: 'soa-permissions (6084)',
                controls: [{ kind: 'goto', target: 'health', label: 'widget.health' }] });
        }
        groups.push({ id: 'mac', rows: mac });
    }

    // ── C: this browser (always) ──
    const br = [];
    const b = browser;
    const permRow = (id, st, allowAction) => {
        const flavour = (b && b.browser) || 'chromium';
        let state = 'unknown', caption = null;
        if (st === 'granted') state = 'on';
        else if (st === 'denied') state = 'off';
        else if (st === 'prompt' || st === 'default') { state = 'off'; caption = { k: 'perm.will_ask' }; }
        const controls = [];
        if ((st === 'prompt' || st === 'default') && allowAction) controls.push({ kind: 'button', action: allowAction, label: allowAction === 'ask' ? 'perm.ask' : 'perm.allow' });
        else if (BROWSER_STEPS[id]) controls.push({ kind: 'howto', steps: [
            { text: BROWSER_STEPS[id].chromium }, { text: BROWSER_STEPS[id].safari }, { text: BROWSER_STEPS[id].ios },
        ].sort((x, y) => (x.text === BROWSER_STEPS[id][flavour] ? -1 : y.text === BROWSER_STEPS[id][flavour] ? 1 : 0)) });
        if (!b) caption = cant('browser');
        return { id, state, caption, controls, source: 'browser' };
    };
    const mic = permRow('mic', b && b.mic, 'allow');
    if (opts.voice !== false) mic.controls.push({ kind: 'goto', target: 'voice', label: 'perm.voice_controls' });
    br.push(mic);
    if (!b || b.cameraLikely) br.push(permRow('camera', b && b.camera, 'allow'));
    br.push(permRow('notify', b && b.notify, 'allow'));
    {
        const st = b ? b.storage : 'unknown';
        const row = { id: 'storage', source: 'browser', controls: [],
            state: st === 'granted' ? 'on' : st === 'off' ? 'off' : 'unknown', caption: b ? null : cant('browser') };
        if (st === 'off') row.controls.push({ kind: 'button', action: 'ask', label: 'perm.ask' });
        row.controls.push({ kind: 'howto', steps: [{ text: 'To remove saved history, clear this site’s data in the browser’s settings.' }] });
        br.push(row);
    }
    groups.push({ id: 'browser', rows: br });

    if (!offline) {
        // ── D: what runs without asking you ──
        const auto = [];
        if (!svc || !svc.claude) auto.push(unknownRow('claudeMode', 'svc'));
        else {
            const c = svc.claude;
            const mode = typeof c.mode === 'string' && /^[A-Za-z]{1,32}$/.test(c.mode) ? c.mode : 'default';
            const risky = mode === 'bypassPermissions' || c.skipDangerousPrompt === true;
            const n = (v) => Math.max(0, Number(v) || 0);
            auto.push({ id: 'claudeMode', state: risky ? 'attention' : 'on', source: 'soa-permissions',
                caption: `${mode} · allow ${n(c.allow)} · deny ${n(c.deny)} · ask ${n(c.ask)}${c.skipDangerousPrompt === true ? ' · skips the danger prompt' : ''}`,
                controls: [{ kind: 'howto', steps: [
                    { text: 'In any Claude tab run', cmd: '/permissions' },
                    { text: 'or edit permissions.defaultMode in ~/.claude/settings.json. This panel never writes that file.' },
                ] }] });
        }
        if (!svc || !svc.codex) auto.push(unknownRow('codexMode', 'svc'));
        else {
            const ap = svc.codex.approvalPolicy, sb = svc.codex.sandboxMode;
            const ok = (v) => typeof v === 'string' && /^[a-z-]{1,32}$/.test(v);
            const state = !ok(ap) && !ok(sb) ? 'unknown' : (ap === 'never' || sb === 'danger-full-access') ? 'attention' : 'on';
            auto.push({ id: 'codexMode', state, source: 'soa-permissions',
                caption: state === 'unknown' ? 'not set (Codex defaults)' : `${ok(ap) ? ap : 'default'} · ${ok(sb) ? sb : 'default sandbox'}`,
                controls: [{ kind: 'howto', steps: [
                    { text: 'Edit approval_policy / sandbox_mode in ~/.codex/config.toml. This panel never writes that file.' },
                ] }] });
        }
        const am = src.automations;
        for (const id of ['autoResume', 'bootResume', 'attribution']) {
            if (!am) { auto.push(unknownRow(id, 'automations', { controls: [{ kind: 'goto', target: 'manager', label: 'widget.manager' }] })); continue; }
            const on = am.toggles[id];
            auto.push({ id, state: on ? 'on' : (id === 'attribution' ? 'attention' : 'off'), source: 'automations',
                controls: [{ kind: 'goto', target: 'manager', label: 'widget.manager' }] });
        }
        if (!src.autopilot) auto.push(unknownRow('autopilot', 'autopilot', { controls: [{ kind: 'goto', target: 'autopilot', label: 'widget.autopilot' }] }));
        else {
            const ap = src.autopilot;
            const n = ap.schedules.length;
            const detail = ap.schedules.slice(0, 5).map(s => {
                const sec = Math.max(0, Math.round((s.intervalMs - (now - s.lastFired)) / 1000));
                return `Tab #${s.tabId} · next in ${sec}s`;
            });
            if (ap.orchestrator) detail.push('ORCHESTRATOR · ON');
            auto.push({ id: 'autopilot', state: !ap.paused && n > 0 ? 'on' : 'off', source: 'autopilot', detail,
                caption: ap.paused ? { k: 'perm.paused' } : { k: 'perm.n_schedules', vars: { n } },
                controls: [{ kind: 'goto', target: 'autopilot', label: 'widget.autopilot' }] });
        }
        for (const s of SUPERVISORS) {
            if (RETIRED.has(s.label)) continue;
            const r = sups ? sups.find(x => x && x.label === s.label) : null;
            let loaded = null, installed = null, failed = false, flags = [];
            if (r) {
                installed = r.installed !== false; loaded = !!r.loaded && !r.disabled;
                failed = r.lastExit != null && Number(r.lastExit) !== 0;
                if (r.flags && typeof r.flags === 'object') {
                    for (const [k, v] of Object.entries(r.flags)) {
                        if (FLAG_KEYS.has(k) && /^[A-Za-z0-9_.-]{0,16}$/.test(String(v))) flags.push(`${k.replace(/^SOA_/, '')}=${v}`);
                    }
                }
            } else if (am) {
                if (!am.supervisors.includes(s.label)) continue;   // not installed: not shown
                installed = true; loaded = true;
            } else if (sups) continue;
            else { auto.push(unknownRow('sup:' + s.short, 'svc', { supShort: s.short })); continue; }
            if (!installed) continue;
            const caption = [failed ? { k: 'perm.last_failed' } : null, flags.length ? flags.join(' ') : null].filter(Boolean);
            const steps = supSteps(s.label);
            if (s.note) steps.unshift({ text: s.note });
            auto.push({ id: 'sup:' + s.short, supShort: s.short, source: r ? 'soa-permissions' : 'automations',
                state: failed ? 'attention' : loaded ? (s.decides ? 'attention' : 'on') : 'off',
                caption: caption.length ? caption : null, detail: [s.label], controls: [{ kind: 'howto', steps }] });
        }
        if (!am) auto.push(unknownRow('managerCli', 'automations'));
        else auto.push({ id: 'managerCli', state: am.entitled ? 'on' : 'off', source: 'automations',
            controls: [{ kind: 'goto', target: 'manager', label: 'widget.manager' }] });
        groups.push({ id: 'auto', rows: auto });

        // ── E: data that leaves this Mac ──
        const data = [];
        const v = src.voice;
        if (!v) data.push(unknownRow('voiceInterpret', 'voice'));
        else data.push({ id: 'voiceInterpret', state: v.interpret ? 'on' : 'off', source: 'voice/config',
            controls: [{ kind: 'toggle', value: v.interpret }] });
        if (!v) data.push(unknownRow('vision', 'voice'));
        else data.push({ id: 'vision', state: v.vision ? 'on' : 'off', source: 'voice/config', caption: v.vision && v.folder ? v.folder : null,
            controls: v.vision
                ? [{ kind: 'button', action: 'off', label: 'perm.turn_off', confirm: 'perm.vision.confirm', tone: 'danger' }]
                : (opts.voice !== false ? [{ kind: 'goto', target: 'voice', label: 'perm.voice_controls' }] : []) });
        const c = src.cloud;
        if (!c) data.push(unknownRow('cloud', 'cloud'));
        else {
            const on = c.configured && c.signedIn;
            const controls = [];
            if (on) {
                controls.push({ kind: 'toggle', value: c.publishToken, onAction: 'token-on', offAction: 'token-off', label: 'perm.quick_connect', confirmOn: 'perm.cloud.confirm_token' });
                controls.push({ kind: 'button', action: 'signout', label: 'perm.sign_out', confirm: 'perm.cloud.confirm', tone: 'danger' });
            }
            controls.push({ kind: 'goto', target: 'connect.account', label: 'widget.connect' });
            data.push({ id: 'cloud', state: !on ? 'off' : (c.publishToken && pw && !pwOn ? 'attention' : 'on'), source: 'cloud/status',
                caption: on ? c.email : null, controls });
        }
        if (!svc || !svc.notify) data.push(unknownRow('push', 'svc'));
        else {
            const n = svc.notify;
            data.push({ id: 'push', state: n.configured ? 'on' : 'off', source: 'soa-permissions',
                caption: n.configured ? [n.provider, n.serverHost].filter(x => typeof x === 'string' && /^[A-Za-z0-9.:-]{1,80}$/.test(x)).join(' · ') || null : null,
                controls: [{ kind: 'howto', steps: [
                    { text: 'Send a test:', cmd: 'soa-notify --test' },
                    { text: 'To stop, remove topic from ~/.soa-web-local/notify.json and unset SOA_NOTIFY_TOPIC.' },
                ] }] });
        }
        if (!svc || !svc.quota) data.push(unknownRow('quotaPoll', 'svc'));
        else {
            const q = svc.quota.oauthPoll;
            data.push({ id: 'quotaPoll', state: q === 'on' ? 'on' : q === 'off' ? 'off' : 'unknown', source: 'soa-permissions',
                controls: [{ kind: 'howto', steps: [
                    { text: 'Set SOA_QUOTA_OAUTH=0 under EnvironmentVariables in ~/Library/LaunchAgents/app.s0a.usage-quota.plist, then restart only the quota service (never the terminals):', cmd: `${LCTL} kickstart -k gui/$(id -u)/app.s0a.usage-quota` },
                ] }] });
        }
        if (!svc || !svc.selfUpdate) data.push(unknownRow('selfUpdate', 'svc'));
        else {
            const su = svc.selfUpdate;
            data.push({ id: 'selfUpdate', state: su.loaded && su.enabled !== false ? 'on' : 'off', source: 'soa-permissions',
                controls: [{ kind: 'howto', steps: [
                    { text: 'Set SOA_UPDATE_ENABLE=0 in the com.soa-web.selfupdate plist, or pause it:', cmd: `${LCTL} bootout gui/$(id -u)/com.soa-web.selfupdate` },
                ] }] });
        }
        groups.push({ id: 'data', rows: data });
    }

    let attention = 0;
    for (const g of groups) for (const r of g.rows) if (r.state === 'attention') attention++;
    return { at: now, viewer: { proxied }, attention, sandbox: !!opts.sandbox, away: !!opts.away,
        refused: errors.svc === 'forbidden', groups };
}

// ── DOM ────────────────────────────────────────────────────────────────

function h(tag, props = {}, children = []) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of [].concat(children)) if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return n;
}

function readGroups() {
    try { const v = JSON.parse(localStorage.getItem(GROUPS_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
}
function writeGroups(v) { try { localStorage.setItem(GROUPS_KEY, JSON.stringify(v)); } catch (_) {} }

/**
 * One permissions panel. The host decides when to refresh (desktop: the
 * widget timer; phone: while the sheet is open) and supplies the switch class
 * (the desktop packs paint .minimal-switch as their own switch).
 *
 * onJump(target) → true when the host moved to that control, false when it
 * could not (hidden widget). Without onJump, a jump reads as a hint instead.
 * onSummary(model) is called after each render (the widget's header chip).
 */
export class PermissionsPanel {
    constructor({ client, root, switchClass = 'minimal-switch', variant = 'desk', onJump = null, onSummary = null, t = null, refused = null }) {
        this.client = client;
        this.root = root;
        this.switchClass = switchClass;
        this.variant = variant;
        this.onJump = onJump;
        this.onSummary = onSummary;
        this.t = makeT(t);
        this.refusedHref = refused && refused.href ? refused.href : null;
        this.model = null;
        this.busy = null;           // control key in flight
        this.confirming = null;     // control key awaiting its second press
        this._confirmTimer = null;
        this.rowErr = {};           // rowId → message
        this.openHow = new Set();   // rowIds with "How to change" open
        this.openInfo = new Set();  // rowIds with ⓘ open
        this._seq = 0;
        this._destroyed = false;
        root.classList.add('perm', 'perm-' + variant);
        this._onKey = (e) => { if (e.key === 'Escape' && this.confirming) { e.stopPropagation(); this._cancelConfirm(); } };
        root.addEventListener('keydown', this._onKey);
        this.render();
    }

    destroy() {
        this._destroyed = true;
        clearTimeout(this._confirmTimer);
        this.root.removeEventListener('keydown', this._onKey);
    }

    async refresh() {
        if (this._destroyed) return;
        const seq = ++this._seq;
        let model;
        try { model = await this.client.snapshot(); } catch (_) { return; }
        if (this._destroyed || seq !== this._seq) return;
        this.model = model;
        // Hold the repaint while a confirm is armed or a call is in flight: a
        // poll must not swap the button out from under the second press.
        if (!this.busy && !this.confirming) this.render();
    }

    focusRow(rowId) {
        const row = this.root.querySelector(`[data-row="${CSS.escape(rowId)}"]`);
        if (!row) return false;
        const g = row.closest('.perm-group');
        if (g && g.classList.contains('collapsed')) this._setCollapsed(g.dataset.group, false);
        const el = this.root.querySelector(`[data-row="${CSS.escape(rowId)}"]`);
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        flash(el);
        return true;
    }

    // ── behaviour ──

    _key(rowId, action, arg) { return `${rowId}:${action}${arg != null ? ':' + arg : ''}`; }

    _cancelConfirm() {
        clearTimeout(this._confirmTimer);
        this.confirming = null;
        this.render();
    }

    _arm(key) {
        clearTimeout(this._confirmTimer);
        this.confirming = key;
        this._confirmTimer = setTimeout(() => { if (this.confirming === key) this._cancelConfirm(); }, CONFIRM_MS);
        this.render();
        this.root.querySelector(`[data-k="yes:${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
    }

    async _run(rowId, action, arg) {
        const key = this._key(rowId, action, arg);
        if (this.busy) return;
        clearTimeout(this._confirmTimer);
        this.confirming = null;
        this.busy = key;
        delete this.rowErr[rowId];
        this.render();
        try { await this.client.act(rowId, action, arg); }
        catch (e) { this.rowErr[rowId] = (e && e.message && /^\w[\w .,'’:-]{0,100}$/.test(e.message) && !/^\d{3} /.test(e.message)) ? e.message : this.t('perm.failed'); }
        this.busy = null;
        this._seq++;
        await this.refresh();
        this.render();
    }

    _press(rowId, action, arg, confirmKey) {
        const key = this._key(rowId, action, arg);
        if (confirmKey && this.confirming !== key) return this._arm(key);
        return this._run(rowId, action, arg);
    }

    _jump(target) {
        if (!this.onJump) return;
        let ok = false;
        try { ok = this.onJump(target) !== false; } catch (_) { ok = false; }
        if (!ok) {
            this._jumpErr = target;
            this.render();
        }
    }

    _setCollapsed(groupId, collapsed) {
        const g = readGroups();
        g[groupId] = !!collapsed;
        writeGroups(g);
        this.render();
    }

    // ── render ──

    _label(row) { return row.supShort ? this.t(`perm.sup.${row.supShort}.label`) : this.t(`perm.${row.id}.label`); }
    _explain(row) { return row.supShort ? null : this.t(`perm.${row.id}.explain`); }
    _caption(c) {
        if (!c) return '';
        if (Array.isArray(c)) return c.map(x => this._caption(x)).filter(Boolean).join(' · ');
        if (typeof c === 'string') return c;
        return this.t(c.k, c.vars) + (c.suffix ? ' · ' + c.suffix : '');
    }

    render() {
        if (this._destroyed) return;
        const focusKey = this.root.contains(document.activeElement) ? document.activeElement.dataset.k : null;
        this.root.setAttribute('aria-busy', String(!!this.busy));
        this.root.replaceChildren(...this._view().filter(Boolean));
        if (focusKey) this.root.querySelector(`[data-k="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
        if (this.onSummary) { try { this.onSummary(this.model); } catch (_) {} }
    }

    _view() {
        const m = this.model;
        if (!m) return [h('div', { class: 'perm-loading', text: '…' })];
        const out = [];
        if (m.sandbox) out.push(h('div', { class: 'perm-note', role: 'note', text: this.t('perm.sandbox_note') }));
        if (m.away) out.push(h('div', { class: 'perm-note', role: 'note', text: this.t('perm.away') }));
        if (m.refused && this.refusedHref) out.push(h('div', { class: 'perm-note', role: 'note' }, [
            h('span', { text: this.t('perm.refused') + ' ' }),
            h('a', { class: 'perm-link', href: this.refusedHref, target: '_blank', rel: 'noopener noreferrer', text: this.t('perm.refused_link') }),
        ]));
        const saved = readGroups();
        for (const g of m.groups) out.push(this._groupView(g, saved));
        return out;
    }

    _chip(state, text) {
        return h('span', { class: 'perm-chip', 'data-state': state, text: text || this.t('perm.chip.' + state) });
    }

    _groupView(g, saved) {
        const att = g.rows.filter(r => r.state === 'attention').length;
        // The sidebar is narrow: a group starts folded unless something in it
        // needs a look. The phone sheet starts open. The user's choice wins.
        const collapsed = Object.prototype.hasOwnProperty.call(saved, g.id) ? !!saved[g.id] : (this.variant === 'desk' && att === 0);
        const bodyId = `perm-g-${this.variant}-${g.id}`;
        const head = h('h4', { class: 'perm-group-h' }, [
            h('button', {
                type: 'button', class: 'perm-group-t widget-sec-h', 'aria-expanded': String(!collapsed), 'aria-controls': bodyId,
                'data-k': 'g:' + g.id, onclick: () => this._setCollapsed(g.id, !collapsed),
            }, [
                h('span', { class: 'perm-group-n', text: this.t('perm.g.' + g.id) }),
                att ? this._chip('attention', this.t('perm.attention_n', { n: att })) : h('span', { class: 'perm-count', text: String(g.rows.length) }),
            ]),
        ]);
        const rows = h('div', { class: 'perm-rows', id: bodyId }, g.rows.map(r => this._rowView(r)));
        rows.hidden = collapsed;
        return h('section', { class: 'perm-group' + (collapsed ? ' collapsed' : ''), 'data-group': g.id }, [head, rows]);
    }

    _rowView(r) {
        const label = this._label(r);
        const explain = this._explain(r);
        const caption = this._caption(r.caption);
        const infoOpen = this.openInfo.has(r.id);
        const infoBtn = h('button', {
            type: 'button', class: 'perm-info-btn' + (infoOpen ? ' open' : ''), 'aria-expanded': String(infoOpen),
            'aria-label': `${this.t('perm.source')}: ${label}`, title: this.t('perm.source'), text: 'ⓘ', 'data-k': 'i:' + r.id,
            onclick: () => { infoOpen ? this.openInfo.delete(r.id) : this.openInfo.add(r.id); this.render(); },
        });
        const kids = [
            h('div', { class: 'perm-row-h' }, [h('span', { class: 'perm-label', text: label }), this._chip(r.state), infoBtn]),
            explain ? h('div', { class: 'perm-explain', text: explain }) : null,
            caption ? h('div', { class: 'perm-caption', text: caption }) : null,
        ];
        if (infoOpen) {
            kids.push(h('div', { class: 'perm-detail' }, [
                h('div', { text: `${this.t('perm.source')}: ${r.source || '—'}` }),
                ...(r.detail || []).map(d => h('div', { text: String(d) })),
            ]));
        }
        if (r.list && r.list.length) {
            kids.push(h('ul', { class: 'perm-list' }, r.list.map(it => h('li', { class: 'perm-li' }, [
                it.dot ? h('span', { class: 'perm-dot', 'data-dot': it.dot, 'aria-label': it.dot === 'up' ? 'up' : 'down' }) : null,
                h('span', { class: 'perm-li-t', text: it.text }),
                it.control ? this._controlView(r, it.control) : null,
            ]))));
        }
        const ctls = (r.controls || []).map(c => this._controlView(r, c)).filter(Boolean);
        if (ctls.length) kids.push(h('div', { class: 'perm-ctl' }, ctls));
        if (this.rowErr[r.id]) kids.push(h('div', { class: 'perm-err', role: 'status', text: this.rowErr[r.id] }));
        return h('div', { class: 'perm-row', 'data-row': r.id, 'data-state': r.state }, kids);
    }

    _controlView(r, c) {
        const busy = !!this.busy;
        if (c.kind === 'note') return h('div', { class: 'perm-note perm-note-inline', text: this.t(c.text) });
        if (c.kind === 'goto') {
            const name = this.t(c.label);
            if (!this.onJump) {
                if (c.target === 'voice') return null;
                return h('div', { class: 'perm-hint', text: this.t('perm.on_mac', { target: name }) });
            }
            const err = this._jumpErr === c.target;
            return h('span', { class: 'perm-goto-w' }, [
                h('button', { type: 'button', class: 'perm-btn perm-goto', 'data-k': `go:${r.id}:${c.target}`,
                    text: c.target === 'voice' ? name + ' ▸' : `${this.t('perm.goto')} ${name} ▸`,
                    onclick: () => { this._jumpErr = null; this._jump(c.target); } }),
                err ? h('span', { class: 'perm-hint', role: 'status', text: this.t('perm.hidden_target') }) : null,
            ]);
        }
        if (c.kind === 'howto') {
            const open = this.openHow.has(r.id);
            const d = h('details', { class: 'perm-howto' }, [
                h('summary', { 'data-k': 'h:' + r.id, text: this.t('perm.howto') }),
                h('ol', { class: 'perm-steps' }, c.steps.map(s => h('li', {}, [
                    s.text ? h('span', { text: s.text }) : null,
                    s.cmd ? h('span', { class: 'perm-cmd' }, [
                        h('code', { text: s.cmd }),
                        h('button', { type: 'button', class: 'perm-copy', text: this.t('perm.copy'), onclick: (e) => copy(e.currentTarget, s.cmd, this.t) }),
                    ]) : null,
                ]))),
            ]);
            if (open) d.open = true;
            d.addEventListener('toggle', () => { d.open ? this.openHow.add(r.id) : this.openHow.delete(r.id); });
            return d;
        }
        if (c.kind === 'toggle') {
            const action = c.value ? (c.offAction || 'off') : (c.onAction || 'on');
            const confirm = c.value ? c.confirmOff : c.confirmOn;
            const key = this._key(r.id, action);
            const label = c.label ? this.t(c.label) : this._label(r);
            const sw = h('button', {
                type: 'button', role: 'switch', class: `perm-switch ${this.switchClass}`.trim(), 'aria-checked': String(!!c.value),
                'aria-label': label, 'data-k': 'sw:' + key, disabled: busy || null,
                onclick: () => this._press(r.id, action, undefined, confirm),
            });
            const wrap = h('span', { class: 'perm-toggle' }, [h('span', { class: 'perm-toggle-l', text: c.label ? label : this.t(c.value ? 'perm.chip.on' : 'perm.chip.off') }), sw]);
            if (this.confirming === key) return h('span', { class: 'perm-toggle-w' }, [wrap, this._confirmView(r, action, undefined, confirm)]);
            return wrap;
        }
        if (c.kind === 'button') {
            const key = this._key(r.id, c.action, c.arg);
            if (this.confirming === key) return this._confirmView(r, c.action, c.arg, c.confirm);
            return h('button', {
                type: 'button', class: 'perm-btn' + (c.tone ? ' perm-btn-' + c.tone : ''), 'data-k': 'b:' + key,
                disabled: busy || null, 'aria-busy': this.busy === key ? 'true' : null,
                text: this.busy === key ? '…' : this.t(c.label),
                onclick: () => this._press(r.id, c.action, c.arg, c.confirm),
            });
        }
        return null;
    }

    _confirmView(r, action, arg, confirmKey) {
        const key = this._key(r.id, action, arg);
        return h('span', { class: 'perm-confirm', role: 'group', 'aria-label': this.t('perm.confirm') }, [
            h('span', { class: 'perm-confirm-t', text: this.t(confirmKey) }),
            h('span', { class: 'perm-confirm-a' }, [
                h('button', { type: 'button', class: 'perm-btn perm-btn-danger', 'data-k': 'yes:' + key, disabled: this.busy ? true : null,
                    text: this.t('perm.confirm'), onclick: () => this._run(r.id, action, arg) }),
                h('button', { type: 'button', class: 'perm-btn', 'data-k': 'no:' + key, text: this.t('perm.cancel'), onclick: () => this._cancelConfirm() }),
            ]),
        ]);
    }
}

function copy(btn, text, t) {
    const done = () => { btn.textContent = t('perm.copied'); setTimeout(() => { btn.textContent = t('perm.copy'); }, 1400); };
    const select = () => {
        // The write was refused (no permission, insecure origin): select the
        // command so a manual copy is one keystroke.
        const code = btn.parentElement && btn.parentElement.querySelector('code');
        if (!code) return;
        try { const rg = document.createRange(); rg.selectNodeContents(code); const s = getSelection(); s.removeAllRanges(); s.addRange(rg); } catch (_) {}
    };
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, select);
        else select();
    } catch (_) { select(); }
}

/** Briefly mark the control a "Go to" landed on. */
export function flash(el) {
    if (!el) return;
    el.classList.remove('perm-flash');
    void el.offsetWidth;
    el.classList.add('perm-flash');
    setTimeout(() => el.classList.remove('perm-flash'), 2200);
}

// ── phone sheet ────────────────────────────────────────────────────────

let _sheet = null;

/**
 * The phone's permissions sheet (⋯ → Permissions). Refreshes while open.
 * svcFor(p): service path → proxied URL · apiFor(p): daemon URL · postFor(p, body): JSON POST
 * away:     { href } when there is no paired Mac to ask: only this phone is shown.
 * fallback: { href } offered if the Mac's service refuses this origin.
 */
export function openPermissionsSheet({ svcFor, apiFor, postFor, away = null, fallback = null, t = null }) {
    const tt = makeT(t);
    if (!_sheet) {
        const overlay = h('div', { id: 'permissions-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'permissions-title' });
        const body = h('div', { class: 'permissions-body' });
        const close = h('button', { type: 'button', class: 'settings-close', id: 'permissions-close', 'aria-label': 'Close', text: '×' });
        overlay.append(h('div', { class: 'permissions-sheet' }, [
            h('div', { class: 'settings-handle' }, [h('span')]),
            h('div', { class: 'permissions-header' }, [h('div', { class: 'permissions-title', id: 'permissions-title', text: tt('perm.title') }), close]),
            body,
        ]));
        document.body.appendChild(overlay);
        const s = { overlay, body, panel: null, timer: null };
        const stop = () => { clearInterval(s.timer); s.timer = null; };
        const start = () => { stop(); if (s.panel && !s.panel.client.offline) s.timer = setInterval(() => s.panel.refresh(), 20000); };
        s.hide = () => {
            overlay.classList.remove('visible');
            stop();
            document.removeEventListener('visibilitychange', s.onVis);
        };
        s.onVis = () => {
            if (document.hidden) stop();
            else if (overlay.classList.contains('visible') && s.panel) { s.panel.refresh(); start(); }
        };
        s.start = start;
        close.addEventListener('click', s.hide);
        overlay.addEventListener('click', e => { if (e.target === overlay) s.hide(); });
        overlay.addEventListener('keydown', e => { if (e.key === 'Escape' && !(s.panel && s.panel.confirming)) s.hide(); });
        _sheet = s;
    }
    const s = _sheet;
    if (s.panel) s.panel.destroy();
    // The phone is never the Mac: a control that would cut the link it came
    // in on is shown as "at the Mac only"; voice controls live on the desktop.
    const client = new PermissionsClient({ svc: svcFor, api: apiFor, post: postFor, away: !!away, modelOpts: { proxied: true, voice: false } });
    s.panel = new PermissionsPanel({ client, root: s.body, variant: 'sheet', switchClass: '', t, refused: fallback });
    s.overlay.classList.add('visible');
    s.panel.refresh();
    s.start();
    document.addEventListener('visibilitychange', s.onVis);
    setTimeout(() => s.overlay.querySelector('#permissions-close')?.focus({ preventScroll: true }), 60);
    return s;
}

export function closePermissionsSheet() { if (_sheet) _sheet.hide(); }
