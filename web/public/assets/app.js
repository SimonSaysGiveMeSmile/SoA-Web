/**
 * SoA-Web client entry.
 *
 * Three paths at page load:
 *   1. URL has ?backend=&t= — visitor arrived via a scripts/selfhost.js deep
 *      link. Stash both in localStorage, strip them from the URL, then boot
 *      server mode against that backend.
 *   2. A backend is saved in localStorage — probe /api/ping, and if it
 *      answers boot server mode against it. Otherwise clear the saved
 *      config and fall through.
 *   3. Nothing configured — boot the in-browser WebContainer sandbox
 *      (app-wc.js). Visitors get a shell with no setup.
 *
 * The dev-time config in web/public/_config.js can pre-select the mode
 * ('server' or 'webcontainer') or pin a backend; the build step
 * (scripts/vercel-build.js) rewrites it from env vars.
 */

import { Bridge, INPUT_KIND } from '/assets/bridge.js?v=19';
import { AudioFX } from '/assets/audiofx.js?v=18';
import { mountSidebar, setSidebarHidden } from '/assets/widgets.js?v=multi-chat-20261228';
import { t as tr, getLang, setLang, applyStatic, LANGS } from '/assets/i18n.js?v=35';
import { getSettings, onSettings, openSettingsModal, saveSettings, iso2ToFlagEmoji } from '/assets/settings.js?v=multi-chat-20261228';
import { PERF, ptime, pstream, prender } from '/assets/perf.js?v=2';
import { pickFolder } from '/assets/folderPicker.js?v=1';
import { openNewTabChooser, paintThemeAction, wireMoreMenu } from '/assets/desktopControls.js?v=inline-web-20261220';
import { workspace } from '/assets/browserWorkspace.js?v=multi-chat-20261228';
import { mountContextPanel } from '/assets/contextPanel.js?v=pdf-20261229';
import { pdfAction } from '/m/pdfPreview.js?v=pdf-1';
import { resolveTheme, xtermTheme, applyThemeAttr, onSystemThemeChange } from '/assets/theme.js?v=web-20261102';
import { sessionMetadata, modelBadge } from '/m/sessionMetadata.js';
import { isIOS } from '/m/layoutPrefs.js?v=bcast-kind-20261112';
import { bindIOSInput } from '/m/iosTerminal.js?v=ios-terminal-20261229';
import { maybeFocus, onAutoFocusChange, isEditable as isTextField } from '/m/focusPolicy.js?v=web-20261102';
import { attachDesktopFailover, findWorkingDoor, doorsSupported } from '/assets/doors.js?v=web-20261102';
import { loadRecord as loadTabOrg, saveRecord as saveTabOrg, reconcile as reconcileTabOrg, isArchived, archivedIds, setArchived, archivedAt, markUsed, lastUsed, sortIds, matches as tabMatches, ago as agoText, SORT_MODES, SORT_LABELS, SORT_HINTS } from '/m/tabOrganizer.js?v=tab-organizer-20261105';

const CFG = (window.__SOA_WEB__ = window.__SOA_WEB__ || {});
const IOS = isIOS();
if (IOS && navigator.standalone) document.documentElement.classList.add('soa-ios-standalone');

// Open the Mac control page. Inside a Home Screen app on iOS, window.open
// hands the page to an in-app browser sheet that keeps its own bars and has
// no full-screen API, so a same-origin page is opened in place instead: it
// keeps the app's bar-less window, and its Back button returns here.
function openMacControl(url) {
    let inApp = false;
    try { inApp = !!navigator.standalone || ['standalone', 'fullscreen'].some(m => matchMedia(`(display-mode: ${m})`).matches); } catch (_) {}
    let same = false;
    try { same = new URL(url, location.href).origin === location.origin; } catch (_) {}
    if (inApp && same) location.assign(url);
    else window.open(url, '_blank', 'noopener');
}
const LS_KEY = 'soa_web_backend';

// On HTTPS pages, http://127.0.0.1 is blocked as mixed content but
// http://localhost is allowed (browsers treat localhost as secure).
function normalizeBackend(backend) {
    if (location.protocol === 'https:') {
        backend = backend.replace(/^http:\/\/127\.0\.0\.1/, 'http://localhost');
    }
    return backend.replace(/\/+$/, '');
}

// A backend must be an absolute http(s) origin with a real host. Anything else
// is junk we should never probe: a hostless string like "https://" survives
// normalizeBackend() as "https:", and `new URL('https:' + '/api/ping')` quietly
// re-parses into `https://api/ping` — a request to a host named "api" that
// fails ERR_NAME_NOT_RESOLVED on every single page load. Reject it at the door
// (and, for a saved pairing, purge it) so the probe never runs.
function usableBackend(backend) {
    const s = normalizeBackend(String(backend || ''));
    if (!s) return null;
    let u;
    try { u = new URL(s); } catch (_) { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.host) return null;
    return s;
}

function loadSaved() {
    try {
        const raw = localStorage.getItem(LS_KEY);
        if (!raw) return null;
        const j = JSON.parse(raw);
        if (!j || typeof j.backend !== 'string') return null;
        const backend = usableBackend(j.backend);
        if (!backend) {
            // Unreachable pairings are kept (a daemon restart must not un-pair
            // the browser) — but a MALFORMED one can never come back, so drop it.
            console.warn('[soa-web] discarding malformed saved backend:', j.backend);
            try { localStorage.removeItem(LS_KEY); } catch (_) {}
            return null;
        }
        return { backend, token: j.token || '', unlock: typeof j.unlock === 'string' ? j.unlock : '' };
    } catch (_) { return null; }
}

// The pairing-password unlock for THIS browser, when the backend has one. Sent
// as `u=` beside the token (the cookie the server also sets covers same-site
// fetches; the query form is what survives a browser that dropped it).
let UNLOCK = '';

// Strings for the password prompts, kept here so this module needs no new
// i18n keys (which would re-version every importer of i18n.js).
const UNLOCK_T = {
    en: { lead: 'This desktop is password-protected. Enter its pairing password to connect this device.', lead_login: 'This desktop takes its pairing password — enter it to connect, no QR needed.', placeholder: 'pairing password', go: 'CONNECT', back: 'not now', empty: 'Enter the password.', wrong: 'Wrong password.', unreachable: 'Could not reach the desktop.', no_login: 'The desktop accepted the password but does not allow password login. On the desktop: MOBILE LINK → ALLOW PASSWORD LOGIN.' },
    zh: { lead: '该桌面受密码保护。输入其配对密码以连接此设备。', lead_login: '该桌面需要配对密码——输入即可连接，无需二维码。', placeholder: '配对密码', go: '连接', back: '暂不', empty: '请输入密码。', wrong: '密码错误。', unreachable: '无法连接桌面。', no_login: '桌面接受了密码，但未允许密码登录。请在桌面的 MOBILE LINK 中开启 ALLOW PASSWORD LOGIN。' },
    fr: { lead: 'Ce bureau est protégé par un mot de passe. Saisissez son mot de passe d’association pour connecter cet appareil.', lead_login: 'Ce bureau demande son mot de passe d’association — saisissez-le pour vous connecter, sans QR code.', placeholder: 'mot de passe d’association', go: 'CONNECTER', back: 'pas maintenant', empty: 'Saisissez le mot de passe.', wrong: 'Mot de passe incorrect.', unreachable: 'Impossible de joindre le bureau.', no_login: 'Le bureau a accepté le mot de passe mais n’autorise pas la connexion par mot de passe. Sur le bureau : MOBILE LINK → ALLOW PASSWORD LOGIN.' },
    de: { lead: 'Dieser Desktop ist passwortgeschützt. Kopplungspasswort eingeben, um dieses Gerät zu verbinden.', lead_login: 'Dieser Desktop verlangt sein Kopplungspasswort — eingeben und verbinden, ohne QR-Code.', placeholder: 'Kopplungspasswort', go: 'VERBINDEN', back: 'jetzt nicht', empty: 'Passwort eingeben.', wrong: 'Falsches Passwort.', unreachable: 'Desktop nicht erreichbar.', no_login: 'Der Desktop hat das Passwort angenommen, erlaubt aber keine Passwort-Anmeldung. Am Desktop: MOBILE LINK → ALLOW PASSWORD LOGIN.' },
    es: { lead: 'Este escritorio está protegido con contraseña. Escribe su contraseña de emparejamiento para conectar este dispositivo.', lead_login: 'Este escritorio pide su contraseña de emparejamiento — escríbela para conectar, sin QR.', placeholder: 'contraseña de emparejamiento', go: 'CONECTAR', back: 'ahora no', empty: 'Escribe la contraseña.', wrong: 'Contraseña incorrecta.', unreachable: 'No se pudo contactar con el escritorio.', no_login: 'El escritorio aceptó la contraseña pero no permite iniciar sesión con contraseña. En el escritorio: MOBILE LINK → ALLOW PASSWORD LOGIN.' },
};
function ut(key) {
    let lang = 'en';
    try { lang = getLang(); } catch (_) {}
    return (UNLOCK_T[lang] || UNLOCK_T.en)[key] || UNLOCK_T.en[key] || key;
}

function saveBackend(backend, token, unlock) {
    try {
        const prev = loadSaved();
        const keep = prev && prev.backend === normalizeBackend(String(backend || '')) ? prev.unlock : '';
        localStorage.setItem(LS_KEY, JSON.stringify({
            backend: normalizeBackend(String(backend || '')),
            token: String(token || ''),
            unlock: String(unlock == null ? keep || '' : unlock),
        }));
    } catch (_) {}
}

function pickBackendFromURL() {
    const q = new URLSearchParams(location.search);
    const backend = q.get('backend');
    const token = q.get('t') || '';
    if (!backend) return null;
    q.delete('backend'); q.delete('t');
    const cleanQuery = q.toString();
    const cleanUrl = location.pathname + (cleanQuery ? '?' + cleanQuery : '') + location.hash;
    history.replaceState(null, '', cleanUrl);
    const usable = usableBackend(backend);
    if (!usable) {
        console.warn('[soa-web] ignoring malformed ?backend=:', backend);
        return null;
    }
    return { backend: usable, token };
}

async function probePing(backend, token, timeoutMs = 2500) {
    // Last line of defence: every caller validates first, but a hostless
    // backend here would fire a doomed cross-origin request on every load.
    if (!usableBackend(backend)) return null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const u = new URL(backend + '/api/ping');
        // The token is deliberately NOT sent on the probe: /api/ping is
        // unauthenticated, so it buys nothing — and a saved pairing now
        // persists across backend outages, so probing forever with ?t=
        // would hand the token to whoever later acquires a recycled
        // hostname. (The token still flows to the chosen backend in
        // bootServerMode.)
        // Probe without credentials. /api/ping is unauthenticated and omitting
        // cookies sidesteps browsers that suppress third-party cookies on
        // cross-site fetches — we only want to know whether the backend is
        // reachable. Credentials get added back once we switch to the chosen
        // backend in bootServerMode.
        // ngrok-skip-browser-warning: bypass the ngrok-free abuse interstitial so a
        // cross-origin probe (e.g. s0a.app → an ngrok backend) gets JSON instead of
        // the warning HTML — without it the probe fails and s0a.app drops to sandbox.
        // Harmless on non-ngrok backends (just an ignored header).
        const res = await fetch(u.toString(), { signal: ctl.signal, credentials: 'omit', cache: 'no-store', headers: { 'ngrok-skip-browser-warning': 'true' } });
        if (!res.ok) return null;
        const body = await res.json().catch(() => null);
        if (!body || !body.ok) return null;
        // No token, but the desktop lets a password stand in for one: still a
        // lead worth following (ensureAccess asks for the password).
        if (body.tokenRequired && !token) return { needsToken: true, loginOffered: !!body.passwordLogin, info: body };
        return { ok: true, info: body };
    } catch (_) { return null; }
    finally { clearTimeout(timer); }
}

function apiUrl(backend, token, path) {
    const u = new URL(backend + path);
    if (token) u.searchParams.set('t', token);
    if (UNLOCK) u.searchParams.set('u', UNLOCK);
    return u.toString();
}

function wsUrl(backend, token) {
    const u = new URL(backend);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = '/ws';
    if (token) u.searchParams.set('t', token);
    if (UNLOCK) u.searchParams.set('u', UNLOCK);
    return u.toString();
}

// ── Permanent link + password ──────────────────────────────────────────────
// A backend with a pairing password answers /api/ping with passwordRequired
// (this browser has not unlocked it) and, when the desktop allows it,
// passwordLogin (a correct password is also handed the pairing token). Both
// are settled here, on the boot screen, before a socket is opened.
async function unlockWithPassword(backend, password) {
    try {
        const res = await fetch(backend + '/api/pair/unlock', {
            method: 'POST', credentials: 'include', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': 'true' },
            body: JSON.stringify({ password }),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || !body.ok) return { ok: false, error: (body && body.error) || ut('wrong') };
        return { ok: true, unlockToken: body.unlockToken || '', pairToken: body.pairToken || '' };
    } catch (_) { return { ok: false, error: ut('unreachable') }; }
}

// Is a saved unlock still good? A probe with it attached, credentials omitted
// so the answer is about the token and nothing else.
async function probeUnlocked(backend, unlock) {
    try {
        const u = new URL(backend + '/api/ping');
        u.searchParams.set('u', unlock);
        const res = await fetch(u.toString(), { credentials: 'omit', cache: 'no-store', headers: { 'ngrok-skip-browser-warning': 'true' } });
        const body = await res.json().catch(() => null);
        return !!(body && body.ok && !body.passwordRequired);
    } catch (_) { return false; }
}

// The prompt, on the boot screen. Resolves with the unlock reply, or null when
// the user backs out (boot then treats the backend as unreachable).
function bootUnlockPrompt(backend, { wantToken = false } = {}) {
    return new Promise((resolve) => {
        const host = document.querySelector('#boot .boot-inner') || document.body;
        document.getElementById('boot-unlock')?.remove();
        const form = document.createElement('form');
        form.id = 'boot-unlock'; form.className = 'boot-unlock';
        form.innerHTML = `
            <p class="boot-unlock-lead"></p>
            <p class="boot-unlock-host"></p>
            <div class="boot-unlock-row">
                <input class="boot-unlock-pw" type="password" autocapitalize="off" autocorrect="off" spellcheck="false"
                       autocomplete="current-password" aria-label="Pairing password">
                <button class="boot-unlock-go" type="submit"></button>
            </div>
            <p class="boot-unlock-err" role="alert" hidden></p>
            <button class="boot-unlock-back" type="button"></button>`;
        form.querySelector('.boot-unlock-lead').textContent = say(wantToken ? 'unlock.lead_login' : 'unlock.lead');
        form.querySelector('.boot-unlock-host').textContent = backend.replace(/^https?:\/\//, '');
        form.querySelector('.boot-unlock-pw').placeholder = ut('placeholder');
        form.querySelector('.boot-unlock-go').textContent = ut('go');
        form.querySelector('.boot-unlock-back').textContent = ut('back');
        host.appendChild(form);
        const pw = form.querySelector('.boot-unlock-pw');
        const err = form.querySelector('.boot-unlock-err');
        const btn = form.querySelector('.boot-unlock-go');
        const fail = (m) => { err.textContent = m; err.hidden = !m; btn.disabled = false; };
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!pw.value) return fail(ut('empty'));
            btn.disabled = true; fail('');
            const r = await unlockWithPassword(backend, pw.value);
            if (!r.ok) return fail(r.error);
            if (wantToken && !r.pairToken) return fail(ut('no_login'));
            form.remove();
            resolve(r);
        });
        form.querySelector('.boot-unlock-back').addEventListener('click', () => { form.remove(); resolve(null); });
        // Shown at boot, not from a tap: on a touch screen the user taps the field.
        setTimeout(() => maybeFocus(pw), 60);
    });
}

// Settle password + token for a backend the probe found. Returns { token,
// unlock } to boot with, or null to move on.
async function ensureAccess(backend, token, probed) {
    const info = (probed && probed.info) || {};
    const saved = loadSaved();
    let unlock = (saved && saved.backend === backend && saved.unlock) || '';
    let tok = token || '';
    let needPassword = !!info.passwordRequired;
    if (needPassword && unlock && await probeUnlocked(backend, unlock)) needPassword = false;
    const wantToken = !tok && !!info.tokenRequired;
    if (wantToken && !info.passwordLogin) return null;   // nothing here can mint a token
    if (needPassword || wantToken) {
        const r = await bootUnlockPrompt(backend, { wantToken });
        if (!r) return null;
        unlock = r.unlockToken || unlock;
        if (wantToken) tok = r.pairToken;
    }
    UNLOCK = unlock;
    CFG._resolvedUnlock = UNLOCK;   // widgets.js api() carries it too (cookie-less PWAs)
    return { token: tok, unlock };
}

const FETCH_INIT = { credentials: 'include', headers: { 'ngrok-skip-browser-warning': 'true' } };

function wireLangSelector() {
    const sel = document.querySelector('#lang');
    if (!sel || sel.dataset.wired === '1') return;
    sel.dataset.wired = '1';
    sel.replaceChildren(...LANGS.map(l => {
        const opt = document.createElement('option');
        opt.value = l.code;
        opt.textContent = l.label;
        if (l.code === getLang()) opt.selected = true;
        return opt;
    }));
    sel.addEventListener('change', () => setLang(sel.value));
}

function wireReleaseLink() {
    const a = document.querySelector('#release-link');
    if (!a) return;
    const url = (window.__SOA_WEB__ || {}).releaseUrl;
    if (url) a.href = url;
}

// Show the build version when hovering the brand name. The version is hidden
// by default (CSS) and revealed on .brand:hover; we just fill in the text.
function wireVersion() {
    const span = document.querySelector('#soa-version');
    if (!span) return;
    const v = (window.__SOA_WEB__ || {}).version || 'dev';
    span.textContent = 'v' + v;
    span.title = 'Build ' + v;
}

const $  = sel => document.querySelector(sel);
// Is this page actually on screen? A dashboard in a background browser tab or
// on another desktop is still a live socket with a declared viewport, and the
// daemon sizes each PTY to the SMALLEST attached viewer — so a narrow window
// left open somewhere else was deciding the grid for the window you are reading
// and leaving a black strip down its right. We report the state with every
// measurement; the daemon skips viewers that are not looking.
// ── Load guard ──────────────────────────────────────────────────────────────
//
// This dashboard runs on the same machine as the fleet it is watching, and that
// fleet can take the machine. Measured on this install while the terminal "got
// laggier over time": load average 41.5 against 18 cores, 87 GB resident, 2.1M
// pageouts — the browser was being handed roughly one frame in three. Every
// optimisation that assumes a 16ms budget is solving the wrong problem then,
// and a reload does not help because nothing about the page was the problem.
//
// So stop assuming the budget and measure it. One rAF loop keeps the last 48
// frame intervals; when the median says we are under ~30fps the page enters
// CONSERVE and sheds what is decorative or deferrable — the globe stops, the
// status animations hold, the context sweep narrows to the tab you are looking
// at, and the bands stop repainting mid-gesture. The terminal itself is never
// throttled: it is the thing the budget is being protected FOR.
//
// Hysteresis in both directions, because a UI that flickers between two modes
// is worse than either one.
const LoadGuard = {
    N: 48,
    ENTER_MS: 32,       // sustained median worse than ~30fps
    EXIT_MS: 20,        // ...and clearly better than 50fps before coming back
    _d: null, _i: 0, _last: 0, _n: 0, _bad: 0, _good: 0,
    high: false,

    start() {
        if (this._d) return;
        this._d = new Float32Array(this.N).fill(16);
        const frame = (t) => {
            if (this._last) {
                this._d[this._i++ % this.N] = t - this._last;
                if (++this._n >= this.N) { this._n = 0; this._evaluate(); }
            }
            this._last = t;
            requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        // The status bar may not exist yet when the first transition lands.
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => this._paint(), { once: true });
        }
        // A hidden page gets no frames by design; that is not load. Forget the
        // history so the first second back does not read as a stall.
        document.addEventListener('visibilitychange', () => {
            this._last = 0; this._n = 0; this._bad = 0; this._good = 0;
            if (document.hidden) this._set(false);
        });
    },

    _median() {
        const a = Array.from(this._d).sort((x, y) => x - y);
        return a[a.length >> 1];
    },

    /** The frame time we are actually getting, for anything that wants to say so. */
    frameMs() { return this._d ? this._median() : 16; },

    _evaluate() {
        const m = this._median();
        if (m > this.ENTER_MS) { this._bad++; this._good = 0; } else { this._good++; this._bad = 0; }
        if (!this.high && this._bad >= 2) this._set(true);
        else if (this.high && m < this.EXIT_MS && this._good >= 3) this._set(false);
    },

    _set(on) {
        if (this.high === on) return;
        this.high = on;
        window.__soaLoad = on ? 'high' : '';
        try { document.documentElement.dataset.load = on ? 'high' : ''; } catch (_) {}
        this._paint();
        try {
            window.dispatchEvent(new CustomEvent('soa:load', {
                detail: { high: on, frameMs: Math.round(this.frameMs()) },
            }));
        } catch (_) {}
    },

    // The readout belongs to the guard, not to the shell. The first version
    // wired it up during boot and it never appeared: on the machine this was
    // built for, the page was already behind before boot finished, so the one
    // transition had happened before anything was listening — and in sandbox
    // mode the shell that owned the listener never runs at all. The guard is
    // measuring from module load, so it is the only thing that can always say.
    _paint() {
        const el = document.getElementById('status-load');
        if (!el) return;
        el.hidden = !this.high;
        if (!this.high) return;
        el.textContent = `machine busy · ${Math.round(this.frameMs())}ms/frame · easing off`;
        el.title = 'This machine is not giving the page frames, so decoration and background '
            + 'scans are paused. The terminal itself is never throttled.';
    },
};
LoadGuard.start();
// Reachable for diagnosis. "The terminal feels laggy" is a claim; `__soaLoad`
// and LoadGuard.frameMs() are the measurement that settles it, from the console
// on whichever machine is actually slow.
window.__soaLoadGuard = LoadGuard;

// Is a keystroke or a click already queued behind us?
//
// Shedding work when the machine is busy (LoadGuard) is the coarse answer; this
// is the fine one. Chrome will say directly whether an input event is waiting,
// which lets a loop that is midway through twenty-two tabs stop and let the
// keypress through instead of finishing first. Everywhere else the interaction
// stamps are the next best thing.
const inputPending = () => {
    try {
        const sch = navigator.scheduling;
        if (sch && typeof sch.isInputPending === 'function') return sch.isInputPending();
    } catch (_) {}
    return performance.now() - (window.__soaLastInteract || 0) < 120;
};

// How long a visible dashboard can go untouched before it stops sizing the
// terminals for everyone else (see App._watchVisibility).
const VIEWER_IDLE_MS = 90 * 1000;

const docHidden = () => {
    try { return document.visibilityState === 'hidden'; } catch (_) { return false; }
};

const el = (tag, props = {}, children = []) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else if (v != null) n.setAttribute(k, v);
    }
    for (const c of [].concat(children)) if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return n;
};

const TRON_THEME = {
    foreground: '#aacfd1',
    background: '#05080d',
    cursor:     '#aacfd1',
    cursorAccent:'#aacfd1',
    selectionBackground: 'rgba(170,207,209,0.3)',
    black: '#000000', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c',
    blue: '#6272a4', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
    brightBlack: '#262828', brightRed: '#ff6e6e', brightGreen: '#69ff94',
    brightYellow: '#ffffa5', brightBlue: '#7b93bd', brightMagenta: '#ff92df',
    brightCyan: '#a4ffff', brightWhite: '#ffffff',
};

// ── Tab UI ────────────────────────────────────────────────────────────────
class TabRuntime {
    constructor(id, title) {
        this.id = id;
        this.title = title || tr('tab.default', { id });
        this.container = el('div', { class: 'term', 'data-tab': String(id) });
        // Transcript banding rides ON TOP of the grid, not behind it: the dark
        // theme paints an opaque background into the canvas, so anything under
        // it is invisible. A very low-alpha wash plus a saturated left rail
        // reads as a block without touching legibility of the glyphs beneath.
        this.bandsEl = el('div', { class: 'term-bands', 'aria-hidden': 'true' });
        this.container.appendChild(this.bandsEl);
        const s = getSettings();
        const fontSize = s.termFontSize;
        this.term = new Terminal({
            fontFamily: 'Fira Mono, ui-monospace, Menlo, Consolas, monospace',
            fontSize,
            // NOT transparent. A transparent background forces xterm to
            // composite every cell against whatever is behind it, which is a
            // documented and significant rendering cost — and the target here
            // is 60fps while scrolling, not a slightly purer band. The bands
            // go back on top and pay for it in a little contrast on your own
            // message, which is short, instead of in frame rate everywhere.
            theme: xtermTheme(resolveTheme(s.theme)),
            cursorBlink: s.cursorBlink,
            // Minimal per-tab browser memory: each xterm buffer is the dominant
            // client-side cost, and with ~20 tabs a 5000-line buffer per tab was
            // bloating the page until it crashed. 1000 lines keeps useful
            // scrollback while cutting per-tab memory ~5×. Tunable knob.
            scrollback: TabRuntime.SCROLLBACK,
            convertEol: false,
        });
        this.fit = new FitAddon.FitAddon();
        this.term.loadAddon(this.fit);
        try { this.term.loadAddon(new WebLinksAddon.WebLinksAddon()); } catch (_) {}
        // Don't open xterm yet — see _ensureOpen. Opening against a hidden /
        // zero-sized container makes xterm cache cellWidth=0, and every later
        // fit() then silently becomes a no-op, stranding the grid at 80×24.
        this._opened = false;
        this._onData = null;
        this._onResize = null;
        this._agent = null;
        // Scrollback handed to us in HELLO before this tab's container is
        // visible. Writing it into a hidden xterm means writing at the
        // default 80×24, so any absolute cursor positioning in the stream
        // lands at the wrong column and lines wrap wrong. We hold it here
        // and flush it on the first successful fit — see flushPendingReplay.
        this._replayChunks = [];
        this._replayLen = 0;
        this._replayTruncated = false;
        this._resetPending = false;
        this._wq = [];
        this._wRaf = null;
        this._wTimer = null;
        this._everFit = false;
        this._fontMetricsDirty = false;
        // Two different numbers that used to be one, which is why they could
        // silently disagree:
        //   _desired  what this window measured it has room for — reported UP
        //             to the daemon as this viewer's request.
        //   _authGrid what the daemon says the PTY actually is — the grid we
        //             must RENDER at, since the agent is drawing for it.
        // When one viewer is attached they are equal. When they are not, the
        // emulator follows _authGrid and the spare columns simply go unused;
        // drawing at _desired instead is what wrapped every line onto the left
        // of the one below it.
        this._desired = null;
        this._authGrid = null;
        this._suppressReport = false;
        this._renderer = null;
        // absolute buffer line -> 'user' | 'tool' | '' (classified once; a line
        // that has scrolled into history can never change again)
        this._bandCache = new Map();
        // Follow the tail unless you have deliberately scrolled away from it.
        // See _followTail for why a terminal cannot be left to xterm on this.
        this._follow = true;
        this._carried = 0;
    }

    _ensureOpen() {
        if (this._opened) return true;
        const rect = this.container.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return false;
        this.term.open(this.container);
        if (IOS) {
            const textarea = this.term.element.querySelector('.xterm-helper-textarea');
            if (textarea) bindIOSInput(textarea, text => {
                if (!this.term.options.disableStdin) this._onData?.(text);
            });
        }
        this._opened = true;
        this._bandsOn = true;
        // Repaint the transcript bands whenever the grid or the viewport moves.
        // onRender covers new output; the viewport's own scroll event covers a
        // native scroll, which since the viewport got its overflow back is how
        // most scrolling now happens. Coalesced to one repaint per frame.
        const repaint = () => {
            this._pdfAction?.refresh();
            if (this._bandRaf) return;
            this._bandRaf = requestAnimationFrame(() => { this._bandRaf = null; this.paintBands(); });
        };
        // Count every real emulator redraw, so the PERF widget can tell a page
        // that is not getting frames apart from a terminal that is not drawing.
        try { this.term.onRender(() => { prender(); this._followTail(); repaint(); }); } catch (_) {}
        try { this.term.onScroll(repaint); } catch (_) {}
        const vp = this.term.element && this.term.element.querySelector('.xterm-viewport');
        this._vp = vp || null;
        this._screenEl = this.term.element && this.term.element.querySelector('.xterm-screen');
        if (vp) vp.addEventListener('scroll', () => {
            this._noteFollow();
            this._syncSubRow();
            // The sub-row transform above is a composited property and costs
            // nothing; the bands are DOM work. When the page is not getting
            // frames, that work is exactly what should not happen mid-flick —
            // so hold it and paint once, after the gesture settles.
            if (LoadGuard.high) {
                if (this._bandIdle) clearTimeout(this._bandIdle);
                this._bandIdle = setTimeout(() => { this._bandIdle = null; this.paintBands(); }, 120);
                return;
            }
            repaint();
        }, { passive: true });
        // The way back. A terminal that has stopped following its own output
        // needs to say so and needs one click to undo it — scrolling 40,000
        // lines by hand to reach the live screen is not a way back.
        this._liveBtn = el('button', {
            class: 'term-live',
            type: 'button',
            hidden: 'hidden',
            title: tr('term.live.hint'),
            onclick: () => { this.scrollToBottom(); maybeFocus(this); },
        }, tr('term.live'));
        this._liveBtn.hidden = true;
        this._historyBtn = el('button', {
            type: 'button', class: 'term-history', text: 'History',
            title: 'Read the saved Codex conversation', 'aria-haspopup': 'dialog',
            onclick: () => this.onHistory?.(),
        });
        this._historyBtn.hidden = true;
        this.container.appendChild(el('div', { class: 'term-reading' }, [this._historyBtn, this._liveBtn]));
        // Capture intent before xterm handles it. Its render can precede the
        // DOM scroll event, especially for Shift+PageUp and trackpad flicks.
        this.container.addEventListener('wheel', (e) => {
            if (!e.deltaY || e.ctrlKey || e.metaKey || e.__soaSynthetic) return;
            const unit = e.deltaMode === 1 ? (this._cellHeight() || 18) : e.deltaMode === 2 ? vp?.clientHeight || 1 : 1;
            if (this._scrollHistory(e.deltaY * unit)) {
                if (e.cancelable) e.preventDefault();
                e.stopPropagation();
                return;
            }
            this._readIntent(e.deltaY);
            // With live mouse tracking xterm sends SGR wheel reports to the
            // prompt. Keep normal-buffer Codex scrolling local, while leaving
            // full-screen programs, clicks and other CLIs in control.
            if (this._agent !== 'codex' || !vp || this.term.buffer.active.type === 'alternate'
                || !this._mouseOn()) return;
            if (e.cancelable) e.preventDefault();
            e.stopPropagation();
            this._scrollPixels(e.deltaY * unit);
        }, { passive: false, capture: true });
        this.container.addEventListener('keydown', e => {
            if (this._reader) return;
            if (e.shiftKey && e.key === 'PageUp' && !e.ctrlKey && !e.altKey && !e.metaKey) {
                if (this._scrollHistory(-this.container.clientHeight)) {
                    e.preventDefault();
                    e.stopPropagation();
                } else this._readIntent(-1);
            } else if (this._follow) this._historyBtn.hidden = true;
        }, true);
        this._attachTouchScroll();
        this._attachTouchFocusGuard();
        if (this._onData) this.term.onData(d => this._onData && this._onData(d));
        if (this._onResize) this.term.onResize(({ cols, rows }) => this._onResize && this._onResize(cols, rows));
        if (this._onTitle) this.term.onTitleChange(t => this._onTitle && this._onTitle(t));
        return true;
    }

    _mouseOn() {
        const mode = this.term.modes?.mouseTrackingMode;
        return !!mode && mode !== 'none';
    }

    // A Codex redraw can fill a screen with cursor moves and never push a
    // single line into xterm history. At the top, continue directly into
    // the saved conversation. Never replay transcript text into the PTY.
    _scrollHistory(dy) {
        if (this._reader) {
            this._reader.scroll(dy);
            return true;
        }
        if (this._agent !== 'codex' || !this.onReadback) return false;
        const buf = this.term.buffer.active;
        // Codex also runs in the alternate buffer. Without a mouse request
        // xterm converts wheel motion there into repeated prompt arrow keys.
        // Consume downward momentum even after the reader has just closed.
        if (buf.type === 'alternate') {
            if (this._mouseOn()) return false;
            if (dy > 0) return true;
        }
        if (dy >= 0 || buf.viewportY > 0) return false;
        this._reader = this.onReadback(dy);
        return !!this._reader;
    }

    _closeReadback() {
        this._reader?.dispose();
        this._reader = null;
    }

    _readIntent(dy) {
        const buf = this.term.buffer.active;
        if (buf.type === 'alternate') return;
        // A short or reconnected Codex screen can have no rows above it.
        // Still offer the conversation without pretending we left the tail.
        if (this._agent === 'codex' && !buf.baseY) {
            this._historyBtn.hidden = dy >= 0;
        } else if (dy < 0) this.setFollow(false);
    }

    // For gestures we handle ourselves, commit the row synchronously. A
    // pending xterm redraw can otherwise restore the old scrollTop before
    // the browser dispatches 'scroll'. The DOM keeps the sub-row remainder.
    _scrollPixels(dy) {
        const vp = this._vp;
        if (!vp) return;
        vp.scrollTop += dy;
        const h = this._cellHeight();
        if (!h) return;
        const buf = this.term.buffer.active;
        const row = Math.max(0, Math.min(buf.baseY, Math.round(vp.scrollTop / h)));
        if (row !== buf.viewportY) this.term.scrollLines(row - buf.viewportY);
    }

    // ── Touch scrolling while the program owns the mouse ────────────────
    //
    // xterm 5.3 scrolls on touch only while mouse tracking is OFF: its
    // touchstart/touchmove handlers return early the moment the program asks
    // for mouse reports. Claude Code asks (?1003h ?1006h) and re-asks on every
    // redraw — and opening a side panel resizes the grid, which is a redraw.
    // The screen is not inside the scrolling viewport, so nothing native picks
    // the gesture up either: on a phone or iPad a finger drag simply did
    // nothing. Wheel still worked on desktop, so it only ever looked broken
    // on touch, and only on Claude tabs.
    //
    // So take the gesture ourselves, and only in that state. In the normal
    // buffer it scrolls the scrollback exactly as xterm would have; in the
    // alternate screen (vim, less, a full-screen TUI) there is no scrollback,
    // so the drag becomes wheel steps the program can act on. Capture phase on
    // the container runs before xterm's own listeners; with tracking off we
    // never touch the event, and a short drag stays a tap.
    _attachTouchScroll() {
        const c = this.container;
        let lastY = null, startY = 0, startX = 0, moved = false, wheelAcc = 0;
        c.addEventListener('touchstart', (e) => {
            if (this._reader || e.touches.length !== 1) { lastY = null; return; }
            lastY = startY = e.touches[0].clientY;
            startX = e.touches[0].clientX;
            moved = false; wheelAcc = 0;
        }, { passive: true, capture: true });
        c.addEventListener('touchmove', (e) => {
            if (lastY == null || e.touches.length !== 1) return;
            const captured = this._mouseOn();
            // Cancel EVERY move, slop included: iOS hands the gesture to its own
            // pan on the first uncancelled touchmove and ignores preventDefault
            // after that, so the page would drift under the terminal. The slop
            // only decides when the scroll starts, so a tap is still a tap.
            if (captured && e.cancelable) e.preventDefault();
            const y = e.touches[0].clientY;
            if (!moved && Math.abs(y - startY) < 8) return;
            moved = true;
            const dy = lastY - y;
            lastY = y;
            if (!dy) return;
            // iOS can reach the start of a fixed Codex screen with no
            // scrollback at all. Continue the drag into the wheel reader.
            if (IOS && (this._reader || (y - startY >= 32 &&
                y - startY > Math.abs(e.touches[0].clientX - startX))) &&
                this._scrollHistory(this._reader ? dy : startY - y)) {
                if (e.cancelable) e.preventDefault();
                e.stopPropagation();
                return;
            }
            this._readIntent(dy);
            if (!captured) return;
            let buf = 'normal';
            try { buf = this.term.buffer.active.type; } catch (_) {}
            if (buf === 'normal') {
                this._scrollPixels(dy);
                return;
            }
            const cellH = this._cellHeight() || 18;
            wheelAcc += dy;
            const screen = this._screenEl || (this.term.element && this.term.element.querySelector('.xterm-screen'));
            if (!screen) return;
            const x = e.touches[0].clientX;
            while (Math.abs(wheelAcc) >= cellH) {
                const step = wheelAcc > 0 ? cellH : -cellH;
                wheelAcc -= step;
                const wheel = new WheelEvent('wheel', {
                    deltaY: step, deltaMode: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
                });
                wheel.__soaSynthetic = true;
                screen.dispatchEvent(wheel);
            }
        }, { passive: false, capture: true });
        const end = () => { lastY = null; };
        c.addEventListener('touchend', end, { passive: true, capture: true });
        c.addEventListener('touchcancel', end, { passive: true, capture: true });
    }

    // ── A drag is not a tap ─────────────────────────────────────────────
    //
    // xterm focuses its hidden textarea on mousedown, and a touch screen sends
    // one after a tap. That is how tapping the terminal opens the keyboard, and
    // it should. A scroll, a pinch or a long press is reading, not typing, so a
    // mousedown or focus that lands within a moment of one is dropped before
    // xterm sees it. Touch events only; a mouse never trips this.
    _attachTouchFocusGuard() {
        const c = this.container;
        let sx = 0, sy = 0, t0 = 0, drag = false, until = 0;
        c.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) { drag = true; return; }
            sx = e.touches[0].clientX; sy = e.touches[0].clientY;
            t0 = performance.now(); drag = false;
        }, { passive: true, capture: true });
        c.addEventListener('touchmove', (e) => {
            const p = e.touches[0];
            if (e.touches.length !== 1 || (p && Math.hypot(p.clientX - sx, p.clientY - sy) > 10)) drag = true;
        }, { passive: true, capture: true });
        const end = () => {
            if (drag || performance.now() - t0 > 500) until = performance.now() + 600;
        };
        c.addEventListener('touchend', end, { passive: true, capture: true });
        c.addEventListener('touchcancel', () => { until = performance.now() + 600; }, { passive: true, capture: true });
        c.addEventListener('mousedown', (e) => {
            if (performance.now() < until) { e.preventDefault(); e.stopPropagation(); }
        }, true);
        c.addEventListener('focusin', (e) => {
            if (performance.now() < until && isTextField(e.target)) e.target.blur();
        }, true);
    }

    // ── Following the tail ──────────────────────────────────────────────
    //
    // "Scrolled to the bottom" is not a thing xterm can be trusted to keep for
    // you here. It follows new output only while its own `isUserScrolling` flag
    // is clear, and that flag is set by ANY scroll that resolves to a row other
    // than the newest — including the ones this file performs itself, since the
    // viewport scrolls natively now and _snapToRow writes scrollTop directly. A
    // single snap that lands one row short therefore latches "the user is
    // reading history" and the terminal never follows its own output again.
    //
    // The agents make the two halves of that failure look completely different.
    // Claude Code repaints its whole screen in place, so a stranded viewport
    // still shows live text and nobody notices. Codex prints its transcript
    // into the scrollback and keeps only its composer pinned to the last rows,
    // so a stranded viewport shows a frozen screen while the session runs on
    // underneath it — which is what "codex does not snap to the bottom" is.
    //
    // So own the decision. We follow unless YOU scrolled away, we notice the
    // moment you come back, and every repaint re-asserts it.
    setFollow(on) {
        on = !!on;
        if (this._follow === on) return;
        this._follow = on;
        if (this._liveBtn) this._liveBtn.hidden = on;
        if (this._historyBtn) this._historyBtn.hidden = on || this._agent !== 'codex';
        if (on) this._followTail(true);
    }

    // Anything within three quarters of a row of the end counts as the end.
    // The sub-row transform, fractional cell heights and device-pixel rounding
    // all mean a viewport at rest is routinely a fraction of a pixel short of
    // its own scrollHeight, and an exact comparison reads that as "scrolled up".
    _noteFollow() {
        const vp = this._vp;
        if (!vp || !vp.clientHeight) return;
        const cellH = this._cellHeight() || 18;
        const gap = vp.scrollHeight - vp.scrollTop - vp.clientHeight;
        // Once a gesture has begun, let small trackpad deltas accumulate.
        this.setFollow(gap <= (this._follow ? cellH * 0.75 : 1));
    }

    _followTail(force) {
        if (!this._opened || (!this._follow && !force)) return;
        try {
            const buf = this.term.buffer.active;
            if (buf.viewportY !== buf.baseY) this.term.scrollToBottom();
        } catch (_) {}
    }

    attach(onData, onResize, onTitle) {
        this._onData = onData;
        this._onTitle = onTitle || null;
        // Debounce + dedupe the resize send. xterm's onResize already fires
        // only on real cols/rows changes, but during a window drag we may
        // churn through several intermediate sizes in a single frame. Each
        // pty.resize() on the server causes SIGWINCH and repaints any
        // currently-drawing full-screen UI (claude, vim, less, top) at the
        // new width — output already queued at the OLD width then renders
        // at the NEW cols, leaving the lines shifted. Coalesce to one
        // TERM_RESIZE per ~60ms so only the settled size reaches the PTY.
        let pending = null;
        let lastSent = null;
        this._onResize = (cols, rows) => {
            // A grid we adopted from the daemon is an answer, not a request.
            // Echoing it back would ratchet: the reported size would become the
            // minimum, which would become the next reported size.
            if (this._suppressReport) return;
            if (pending) clearTimeout(pending);
            pending = null;
            // A drag can return A → B → A before the debounce fires. Cancel B
            // even if A was already sent, or the PTY ends up at B while xterm
            // stays at A and subsequent stable fits never correct it.
            if (lastSent && lastSent.cols === cols && lastSent.rows === rows) return;
            pending = setTimeout(() => {
                lastSent = { cols, rows };
                pending = null;
                onResize(cols, rows);
            }, 60);
        };
        if (this._opened) {
            this.term.onData(d => this._onData && this._onData(d));
            this.term.onResize(({ cols, rows }) => this._onResize && this._onResize(cols, rows));
            if (this._onTitle) this.term.onTitleChange(t => this._onTitle && this._onTitle(t));
        }
    }

    // ONE xterm write per frame, not one per WebSocket chunk.
    //
    // A Claude TUI repaints its whole screen many times a second and every
    // repaint arrives as its own message, so this was invoking the ANSI parser
    // and scheduling a render dozens of times between two frames anyone could
    // actually see — which is why the PERF widget named `xterm write` as the
    // thing holding the main thread. Joining the chunks costs at most one frame
    // of latency, imperceptible for echo, and collapses all of it into a single
    // parse and a single render.
    //
    // While you are scrolling it batches harder still. The gesture has to hold
    // frame rate; output that lands mid-flick can wait 50ms and nobody notices.
    static WRITE_BUSY_MS = 50;

    write(data) {
        if (!data) return;
        // A visible tab can still be waiting for its first valid measurement.
        // Keep replay and live bytes in order until there is a real grid.
        if (!this._everFit || this._resetPending || this._replayChunks.length) {
            this.queueReplay(data);
            this.flushPendingReplay();
            return;
        }
        this._wq.push(data);
        const t = performance.now();
        const scrolling = t - (window.__soaLastScroll || 0) < 250;
        // ECHO GOES NOW. Everything else in this file is a good reason to wait a
        // frame; the character you just typed is not. Waiting for rAF is only
        // ~16ms when the page is idle, but rAF is exactly what a long task
        // delays — a widget re-render, a tile sweep, a status poll — so the
        // keystroke you are watching for inherits the worst frame on the page
        // instead of the average one. When a key went down in the last 300ms we
        // parse the chunk synchronously and let xterm schedule its own paint.
        //
        // The rate limit is what keeps this from undoing the batching it sits
        // in front of: a burst of output arriving while you type still collapses
        // into one write per ~8ms, which is under a frame either way.
        if (!scrolling && t - (window.__soaLastKey || 0) < 300 && t - (this._lastSync || 0) > 8) {
            this._lastSync = t;
            this._flushWrites(true);
            return;
        }
        if (this._wRaf || this._wTimer) return;
        // SCROLLING defers a write; typing must not. The two used to share one
        // interaction stamp, so every keystroke armed the 50ms path and echo
        // came back a beat late — the batching meant to protect a gesture was
        // taxing the thing you notice most.
        if (scrolling) this._wTimer = setTimeout(() => this._flushWrites(), TabRuntime.WRITE_BUSY_MS);
        // Always arm a timer alongside the frame callback. requestAnimationFrame
        // does not fire in a hidden or fully occluded window, and without this a
        // background dashboard queues output indefinitely and dumps it in one
        // burst when you come back — which looks exactly like the lag it was
        // supposed to remove.
        else {
            this._wRaf = requestAnimationFrame(() => this._flushWrites());
            this._wTimer = setTimeout(() => this._flushWrites(), 100);
        }
    }

    // A repaint is atomic to the agent and should be atomic to the emulator.
    //
    // Both TUIs bracket one screen update: Claude Code hides the cursor for the
    // duration (CSI ?25l … ?25h) and codex asks for a synchronized update
    // (CSI ?2026h … ?2026l). A PTY read does not respect those brackets, so a
    // flush can hand xterm the first half of a repaint — which renders, on
    // screen, as a frame with half the old text and half the new. Measured on
    // this install it is 2% of the active tab's messages and 6% of codex's;
    // small, and exactly the "tearing / stale frames" that is complained about.
    //
    // So cut at the last COMPLETE bracket and carry the remainder into the next
    // flush. The carry is bounded hard in both directions — never more than one
    // deferral in a row, never more than a frame of delay, never more than
    // CARRY_MAX bytes — because the one thing worse than a torn frame is output
    // that does not arrive. Echo never takes this path at all.
    static CARRY_MAX = 1 << 15;     // 32 KB
    static CARRY_MS = 24;           // ...and at most one frame of patience

    /** Index just past the last complete screen update, or -1 if it ends clean. */
    _frameCut(s) {
        const open = Math.max(s.lastIndexOf('\x1b[?25l'), s.lastIndexOf('\x1b[?2026h'));
        if (open < 0) return -1;                       // no bracket at all
        const hide = s.lastIndexOf('\x1b[?25h');
        const sync = s.lastIndexOf('\x1b[?2026l');
        const close = Math.max(hide, sync);
        if (close > open) return -1;                   // ends on a complete frame
        if (close < 0) return -1;                      // nothing complete to keep
        return close === sync ? close + 8 : close + 6;
    }

    _flushWrites(force) {
        if (this._wRaf) { cancelAnimationFrame(this._wRaf); this._wRaf = null; }
        if (this._wTimer) { clearTimeout(this._wTimer); this._wTimer = null; }
        if (!this._wq.length) return;
        let s = this._wq.length === 1 ? this._wq[0] : this._wq.join('');
        this._wq.length = 0;
        if (!force && !this._carried && s.length <= TabRuntime.CARRY_MAX) {
            const cut = this._frameCut(s);
            if (cut > 0) {
                this._wq.push(s.slice(cut));
                s = s.slice(0, cut);
                this._carried = 1;
                // Next frame, unconditionally. The timer is only the backstop
                // for a window that is not being given frames at all — without
                // it, a carried remainder in a hidden or occluded tab would sit
                // there until the page came back.
                this._wRaf = requestAnimationFrame(() => this._flushWrites(true));
                this._wTimer = setTimeout(() => this._flushWrites(true), TabRuntime.CARRY_MS);
            }
        } else {
            this._carried = 0;
        }
        this.term.write(s);
    }

    // Queue replay bytes for later. If the container is already visible
    // and sized, we can flush immediately; otherwise the caller will call
    // flushPendingReplay() once the tab becomes active.
    // Hidden tabs buffer their live output here instead of parsing it, so this
    // runs for every chunk of every background agent — twenty-odd of them on a
    // busy fleet. It used to concatenate into one string and, once past the
    // cap, rebuild a 128 KB string on EVERY subsequent chunk: megabytes of
    // copying and garbage per second, on the same thread that has to scroll.
    // Keep the chunks in an array and drop whole ones off the front instead;
    // nothing retained is ever copied, and the join happens once, on switch.
    static REPLAY_CAP = 1 << 19;   // Drain into the emulator at this size; never discard accepted bytes.

    queueReplay(data) {
        if (!data) return;
        this._replayChunks.push(data);
        this._replayLen += data.length;
        if (this._replayLen >= TabRuntime.REPLAY_CAP) this.flushPendingReplay();
        // xterm can parse without a renderer. Hidden tabs still need to consume
        // cursor motion in order, or a few busy Codex turns erase their history.
        if (!this._replayTimer && (this._authGrid || this._everFit)) {
            this._replayTimer = setTimeout(() => {
                this._replayTimer = null;
                this.flushPendingReplay();
            }, 200);
        }
    }

    // A saved screen can retain the previous CLI's all-motion mouse mode.
    // Codex then receives pointer reports as prompt text ("<35;9;13M").
    // Clear only mouse modes when we identify Codex or restore its snapshot;
    // keep the screen, paste mode and keyboard state, and let a subsequent
    // LIVE application request enable mouse controls again.
    static MOUSE_RESET = '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l';

    setAgent(agent) {
        const next = agent === 'codex' || agent === 'claude' ? agent : null;
        if (next === this._agent) return;
        this._closeReadback();
        this._agent = next;
        if (this._historyBtn) this._historyBtn.hidden = this._follow || next !== 'codex';
        if (next === 'codex') this.write(TabRuntime.MOUSE_RESET);
    }

    resetReplay(data = '') {
        this._closeReadback();
        if (this._replayTimer) clearTimeout(this._replayTimer);
        this._replayTimer = null;
        if (this._wRaf) cancelAnimationFrame(this._wRaf);
        if (this._wTimer) clearTimeout(this._wTimer);
        this._wRaf = this._wTimer = null;
        this._wq = [];
        this._replayChunks = [];
        this._replayLen = 0;
        this._replayTruncated = false;
        this._resetPending = true;
        this._bandCache.clear();
        this.queueReplay(data && this._agent === 'codex' ? data + TabRuntime.MOUSE_RESET : data);
    }

    flushPendingReplay() {
        this._flushWrites();   // keep ordering: anything already queued goes first
        if (!this._replayChunks.length && !this._resetPending) return false;
        // Only flush once xterm has actually been fit against a real-sized
        // container — otherwise absolute-column escapes in the scrollback
        // land at the wrong column.
        if (!this._everFit && !this._authGrid) {
            const rect = this.container.getBoundingClientRect();
            if (rect.width < 2 || rect.height < 2) return false;
            this.fitNow();
            if (!this._everFit) return false;
        }
        let data = this._replayChunks.join('');
        this._replayChunks = [];
        this._replayLen = 0;
        // Chunk eviction is independent of the retained length; remember it
        // explicitly so a partial command isn't mistaken for ordinary text.
        if (this._replayTruncated) {
            // Resume at a control boundary, never in the middle of a UTF-16
            // character or an ANSI command. Cancel any parser state belonging
            // to the discarded prefix before feeding the retained stream.
            const boundary = data.search(/[\x1b\n]/);
            data = boundary < 0 ? '' : data.slice(boundary + (data[boundary] === '\n' ? 1 : 0));
            data = '\x18\x1b[0m' + data;
            this._replayTruncated = false;
        }
        // Queue RIS with the snapshot, rather than calling reset() while xterm
        // still has asynchronous writes pending from the previous connection.
        if (this._resetPending) { data = '\x18\x1bc' + data; this._resetPending = false; }
        this.term.write(data, () => this._followTail());
        return true;
    }

    // ── Sub-row scrolling ───────────────────────────────────────────────
    //
    // xterm scrolls in whole ROWS. The viewport element scrolls natively (which
    // is what buys the trackpad momentum), but the grid underneath is redrawn
    // only at `Math.round(scrollTop / cellHeight)` — so a gesture that moves the
    // scroll position smoothly moves the TEXT in ~18px jumps, each landing up to
    // half a row away from where your fingers are. That mismatch is the whole of
    // what reads as "steppy", and during a fast flick the row the renderer is
    // still catching up to is the stale frame you see.
    //
    // The fix is not to fight the quantisation but to pay back the remainder:
    // translate the painted screen by the sub-row offset the emulator threw
    // away. It is one composited transform — no reflow, no repaint, no extra
    // render — so the glyphs now track the gesture pixel for pixel while xterm
    // goes on drawing whole rows at its own pace.
    //
    // The bands ride the same transform, or they would drift off the text they
    // are marking by up to half a row.
    _cellHeight() {
        try {
            const dims = this.term._core && this.term._core._renderService
                && this.term._core._renderService.dimensions;
            const h = dims && dims.css && dims.css.cell && dims.css.cell.height;
            if (h > 1) return h;
            const scr = this._screenEl;
            const r = scr && scr.getBoundingClientRect().height;
            return r && this.term.rows ? r / this.term.rows : 0;
        } catch (_) { return 0; }
    }

    _setSubRow(px) {
        const t = px ? `translate3d(0, ${px.toFixed(2)}px, 0)` : '';
        if (this._screenEl && this._screenEl.style.transform !== t) this._screenEl.style.transform = t;
        if (this.bandsEl && this.bandsEl.style.transform !== t) this.bandsEl.style.transform = t;
    }

    _syncSubRow() {
        const vp = this._vp;
        if (!vp) return;
        const cellH = this._cellHeight();
        if (!(cellH > 1)) return;
        let off;
        try { off = vp.scrollTop - this.term.buffer.active.viewportY * cellH; } catch (_) { return; }
        // A remainder bigger than a row means the emulator has not caught up
        // yet (a write moved the buffer under us). Don't drag the screen across
        // the viewport chasing it; let the next render settle it.
        if (!(Math.abs(off) <= cellH)) { this._setSubRow(0); return; }
        this._setSubRow(Math.abs(off) < 0.5 ? 0 : -off);
        // At REST the remainder must go away, or the grid sits permanently up to
        // half a row out of its own frame and the bottom edge shows a sliver of
        // background. Snapping the scroll position to the row it is already
        // rendering is a 1-9px correction nobody can see mid-gesture, and it
        // lands the terminal exactly on its grid once the flick stops.
        if (this._snapTimer) clearTimeout(this._snapTimer);
        this._snapTimer = setTimeout(() => { this._snapTimer = null; this._snapToRow(); }, 140);
    }

    _snapToRow() {
        const vp = this._vp;
        if (!vp) return;
        const cellH = this._cellHeight();
        if (!(cellH > 1)) { this._setSubRow(0); return; }
        try {
            const buf = this.term.buffer.active;
            // At the tail, snap to the viewport's OWN bottom rather than to
            // row * cellH. The two differ by the rounding in cellH, and landing
            // a pixel short of the end is how xterm decides you are reading
            // history — after which it stops following the output entirely.
            const want = (this._follow && buf.viewportY >= buf.baseY)
                ? Math.max(0, vp.scrollHeight - vp.clientHeight)
                : buf.viewportY * cellH;
            // Setting scrollTop re-enters this scroll handler; it computes a
            // remainder of zero and stops there, so there is no loop.
            if (Math.abs(vp.scrollTop - want) > 0.5) vp.scrollTop = want;
        } catch (_) {}
        this._setSubRow(0);
    }

    // ── Transcript banding ──────────────────────────────────────────────
    // A terminal is one undifferentiated wall of text, and a Claude transcript
    // is the worst case: a 60-minute run is thousands of lines in which your
    // own question, the reply, and every tool call look identical. The desktop
    // app solves this with blocks; this is the same idea drawn over a grid.
    //
    // Classification reads the FIRST FEW COLUMNS only. That matters: this runs
    // on every scroll frame, and translating whole rows to strings 46 at a time
    // is precisely the cost that made scrolling drag in the first place. Eight
    // columns is enough to see a prompt marker or a tool bullet, and every line
    // below baseY is immutable once it scrolls into history, so it is
    // classified once and cached forever.
    static BAND_COLS = 8;
    // Must match the Terminal's `scrollback` option: it is also the point at
    // which absolute line indices stop being stable — see _bandFor.
    // 3000 since 2026-09-29: the server now replays RENDERED history (what had
    // scrolled off, not repaint churn), so the browser buffer is what decides
    // how far back a reload can scroll. ~12 bytes/cell → ~6 MB per tab at 160
    // cols; the active tab is the one that matters, background tabs buffer bytes.
    static SCROLLBACK = 3000;

    _bandFor(buf, abs) {
        const hit = this._bandCache.get(abs);
        if (hit !== undefined) return hit;
        let kind = '';
        const line = buf.getLine(abs);
        if (line) {
            // Column matters. A turn you SENT has its caret in column 0; the
            // carets Claude Code draws inside its own boxes — the queued-message
            // list it shows while working, the composer — are indented into
            // those boxes, and it already gives them a grey block of their own.
            // Banding them again was redundant on top of redundant. Allow one
            // leading space and no more.
            const head = line.translateToString(true, 0, TabRuntime.BAND_COLS);
            const c = head.charAt(0) === ' ' ? head.charAt(1) : head.charAt(0);
            // Claude Code marks your turn with a prompt caret and its own work
            // with a bullet; the box-drawing continuations belong to whatever
            // opened them, which the run-grouping below handles.
            // Only the conversation is banded. Tool calls, shell output and
            // diffs are the machinery around it, and marking those too turned
            // the transcript into stripes — the noise the banding was meant to
            // cut through. A marker line ends the block before it, so a bullet
            // still matters here: it is what CLOSES your turn.
            if (c === '>' || c === '\u276f' || c === '\u203a') kind = 'user';
            else if (c === '\u25cf' || c === '\u23fa' || c === '\u2022') kind = 'end';
            // A wrapped row is the same logical line continuing, which is the
            // only thing that should extend a message's band. Everything else
            // after your turn — task output, status lines, the spinner — is the
            // agent's work, and running the band down over it marked most of
            // the screen instead of marking your message.
            else if (line.isWrapped) kind = 'wrap';
        }
        // Only history is safe to remember; the live screen is still being
        // repainted underneath us — AND only while the scrollback ring is still
        // filling. Once it is full every new line evicts the oldest and shifts
        // every index down by one, so absolute index N stops naming a fixed
        // line: the cache would keep answering with some earlier line's
        // classification and the bands would sit on the wrong text, for the
        // rest of the session. A long-running tab is exactly where that lands,
        // which is why banding looked right at first and drifted later.
        if (abs < buf.baseY && buf.baseY < TabRuntime.SCROLLBACK) this._bandCache.set(abs, kind);
        else if (buf.baseY >= TabRuntime.SCROLLBACK && this._bandCache.size) this._bandCache.clear();
        return kind;
    }

    // Walk the rows on screen, group each marker with the lines that follow it
    // until the next marker, and lay one absolutely-positioned band over each
    // run. Cheap enough to run per render and per scroll.
    paintBands() {
        const _t0 = PERF.on ? performance.now() : 0;
        const host = this.bandsEl;
        if (!host || !this._opened) { if (PERF.on) ptime('bands', _t0); return; }
        if (!this._bandsOn) { if (host.childElementCount) host.replaceChildren(); return; }
        let buf, cellH, rows;
        try {
            buf = this.term.buffer.active;
            rows = this.term.rows;
            const dims = this.term._core && this.term._core._renderService
                && this.term._core._renderService.dimensions;
            cellH = dims && dims.css && dims.css.cell && dims.css.cell.height;
            if (!(cellH > 1)) {
                const scr = this.term.element && this.term.element.querySelector('.xterm-screen');
                const h = scr && scr.getBoundingClientRect().height;
                cellH = h && rows ? h / rows : 0;
            }
        } catch (_) { return; }
        if (!(cellH > 1)) return;

        const top = buf.viewportY;
        const runs = [];
        let cur = null;
        for (let i = 0; i < rows; i++) {
            const kind = this._bandFor(buf, top + i);
            if (kind === 'wrap') {
                if (cur) cur.to = i;   // the message keeps going onto this row
            } else if (kind === 'user') {
                if (cur) runs.push(cur);
                cur = { kind, from: i, to: i };
            } else if (cur) {
                runs.push(cur);        // anything else ends the message
                cur = null;
            }
        }
        if (cur) runs.push(cur);
        // Never band the composer. It opens with the same caret as a submitted
        // turn, so nothing in the first eight columns tells them apart — but a
        // turn you have SENT is always closed by a bullet, and the line you are
        // still typing is not: it runs to the bottom of the live screen, taking
        // the footer hints with it. Drop that block, and only while the
        // viewport is actually at the bottom; scrolled back, a real turn is
        // free to continue past the last visible row.
        const atBottom = buf.viewportY >= buf.baseY;
        if (atBottom && runs.length && runs[runs.length - 1].to === rows - 1) runs.pop();

        // Reuse the divs: a scroll re-lays the same handful of bands, and
        // rebuilding the subtree every frame would undo the point of this.
        const need = runs.length;
        while (host.childElementCount > need) host.lastElementChild.remove();
        while (host.childElementCount < need) host.appendChild(el('div', { class: 'term-band' }));
        for (let i = 0; i < need; i++) {
            const r = runs[i];
            const node = host.children[i];
            const y = Math.round(r.from * cellH);
            const h = Math.round((r.to - r.from + 1) * cellH);
            if (node.dataset.kind !== r.kind) node.dataset.kind = r.kind;
            const t = `translateY(${y}px)`;
            if (node.style.transform !== t) node.style.transform = t;
            const hp = `${h}px`;
            if (node.style.height !== hp) node.style.height = hp;
        }
        if (PERF.on) ptime('bands', _t0);
    }

    // Is the painted grid leaving more than a cell of dead space in its own
    // container? The fit runs on events — activate, window resize, a
    // ResizeObserver on .terms, fonts.ready — and if the container grows in a
    // way none of those catch (a panel closing that does not change .terms, a
    // fit that ran while the shell was still hidden), the grid simply stays
    // narrow forever. Measured on a live dashboard: a 1220px container holding
    // a 734px grid, the terminal wrapping at 102 columns with room for 168.
    // Cheap enough to ask every couple of seconds; two rects and a divide.
    gridDivergesFromContainer() {
        try {
            const el = this.container;
            if (!el || !this.term.element) return false;
            const cs = getComputedStyle(el);
            const availW = el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
            if (!(availW > 40)) return false;
            let painted = 0;
            for (const c of this.term.element.querySelectorAll('.xterm-screen canvas')) {
                painted = Math.max(painted, c.getBoundingClientRect().width);
            }
            if (!painted) {
                const rowsEl = this.term.element.querySelector('.xterm-rows');
                painted = rowsEl ? rowsEl.getBoundingClientRect().width : 0;
            }
            if (!(painted > 0)) return false;
            const cell = painted / Math.max(1, this.term.cols);
            return cell > 0.5 && (availW - painted) >= cell * 1.5;
        } catch (_) { return false; }
    }

    // Jump the viewport to the previous / next thing YOU said.
    //
    // The classifier that draws the conversation bands already knows where every
    // turn starts, so navigating between them costs a scan of the first eight
    // columns of the buffer and nothing else. This is the part of "page through
    // the conversation" that is worth having: the terminal stays a live
    // terminal, and you still get to step through the thread.
    jumpToTurn(dir) {
        if (!this._opened) return false;
        try {
            const buf = this.term.buffer.active;
            const from = buf.viewportY;
            if (dir < 0) {
                for (let i = from - 1; i >= 0; i--) {
                    if (this._bandFor(buf, i) === 'user') { this.setFollow(i >= buf.baseY); this.term.scrollToLine(i); return true; }
                }
                // Nothing above: stay where you are. Snapping to the top of the
                // buffer because a scan came up empty is a worse answer than
                // not moving.
            } else {
                const last = buf.length - 1;
                for (let i = from + 1; i <= last; i++) {
                    if (this._bandFor(buf, i) === 'user') { this.setFollow(i >= buf.baseY); this.term.scrollToLine(i); return true; }
                }
                this.scrollToBottom();          // past the last turn: back to live output
            }
        } catch (_) {}
        return false;
    }

    setBands(on) {
        this._bandsOn = !!on;
        this.paintBands();
    }

    // ── GPU renderer ────────────────────────────────────────────────────
    // xterm ships three renderers. With no addon loaded it uses the DOM one,
    // which rebuilds a <span> per style run per row every time the viewport
    // moves — fine for a login shell, miserable for a full-colour TUI, and the
    // reason scrolling felt heavy. WebGL draws the same grid as one textured
    // quad batch; canvas is the fallback where WebGL is unavailable.
    //
    // Only the ACTIVE terminal carries one. A browser allows on the order of 16
    // live WebGL contexts per page and this fleet runs 19 tabs, so giving every
    // terminal its own would silently evict the oldest contexts and blank the
    // terminals they belonged to. One context, moved on tab switch, costs a
    // single re-render and cannot run out.
    attachRenderer() {
        if (this._renderer || !this._opened) return;
        // Three GPU resets in a row is a driver saying no. Stop thrashing it and
        // stay on canvas for the rest of the session.
        if ((this._glLosses || 0) >= 3) { this._attachCanvasRenderer(); return; }
        // Escape hatch. A GPU renderer depends on the machine's driver stack, so
        // if one ever paints wrong there has to be a way back that does not need
        // a release: localStorage.setItem('soa.renderer', 'dom') and reload.
        try { if (localStorage.getItem('soa.renderer') === 'dom') return; } catch (_) {}
        const W = window.WebglAddon && window.WebglAddon.WebglAddon;
        if (W) {
            let addon = null;
            try {
                addon = new W();
                // A lost context (GPU reset, tab backgrounded too long) must not
                // leave a dead terminal behind: drop to canvas and carry on.
                if (addon.onContextLoss) addon.onContextLoss(() => {
                    try { addon.dispose(); } catch (_) {}
                    if (this._renderer === addon) this._renderer = null;
                    // A lost context used to be permanent: we dropped to canvas
                    // and never looked back, so one moment of GPU pressure cost
                    // the terminal its fast renderer for the rest of the
                    // session — and nothing anywhere said so. The context comes
                    // back; try WebGL again on the next activation, and only
                    // stop trying after it has failed repeatedly.
                    this._glLosses = (this._glLosses || 0) + 1;
                    this._rendererKind = 'canvas (webgl context lost)';
                    this._attachCanvasRenderer();
                });
                this.term.loadAddon(addon);
                this._renderer = addon;
                this._rendererKind = 'webgl';
                this._repaint();
                return;
            } catch (_) {
                // loadAddon can throw part-way through, after the addon has
                // already inserted its layers. Dispose it or those layers stay
                // behind and the canvas fallback stacks a second set on top.
                if (addon) { try { addon.dispose(); } catch (_) {} }
            }
        }
        this._attachCanvasRenderer();
    }

    _attachCanvasRenderer() {
        if (this._renderer) return;
        const C = window.CanvasAddon && window.CanvasAddon.CanvasAddon;
        if (!C) return;   // neither addon loaded: xterm keeps its DOM renderer
        try {
            const addon = new C();
            this.term.loadAddon(addon);
            this._renderer = addon;
            if (!this._rendererKind) this._rendererKind = 'canvas';
            this._repaint();
        } catch (_) {}
    }

    /**
     * Which renderer this terminal actually ended up with.
     *
     * It has never been observable, and it is the difference between a terminal
     * drawn as one textured quad batch and one rebuilt as a span per style run
     * per row — the documented slow path, and the original reason scrolling
     * dragged here (see the comment on attachRenderer). WebGL can fail quietly:
     * a blocklisted driver, a machine already under GPU pressure, or simply too
     * many live contexts across the browser. When that happens the terminal
     * silently becomes slower and looks identical, which is exactly the shape of
     * "it feels laggy and I can't tell why".
     */
    rendererKind() {
        if (!this._opened) return 'none (not open)';
        if (!this._renderer) return 'dom';
        return this._rendererKind || 'unknown';
    }

    // A renderer swapped in AFTER the terminal is open inherits an empty canvas:
    // it only paints rows as they change, and rows already on screen never
    // change. Force one full repaint, and do it again next frame because the
    // new renderer sizes its layers asynchronously.
    _repaint() {
        const go = () => { try { this.term.refresh(0, this.term.rows - 1); } catch (_) {} };
        go();
        requestAnimationFrame(() => { this.fitNow(); go(); });
    }

    detachRenderer() {
        if (!this._renderer) return;
        try { this._renderer.dispose(); } catch (_) {}
        this._renderer = null;
    }

    // Invalidate hidden terminals too; their fonts can only be measured once
    // they become visible. xterm 5.3 ignores same-value option assignments.
    invalidateFontMetrics() { this._fontMetricsDirty = true; }

    _refreshFontMetrics() {
        if (!this._fontMetricsDirty) return;
        const family = this.term.options.fontFamily;
        // Whitespace changes the option value without selecting another face.
        // The real option events refresh both character metrics and glyph caches.
        try { this.term.options.fontFamily = family + ' '; }
        finally { this.term.options.fontFamily = family; }
        this._fontMetricsDirty = false;
    }

    // Take the daemon's authoritative PTY geometry and render at it. Reported
    // back to nobody — see _suppressReport — and remembered, so the next fit
    // measures the container for a REQUEST without overwriting the grid.
    adoptGrid(cols, rows) {
        if (!(cols >= 2 && rows >= 1)) return false;
        // Drain old-grid bytes BEFORE resizing. xterm parses asynchronously.
        this.flushPendingReplay();
        this._authGrid = { cols, rows };
        if (!this._gridPending && this.term.cols === cols && this.term.rows === rows) return false;
        this._gridPending = (this._gridPending || 0) + 1;
        // Resizing synchronously would parse accepted OLD-grid bytes at the
        // new width. xterm's write callback is the ordered parser boundary.
        this.term.write('', () => {
            this._suppressReport = true;
            try { this.term.resize(cols, rows); } catch (_) {}
            finally { this._suppressReport = false; this._gridPending--; }
        // The agent drew its last frame for the old grid, so what is on screen
        // now is stale at every width. It repaints on the SIGWINCH the daemon
        // just delivered; refresh so the reflowed rows are not left half-drawn
        // in the meantime.
        try { this.term.refresh(0, this.term.rows - 1); } catch (_) {}
        this._followTail();
        });
        return true;
    }

    // Fit once using the renderer's actual CSS cell size, including device-pixel
    // rounding and letter spacing. A canvas text measurement is a glyph width,
    // not a grid cell, and substituting it can make fitting disagree with paint.
    fitNow() {
        if (!this._ensureOpen()) return { cols: this.term.cols, rows: this.term.rows };
        try {
            const el = this.container;
            const cs = getComputedStyle(el);
            const availW = el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
            const availH = el.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
            if (availW > 40 && availH > 20) {
                this._refreshFontMetrics();
                const cell = this._cellSize();
                if (cell) {
                    const cols = Math.max(2, Math.floor(availW / cell.w));
                    const rows = Math.max(2, Math.floor(availH / cell.h));
                    this._desired = { cols, rows };
                    // Render at the PTY's real grid when the daemon has told us
                    // one; otherwise this window is the only viewer and its own
                    // measurement is the answer. Either way the REQUEST that
                    // goes up is what we measured, never what we adopted.
                    const grid = this._authGrid || this._desired;
                    if (!this._gridPending && (grid.cols !== this.term.cols || grid.rows !== this.term.rows)) {
                        this._suppressReport = !!this._authGrid;
                        try { this.term.resize(grid.cols, grid.rows); }
                        finally { this._suppressReport = false; }
                    }
                    if (this._authGrid && this._onResize) this._onResize(cols, rows);
                    this._everFit = true;
                    // Publish what the fit actually decided. Half a day went
                    // into inferring these four numbers from screenshots; the
                    // terminal can simply say them, and the PERF widget shows
                    // them without anyone opening DevTools.
                    window.__soaGrid = {
                        cols: this.term.cols, rows: this.term.rows,
                        cellW: Math.round(cell.w * 100) / 100,
                        availW: Math.round(availW),
                        gap: Math.round(availW - this.term.cols * cell.w),
                    };
                }
            }
            return { cols: this.term.cols, rows: this.term.rows };
        } catch (_) { return { cols: this.term.cols, rows: this.term.rows }; }
    }

    // xterm's pinned renderer contract is in CSS pixels (not device pixels).
    // Missing metrics mean wait for layout, not invent a different grid width.
    _cellSize() {
        try {
            const core = this.term._core;
            const dims = core && core._renderService && core._renderService.dimensions;
            const css = dims && dims.css && dims.css.cell;
            const w = css && css.width, h = css && css.height;
            if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0.5 || h <= 0.5) return null;
            return { w, h };
        } catch (_) { return null; }
    }


    // Showing a terminal again is not a request to leave history.
    followOnShow() {
        if (this._reader) this._reader.show?.();
        else if (this._follow) this.scrollToBottom();
    }

    scrollToBottom() {
        this._closeReadback();
        if (!this._opened) return;
        this._follow = true;
        if (this._liveBtn) this._liveBtn.hidden = true;
        if (this._historyBtn) this._historyBtn.hidden = true;
        try { this.term.scrollToBottom(); } catch (_) {}
        // Reflow and queued writes can finish later. Honour any reading
        // gesture that started in the meantime in both callbacks.
        requestAnimationFrame(() => requestAnimationFrame(() => this._followTail()));
        try { this.term.write('', () => this._followTail()); } catch (_) {}
    }

    focus() {
        if (this._reader) this._reader.focus();
        else if (this._opened) this.term.focus();
    }

    applySettings(s) {
        try { this.term.options.fontSize = s.termFontSize; } catch (_) {}
        try { this.term.options.cursorBlink = s.cursorBlink; } catch (_) {}
        if (this._ensureOpen()) { try { this.fitNow(); } catch (_) {} }
    }

    dispose() {
        this._pdfAction?.dispose();
        this._closeReadback();
        if (this._replayTimer) clearTimeout(this._replayTimer);
        if (this._wRaf) cancelAnimationFrame(this._wRaf);
        if (this._wTimer) clearTimeout(this._wTimer);
        this.detachRenderer();   // release the GPU context before the terminal goes
        try { this.term.dispose(); } catch (_) {}
        this.container.remove();
    }
}

class Shell {
    constructor(bridge, { audio, backend } = {}) {
        this.bridge = bridge;
        // Kept so features loaded later (time machine, fleet restore) can reach
        // the same daemon the WS is bound to, not just the page origin.
        this.backend = backend || '';
        this.audio = audio || { play: () => {}, setEnabled: () => {} };
        this.tabs = new Map();
        // History on this device: the last screens of every tab, kept in this
        // browser for when the daemon cannot be reached (deviceHistory.js).
        this._devHistory = null;
        import('/assets/deviceHistory.js?v=link-login-20260930').then((m) => {
            this._devHistoryMod = m;
            let storage = null;
            try { storage = localStorage; } catch (_) {}
            this._devHistory = new m.DeviceHistory(storage);
            try { navigator.storage?.persist?.().catch(() => {}); } catch (_) {}
        }).catch(() => {});
        window.addEventListener('pagehide', () => this._archiveTabs());
        window.addEventListener('beforeunload', () => this._archiveTabs());
        document.addEventListener('visibilitychange', () => { if (document.hidden) this._archiveTabs(); });
        setInterval(() => this._archiveTabs(true), 60000);
        // id -> cwd, straight off the snapshot; the context canvas reads the active
        // tab's cwd from here rather than duplicating a tabs poll.
        this._tabCwd = new Map();
        this.order = [];
        this.activeId = null;
        // Tab organizer (search · sort · archive) — per-device VIEW state kept in
        // this browser (/m/tabOrganizer.js, shared with the phone companion).
        // this.order stays the server's manual order; the strip, tiles and tab
        // shortcuts read _displayOrder() instead. Nothing here reaches the daemon:
        // an archived tab keeps running, it is just off the strip.
        this._org = loadTabOrg(this._orgStorage());
        this._orgLastOut = new Map();  // tabId → ms of its last terminal output (Activity sort)
        this._orgView = null;          // the sorted order last shown (re-sorted on a throttle)
        // CHAT view state — IM-style messaging with the active agent (the top tab
        // strip selects who). Threads keyed by tab id + an away-unread counter.
        this._chatThreads = new Map();   // tabId → [{ from:'you'|'agent', full, t }]
        this._chatUnread  = 0;
        // MEETING view state — ONE groupchat thread with many speakers. Unlike
        // CHAT (per-tab threads typed into a PTY), a meeting is server-owned:
        // the transcript is a ledger, the roster and the relay/message budgets
        // are a `meetView`, and everything here is a cache of what the server
        // said. Nothing in this block is authoritative — never render a local
        // guess at a budget, or the room looks alive after it adjourned.
        this._meetRoom = null;           // room name currently on screen
        this._meetLog = [];              // [<msg>] in seq order, capped at 200
        this._meetCursor = 0;            // max seq seen → the ?since= we refetch with
        this._meetView = null;           // last <meetView> for _meetRoom
        this._meetRooms = [];            // every room, open first (GET /api/meetings)
        this._meetCandidates = [];       // picker source: [{id,title,cwd,group,status,…}]
        this._meetPick = new Set();      // tab ids ticked in the picker
        this._meetMode = null;           // null = let the server choose free|round
        // What the PICKER offers, mirroring the server's MEET_MAX_MEMBERS
        // default. It is only a courtesy stop: the real ceiling is env-tunable
        // (SOA_MEET_MAX_MEMBERS) and enforced with a 409 ROSTER_CAP, so the
        // refusal sentence — not this number — is the authority.
        this._meetSoftCap = 6;
        try { this._meetRoom = localStorage.getItem('soa_web_meet_room') || null; } catch (_) {}
        // Per-device active tab is client-local: snapshots fire on the 3s cwd
        // poll, on device connect/disconnect, and on ANY device's switch, all
        // carrying the session-global activeId. Adopting it blindly yanks this
        // device's view and pings SWITCH_TAB back, gluing devices together.
        // A normal SWITCH is already optimistic-local (see _activate), so it
        // needs no server round-trip. The only thing we must follow from the
        // server is a tab THIS device just CREATED/RESTORED, whose id the server
        // assigns. When we send NEW_TAB/RESTORE_TAB we snapshot the set of tab
        // ids that exist right then; _onSnapshot adopts the activeId of the
        // first snapshot that names a tab NOT in that set (i.e. the genuinely
        // new tab), then clears the pending set. Matching the NEW id — not just
        // "any valid activeId" — means a racing cwd-poll/device-count snapshot
        // carrying the old (still-valid) activeId can't burn the intent.
        this._adoptNewTabIds = null;
        this.tabsEl = $('#tabs');
        this.termsEl = $('#terms');
        workspace(this);   // Restore tab labels for this backend without loading any pages.
        this.sidebarEl = $('#sidebar');
        this._lastStdoutCue = new Map(); // tabId → performance.now() of last stdout cue
        this._prevConnState = null;
        this._agentStatus = new Map(); // tabId → 'working'|'done'|'attention'|'idle'
        this._agentBuf = new Map();    // tabId → detector state (see _pollAgentStatus)
        this._ctxPct = new Map();      // tabId → 0-100 context usage %
        this._agentGroup = new Map();  // tabId → group name (from the manager snapshot)
        this._agentModel = new Map();  // tabId → raw model id (from the manager snapshot)
        this._agentKind = new Map();   // tabId → provider; never infer Codex from Claude history
        this._agentEffort = new Map(); // tabId → effort level (ultracode/xhigh/…) parsed client-side from the /effort footer
        this._collapsedGroups = new Set(); // group names collapsed in the tiles view
        this._tabMem = new Map();      // tabId → process-tree RSS bytes (hover tooltip; ~10s refresh)
        this._tabAgents = new Map();   // tabId → running background subagents (server TAB_AGENTS sampler)
        // Tabs whose PTY emitted output since the last status scan. The 500ms
        // poll re-scans only dirty tabs (idle tabs cost nothing), with a full
        // sweep every ~8s as a backstop so a missed seed can't strand a tab's
        // status/context. Seeded in _onTermData and on HELLO replay below.
        this._pollDirty = new Set();
        this._pollTickN = 0;
        this._pollWasHidden = false;
        // Agent-detection debug overlay (bottom-right box) — off by default.
        // Opt in with ?debugAgent=1 in the URL or localStorage 'soaDebugAgent'='1'.
        window.__SOA_DEBUG_AGENT =
            /[?&]debugAgent=1/.test(location.search) ||
            (() => { try { return localStorage.getItem('soaDebugAgent') === '1'; } catch (_) { return false; } })();
        // Poll the second-to-last visible terminal line every second — that's
        // where Claude Code's Ink status bar always lives. More reliable than
        // scanning the PTY stream because Ink re-renders in-place via cursor-up.
        this._ctxPollTimer = setInterval(() => this._pollCtxLines(), 500);
        this._tileElapsedTimer = setInterval(() => this._refreshTileElapsed(), 1000);
        // Seed every tab's agent status + ctx% from the server supervisor —
        // which classifies ALL tabs server-side from their PTY streams, not just
        // the one on screen — so the fleet shows correct colours/context on load
        // without opening each tab. Re-pulled on a slow cadence so unopened tabs
        // stay live too; paused while the page is hidden. (Requirement: status
        // loaded on startup, not tab-by-tab.)
        this._serverStatusTimer = setInterval(() => { if (!document.hidden) this._pullServerStatus(); }, 4000);
        // Context % from the transcripts, not from the screen. Claude Code no
        // longer prints a context reading in its footer, so the scrape that fed
        // every ctx badge — tabs, fleet bar, manager — finds nothing and the
        // whole chain reports null. The daemon can measure it exactly instead:
        // the newest usage record in a session IS its live context. Polled
        // slowly because it moves once per turn, not once per frame.
        this._ctxUsageTimer = setInterval(() => { if (!document.hidden) this._pullCtxFromUsage(); }, 15000);
        setTimeout(() => this._pullCtxFromUsage(), 1500);
        // Self-heal a grid that has fallen behind its container. Refitting is
        // only done when the two actually disagree, so the steady state is two
        // measurements every two seconds and nothing else.
        this._fitGuard = setInterval(() => {
            if (document.hidden) return;
            const rt = this.tabs.get(this.activeId);
            if (rt && rt._opened && rt.gridDivergesFromContainer()) this._fitActive();
        }, 2000);
        this._statusSeeded = false;
        // Request OS notification permission on the user's first interaction
        // (some browsers require a gesture). Until granted, in-app toasts only.
        this._armNotifications();
        // Server-side graveyard, mirrored on HELLO / SNAPSHOT. Newest entry
        // is at the end; an empty list means there's nothing to restore.
        this.graveyard = [];
        // Session-scoped "don't ask again" flag for the close-confirm modal.
        // Reset on reload — we want the guard back each time the app boots.
        this._skipCloseConfirm = false;

        // View mode: 'tabs' (classic) or 'tiles' (dashboard grid). The tiles view
        // has a grouped sub-mode: one horizontal-scrolling row per category.
        this.viewMode = 'tabs';
        this.tilesGrouped = false;
        try {
            this.viewMode = localStorage.getItem('soa_web_view_mode') || 'tabs';
            this.tilesGrouped = localStorage.getItem('soa_web_tiles_grouped') === '1';
        } catch (_) {}
        // Virtualize background tabs: only the on-screen terminal parses live;
        // hidden tabs buffer raw output and catch up on switch. Cuts ~N live
        // ANSI parsers down to ~1 with many sessions. Escape hatch:
        // localStorage.soa_no_virtualize='1' keeps every tab live-parsed.
        this._noVirtualize = false;
        try { this._noVirtualize = localStorage.getItem('soa_no_virtualize') === '1'; } catch (_) {}
        this._tileOverlayId = null; // id of the tab currently open in tile overlay
        this._tilesGridEl = null;
        this._tileOverlayEl = null;

        // ── Localhost preview ───────────────────────────────────────────────
        // Detects dev-server URLs from PTY output and surfaces a per-tab
        // preview toggle button in the tab strip. Clicking shows/hides a
        // split pane with an iframe pointing at /preview/<port>/.
        this._previewUrls = new Map();       // tabId → detected URL string
        this._previewVisible = new Map();    // tabId → boolean (pane open?)
        this._ownPort = parseInt(location.port, 10) || 7332;

        // Unified view switcher — one segmented control; each cell selects its
        // view via _setView (the standalone TILES/FLEET/CHAT/MON buttons folded
        // in). Which cells appear is customizable in Settings → Appearance.
        const viewSwitch = $('#view-switch');
        if (viewSwitch) {
            // Tap-to-toggle collapse. Idle, the switcher is a single ‹ handle; the
            // CSS reveal is :hover/:focus-within only — which never fires on touch
            // and STICKS OPEN after a cell is tapped (it keeps :focus-within). So
            // drive the reveal explicitly with a `.vs-open` class and blur the cell
            // after selecting, so it actually re-collapses. Cells are 0-width when
            // collapsed, so a tap there lands on the container → expand (touch).
            // The hover CSS still works as a desktop fallback.
            const collapse = () => {
                viewSwitch.classList.remove('vs-open');
                document.removeEventListener('pointerdown', onOutside, true);
            };
            const onOutside = (e) => { if (!viewSwitch.contains(e.target)) collapse(); };
            const expand = () => {
                if (viewSwitch.classList.contains('vs-open')) return;
                viewSwitch.classList.add('vs-open');
                document.addEventListener('pointerdown', onOutside, true);
            };
            viewSwitch.querySelectorAll('.view-btn').forEach(btn => {
                // A cell is only hittable once revealed (hover or vs-open), so a
                // real cell click always means "select this view".
                btn.addEventListener('click', () => {
                    this._setView(btn.dataset.view);
                    btn.blur();
                    collapse();
                });
            });
            // Collapsed, cells are 0-width so this fires on the ‹ handle → reveal.
            viewSwitch.addEventListener('click', (e) => {
                if (!e.target.closest('.view-btn')) expand();
            });
        }
        this._applyViewButtonsVisibility(getSettings());
        this._syncViewSwitch();
        // Premium-feature gate: the fleet-manager view is manager-only. Default to
        // DISABLED so a slow/failed capabilities fetch fails safe to hidden, then
        // reveal it only once the server confirms the entitlement.
        this._caps = { manager: false };
        this._applyManagerEntitlement();
        this._loadCapabilities();

        $('#new-tab').addEventListener('click', () => {
            this.audio.play('panels');
            openNewTabChooser(el, kind => this._newTabPick(kind));
        });

        const bcastBtn = $('#broadcast');
        if (bcastBtn) bcastBtn.addEventListener('click', () => { this.audio.play('panels'); this._openBroadcast(); });

        const tmBtn = $('#timemachine');
        if (tmBtn) {
            tmBtn.addEventListener('click', async () => {
                this.audio.play('panels');
                try {
                    const tm = await import('/assets/timemachine.js?v=5');
                    tm.openTimemachineModal(this);
                } catch (err) {
                    console.warn('[timemachine] open failed', err);
                }
            });
        }


        // Reload app (⋯ MORE): a fresh copy of the UI without quitting. Only
        // this page reloads — the server, tabs and every saved setting, token
        // and unlock in storage are left alone. If a service worker controls
        // the page (the web build), ask it for an update first so the reload
        // is not served from a stale cache.
        const reloadBtn = $('#reload-app');
        if (reloadBtn) reloadBtn.addEventListener('click', async () => {
            reloadBtn.disabled = true;
            try {
                const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
                if (reg) {
                    await Promise.race([reg.update(), new Promise(r => setTimeout(r, 3000))]);
                    const next = reg.waiting || reg.installing;
                    if (next) next.postMessage({ type: 'SKIP_WAITING' });
                }
            } catch (_) {}
            location.reload();
        });

        // Restart the SoA server (⋯ MORE menu). Interrupts every tab's in-flight
        // turn for a few seconds, but tabs + tunnel + Claude sessions re-adopt on
        // boot (boot-resume respawns PTYs and auto-resumes Claude), so it's safe.
        // Confirm first, then POST; the WS drops during the restart and the client
        // auto-reconnects on its own.
        const restartBtn = $('#restart-daemon');
        const desktopShareBtn = $('#desktop-share');
        if (desktopShareBtn) desktopShareBtn.addEventListener('click', () => {
            this.bridge.input(desktopShareBtn.getAttribute('aria-pressed') === 'true'
                ? INPUT_KIND.DESKTOP_STOP : INPUT_KIND.DESKTOP_START);
        });
        if (restartBtn) {
            restartBtn.addEventListener('click', async () => {
                this.audio.play('panels');
                const ok = window.confirm(
                    'Restart the SoA server now?\n\n' +
                    'Every tab flushes and re-adopts (Claude sessions auto-resume) and ' +
                    'the tunnel stays up — but in-flight turns are interrupted for a few ' +
                    'seconds while the server comes back.');
                if (!ok) return;
                const prev = restartBtn.textContent;
                restartBtn.disabled = true;
                restartBtn.textContent = '↻ RESTARTING…';
                try {
                    const r = await fetch('/api/daemon/restart', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                    });
                    if (!r.ok) throw new Error('HTTP ' + r.status);
                    // Server is going down; the socket will drop and the client
                    // reconnects automatically once it's back. Leave the label as
                    // RESTARTING… — the page effectively reloads state on reconnect.
                } catch (err) {
                    console.warn('[restart] request failed', err);
                    restartBtn.disabled = false;
                    restartBtn.textContent = prev;
                    window.alert('Restart request failed: ' + (err && err.message || err));
                }
            });
        }

        const audioBtn = $('#toggle-audio');
        const initialAudio = getSettings().audio;
        audioBtn.dataset.state = initialAudio ? 'on' : 'off';
        audioBtn.textContent = initialAudio ? tr('topbar.audio_on') : tr('topbar.audio_off');
        audioBtn.addEventListener('click', () => {
            const on = audioBtn.dataset.state !== 'off';
            this.audio.setEnabled(!on);
            audioBtn.dataset.state = on ? 'off' : 'on';
            audioBtn.textContent = on ? tr('topbar.audio_off') : tr('topbar.audio_on');
            if (!on) this.audio.play('info');
        });

        // Text-to-speech toggle: speak Claude's replies aloud (Web Speech API).
        this._ttsEnabled = false;
        try { this._ttsEnabled = localStorage.getItem('soa_web_tts') === '1'; } catch (_) {}
        const ttsBtn = $('#toggle-tts');
        if (ttsBtn) {
            ttsBtn.dataset.state = this._ttsEnabled ? 'on' : 'off';
            ttsBtn.addEventListener('click', () => {
                this._ttsEnabled = !this._ttsEnabled;
                ttsBtn.dataset.state = this._ttsEnabled ? 'on' : 'off';
                try { localStorage.setItem('soa_web_tts', this._ttsEnabled ? '1' : '0'); } catch (_) {}
                if (this._ttsEnabled) {
                    // First user gesture unlocks speech; greet so it's obvious it works.
                    this._speak('Speech on.');
                } else if (window.speechSynthesis) {
                    window.speechSynthesis.cancel();
                }
                this.audio.play('info');
            });
        }

        // Settings are reached via the user-chip (merged to save topbar space) and
        // the Ctrl+Shift+S shortcut — the standalone ⚙ button was removed.

        // User profile chip — loads display name / avatar, starts geo watcher if permitted
        this._initUserProfile();

        onSettings(s => this._applySettings(s));

        const sideBtn = $('#toggle-sidebar');
        const stageEl = $('.stage');
        // Tab manager: find, sort and archive tabs (also Ctrl/Cmd+Shift+F).
        const tabMgrBtn = $('#tab-manager');
        if (tabMgrBtn) tabMgrBtn.addEventListener('click', () => this._toggleTabManager());
        this._paintTabManagerBtn();
        // On phone-sized viewports the sidebar is an overlay, not a
        // permanent column — start it closed so the terminal owns the
        // full width on first load. Desktop keeps its existing behavior.
        if (window.matchMedia('(max-width: 768px)').matches) {
            stageEl.classList.add('no-sidebar');
        }
        // Pause the sidebar widgets whenever it's collapsed (its normal state on
        // phones, and the common full-screen-terminal state on desktop) so they
        // stop polling /api/* against an invisible pane.
        setSidebarHidden(stageEl.classList.contains('no-sidebar'));
        sideBtn.addEventListener('click', () => {
            stageEl.classList.toggle('no-sidebar');
            setSidebarHidden(stageEl.classList.contains('no-sidebar'));
            this.audio.play('panels');
            this._fitActive();
        });

        // Context canvas. Meant to stay open, so it defaults ON and only a saved
        // '0' closes it; phones start closed because it would cover the terminal.
        let ctxOff = window.matchMedia('(max-width: 1100px)').matches;
        try {
            const saved = localStorage.getItem('soa_context_off');
            if (saved != null) ctxOff = saved === '1';
        } catch (_) {}
        stageEl.classList.toggle('no-context', ctxOff);
        this._watchVisibility();
        this._watchStatusBar();
        // One call that answers "why does this feel slow", from the console of
        // whichever browser is actually slow. Every number here has been the
        // answer at least once: the frame budget the page is really getting, and
        // which renderer the terminal ended up with — WebGL can fail quietly and
        // the DOM fallback is the documented slow path.
        window.__soaDiag = () => {
            const rt = this.tabs.get(this.activeId);
            let webgl = false;
            try {
                const c = document.createElement('canvas');
                webgl = !!(c.getContext('webgl2') || c.getContext('webgl'));
            } catch (_) {}
            return {
                frameMs: Math.round(LoadGuard.frameMs()),
                easingOff: LoadGuard.high,
                renderer: rt ? rt.rendererKind() : 'no active tab',
                webglAvailable: webgl,
                tabs: this.tabs.size,
                openTerminals: [...this.tabs.values()].filter(t => t._opened).length,
            };
        };
        // Say it out loud when the page starts doing less. Silence here is what
        // makes a throttled UI read as a broken one.
        const ctxPull = $('#ctx-pull');
        const setContextOff = (off) => {
            stageEl.classList.toggle('no-context', off);
            // The pull tab's chevron is CSS-driven off .no-context; only the
            // a11y state needs syncing here.
            if (ctxPull) ctxPull.setAttribute('aria-expanded', off ? 'false' : 'true');
            try { localStorage.setItem('soa_context_off', off ? '1' : '0'); } catch (_) {}
            this._fitActive();
        };
        // The context panel's Code shortcut opens the panel through this.
        this._setContextOff = setContextOff;
        // Reflect the initial state without persisting it: an unvisited phone
        // shouldn't have "closed" written into localStorage as a preference.
        if (ctxPull) ctxPull.setAttribute('aria-expanded', ctxOff ? 'false' : 'true');
        // The pull handle is the only click target now (the topbar CTX button was
        // removed); Ctrl+Shift+K below still works.
        if (ctxPull) ctxPull.addEventListener('click', () => {
            setContextOff(!stageEl.classList.contains('no-context'));
            this.audio.play('panels');
        });
        document.addEventListener('keydown', e => {
            if (!(e.ctrlKey && e.shiftKey)) return;
            if (e.key !== 'K' && e.key !== 'k') return;
            e.preventDefault();
            setContextOff(!stageEl.classList.contains('no-context'));
        });
        // Tapping the scrim behind the overlay sidebar closes it.
        stageEl.addEventListener('click', e => {
            if (e.target !== stageEl) return;
            if (!window.matchMedia('(max-width: 768px)').matches) return;
            if (stageEl.classList.contains('no-sidebar')) return;
            stageEl.classList.add('no-sidebar');
            setSidebarHidden(true);
            this._fitActive();
        });

        // Collapsible action tray — slide the toolbar icons in/out to reclaim
        // topbar width. Markup defaults to collapsed; restore the saved
        // preference (no animation on first paint), then wire the toggle.
        const actionsBar = $('#topbar-actions');
        const actionsToggle = $('#toggle-actions');
        if (actionsBar && actionsToggle) {
            let actionsCollapsed = true;
            try { if (localStorage.getItem('soa_actions_collapsed') === '0') actionsCollapsed = false; } catch (_) {}
            const applyActions = (animate) => {
                if (!animate) actionsBar.classList.add('no-anim');
                actionsBar.classList.toggle('actions-collapsed', actionsCollapsed);
                actionsToggle.setAttribute('aria-expanded', actionsCollapsed ? 'false' : 'true');
                if (!animate) requestAnimationFrame(() => actionsBar.classList.remove('no-anim'));
            };
            applyActions(false);
            this._toggleActions = () => {
                actionsCollapsed = !actionsCollapsed;
                try { localStorage.setItem('soa_actions_collapsed', actionsCollapsed ? '1' : '0'); } catch (_) {}
                applyActions(true);
                this.audio.play('panels');
            };
            actionsToggle.addEventListener('click', () => this._toggleActions());
        }

        wireMoreMenu(this.audio);

        // Panel layout (⋯ MORE → Panel layout, Ctrl/Cmd+Shift+\ cycles):
        // standard (sidebar left, panel right), swapped (panel left, sidebar
        // right) or left (the panel beside the sidebar). Per device; the <head>
        // script applies the saved choice pre-paint and CSS keyed on data-sides
        // does the arranging, so this only sets the attribute and re-fits.
        const SIDES = ['standard', 'swapped', 'left'];
        const layoutRow = $('#panel-layout');
        const layoutOpts = layoutRow ? [...layoutRow.querySelectorAll('.mi-layout-opt')] : [];
        const curSides = () => {
            const v = document.documentElement.dataset.sides;
            return SIDES.includes(v) ? v : 'standard';
        };
        const syncLayout = () => {
            const cur = curSides();
            for (const b of layoutOpts) {
                const on = b.dataset.layout === cur;
                b.setAttribute('aria-checked', on ? 'true' : 'false');
                b.tabIndex = on ? 0 : -1;
            }
        };
        this._setSides = (mode) => {
            if (!SIDES.includes(mode) || mode === curSides()) { syncLayout(); return; }
            const root = document.documentElement;
            if (mode === 'standard') delete root.dataset.sides;
            else root.dataset.sides = mode;
            try { localStorage.setItem('soa-web:sides', mode); } catch (_) {}
            syncLayout();
            this.audio.play('panels');
            // The terminal column moved and may have changed width.
            this._fitActive();
            requestAnimationFrame(() => this._fitActive());
        };
        this._toggleSides = () => this._setSides(SIDES[(SIDES.indexOf(curSides()) + 1) % SIDES.length]);
        for (const b of layoutOpts) b.addEventListener('click', () => this._setSides(b.dataset.layout));
        // Arrow keys move between the three maps; Enter/Space (the button's own
        // activation) picks one.
        if (layoutRow) layoutRow.addEventListener('keydown', (e) => {
            const at = layoutOpts.indexOf(document.activeElement);
            if (at < 0) return;
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            const to = e.key === 'Home' ? 0 : e.key === 'End' ? layoutOpts.length - 1
                : step ? (at + step + layoutOpts.length) % layoutOpts.length : -1;
            if (to < 0) return;
            e.preventDefault();
            for (const b of layoutOpts) b.tabIndex = -1;
            layoutOpts[to].tabIndex = 0;
            layoutOpts[to].focus();
        });
        syncLayout();

        // Full screen (inside the expandable tray). Hidden where the Fullscreen
        // API is missing; aria-pressed follows the real state, so Esc / F11
        // leaving full screen keeps the button honest.
        const fsBtn = $('#toggle-fullscreen');
        if (fsBtn) {
            const root = document.documentElement;
            const fsActive = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
            const canFs = !!(root.requestFullscreen || root.webkitRequestFullscreen)
                && (document.fullscreenEnabled !== false || document.webkitFullscreenEnabled);
            if (!canFs) fsBtn.remove();
            else {
                const syncFs = () => fsBtn.setAttribute('aria-pressed', fsActive() ? 'true' : 'false');
                fsBtn.addEventListener('click', () => {
                    this.audio.play('panels');
                    const p = fsActive()
                        ? (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen())
                        : (root.requestFullscreen ? root.requestFullscreen() : root.webkitRequestFullscreen());
                    Promise.resolve(p).catch(() => {}).then(syncFs);
                });
                document.addEventListener('fullscreenchange', syncFs);
                document.addEventListener('webkitfullscreenchange', syncFs);
                syncFs();
            }
        }

        // Use the Mac desktop (⋯ MORE): the remote-desktop viewer the daemon
        // proxies at /preview/6081/. A paired remote backend needs the pairing
        // token + unlock on the URL, exactly like every other backend URL.
        const remoteBtn = $('#desktop-remote');
        if (remoteBtn) remoteBtn.addEventListener('click', () => {
            const path = '/preview/6081/';
            const backend = CFG._resolvedBackend || '';
            let url = path;
            if (backend) { try { url = apiUrl(backend, CFG._resolvedToken || '', path); } catch (_) {} }
            openMacControl(url);
        });

        // Theme toggle (More): flip between dark and light. The full set
        // (Auto/Dark/Light/Dim) lives in Settings; this is the quick switch.
        // Camera (More): photo → the active terminal (see _openCamera).
        const camBtn = $('#toggle-camera');
        if (camBtn) camBtn.addEventListener('click', () => this._openCamera());

        const themeBtn = $('#toggle-theme');
        if (themeBtn) {
            themeBtn.addEventListener('click', () => this._toggleTheme());
        }
        // Apply the saved theme now (the inline <head> script already set the
        // attribute pre-paint; this syncs terminals + the toggle icon) and keep
        // 'auto' in step with the OS.
        this._applyTheme();
        onSystemThemeChange(() => { if (getSettings().theme === 'auto') this._applyTheme(); });

        // Interaction stamp — the context poll reads it to stay off the main
        // thread while you are scrolling (see _pollCtxLines). Passive and
        // capture so it is recorded no matter who handles the event.
        // Published on window as well: the sidebar's globe animation reads it to
        // get out of the way while you are scrolling. A one-word global beats
        // wiring an event bus through a decorative widget.
        const bump = () => { this._lastInteract = window.__soaLastInteract = performance.now(); };
        // A second, scroll-only stamp. Deferring output during a flick is right;
        // deferring the echo of what you are typing is not, and one stamp for
        // both could not tell them apart.
        const bumpScroll = () => { bump(); window.__soaLastScroll = performance.now(); };
        // A third stamp, keys only. TabRuntime.write reads it to flush echo
        // synchronously instead of waiting for a frame that a long task
        // elsewhere on the page may be sitting on.
        const bumpKey = () => { bump(); window.__soaLastKey = performance.now(); };
        window.addEventListener('wheel', bumpScroll, { passive: true, capture: true });
        window.addEventListener('touchmove', bumpScroll, { passive: true, capture: true });
        window.addEventListener('keydown', bumpKey, { capture: true });

        window.addEventListener('resize', () => this._fitActive());
        window.addEventListener('orientationchange', () => setTimeout(() => this._fitActive(), 150));
        window.addEventListener('keydown', e => this._hotkey(e));
        this._initHelpLongPress();   // press-and-hold any control → a help popover
        // Image paste: Claude Code grabs clipboard images on Ctrl+V (it ignores
        // Cmd+V for images). Browsers map Cmd/Ctrl+V to a TEXT paste, so an
        // image yields no text and nothing happens. Capture the paste before
        // xterm, and when the clipboard holds an image, forward Ctrl+V (\x16)
        // to the PTY so Claude Code reads the image off the system clipboard.
        document.addEventListener('paste', e => this._onPasteImage(e), true);

        // The #shell container boots hidden so xterm measures 0×0 on init.
        // Once the shell unhides (app.js boot flow) or the sidebar toggles,
        // the terms box gets its real size — refit whenever that happens so
        // the terminal grows into every available pixel. Also refit after
        // web fonts load, since Fira Mono metrics differ from the fallback.
        if (typeof ResizeObserver !== 'undefined') {
            this._ro = new ResizeObserver(() => this._fitActive());
            this._ro.observe(this.termsEl);
        }
        if (document.fonts && document.fonts.ready) {
            const fontsLoaded = () => {
                for (const rt of this.tabs.values()) rt.invalidateFontMetrics();
                this._fitActive();
            };
            document.fonts.ready.then(fontsLoaded).catch(() => {});
            document.fonts.addEventListener('loadingdone', fontsLoaded);
        }

        this._initRecovery();

        // A hardware keyboard turning up on a touch screen (or the setting
        // flipping to Always) is the moment autofocus starts to apply: hand the
        // active terminal the caret, unless something else already holds it.
        onAutoFocusChange(allowed => {
            if (!allowed || this.viewMode !== 'tabs' || this._browserWorkspace.visible) return;
            const a = document.activeElement;
            if (a && a !== document.body) return;
            const rt = this.tabs.get(this.activeId);
            if (rt) maybeFocus(rt);
        });

        bridge.addEventListener('hello',     e => this._onHello(e.detail));
        bridge.addEventListener('replay',    e => this._onReplay(e.detail));
        bridge.addEventListener('snapshot',  e => this._onSnapshot(e.detail));
        bridge.addEventListener('term-data', e => this._onTermData(e.detail));
        bridge.addEventListener('term-batch', e => this._onTermBatch(e.detail));
        bridge.addEventListener('term-size', e => this._onTermSize(e.detail));
        bridge.addEventListener('term-exit', e => this._onTermExit(e.detail));
        bridge.addEventListener('status',    e => this._onStatus(e.detail));
        bridge.addEventListener('desktop-status', e => this._onDesktopStatus(e.detail));
        bridge.addEventListener('tts',       e => { this._onTTS(e.detail); this._onAgentMessage(e.detail); });
        bridge.addEventListener('manager',   e => this._onManager(e.detail));
        // bridge.js re-emits every frame as a DOM event named after msg.t, so a
        // new frame type needs a listener here and NOTHING else — there is no
        // dispatch switch to extend.
        bridge.addEventListener('meeting',   e => this._onMeeting(e.detail));
        bridge.addEventListener('tab-mem',   e => this._onTabMem(e.detail));
        bridge.addEventListener('tab-agents', e => this._onTabAgents(e.detail));
        bridge.addEventListener('browser-frame', e => this._onBrowserFrame(e.detail));
        bridge.addEventListener('unauthorized', () => { location.reload(); });
    }

    /** Snapshot the rendered text of every tab (or just the active one) into the device archive. */
    _archiveTabs(activeOnly = false) {
        const store = this._devHistory, mod = this._devHistoryMod;
        if (!store || !mod) return;
        const backend = (window.__SOA_WEB__ || {})._resolvedBackend || location.origin;
        for (const [id, rt] of this.tabs) {
            if (activeOnly && id !== this.activeId) continue;
            if (!rt || !rt.term) continue;
            const text = mod.snapshotTerminal(rt.term);
            if (text) store.update(backend, { id, title: rt.title, cwd: this._tabCwd ? this._tabCwd.get(id) : '' }, text);
        }
    }

    _openDeviceHistory() {
        if (!this._devHistory || !this._devHistoryMod) return;
        this._archiveTabs();
        this._devHistoryMod.openDeviceHistory(this._devHistory);
    }

    _onStatus({ state, attempt, retryIn }) {
        if (state === 'open') this.bridge.input(INPUT_KIND.DESKTOP_STATUS);
        if (state === 'closed') this._onDesktopStatus({ state: 'off' });
        // The moment the link drops is the moment the archive must be current.
        if (state === 'closed') this._archiveTabs();
        this._updateRecovery(state, attempt, retryIn);
        const s = $('#status-conn');
        s.className = state === 'open' ? 'ok' : state === 'connecting' ? 'warn' : 'err';
        const key = `status.${state}`;
        s.textContent = tr(key);
        s.setAttribute('data-i18n', key);
        if (this._prevConnState && this._prevConnState !== state) {
            if (state === 'closed') this.audio.play('error');
            if (state === 'open')   this.audio.play('granted');
        }
        this._prevConnState = state;
    }

    _onDesktopStatus({ state, message }) {
        const button = $('#desktop-share');
        if (!button) return;
        const on = state === 'ready' || state === 'live';
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
        button.classList.toggle('active', on);
        button.dataset.label = on ? 'Stop sharing' : state === 'error' ? 'Retry sharing' : 'Share screen';
        button.title = on ? 'Stop sharing this Mac display' : state === 'error'
            ? 'Retry screen capture' : "Share this Mac's display with paired devices";
        if (state === 'error' && message) console.warn('[desktop share]', message);
    }

    // ── Recovery panel ──────────────────────────────────────────────────
    // Losing the daemon is the most alarming thing this UI can do to someone
    // who does not know what a daemon is, and until now it said so in one red
    // word in the status bar. These two methods own the panel that takes that
    // moment over. It is deliberately slow to appear: launchd usually restarts
    // the daemon within seconds, and a page that panics faster than the system
    // heals teaches people to distrust a working recovery.
    _initRecovery() {
        const box = $('#recovery');
        if (!box) return;
        // Commands must point at THIS machine even when the page was opened
        // through the public tunnel — a tunnel URL is exactly what stops
        // resolving when the daemon dies, so it is useless in a recovery step.
        const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
        const port = (local && location.port) || '4010';
        const origin = `http://127.0.0.1:${port}`;
        const cmds = {
            health:  `curl -s -o /dev/null -w '%{http_code}\\n' ${origin}/`,
            kick:    'launchctl kickstart -k gui/$(id -u)/app.s0a.web.local',
            restore: `curl -sX POST ${origin}/api/fleet/restore -H 'content-type: application/json' -d '{}'`,
        };
        for (const el of box.querySelectorAll('code[data-cmd]')) el.textContent = cmds[el.dataset.cmd] || '';
        for (const btn of box.querySelectorAll('.recovery-copy')) {
            btn.addEventListener('click', async () => {
                const text = cmds[btn.dataset.copy];
                if (!text) return;
                try { await navigator.clipboard.writeText(text); } catch (_) { return; }
                btn.dataset.copied = '1';
                btn.textContent = 'Copied';
                setTimeout(() => { delete btn.dataset.copied; btn.textContent = 'Copy'; }, 1600);
            });
        }
        $('#recovery-close').addEventListener('click', () => {
            this._recoveryDismissed = true;
            box.hidden = true;
        });
        $('#recovery-history')?.addEventListener('click', () => this._openDeviceHistory());
        // Re-pair from here: the daemon this page knew is unreachable, and on a
        // tablet the camera is the shortest way to a desktop that is up.
        const pairBtn = $('#recovery-pair');
        if (pairBtn) import('/assets/pairScan.js?v=web-20261102').then((m) => {
            if (!m.cameraLikely()) return;
            pairBtn.hidden = false;
            pairBtn.addEventListener('click', () => m.openPairSheet());
        }).catch(() => {});
        // Dismissing it should not be a one-way door: the red status word is
        // the handle that brings it back.
        const conn = $('#status-conn');
        if (conn) conn.addEventListener('click', () => {
            if (!conn.classList.contains('err')) return;
            this._recoveryDismissed = box.hidden ? false : true;
            box.hidden = !box.hidden;
        });
    }

    _updateRecovery(state, attempt, retryIn) {
        const box = $('#recovery');
        if (!box) return;
        const SHOW_AFTER_MS = 8000;    // below this, waiting is the whole answer
        const STUCK_AFTER_MS = 45000;  // above this, waiting has visibly failed

        if (state === 'open') {
            box.hidden = true;
            this._recoveryDown = null;
            this._recoveryDismissed = false;
            if (this._recoveryTick) { clearInterval(this._recoveryTick); this._recoveryTick = null; }
            return;
        }
        if (state === 'closed') {
            if (!this._recoveryDown) this._recoveryDown = Date.now();
            this._recoveryNext = retryIn ? Date.now() + retryIn : null;
            this._recoveryAttempt = attempt || this._recoveryAttempt || 1;
        }
        if (!this._recoveryDown) return;

        const paint = () => {
            const downFor = Date.now() - this._recoveryDown;
            if (!this._recoveryDismissed && downFor >= SHOW_AFTER_MS) box.hidden = false;
            box.dataset.stage = downFor >= STUCK_AFTER_MS ? 'stuck' : 'waiting';
            const pulse = $('#recovery-pulse');
            if (!pulse) return;
            const left = this._recoveryNext ? Math.max(0, Math.round((this._recoveryNext - Date.now()) / 1000)) : 0;
            pulse.textContent = !this._recoveryNext || left === 0
                ? `Trying to reconnect — attempt ${this._recoveryAttempt}`
                : `Reconnecting — attempt ${this._recoveryAttempt}, next try in ${left}s`;
        };
        paint();
        if (!this._recoveryTick) this._recoveryTick = setInterval(paint, 1000);
    }

    _onHello({ tabs, activeId, replay, graveyard, connectedDevices }) {
        this._updateGraveyard(graveyard);
        this._updateDeviceCount(connectedDevices);
        if (Array.isArray(tabs) && tabs.length) {
            // HELLO carries each tab's cwd and memory (tabManager.list()), and
            // the Time Machine NEEDS the cwd: a snapshot with no cwds can only
            // replay into tabs that are still open, never rebuild a fleet that
            // is gone — which is exactly what "view only" on every snapshot
            // meant. _onSnapshot recorded both; HELLO, the one message a fresh
            // page load is guaranteed to receive, dropped them, so a tab whose
            // cwd never changed stayed unrecorded for the life of the page.
            for (const t of tabs) {
                this._ensureTab(t.id, t.title);
                if (t.cols && t.rows) this.tabs.get(t.id).adoptGrid(t.cols, t.rows);
                this.tabs.get(t.id).resetReplay();
                if (t.mem != null) this._tabMem.set(t.id, t.mem);
                if (t.cwd) this._tabCwd.set(t.id, t.cwd);
            }
            // Queue each tab's scrollback instead of writing it straight
            // into xterm. Writing before fit means writing at the default
            // 80×24 — any absolute-column ANSI in the stream lands at the
            // wrong column and the reloaded view comes up visibly
            // misaligned. _activate fits the target tab first and then
            // flushes its queue; inactive tabs flush lazily on activation.
            if (Array.isArray(replay)) {
                for (const r of replay) {
                    const rt = this.tabs.get(r.id);
                    if (rt && r.data) {
                        rt.resetReplay(r.data);
                        this._detectAgentFromStream(r.id, r.data);
                        this._pollDirty.add(r.id);
                    }
                }
            }
            // HELLO fires on a genuine page load AND on every transparent WS
            // auto-reconnect (sleep/flaky wifi). On reconnect this.activeId is
            // already set, so KEEP the tab the user is viewing instead of
            // jumping to the session-global activeId (which another device may
            // have moved). Only a fresh load (activeId still null) adopts the
            // server's last-viewed tab.
            this._orgReconcile(tabs);
            const keepLocal = this.activeId != null && tabs.some(t => t.id === this.activeId);
            // A fresh load skips a tab this device archived (it can still be opened from the tab manager).
            const target = keepLocal ? this.activeId
                : (activeId && tabs.some(t => t.id === activeId) && !this._isTabArchived(activeId)) ? activeId
                : (this._displayOrder()[0] ?? tabs[0].id);
            this._activate(target, { background: true });
            // Tell the PTY what width we actually ended up at. _activate's
            // fitNow goes through the debounced _onResize (60ms) — good for
            // drag bursts but too slow here: the first prompt the server
            // paints after reload would be at its old cols. Send now so
            // the user's next command lines up with the measured grid.
            // A reconnect gets a FRESH socket, and the server tracks desired
            // sizes per socket — so everything we told the old one is gone.
            this._sentSize = null;
            const rt = this.tabs.get(target);
            // The size we REQUEST is what this window measured, not the grid
            // we adopted — reporting the adopted minimum back would ratchet it
            // down a little further every time.
            if (rt && rt._opened) {
                const want = rt._desired || { cols: rt.term.cols, rows: rt.term.rows };
                this._broadcastSize(want.cols, want.rows);
            }
            this._syncTabsUI(tabs);
            // Run agent status detection after HELLO so colors are correct
            // on first load — force a detection pass on all stream buffers
            // (the throttle would have skipped most tabs during replay).
            setTimeout(() => {
                if (this._streamBuf) {
                    for (const [tid] of this._streamBuf) {
                        this._detectAgentFromStream(tid, '', true);
                    }
                }
                this._pollAgentStatus();
                // Authoritative seed for every tab (incl. ones never opened).
                this._pullServerStatus();
            }, 300);
        } else {
            // First connect with no existing tabs: this device is creating the
            // session's only tab. No intent needed — the ensuing snapshot has
            // activeId still null locally, so the initial-load branch focuses
            // the sole new tab.
            this.bridge.input(INPUT_KIND.NEW_TAB, this._sendSize());
        }
    }

    // A background tab's scrollback, streamed one frame per tab right after
    // HELLO (the active tab's scrollback rides inline with HELLO). Same handling
    // as a HELLO replay entry — queue-until-fit rather than the live term-data
    // path, so absolute-column escapes in the scrollback don't land at 80×24
    // before the tab is sized. Flush immediately if it's the tab on screen.
    _onReplay({ id, data }) {
        if (id == null || typeof data !== 'string') return;
        const rt = this.tabs.get(id);
        if (!rt) return;
        rt.resetReplay(data);
        this._detectAgentFromStream(id, data);
        this._pollDirty.add(id);
        if (id === this.activeId) rt.flushPendingReplay();
    }

    _onSnapshot({ tabs, activeId, graveyard, connectedDevices }) {
        this._updateGraveyard(graveyard);
        if (!Array.isArray(tabs)) return;
        const known = new Set(tabs.map(t => t.id));
        for (const id of Array.from(this.tabs.keys())) if (!known.has(id)) this._removeTab(id);
        for (const t of tabs) { this._ensureTab(t.id, t.title); if (t.mem != null) this._tabMem.set(t.id, t.mem); if (t.cwd) this._tabCwd.set(t.id, t.cwd); }
        // Snapshot is the authoritative order: a MOVE_TAB from this client, or
        // from another device sharing the session, must reorder the local tab
        // bar. _ensureTab only appends new ids, so adopt the snapshot order.
        this.order = tabs.map(t => t.id);
        this._orgReconcile(tabs);
        this._syncTabsUI(tabs);
        // Per-device active tab: do NOT follow the session-global activeId on
        // routine snapshots. Adopt it only when (a) this is effectively initial
        // load — local activeId is still null, so there is nothing to disturb —
        // or (b) this device just sent NEW_TAB/RESTORE_TAB and this snapshot
        // names the genuinely new tab (an id absent from the set we captured
        // when we acted). Matching the NEW id rather than "any valid activeId"
        // means a racing cwd-poll/device-count/foreign-switch snapshot carrying
        // the old-but-still-valid activeId cannot burn the intent.
        const serverActiveValid = !!(activeId && this.tabs.has(activeId));
        if (this.activeId == null) {
            // Fresh page / reload: restore the last-viewed tab.
            this._adoptNewTabIds = null;
            const initial = serverActiveValid && !this._isTabArchived(activeId) ? activeId : (this._displayOrder()[0] ?? (tabs[0] ? tabs[0].id : null));
            if (initial && initial !== this.activeId) this._activate(initial, { background: true });
        } else if (this._adoptNewTabIds && serverActiveValid && !this._adoptNewTabIds.has(activeId)) {
            // This device created/restored a tab and this is its new id — focus it.
            this._adoptNewTabIds = null;
            if (activeId !== this.activeId) this._activate(activeId);
        } else if (!this.tabs.has(this.activeId)) {
            // The tab we were viewing disappeared from the snapshot (closed,
            // possibly by another device): fall back locally to the first tab.
            const fallback = this._displayOrder()[0] ?? (tabs[0] ? tabs[0].id : null);
            if (fallback) this._activate(fallback, { background: true }); else this.activeId = null;
        }
        this._updateDeviceCount(connectedDevices);
        // Run the full agent-status scan once, on the first snapshot, so
        // colors are right on initial load. Later snapshots fire on every
        // cwd/title change and carry NO terminal bytes, so a full N-tab regex
        // sweep here finds nothing the 500ms dirty-gated _pollCtxLines loop
        // won't already catch — and it defeats that dirty gate.
        if (!this._didInitialStatusScan) {
            this._didInitialStatusScan = true;
            setTimeout(() => this._pollAgentStatus(), 150);
        }
    }

    _updateDeviceCount(count) {
        const el = $('#status-devices');
        if (!el) return;
        if (count == null || count < 2) {
            el.style.display = 'none';
            return;
        }
        el.style.display = '';
        const key = count === 1 ? 'status.devices_one' : 'status.devices_other';
        el.textContent = tr(key, { n: count });
        el.setAttribute('data-i18n', key);
        el.setAttribute('data-i18n-vars', JSON.stringify({ n: count }));
    }

    // A tab is "live" (parses straight into xterm) only when its terminal is
    // actually on screen — its container carries .active (the active tab in
    // tabs view, or the expanded tile). Everything else buffers and replays on
    // switch. The .active class is the single source of truth across all views.
    _isLiveTab(id) {
        if (this._noVirtualize) return true;
        const rt = this.tabs.get(id);
        return !!(rt && rt.container && rt.container.classList.contains('active'));
    }

    _onTermData({ id, data }) {
        const _s0 = PERF.on ? performance.now() : 0;
        if (PERF.on) pstream(data ? data.length : 0);
        const t = this.tabs.get(id);
        if (t) {
            // Activity sort: when this tab last printed anything (re-sort is throttled).
            this._orgLastOut.set(id, Date.now());
            if (this._org.sort === 'activity') this._orgResortSoon();
            // Virtualization: only the on-screen terminal parses live into xterm;
            // hidden tabs buffer the raw bytes and catch up via flushPendingReplay
            // on switch — so many sessions run ~1 live ANSI parser, not N. Status
            // and ctx% still update from the raw stream (below), so background tab
            // colours/preview stay live without parsing the full grid.
            if (this._isLiveTab(id)) {
                const w0 = PERF.on ? performance.now() : 0;
                t.write(data);
                if (PERF.on) ptime('xterm write', w0);
            } else {
                const q0 = PERF.on ? performance.now() : 0;
                t.queueReplay(data);
                if (PERF.on) ptime('buffer bg', q0);
            }
        }
        // Extract OSC 0/2 title sequences from the raw stream. xterm.js's
        // onTitleChange can miss titles when data arrives in chunks that split
        // the escape sequence, so always parse here as the primary source.
        // Only pay the OSC-title scan when an OSC sequence is actually present
        // (or we're mid-sequence from a prior chunk) — skips a regex + string
        // concat on the vast majority of output chunks across all tabs.
        if (t && (data.indexOf('\x1b]') !== -1 || (this._oscBuf && this._oscBuf.get(id)))) {
            if (!this._oscBuf) this._oscBuf = new Map();
            let buf = (this._oscBuf.get(id) || '') + data;
            const m = buf.match(/\x1b\](?:0|2);([^\x07\x1b]*?)(?:\x07|\x1b\\)/);
            if (m && m[1]) {
                this.bridge.input(INPUT_KIND.SET_TITLE, { id, title: m[1] });
                buf = buf.slice(buf.indexOf(m[0]) + m[0].length);
            }
            // Keep trailing partial OSC (starts with \x1b] but no terminator yet)
            const partial = buf.match(/\x1b\](?:0|2);[^\x07\x1b]*$/);
            this._oscBuf.set(id, partial ? partial[0] : '');
        }
        const _d0 = PERF.on ? performance.now() : 0;
        this._detectAgentFromStream(id, data);
        this._detectDevServer(id, data);
        if (PERF.on) ptime('detectors', _d0);
        this._pollDirty.add(id);   // new output → re-scan status/context next tick
        // Throttle stdout cue per-tab so heavy output from one shell doesn't
        // gun-machine the speakers, but two tabs streaming in parallel can
        // still overlap into the Web Audio mixer like crossfire. The tab id
        // is passed through to the engine so its own per-source throttle
        // stays scoped too — a single scalar there would clip the second
        // tab's voice even after our 180ms gate let it through.
        const now = performance.now();
        const last = this._lastStdoutCue.get(id) || 0;
        if (now - last > 180) {
            this._lastStdoutCue.set(id, now);
            this.audio.play('stdout', 'tab' + id);
        }
        if (PERF.on) ptime('stream total', _s0);
    }

    // Many tabs' output, coalesced by the daemon into one frame (see
    // server/src/termBatch.js). Unrolled here rather than re-emitted as N
    // separate DOM events, because the whole point of the batch is to stop
    // paying a fixed per-message cost once per chunk per agent.
    _onTermBatch({ items }) {
        if (!Array.isArray(items)) return;
        for (const it of items) {
            if (it && it.id != null) this._onTermData(it);
        }
    }

    // The daemon's answer to "how big is this tab's PTY really". It is the grid
    // every attached viewer can render — the minimum across them — and it is
    // the ONLY number the emulator may draw at. Rendering at our own measured
    // width while the PTY believes it has more columns is the whole left-hand
    // corruption bug: the agent's lines come back too long, xterm soft-wraps
    // them, and the overflow lands on top of the next row's first columns.
    _onTermSize({ id, cols, rows }) {
        if (id == null || !(cols > 1) || !(rows > 1)) return;
        const rt = this.tabs.get(id);
        if (!rt) return;
        rt.adoptGrid(cols, rows);
    }

    _onTermExit({ id, code }) {
        const t = this.tabs.get(id);
        if (t) t.write(`\r\n\x1b[2m${tr('tab.exited', { code })}\x1b[0m\r\n`);
        this.audio.play(code === 0 ? 'info' : 'alarm');
    }

    _ensureTab(id, title) {
        const existing = this.tabs.get(id);
        if (existing) {
            // Server owns titles — it follows cwd changes and applies the
            // -N disambiguation suffix. Adopt whatever the snapshot says so
            // a later _syncTabsUI() call with no list argument doesn't fall
            // back to a stale cached title.
            if (title && existing.title !== title) existing.title = title;
            return existing;
        }
        const rt = new TabRuntime(id, title);
        rt._pdfAction = pdfAction(rt.container, () => rt.term, () =>
            apiUrl(this.backend || CFG._resolvedBackend || location.origin, CFG._resolvedToken, '/preview/6083/api/pdf'));
        rt.onHistory = () => this.contextPanel?.openConversation(id);
        rt.onReadback = delta => this.contextPanel?.openConversation(id, {
            host: rt.container, delta,
            live: () => { rt.scrollToBottom(); this._focusTerm(rt); },
        });
        this.termsEl.appendChild(rt.container);
        rt.attach(
            data => { this.bridge.input(INPUT_KIND.TERM_KEYS, { id, text: data }); this._orgTouch(id); },
            (cols, rows) => this.bridge.input(INPUT_KIND.TERM_RESIZE, { id, cols, rows, hidden: this._notLooking() }),
            t => this.bridge.input(INPUT_KIND.SET_TITLE, { id, title: t }),
        );
        this.tabs.set(id, rt);
        this.order.push(id);
        this._broadcastSizeSoon();   // a tab spawned elsewhere starts at OUR width
        return rt;
    }

    _removeTab(id) {
        const t = this.tabs.get(id);
        if (!t) return;
        t.dispose();
        this.tabs.delete(id);
        this.order = this.order.filter(x => x !== id);
        // Drop per-tab detector state so a reused id starts fresh and any
        // pending status transition timer doesn't fire against a dead tab.
        const det = this._agentBuf.get(id);
        if (det && det.pending) clearTimeout(det.pending);
        this._agentBuf.delete(id);
        this._agentStatus.delete(id);
        this._agentModel.delete(id);
        this._agentKind.delete(id);
        this._agentEffort.delete(id);
        this._lastStdoutCue.delete(id);
        this._ctxPct.delete(id);
        this._previewUrls.delete(id);
        this._previewVisible.delete(id);
        this._orgLastOut.delete(id);
        if (this.activeId === id) {
            const next = this._displayOrder()[0] ?? this.order[0];
            if (next) this._activate(next, { background: true }); else this.activeId = null;
        }
    }

    // Give the visible terminal the caret when focusPolicy allows it (desktop,
    // or a touch screen with a hardware keyboard). When it does not, a caret
    // left in a terminal that is now hidden is let go, or the next keys would
    // land in a tab nobody can see.
    _focusTerm(rt) {
        if (this._browserWorkspace?.visible) return;
        if (!rt || maybeFocus(rt)) return;
        const a = document.activeElement;
        if (a && a.closest && a.closest('.xterm') && !rt.container.contains(a)) {
            try { a.blur(); } catch (_) {}
        }
    }

    // Web tabs share navigation, never the numeric session ids used by the daemon.
    _activate(id, { background = false } = {}) {
        const web = this._browserWorkspace;
        if (typeof id === 'string' && id.startsWith('web-')) { web?.select(id); return; }
        if (!background) web?.hide(false);
        const switching = this.activeId !== id && this.activeId != null;
        const prevId = this.activeId;
        const sameTab = this.activeId === id;
        this.activeId = id;
        if (!sameTab) this._orgTouch(id, true);
        if (this.viewMode === 'chat') {
            // In CHAT mode the top tab strip selects which agent you're messaging;
            // skip painting/focusing the terminal hidden under the chat overlay.
            if (!sameTab) this.bridge.input(INPUT_KIND.SWITCH_TAB, { id });
            this._syncTabsUI();
            this._chatUnread = 0;
            this._renderChatHead();
            this._renderChat();
            this._renderChatStatus();
            this._updateChatBtn();
            if (!web?.visible) maybeFocus(this._chatInput);
            if (switching) this.audio.play('panels');
            return;
        }
        if (this.viewMode === 'meeting') {
            // Same reason as CHAT above: the meeting overlay sits over .terms,
            // and .term only paints with .active — so painting/focusing the tab
            // underneath would steal the keyboard from the room composer and
            // leave the user typing into an invisible terminal. The room is not
            // tab-scoped at all, so there is nothing here to re-render.
            if (!sameTab) this.bridge.input(INPUT_KIND.SWITCH_TAB, { id });
            this._syncTabsUI();
            if (switching) this.audio.play('panels');
            return;
        }
        if (this.viewMode === 'tiles') {
            this._openTileTerminal(id);
        } else {
            for (const [tid, rt] of this.tabs) {
                rt.container.classList.toggle('active', tid === id);
                // The GPU context follows the visible terminal — see
                // TabRuntime.attachRenderer for why there is only ever one.
                if (tid !== id) rt.detachRenderer();
            }
            const rt = this.tabs.get(id);
            if (rt) {
                rt.fitNow();
                rt.attachRenderer();
                this._paintRendererStatus();
                rt.flushPendingReplay();
                rt.followOnShow();
                this._focusTerm(rt);
                // flushPendingReplay paints the grid without going through
                // _onTermData, so seed the dirty flag to re-scan ctx%/status on
                // the next tick instead of waiting for the ~8s full sweep.
                this._pollDirty.add(id);
            }
        }
        if (!sameTab) this.bridge.input(INPUT_KIND.SWITCH_TAB, { id });
        this._syncTabsUI();
        if (switching && this.viewMode !== 'tiles') this.audio.play('panels');
        // Sync preview pane: hide the previous tab's pane, show new tab's if open.
        if (switching && prevId != null) this._syncPreviewPaneVisibility(prevId, false);
        if (!sameTab) this._syncPreviewPaneVisibility(id, !!this._previewVisible.get(id));
    }

    _syncTabsUI(list) {
        const all = list || this.order.map(id => ({ id, title: (this.tabs.get(id) || {}).title }));
        // The strip shows the organizer's view: archived tabs left out, the
        // rest in the chosen sort (manual = the server's order, untouched).
        const byId = new Map(all.map(t => [t.id, t]));
        const tabs = this._displayOrder().filter(id => byId.has(id)).map(id => byId.get(id));
        this._paintTabManagerBtn();
        // agentStatus is intentionally NOT folded into this signature: status
        // changes are applied as a targeted data-agent attribute swap in
        // _setStatus, so including it here would rebuild all N tab buttons on
        // every working↔done flip. Only structural changes (set/title/active)
        // bust the row cache.
        const web = this._browserWorkspace;
        const selected = web.selectedId ?? this.activeId;
        const signature = tabs.map(t => `${t.id}:${t.title || ''}:${this._agentKind.get(t.id) || ''}:${this._agentModel.get(t.id) || ''}:${this._agentEffort.get(t.id) || ''}`).join('|') + '#' + (selected || 0) + '#' + this._org.sort + '#' + all.length + '#' + web.revision;
        if (signature === this._tabsUISig) return;
        // Rebuilding the row is the biggest single task this page runs: every
        // tab button torn down and rebuilt, twenty-two of them. That is fine
        // when it follows your own click, and badly placed when it lands on top
        // of a keystroke. If input is already waiting, let it through and come
        // straight back — ONCE, so a machine that is never quiet still gets its
        // tab row.
        if (inputPending() && !this._tabsUIDeferred) {
            this._tabsUIDeferred = true;
            setTimeout(() => { this._tabsUIDeferred = false; this._syncTabsUI(list); }, 0);
            return;
        }
        this._tabsUIDeferred = false;
        this._tabsUISig = signature;
        const count = all.length + web.pages.length;
        const tabsEl = $('#status-tabs');
        const tabsKey = count === 1 ? 'status.tabs_one' : 'status.tabs_other';
        tabsEl.textContent = tr(tabsKey, { n: count });
        tabsEl.setAttribute('data-i18n', tabsKey);
        tabsEl.setAttribute('data-i18n-vars', JSON.stringify({ n: count }));
        if (this._tabMgr) this._renderTabManager();
        // replaceChildren destroys the old tab buttons, which resets the
        // tab row's scrollLeft to 0. Snapshot + restore so that a status
        // color change or a title update doesn't slam the row back to the
        // first tab while the user is looking at the end of a long list.
        const savedScrollLeft = this.tabsEl.scrollLeft;
        this.tabsEl.replaceChildren(...tabs.map(t => {
            const label = el('span', {
                // No own title: hovering the label falls through to the tab
                // button's richer tooltip (memory + context + rename hint).
                class: 'tab-label',
                text: t.title || tr('tab.default', { id: t.id }),
            });
            // Dim second line: a live peek at this tab's last output line so
            // tabs with default / near-identical titles are still tellable
            // apart. Updated in place by _updateTabPreview (no row rebuild).
            const sub = el('span', { class: 'tab-sub', text: this._tabPreview(t.id) });
            // Preview toggle button — only visible when a dev-server URL has
            // been detected for this tab (CSS gates on [data-has-preview]).
            const previewUrl = this._previewUrls.get(t.id);
            const previewActive = !!this._previewVisible.get(t.id);
            const pvBtn = el('button', {
                class: 'tab-preview-btn' + (previewActive ? ' preview-on' : ''),
                title: previewUrl ? `Toggle preview  ${previewUrl}` : 'Toggle preview',
                'data-preview-id': String(t.id),
                onclick: (e) => { e.stopPropagation(); this._togglePreviewPane(t.id); },
            }, ['⧉']);
            const main = el('span', { class: 'tab-main' }, [label, sub, pvBtn]);
            const dot = this._makeCtxBar(this._ctxPct.get(t.id) || 0, t.id);
            const modelBadge = this._makeModelBadge(t.id);
            const effortBadge = this._makeEffortBadge(t.id);
            // No group chip here: the auto-group is the cwd folder name, which
            // just duplicated the (folder-named) title on most tabs. Groups
            // still show in the tiles + manager views. Rename is dblclick or
            // right-click anywhere on the tab.
            const x = el('span', { class: 'x', text: '×', onclick: (e) => {
                e.stopPropagation();
                this._requestCloseTab(t.id);
            }});
            const root = el('button', {
                class: 'tab' + (t.id === selected ? ' active' : ''),
                title: this._tabTooltip(t.id, t.title),
                'data-agent': this._displayAgent(t.id),
                'data-tab-id': String(t.id),
                'data-has-preview': previewUrl ? '1' : null,
                // Drag reorders the MANUAL order, so it is off while a sort is on.
                draggable: this._org.sort === 'manual' ? 'true' : 'false',
                onclick: () => this._activate(t.id),
                ondblclick: (e) => { e.preventDefault(); this._promptRename(t.id, t.title); },
                oncontextmenu: (e) => { e.preventDefault(); this._promptRename(t.id, t.title); },
            }, [dot, main, modelBadge, effortBadge, x].filter(Boolean));
            this._attachTabDrag(root, t.id);
            this._attachTabLongPress(root, t.id);
            return root;
        }), ...web.tabNodes());
        this.tabsEl.scrollLeft = savedScrollLeft;
        // Only pull the active tab into view when the active *id* actually
        // changed — scrolling on every status/title re-render is what was
        // snapping the row left. We compare against the last id we scrolled
        // for, not this.activeId, because activeId can stay the same across
        // many _syncTabsUI calls.
        if (selected != null && this._lastScrolledActiveId !== selected) {
            this._lastScrolledActiveId = selected;
            const activeNode = this.tabsEl.querySelector('.tab.active');
            if (activeNode && typeof activeNode.scrollIntoView === 'function') {
                try { activeNode.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'auto' }); } catch (_) {}
            }
        }
        this._installTabsDrop();
        if (this.viewMode === 'tiles') this._renderTiles();
    }

    // ── Tab organizer: search · sort · archive ───────────────────────────
    // Per-device view state (see /m/tabOrganizer.js). Sort and archive only
    // change what this browser shows — never a CLOSE_TAB or MOVE_TAB.
    _orgStorage() { try { return window.localStorage; } catch (_) { return null; } }

    // The same backend identity deviceHistory keys by, so each daemon paired
    // into this browser keeps its own archive.
    _orgKey() { return (window.__SOA_WEB__ || {})._resolvedBackend || (typeof location !== "undefined" ? location.origin : "local"); }

    _orgSaveSoon() {
        if (this._orgSaveTimer) return;
        this._orgSaveTimer = setTimeout(() => {
            this._orgSaveTimer = null;
            saveTabOrg(this._orgStorage(), this._org);
        }, 1000);
    }

    _isTabArchived(id) { return isArchived(this._org, this._orgKey(), id); }

    // Live tabs this device has archived (an entry whose tab is gone waits for reconcile).
    _archivedTabIds() { return this.order.filter(id => this._isTabArchived(id)); }

    // Tab ids can change across a daemon restart; move archive entries onto the live tabs.
    _orgReconcile(tabs) {
        const live = tabs.map(t => ({ id: t.id, title: t.title || '', cwd: t.cwd || this._tabCwd.get(t.id) || '' }));
        if (reconcileTabOrg(this._org, this._orgKey(), live)) saveTabOrg(this._orgStorage(), this._org);
    }

    // The order the strip shows: manual order minus archived tabs, then sorted.
    // A sorted view is cached and only re-sorted when a user action marks it
    // stale or the throttled _orgResortSoon runs, so tabs don't jump on every
    // byte of output.
    _displayOrder() {
        const key = this._orgKey();
        const arch = archivedIds(this._org, key);
        const ids = this.order.filter(id => !arch.has(String(id)));
        if (this._org.sort === 'manual') { this._orgView = null; return ids; }
        const prev = this._orgView;
        if (!this._orgStale && prev && prev.length === ids.length) {
            const have = new Set(prev);
            if (ids.every(id => have.has(id))) return prev.slice();
        }
        this._orgStale = false;
        this._orgView = sortIds(ids, this._org.sort, {
            activityOf: id => this._orgLastOut.get(id) || 0,
            usedOf: id => lastUsed(this._org, key, id),
        });
        return this._orgView.slice();
    }

    // Background re-sort: at most every 10 s, and never while the pointer is
    // over the tab strip or a drag is in flight — it waits for the pointer to leave.
    _orgResortSoon() {
        if (this._orgResortTimer || this._org.sort === 'manual') return;
        const wait = Math.max(0, 10000 - (Date.now() - (this._orgResortAt || 0)));
        this._orgResortTimer = setTimeout(() => {
            this._orgResortTimer = null;
            if (this._org.sort === 'manual') return;
            if (this._dragId != null || this._tileDragId != null || this.tabsEl.matches(':hover')) {
                this._orgResortAt = Date.now() - 8000;   // look again in ~2 s
                this._orgResortSoon();
                return;
            }
            this._orgResortAt = Date.now();
            const before = (this._orgView || []).join(',');
            this._orgStale = true;
            if (this._displayOrder().join(',') !== before) this._syncTabsUI();
        }, wait);
    }

    // Last used: switching to a tab always counts; typing counts at most every 15 s.
    _orgTouch(id, force) {
        if (!this._org) return;
        const key = this._orgKey(), now = Date.now();
        if (!force && now - lastUsed(this._org, key, id) < 15000) return;
        markUsed(this._org, key, id, now);
        this._orgSaveSoon();
        if (this._org.sort === 'recent') this._orgResortSoon();
    }

    _setTabSort(mode) {
        if (!SORT_MODES.includes(mode) || mode === this._org.sort) return;
        this._org.sort = mode;
        saveTabOrg(this._orgStorage(), this._org);
        this._orgStale = true;
        this._syncTabsUI();
        this.audio.play('panels');
    }

    // Archive hides a tab from this device's strip; its PTY and agent keep running.
    _setTabArchived(id, on) {
        const rt = this.tabs.get(id);
        if (!rt || on === this._isTabArchived(id)) return;
        if (on && id === this.activeId) {
            // Step off it first: the next tab along the strip, else the one before.
            const shown = this._displayOrder();
            const i = shown.indexOf(id);
            const next = shown[i + 1] ?? shown[i - 1];
            if (next != null) this._activate(next, { background: true });
        }
        setArchived(this._org, this._orgKey(), { id, cwd: this._tabCwd.get(id) || '', title: rt.title || '' }, on);
        saveTabOrg(this._orgStorage(), this._org);
        this._orgStale = true;
        this._syncTabsUI();
        this.audio.play('panels');
    }

    _paintTabManagerBtn() {
        const btn = $('#tab-manager');
        if (!btn) return;
        const n = this._archivedTabIds().length;
        const badge = btn.querySelector('.tab-manager-badge');
        if (badge) { badge.hidden = n === 0; badge.textContent = n > 99 ? '99+' : String(n); }
        btn.setAttribute('aria-label', n ? `Find, sort and archive tabs — ${n} archived` : 'Find, sort and archive tabs');
    }

    _toggleTabManager() {
        if (this._tabMgr) this._closeTabManager(); else this._openTabManager();
    }

    // Popover anchored under the topbar button: search, sort, the tabs on the
    // strip, then the archived ones. Rebuilt in place whenever the strip changes.
    _openTabManager() {
        const btn = $('#tab-manager');
        if (!btn || this._tabMgr) return;
        const input = el('input', {
            class: 'tabmgr-search', type: 'search', placeholder: 'Search tabs',
            'aria-label': 'Search tabs by name, folder or #number',
            autocomplete: 'off', spellcheck: 'false',
        });
        const sortRow = el('div', { class: 'tabmgr-sort', role: 'radiogroup', 'aria-label': 'Sort tabs' },
            SORT_MODES.map(mode => el('button', {
                type: 'button', role: 'radio', 'data-sort': mode, title: SORT_HINTS[mode],
                text: SORT_LABELS[mode], onclick: () => this._setTabSort(mode),
            })));
        const list = el('div', { class: 'tabmgr-list' });
        const panel = el('div', { class: 'tabmgr', id: 'tab-manager-panel', role: 'dialog', 'aria-label': 'Tabs' },
            [el('div', { class: 'tabmgr-head' }, [input, sortRow]), list]);
        const m = this._tabMgr = { btn, panel, input, sortRow, list, hl: 0, rows: [], archOpen: null };
        input.addEventListener('input', () => { m.hl = 0; this._renderTabManager(); });
        panel.addEventListener('keydown', (e) => this._tabMgrKey(e));
        m.onDown = (e) => { if (!panel.contains(e.target) && !btn.contains(e.target)) this._closeTabManager(); };
        m.onResize = () => this._placeTabManager();
        document.addEventListener('pointerdown', m.onDown, true);
        window.addEventListener('resize', m.onResize);
        document.body.appendChild(panel);
        btn.setAttribute('aria-expanded', 'true');
        this._placeTabManager();
        this._renderTabManager();
        input.focus();
        this.audio.play('panels');
    }

    _closeTabManager(refocus) {
        const m = this._tabMgr;
        if (!m) return;
        this._tabMgr = null;
        document.removeEventListener('pointerdown', m.onDown, true);
        window.removeEventListener('resize', m.onResize);
        m.panel.remove();
        m.btn.setAttribute('aria-expanded', 'false');
        if (refocus) this._focusTerm(this.tabs.get(this.activeId));
    }

    _placeTabManager() {
        const m = this._tabMgr;
        if (!m) return;
        const r = m.btn.getBoundingClientRect();
        const w = Math.min(380, window.innerWidth - 16);
        m.panel.style.top = Math.round(r.bottom + 6) + 'px';
        m.panel.style.left = Math.round(Math.max(8, Math.min(r.left, window.innerWidth - w - 8))) + 'px';
    }

    _renderTabManager() {
        const m = this._tabMgr;
        if (!m) return;
        const key = this._orgKey();
        const q = m.input.value;
        const info = (id) => {
            const rt = this.tabs.get(id);
            return { id, title: (rt && rt.title) || tr('tab.default', { id }), cwd: this._tabCwd.get(id) || '' };
        };
        const web = this._browserWorkspace;
        const selected = web.selectedId ?? this.activeId;
        const shown = this._displayOrder().map(info).filter(t => tabMatches(q, t));
        for (const page of web.pages) {
            const item = web.finderItem(page);
            if (tabMatches(q, item)) shown.push(item);
        }
        const arch = this._archivedTabIds()
            .sort((a, b) => archivedAt(this._org, key, b) - archivedAt(this._org, key, a))
            .map(info);
        const archHits = arch.filter(t => tabMatches(q, t));
        for (const b of m.sortRow.children) b.setAttribute('aria-checked', b.dataset.sort === this._org.sort ? 'true' : 'false');
        // A search always shows its archived matches; otherwise a long archive starts folded.
        const archOpen = q.trim() ? true : (m.archOpen ?? (arch.length <= 5 || shown.length === 0));
        m.rows = [];
        const row = (t, archived) => {
            const used = t.web ? 0 : lastUsed(this._org, key, t.id);
            const open = el('button', {
                type: 'button', class: 'tabmgr-open',
                title: (archived ? 'Restore and switch to this tab' : 'Switch to this tab') + (t.cwd ? '\n' + t.cwd : ''),
                onclick: () => this._tabMgrPick(t.id, archived),
            }, [
                el('span', { class: 'tabmgr-title' }, this._tabMgrMark(t.title, q)),
                el('span', { class: 'tabmgr-time', title: used ? 'Last used' : null, text: t.web ? 'Web' : agoText(used) }),
                t.cwd ? el('span', { class: 'tabmgr-cwd' }, this._tabMgrMark(this._shortCwd(t.cwd), q)) : null,
            ]);
            const act = (label, title, fn) => el('button', { type: 'button', class: 'tabmgr-act', title, text: label, onclick: fn });
            const node = el('div', {
                class: 'tabmgr-row' + (archived ? ' archived' : '') + (t.id === selected ? ' current' : ''),
                'data-agent': t.web ? null : this._displayAgent(t.id),
            }, t.web ? [
                open,
                act('Rename', 'Rename web tab', () => { this._closeTabManager(false); web.rename(t.web); }),
            ] : archived ? [
                open,
                act('Open', 'Restore this tab and switch to it', () => this._tabMgrPick(t.id, true)),
                act('Restore', 'Put this tab back on the strip', () => { this._setTabArchived(t.id, false); m.input.focus(); }),
            ] : [
                open,
                act('Archive', 'Hide this tab from the strip. It keeps running — restore it any time.', () => this._tabMgrArchive(node, t.id)),
            ]);
            m.rows.push({ id: t.id, archived, node });
            return node;
        };
        const kids = shown.map(t => row(t, false));
        if (!shown.length && (q.trim() ? !archHits.length : true)) {
            kids.push(el('p', { class: 'tabmgr-empty', text: q.trim() ? `No tabs match “${q.trim()}”` : arch.length ? 'Every tab is archived' : 'No tabs open' }));
            if (q.trim()) kids.push(el('p', { class: 'tabmgr-hint', text: 'Search looks at names, folders and #numbers.' }));
        }
        const archList = q.trim() ? archHits : arch;
        if (archList.length) {
            const head = el('button', {
                type: 'button', class: 'tabmgr-arch-head', 'aria-expanded': archOpen ? 'true' : 'false',
                onclick: () => { m.archOpen = !archOpen; this._renderTabManager(); },
            }, [el('span', { text: `Archived (${archList.length})` }), el('span', { class: 'tabmgr-chev', 'aria-hidden': 'true' })]);
            kids.push(el('div', { class: 'tabmgr-arch' }, [head, ...(archOpen ? archList.map(t => row(t, true)) : [])]));
        }
        m.list.replaceChildren(...kids);
        m.hl = Math.max(0, Math.min(m.hl, m.rows.length - 1));
        this._tabMgrPaintHl();
    }

    _tabMgrPaintHl(scroll) {
        const m = this._tabMgr;
        if (!m) return;
        m.rows.forEach((r, i) => r.node.classList.toggle('hl', i === m.hl));
        const cur = m.rows[m.hl];
        if (scroll && cur) cur.node.scrollIntoView({ block: 'nearest' });
    }

    _tabMgrKey(e) {
        const m = this._tabMgr;
        if (!m) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this._closeTabManager(true); return; }
        if (e.target === m.input && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            if (m.rows.length) m.hl = (m.hl + (e.key === 'ArrowDown' ? 1 : -1) + m.rows.length) % m.rows.length;
            this._tabMgrPaintHl(true);
        } else if (e.target === m.input && e.key === 'Enter') {
            e.preventDefault();
            const cur = m.rows[m.hl];
            if (cur) this._tabMgrPick(cur.id, cur.archived);
        } else if (e.target !== m.input && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== ' ') {
            m.input.focus();   // type-to-search from any row; the key lands in the field
        }
        // Keep the strip's arrow/digit shortcuts from firing behind the popover.
        if (!e.ctrlKey && !e.metaKey && !e.altKey) e.stopPropagation();
    }

    _tabMgrPick(id, archived) {
        if (archived) this._setTabArchived(id, false);
        this._closeTabManager();
        this._activate(id);
    }

    _tabMgrArchive(node, id) {
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        node.classList.add('leaving');
        setTimeout(() => {
            this._setTabArchived(id, true);
            if (this._tabMgr) this._tabMgr.input.focus();
        }, reduce ? 0 : 160);
    }

    // Matched words marked in the accent colour as you type.
    _tabMgrMark(text, q) {
        const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length || !text) return [text || ''];
        const low = text.toLowerCase();
        const hit = new Array(text.length).fill(false);
        for (const w of words) {
            for (let i = low.indexOf(w); i !== -1; i = low.indexOf(w, i + 1)) hit.fill(true, i, i + w.length);
        }
        const out = [];
        for (let i = 0; i < text.length;) {
            let j = i;
            while (j < text.length && hit[j] === hit[i]) j++;
            out.push(hit[i] ? el('mark', { text: text.slice(i, j) }) : text.slice(i, j));
            i = j;
        }
        return out;
    }

    _shortCwd(cwd) {
        let p = String(cwd || '').replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
        if (p.length > 46) {
            const parts = p.split('/');
            while (parts.length > 2 && parts.join('/').length > 44) parts.shift();
            p = '…/' + parts.join('/');
        }
        return p;
    }

    // Context consumption at a glance: green (healthy) → yellow → red (near full).
    _ctxColor(pct) {
        // Use the teal accent palette so context% is visually distinct from
        // agent-status colors (green=working, orange=done, red=attention).
        // Orange and red still signal "getting full" but don't clash.
        if (pct >= 90) return 'var(--soa-red)';
        if (pct >= 70) return 'var(--soa-orange)';
        if (pct >= 40) return 'var(--soa-accent)';
        return 'var(--soa-accent-dim)';
    }

    // Context as a vertical fuel-gauge: a thin full-height bar that fills from
    // the bottom by consumption %, colored green→yellow→red. Narrower than the
    // old circular pie (reclaims tab-row width) and uses the full tab height, so
    // the reading is legible at a glance instead of a 10px dot.
    _makeCtxBar(pct, tabId) {
        const color = this._ctxColor(pct);
        const span = el('span', {
            class: 'ctx-bar',
            title: pct > 0 ? `Context: ${pct}%\nClick for details` : 'Context: —',
            onclick: (e) => { e.stopPropagation(); this._showCtxModal(tabId, pct); }
        });
        // Fill the bottom pct% with the health color; hard stop so it reads as a
        // bar level rather than a fade. Empty → just the faint track.
        span.style.background = pct <= 0
            ? 'var(--soa-line-soft)'
            : `linear-gradient(to top, ${color} ${pct}%, rgba(255,255,255,0.15) ${pct}%)`;
        return span;
    }

    _updateCtxBar(id, pct) {
        const node = this.tabsEl.querySelector(`[data-tab-id="${CSS.escape(String(id))}"] .ctx-bar`);
        if (!node) { if (this._isTabArchived(id)) return; this._tabsUISig = null; this._syncTabsUI(); return; }
        node.replaceWith(this._makeCtxBar(pct, id));
    }

    // A compact, tier-colored pill showing which model a session runs — for
    // at-a-glance fleet management. Color encodes the model TIER only; session
    // STATUS stays on the tab border + ctx-bar, so the two never collide.
    _makeModelBadge(id) {
        const badge = modelBadge({ agent: this._agentKind.get(id), model: this._agentModel.get(id) });
        if (!badge) return null;
        return el('span', {
            class: 'tab-model',
            'data-tier': badge.tier,
            'data-agent': badge.agent,
            title: badge.title,
            'aria-label': badge.title,
            text: badge.label,
        });
    }

    // Effort level, parsed from the Claude Code footer ("◉ xhigh · /effort" /
    // "/effort ultracode") in the tab's stream buffer — the transcript carries
    // the model but not the effort, so this is client-side. Shown as a badge
    // beside the model badge. Whitespace-flexible: the cursor-positioned footer
    // strips to no spaces ("◉xhigh·/effort"), so match without relying on gaps.
    _detectEffort(id, recent) {
        if (!recent) return;
        if (this._agentKind.get(id) !== 'claude') return;
        const t = recent.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').slice(-900);
        const LV = 'ultracode|xhigh|high|medium|low|minimal';
        let m, eff = null;
        if ((m = t.match(new RegExp('[◉●]\\s*(' + LV + ')\\b', 'i')))) eff = m[1];               // persistent footer bullet
        else if ((m = t.match(new RegExp('\\b(' + LV + ')\\b\\s*[·|]?\\s*/effort', 'i')))) eff = m[1];
        else if ((m = t.match(new RegExp('effort\\s*(?:level\\s*to\\s*)?[:·|]?\\s*(' + LV + ')\\b', 'i')))) eff = m[1]; // /effort echo
        if (!eff) return;
        eff = eff.toLowerCase();
        if (this._agentEffort.get(id) === eff) return;    // unchanged — no rebuild
        this._agentEffort.set(id, eff);
        // Effort changed (rare — only on /effort). Debounced tab-row rebuild so
        // the badge updates without thrashing on every stream frame.
        if (!this._effortDirtyTimer) {
            this._effortDirtyTimer = setTimeout(() => { this._effortDirtyTimer = null; this._tabsUISig = null; this._syncTabsUI(); }, 250);
        }
    }

    // Keep the reported effort spelling so max, ultra and ultracode remain
    // distinguishable and match the originating CLI session.
    _makeEffortBadge(id) {
        const eff = this._agentEffort.get(id);
        if (!eff) return null;
        return el('span', {
            class: 'tab-effort',
            'data-effort': eff,
            title: `Effort: ${eff}`,
            'aria-label': `Effort: ${eff}`,
            text: eff,
        });
    }

    // ── Per-tab memory occupation (hover tooltip) ───────────────────────────
    // The daemon samples each tab's process-tree RSS every ~10s and pushes a
    // {id:bytes} frame; we patch the tab button's title in place (no row
    // rebuild — mirrors _updateCtxBar). The tooltip doubles as a one-stop peek:
    // memory + context % + the rename hint.
    _onTabMem(detail) {
        const mem = detail && detail.mem;
        if (!mem) return;
        for (const k of Object.keys(mem)) {
            const id = Number(k);
            this._tabMem.set(id, mem[k]);
            this._refreshTabTitle(id);
        }
    }

    _refreshTabTitle(id) {
        const node = this.tabsEl.querySelector(`[data-tab-id="${CSS.escape(String(id))}"]`);
        if (!node) return;
        const rt = this.tabs.get(id);
        node.title = this._tabTooltip(id, rt ? rt.title : '');
    }

    _tabTooltip(id, title) {
        const lines = [];
        if (title) lines.push(title);
        const bytes = this._tabMem.get(id);
        lines.push('Memory: ' + (bytes != null ? this._fmtBytes(bytes) : '—'));
        const pct = this._ctxPct.get(id);
        if (pct) lines.push('Context: ' + pct + '%');
        lines.push('Double-click to rename');
        return lines.join('\n');
    }

    _fmtBytes(b) {
        if (!(b > 0)) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB'];
        let n = b, i = 0;
        while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
        return (n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)) + ' ' + units[i];
    }

    // One-line peek at what a tab last emitted, shown as the tab's dim subtitle.
    // Prefers the live "Thinking…/Running…" status line while the agent works
    // (that IS the latest output then); otherwise the last meaningful output
    // line; otherwise the detector's activity label. Capped for the strip.
    _tabPreview(id) {
        const s = this._agentBuf && this._agentBuf.get(id);
        if (this._agentStatus.get(id) === 'working' && s && s.statusLine) {
            return s.statusLine.slice(0, 64);
        }
        const line = this._lastMeaningfulLine(id);
        if (line) return line.slice(0, 64);
        if (s && s.activity) return s.activity.slice(0, 64);
        return '';
    }

    // Last non-blank, non-chrome line of a tab's output. Reads the real xterm
    // buffer when the tab has been opened (gold source); falls back to the
    // always-fed raw stream window so tabs never visited in this view still
    // get a preview. Skips box frames, the empty input prompt, and CC footers.
    _lastMeaningfulLine(id) {
        const skip = (t) =>
            !t ||
            /^[\s│┃─━╭╮╰╯┄┈·•>]+$/.test(t) ||          // box frame / bare prompt marks
            /^\?\s+for\s+shortcuts/i.test(t) ||         // Claude Code footer hint
            /^│\s*>/.test(t);                            // Claude Code input prompt row
        const rt = this.tabs.get(id);
        // Only the tab you're actually looking at pays the ~60-row buffer scan;
        // back-tabs derive their preview from the cheap raw-stream window below.
        // With many sessions this keeps the 500ms poll off the heavy path.
        if (rt && rt._opened && id === this.activeId) {
            try {
                const buf = rt.term.buffer.active;
                const end = buf.baseY + rt.term.rows;
                for (let row = end - 1; row >= 0 && row > end - 60; row--) {
                    const ln = buf.getLine(row);
                    if (!ln) continue;
                    const t = ln.translateToString(true).replace(/\s+$/, '').trim();
                    if (!skip(t)) return t;
                }
            } catch (_) {}
        }
        const sb = this._streamBuf && this._streamBuf.get(id);
        if (sb && sb.recent) {
            // Raw PTY bytes — strip ALL escape families before reading text, or
            // window-title (OSC), keypad, and parameterized CSI sequences leak
            // into the preview as garbage. xterm's buffer path above is already
            // parsed; this fallback must parse here. OSC accepts BOTH the BEL
            // and ST (ESC \) terminators — the same dual form the title reader
            // elsewhere in this file handles.
            const clean = sb.recent
                .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')   // OSC … BEL | ST (titles)
                .replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, '')        // DCS / PM / APC / SOS … ST
                .replace(/\x1b\[[0-9;?>=!]*[ -/]*[@-~]/g, '')    // CSI: params + intermediates + final
                .replace(/\x1b[()*+#][0-9A-Za-z]/g, '')          // charset designation
                .replace(/\x1b[=>78cMno|}~]/g, '')               // misc 2-char ESC (keypad, save/restore)
                .replace(/\r/g, '\n')
                .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''); // stray control bytes (keep \t \n)
            const lines = clean.split('\n');
            for (let i = lines.length - 1; i >= 0; i--) {
                const t = lines[i].replace(/\s+$/, '').trim();
                if (!skip(t)) return t;
            }
        }
        return '';
    }

    // Refresh just the subtitle text for one tab, in place — no row rebuild.
    _updateTabPreview(id) {
        const node = this.tabsEl.querySelector(`[data-tab-id="${CSS.escape(String(id))}"] .tab-sub`);
        if (!node) return;
        const text = this._tabPreview(id);
        if (node.textContent !== text) node.textContent = text;
    }

    _showCtxModal(tabId, pct) {
        // Remove any existing popover
        document.getElementById('ctx-popover')?.remove();

        const pie = this.tabsEl.querySelector(`[data-tab-id="${CSS.escape(String(tabId))}"] .ctx-bar`);
        if (!pie) return;

        const bar = pct > 0
            ? `<div class="ctx-pop-bar"><div class="ctx-pop-fill" style="width:${pct}%;background:${this._ctxColor(pct)}"></div></div>`
            : '';
        const note = pct > 0
            ? `<p class="ctx-pop-note">Token counts &amp; cost are not exposed in terminal output. Run <code>/cost</code> inside Claude Code for a session summary.</p>`
            : `<p class="ctx-pop-note">No data yet. Claude Code prints context % in its status bar once a session starts.</p>`;

        const pop = document.createElement('div');
        pop.id = 'ctx-popover';
        pop.className = 'ctx-popover';
        pop.innerHTML = `<div class="ctx-pop-head"><span>${pct > 0 ? `Context: ${pct}%` : 'Context: —'}</span><button class="ctx-pop-close">×</button></div>${bar}${note}`;
        document.body.appendChild(pop);

        // Position below the pie chip
        const r = pie.getBoundingClientRect();
        pop.style.left = Math.min(r.left, window.innerWidth - pop.offsetWidth - 8) + 'px';
        pop.style.top  = (r.bottom + 6) + 'px';

        const dismiss = (e) => { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('pointerdown', dismiss, true); } };
        pop.querySelector('.ctx-pop-close').onclick = () => { pop.remove(); document.removeEventListener('pointerdown', dismiss, true); };
        setTimeout(() => document.addEventListener('pointerdown', dismiss, true), 0);
    }

    // ── Long-press help ──────────────────────────────────────────────────────
    // Press-and-hold (~500ms) any labelled control to see what it does, in a
    // small popover sourced from the element's own help text (data-help → title
    // → aria-label). One Pointer-Events handler covers mouse (desktop) and touch
    // (mobile browsers). Tab tiles keep their own long-press menu
    // (_attachTabLongPress), so we bail inside a tab node to avoid double-firing.
    _initHelpLongPress() {
        const HOLD = 500, MOVE = 8;
        let timer = null, sx = 0, sy = 0, fired = false;
        const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
        const helpFor = (target) => {
            const t = target && target.closest && target.closest('[data-help],[title],[aria-label]');
            if (!t) return null;
            if (t.closest('[data-tab-id], #tabs')) return null;          // tabs own their long-press
            if (t.closest('#help-popover, #ctx-popover')) return null;   // don't explain the popover itself
            const txt = (t.dataset && t.dataset.help) || t.getAttribute('title') || t.getAttribute('aria-label');
            return txt && txt.trim() ? { el: t, text: txt.trim() } : null;
        };
        document.addEventListener('pointerdown', (e) => {
            if (e.button && e.button !== 0) return;   // primary button / touch only
            clear();
            fired = false;
            const hit = helpFor(e.target);
            if (!hit) return;
            sx = e.clientX; sy = e.clientY;
            timer = setTimeout(() => {
                timer = null; fired = true;
                try { navigator.vibrate && navigator.vibrate(10); } catch (_) {}
                this._showHelpPopover(hit.el, hit.text);
            }, HOLD);
        }, true);
        document.addEventListener('pointermove', (e) => {
            if (timer && (Math.abs(e.clientX - sx) > MOVE || Math.abs(e.clientY - sy) > MOVE)) clear();
        }, true);
        document.addEventListener('pointerup', clear, true);
        document.addEventListener('pointercancel', clear, true);
        window.addEventListener('scroll', clear, true);
        // A fired long-press must not also trigger the control's click.
        document.addEventListener('click', (e) => {
            if (fired) { fired = false; e.preventDefault(); e.stopPropagation(); }
        }, true);
    }

    // Popover explaining a control, anchored under it (flips above near the
    // viewport edge). Dismiss: × / outside pointerdown / Escape — mirrors
    // _showCtxModal's teardown.
    _showHelpPopover(anchor, text) {
        document.getElementById('help-popover')?.remove();
        const pop = document.createElement('div');
        pop.id = 'help-popover';
        pop.className = 'ctx-popover help-popover';
        pop.setAttribute('role', 'tooltip');
        pop.innerHTML = '<div class="ctx-pop-head"><span></span><button class="ctx-pop-close" aria-label="Close help">×</button></div><p class="help-pop-body"></p>';
        const label = (anchor.getAttribute('aria-label') || anchor.textContent || '').trim();
        pop.querySelector('.ctx-pop-head span').textContent = (label && label !== text) ? label : 'What this does';
        pop.querySelector('.help-pop-body').textContent = text;
        document.body.appendChild(pop);
        const r = anchor.getBoundingClientRect();
        const pw = pop.offsetWidth, ph = pop.offsetHeight;
        const left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
        let top = r.bottom + 6;
        if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
        pop.style.left = left + 'px';
        pop.style.top = top + 'px';
        const close = () => {
            pop.remove();
            document.removeEventListener('pointerdown', onDown, true);
            document.removeEventListener('keydown', onKey, true);
        };
        const onDown = (e) => { if (!pop.contains(e.target)) close(); };
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
        pop.querySelector('.ctx-pop-close').onclick = close;
        setTimeout(() => {
            document.addEventListener('pointerdown', onDown, true);
            document.addEventListener('keydown', onKey, true);
        }, 0);
    }

    // How many tabs one tick may scan. Each tab costs ~66 row → string
    // translations plus the regexes over them (the whole visible screen for the
    // context reading, the last 20 rows for agent status), and on a fleet where
    // every agent is producing output EVERY tab is dirty on EVERY tick. Nineteen
    // of them twice a second is thousands of allocations per second competing
    // with scrolling, which is what made scrolling feel delayed rather than
    // slow. A budget turns that into a round-robin: the tab you are looking at
    // is always current, the rest refresh within a few seconds.
    static POLL_BUDGET = 4;

    async _pullCtxFromUsage() {
        let sessions;
        try {
            const r = await fetch('/api/claude-usage', FETCH_INIT);
            const j = await r.json();
            sessions = j && j.data && j.data.sessions;
        } catch (_) { return; }
        if (!Array.isArray(sessions)) return;
        // Newest session wins per directory. Tabs that share a cwd cannot be
        // told apart from here — that is the same binding gap the context canvas
        // has — so the most recently active one is the honest answer.
        const byCwd = new Map();
        for (const s of sessions) {
            if (!s || !s.cwd || s.ctxPct == null) continue;
            const prev = byCwd.get(s.cwd);
            if (!prev || (s.lastTs || 0) > (prev.lastTs || 0)) byCwd.set(s.cwd, s);
        }
        if (!byCwd.size) return;   // daemon predates the field; keep scraping
        for (const [id] of this.tabs) {
            const cwd = this._tabCwd && this._tabCwd.get(id);
            const hit = cwd && byCwd.get(cwd);
            if (!hit) continue;
            if (this._ctxPct.get(id) === hit.ctxPct) continue;
            this._ctxPct.set(id, hit.ctxPct);
            this._updateCtxBar(id, hit.ctxPct);
            this.bridge.input(INPUT_KIND.CTX_REPORT, { id, pct: hit.ctxPct });
        }
    }

    _pollCtxLines() {
        const _p0 = PERF.on ? performance.now() : 0;
        try { this._pollCtxLinesInner(); } finally { if (PERF.on) ptime('ctx poll', _p0); }
    }

    _pollCtxLinesInner() {
        // Don't burn the main thread scanning 16 terminals while the page is in
        // a background tab — resume with a full sweep once it's foregrounded.
        if (document.hidden) { this._pollWasHidden = true; return; }
        // Never scan while the user is working the terminal. Scrolling is the
        // one interaction that has to stay at frame rate, and a poll that lands
        // mid-gesture is felt directly. It resumes a moment after the last
        // wheel or keystroke; nothing is lost, the tabs stay dirty.
        if (performance.now() - (this._lastInteract || 0) < 250) return;
        // Fast path: only re-scan tabs that emitted output since the last tick.
        // Full sweep every ~8s (and on return from hidden) guarantees eventual
        // consistency even if a dirty-seed site is ever missed.
        const full = this._pollWasHidden || (++this._pollTickN % 16 === 0);
        this._pollWasHidden = false;

        // Pick this tick's slice: the visible tab first — it must never be
        // starved by the rotation — then as many others as the budget allows,
        // resuming where the last tick stopped so every tab comes round.
        // Under load the sweep stops being a fleet sweep. The tab on screen is
        // the only one whose reading anybody is looking at; the rest are served
        // by the daemon's own supervisor (_pullServerStatus), which classifies
        // every tab server-side and costs this page one fetch.
        const ids = LoadGuard.high && this.activeId != null
            ? [this.activeId]
            : [...this.tabs.keys()];
        const due = ids.filter(id => full || this._pollDirty.has(id));
        let slice;
        if (due.length <= Shell.POLL_BUDGET) {
            slice = due;
        } else {
            const start = (this._pollCursor || 0) % due.length;
            slice = [];
            for (let i = 0; i < Shell.POLL_BUDGET; i++) slice.push(due[(start + i) % due.length]);
            this._pollCursor = start + Shell.POLL_BUDGET;
            if (this.activeId != null && due.includes(this.activeId) && !slice.includes(this.activeId)) {
                slice[slice.length - 1] = this.activeId;
            }
        }

        for (const id of slice) {
            // Anything already queued gets in first. The tabs we have not
            // reached stay dirty, so nothing is lost — they come round on the
            // next tick, by which time the keystroke has been served.
            if (inputPending()) break;
            const rt = this.tabs.get(id);
            if (!rt) continue;
            this._pollDirty.delete(id);
            if (rt._opened) {
                try {
                    const pct = this._extractCtxPct(rt);
                    if (pct !== null && pct !== this._ctxPct.get(id)) {
                        this._ctxPct.set(id, pct);
                        this._updateCtxBar(id, pct);
                        if (this.viewMode === 'tiles') {
                            const tnode = this._tilesGridEl && this._tilesGridEl.querySelector(`[data-tile-id="${id}"] .tile-pie`);
                            if (tnode) this._paintTilePie(tnode, pct);
                        }
                        this.bridge.input(INPUT_KIND.CTX_REPORT, { id, pct });
                    }
                } catch (_) {}
                this._pollAgentStatusForTab(id);
            } else {
                // Tiles mode / unopened xterm: re-run detection on the buffer.
                this._detectAgentFromStream(id, '', true);
            }
            // Keep the tab strip's subtitle in step with fresh output.
            this._updateTabPreview(id);
        }
    }

    // Pull Claude Code's context reading out of the live screen. Claude prints
    // it in the status footer, but the exact wording and row vary by version
    // and terminal height — so scan the whole visible screen (bottom-up, footer
    // first) and try several phrasings. "used" forms are consumption directly;
    // "left / remaining / until auto-compact" forms are the inverse. Returns a
    // 0–100 integer or null when nothing on screen reports context.
    _extractCtxPct(rt) {
        const buf = rt.term.buffer.active;
        const end = buf.baseY + rt.term.rows;            // exclusive bottom
        const top = Math.max(0, end - rt.term.rows);     // whole visible screen
        for (let row = end - 1; row >= top; row--) {
            const line = buf.getLine(row);
            if (!line) continue;
            const t = line.translateToString(true);
            if (!t || t.indexOf('%') === -1) continue;
            let m;
            // consumption (used) — tolerate missing spaces in custom statuslines
            if ((m = t.match(/(\d{1,3})\s*%\s*context\s*used/i)))                        return this._clampPct(+m[1]);
            if ((m = t.match(/context\s*used\s*[:\-]?\s*(\d{1,3})\s*%/i)))                return this._clampPct(+m[1]);
            if ((m = t.match(/context\s+is\s+(\d{1,3})\s*%/i)))                          return this._clampPct(+m[1]);
            // remaining (left / until auto-compact) → invert
            if ((m = t.match(/(\d{1,3})\s*%\s+(?:left\s+)?until\s+auto-?compact/i)))     return this._clampPct(100 - +m[1]);
            if ((m = t.match(/(?:left|remaining)\s+until\s+auto-?compact\s*[:\-]?\s*(\d{1,3})\s*%/i))) return this._clampPct(100 - +m[1]);
            if ((m = t.match(/context\s+left\s*[:\-]?\s*(\d{1,3})\s*%/i)))               return this._clampPct(100 - +m[1]);
            if ((m = t.match(/(\d{1,3})\s*%\s+context\s+(?:left|remaining)/i)))          return this._clampPct(100 - +m[1]);
            if ((m = t.match(/context\s+low\s*\(\s*(\d{1,3})\s*%/i)))                    return this._clampPct(100 - +m[1]);
            // custom statusline gauge: a block-bar followed by NN% is the context
            // meter (e.g. "(1Mcontext) … ███████░░░71%"). Trust it when the line
            // mentions context; the filled bar represents consumption.
            if (/context/i.test(t) && (m = t.match(/[█▓▒░]\s*(\d{1,3})\s*%/)))  return this._clampPct(+m[1]);
            if ((m = t.match(/[█▓▒░]{3,}\s*(\d{1,3})\s*%/)))                    return this._clampPct(+m[1]);
            // generic "context … NN%" — assume consumption, lowest priority
            if ((m = t.match(/context[^%\d]{0,24}?(\d{1,3})\s*%/i)))                     return this._clampPct(+m[1]);
        }
        return null;
    }

    _clampPct(n) { return Math.min(100, Math.max(0, Math.round(n))); }

    // Stream-based agent detection. Runs on every TERM_DATA chunk — checks the
    // raw bytes for Claude Code TUI signals. This is the primary detector;
    // the buffer-based poll is a fallback for initial load / missed chunks.
    //
    // We keep a small sliding window of recent data per tab (last ~2KB) so we
    // can detect multi-chunk patterns (e.g. the boxed prompt arrives across
    // two frames). The window is reset when a state transition is confirmed.
    _detectAgentFromStream(id, data, forceNow) {
        if (!this._streamBuf) this._streamBuf = new Map();
        let sb = this._streamBuf.get(id);
        if (!sb) { sb = { recent: '', lastDetect: 0 }; this._streamBuf.set(id, sb); }

        sb.recent += data;
        if (sb.recent.length > 2048) sb.recent = sb.recent.slice(-1500);

        // Throttle: at most one detection per 200ms for the tab you're looking
        // at; back-tabs run far less often (~700ms) since their status only
        // feeds the strip colour, and the periodic full-sweep poll backstops
        // them. With ~18 sessions this is the bulk of the saved regex work.
        const now = performance.now();
        const minGap = (id === this.activeId) ? 200 : 700;
        if (!forceNow && now - sb.lastDetect < minGap) return;
        sb.lastDetect = now;
        // Moved below the throttle: a badge showing the effort level does not
        // need to be re-derived from a 2 KB window on every chunk of every tab.
        this._detectEffort(id, sb.recent);

        // Strip ANSI escape sequences for pattern matching
        const clean = sb.recent.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
                               .replace(/\x1b\][^\x07]*\x07/g, '')
                               .replace(/\x1b[()][AB012]/g, '')
                               .replace(/\x1b\x5b[0-9;]*[mGHJKfsu]/g, '');

        let next = null;
        let activity = '';

        // Working signals — these appear in the stream while Claude is active
        const workingSignals = [
            /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/,
            /esc to interrupt/i,
            /\(esc\s+to\s+cancel\)/i,
            /✳/,
        ];
        const workingVerbs = /\b(Thinking|Pondering|Crafting|Running|Executing|Processing|Working|Reading|Writing|Editing|Searching|Fetching|Analyzing|Planning|Compiling|Installing|Building|Testing|Formatting|Linting|Deploying|Pushing|Pulling|Generating|Updating|Checking|Scanning|Resolving|Compacting|Streaming|Connecting|Waiting|Loading|Preparing|Initializing|Starting|Applying|Committing|Merging|Rebasing|Diffing)\b[.…]/i;

        // Check last 500 chars for working signals (recent activity)
        const tail = clean.slice(-500);

        // Error signals win over everything — an API/connection failure (model
        // switch, internet drop, provider outage) must be unmistakably RED, per
        // the status-color rule (red = stuck/broken, not merely awaiting input).
        // Auto-clears once real output resumes and the error scrolls out.
        const errorPatterns = [
            /API Error\b/i,
            /Unable to connect to API/i,
            /\bECONNREFUSED\b/,
            /\bConnection\s*Refused\b/i,
            /\bConnection error\b/i,
            /\bfetch failed\b/i,
            /\boverloaded_error\b/i,
        ];
        if (errorPatterns.some(p => p.test(tail))) {
            next = 'error';
            activity = 'API error';
        }

        if (!next && workingSignals.some(p => p.test(tail))) {
            next = 'working';
            const vm = tail.match(workingVerbs);
            activity = vm ? vm[1] + '...' : 'Working...';
        } else if (!next && workingVerbs.test(tail)) {
            next = 'working';
            const vm = tail.match(workingVerbs);
            activity = vm ? vm[1] + '...' : 'Working...';
        }

        // Attention signals — permission prompts, interactive questions
        if (!next) {
            // Attention = the agent genuinely needs a decision: an explicit
            // choice/permission prompt. Deliberately NARROW — idle input-box
            // placeholders ("Try …", "Type something", "Chat about this") and
            // prose that merely mentions approve/confirm are NOT attention; they
            // fall through to done/idle. (Old over-broad /\bApprove\b/, the
            // placeholder strings, and /press .* to confirm/ caused false reds.)
            const attentionPatterns = [
                /❯\s*(?:Yes|No|Allow once|Allow always|Deny|Accept|Reject)\b/i,
                /❯\s*\d+\.\s*(?:Yes|No|Allow|Deny|Accept|Reject)/i,
                /─{10,}[\s\S]{0,200}☐/,
                /☐\s+\S+[\s\S]{0,300}❯\s+\d+\./,
                /Do you want to (?:proceed|continue|make this change|accept|create|run|overwrite|delete)/i,
                /\(y\/n\)/i,
                /\[Y\/n\]/i,
                /\(Y\)es\s*\/\s*\(N\)o/i,
                /Allow\s+(?:Read|Write|Edit|Bash|Execute|NotebookEdit|WebFetch|WebSearch|Agent|LSP|Monitor)\b/i,
                /\bPermission\s+(?:required|needed)\b/i,
                // Codex CLI approval modal ("No, and tell Codex what to do differently").
                /tell Codex what to do/i,
                /Would you like to (?:run|approve|allow)\b/i,
            ];
            if (attentionPatterns.some(p => p.test(tail))) {
                next = 'attention';
                activity = 'Needs input';
            }
        }

        // Done signals — a Claude agent finished its turn and is idle at its
        // input box, waiting for YOU (orange). Covers the legacy boxed prompt AND
        // modern Claude Code, whose footer ("bypass permissions on" / "shift+tab
        // to cycle" / mode line) is rendered with cursor-positioning codes that
        // the ANSI strip collapses to NO spaces ("bypasspermissionson") — so we
        // match whitespace-flexibly (\s*). Without this, a finished agent misses
        // every done signal, the bare ❯ matches the shell-prompt rule below, and
        // it wrongly reads as a plain idle shell (BLUE instead of orange).
        if (!next) {
            const donePatterns = [
                /╭─+╮/,
                /│\s*>\s*│/,
                /╰─+╯/,
                /│\s*>\s*$/m,
                /bypass\s*permissions\s*on/i,
                /accept\s*edits\s*on/i,
                /plan\s*mode\s*on/i,
                /shift\s*\+?\s*tab\s*to\s*cycle/i,
                /⏵⏵/,
                // Codex CLI idle: "› " composer prompt + "<model> <reasoning> · <cwd>" status line.
                /(?:^|\n)\s*›\s/m,
                /\b(?:gpt-[\w.-]+|o[134](?:-[\w-]+)?|codex[\w.-]*)\s+(?:minimal|low|medium|high|xhigh)\s*·/i,
            ];
            if (donePatterns.some(p => p.test(tail))) {
                next = 'done';
                activity = 'Awaiting next prompt';
            }
        }

        // Shell prompt detection — transition to idle when we see a prompt
        if (!next) {
            const shellPrompt = /(?:^|\n)[^\n]{0,80}?(?:[➜❯▶►»](?:\s|$)|[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+[^\n]*[\$#%]\s*$)/m;
            const lastLines = tail.slice(-200);
            if (shellPrompt.test(lastLines)) {
                const current = this._agentStatus.get(id);
                if (current && current !== 'idle') {
                    next = 'idle';
                    activity = '';
                }
            }
        }

        if (!next) return;

        // Debug logging
        if (id === this.activeId && window.__SOA_DEBUG_AGENT) {
            console.log(`[stream-detect] tab=${id} next=${next} activity="${activity}" tail=`, JSON.stringify(tail.slice(-200)));
        }

        // Apply the detected status
        const current = this._agentStatus.get(id) || 'idle';
        if (next === current) return;

        // Update activity info
        let s = this._agentBuf.get(id);
        if (!s) {
            s = { buf: '', status: 'idle', pending: null, pendingStatus: null, lastChange: 0, activity: '', lastLine: '', statusLine: '', actionLine: '' };
            this._agentBuf.set(id, s);
        }
        if (activity) s.activity = activity;

        // Working and attention are urgent — apply with minimal delay
        // Done needs a short debounce to avoid flicker from partial renders
        const delay = (next === 'working' || next === 'attention' || next === 'error') ? 50 : 300;

        if (s.pendingStatus === next) return;
        if (s.pending) clearTimeout(s.pending);
        s.pendingStatus = next;
        s.pending = setTimeout(() => {
            s.pending = null;
            s.pendingStatus = null;
            this._setStatus(id, next);
            // Reset stream buffer on confirmed transition to avoid re-detecting
            // stale patterns
            sb.recent = '';
        }, delay);
    }

    // Read the last N visible lines from the terminal buffer to detect agent
    // state. This is a fallback/confirmation for the stream-based detector —
    // it catches states on initial load and corrects drift.
    _pollAgentStatus() {
        for (const [id, rt] of this.tabs) {
            if (rt._opened) {
                this._pollAgentStatusForTab(id);
            } else {
                // For tabs without an open xterm (tiles mode), re-run stream
                // detection on the accumulated buffer as a fallback.
                this._detectAgentFromStream(id, '', true);
            }
        }
    }

    // Pull the server supervisor's view — status + ctx% for EVERY tab, derived
    // from each PTY stream server-side — and apply it locally. This is what
    // makes all tiles/tabs show correct status on startup instead of only the
    // tabs you've opened. One authed in-memory GET; cheap to repeat.
    // Back off when the answer is "no".
    //
    // /api/manager is entitlement-gated, so on an unlicensed install this fetch
    // has been returning 403 every four seconds, forever — 900 pointless
    // round-trips an hour, each one a request, a rejection and a discarded
    // promise on a page whose whole problem is that it is not getting enough
    // main thread. A refusal is not a transient failure: it is an answer, and
    // it will be the same answer next time. Back off to a minute, and reset the
    // moment a pull succeeds so an install that gains the entitlement (or a
    // daemon that was merely restarting) picks it straight back up.
    async _pullServerStatus() {
        if (this._statusBackoffUntil && Date.now() < this._statusBackoffUntil) return;
        let j;
        try {
            // The free per-tab reading first; /api/manager only as the fallback
            // for a daemon that predates it. Every field this function reads is
            // in both payloads, so which one answered does not matter here.
            const url = this._statusUrl || '/api/fleet/status';
            const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
            if (r.status === 404 && url !== '/api/manager') {
                this._statusUrl = '/api/manager';
                return;   // the 4s tick retries immediately against the old route
            }
            if (!r.ok) {
                // 4s → 8 → 16 … → 60s. A 403 settles at the cap immediately.
                // (Now only reachable on the /api/manager fallback: the free
                // route does not refuse.)
                const step = r.status === 403 ? 60000
                    : Math.min(60000, Math.max(8000, (this._statusBackoffMs || 4000) * 2));
                this._statusBackoffMs = step;
                this._statusBackoffUntil = Date.now() + step;
                return;
            }
            j = await r.json();
        } catch (_) {
            this._statusBackoffMs = Math.min(60000, Math.max(8000, (this._statusBackoffMs || 4000) * 2));
            this._statusBackoffUntil = Date.now() + this._statusBackoffMs;
            return;
        }
        this._statusBackoffMs = 0;
        this._statusBackoffUntil = 0;
        this._statusUrl = this._statusUrl || '/api/fleet/status';
        if (!j || !Array.isArray(j.sessions)) return;
        let tabsDirty = false;
        for (const sess of j.sessions) {
            const id = sess.id;
            const rt = this.tabs.get(id);
            if (!rt) continue;
            const metadata = sessionMetadata(sess, this._agentKind.get(id));
            rt.setAgent(metadata.agent);
            for (const [map, value] of [[this._agentKind, metadata.agent], [this._agentModel, metadata.model], [this._agentEffort, metadata.effort]]) {
                if ((map.get(id) || null) !== value) {
                    if (value) map.set(id, value); else map.delete(id);
                    tabsDirty = true;
                }
            }
            // Live terminal parsing owns the active tab's activity state, but
            // provider/model changes still apply to that tab immediately.
            if (id === this.activeId && rt._opened && this.viewMode !== 'tiles') continue;
            if (sess.status) this._setStatus(id, sess.status);
            if (sess.ctxPct != null && sess.ctxPct !== this._ctxPct.get(id)) {
                this._ctxPct.set(id, sess.ctxPct);
                this._updateCtxBar(id, sess.ctxPct);
                if (this.viewMode === 'tiles' && this._tilesGridEl) {
                    const tnode = this._tilesGridEl.querySelector(`[data-tile-id="${id}"] .tile-pie`);
                    if (tnode) this._paintTilePie(tnode, sess.ctxPct);
                }
            }
        }
        if (tabsDirty) { this._tabsUISig = null; this._syncTabsUI(); }
        this._statusSeeded = true;
    }

    // Ask for OS notification permission on the first user gesture (Safari and
    // others reject requestPermission() without one). Non-intrusive: hooks the
    // next pointerdown anywhere, once.
    _armNotifications() {
        if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
        const ask = () => {
            document.removeEventListener('pointerdown', ask);
            try { Notification.requestPermission().catch(() => {}); } catch (_) {}
        };
        document.addEventListener('pointerdown', ask, { once: true });
    }

    _getDetector() {
        return this._detector || (this._detector = {
            working: [
                /esc to interrupt/i,
                /\(esc\s+to\s+cancel\)/i,
                /⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/,
                /✳\s*\S/,
                /\b(?:Thinking|Pondering|Crafting|Running|Executing|Processing|Working|Reading|Writing|Editing|Searching|Fetching|Analyzing|Wrangling|Brewing|Planning|Compiling|Installing|Building|Testing|Formatting|Linting|Deploying|Pushing|Pulling|Cloning|Downloading|Uploading|Generating|Updating|Checking|Scanning|Indexing|Resolving|Compacting|Streaming|Connecting|Waiting|Loading|Preparing|Initializing|Starting|Applying|Committing|Merging|Rebasing|Diffing)\b[.…]/i,
                /\b(?:Thinking|Pondering|Crafting|Running|Executing|Processing|Working|Reading|Writing|Editing|Searching|Fetching|Analyzing|Wrangling|Brewing|Planning|Compiling|Installing|Building|Testing|Formatting|Linting|Deploying|Pushing|Pulling|Cloning|Downloading|Uploading|Generating|Updating|Checking|Scanning|Indexing|Resolving|Compacting|Streaming|Connecting|Waiting|Loading|Preparing|Initializing|Starting|Applying|Committing|Merging|Rebasing|Diffing)\b.*[…⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/i,
            ],
            error: [
                /API Error\b/i,
                /Unable to connect to API/i,
                /\bECONNREFUSED\b/,
                /\bConnection\s*Refused\b/i,
                /\bConnection error\b/i,
                /\bfetch failed\b/i,
                /\boverloaded_error\b/i,
            ],
            // done = finished, waiting for the user (orange). Legacy boxed prompt
            // + modern Claude Code footer, matched whitespace-flexibly so the
            // cursor-positioned (space-collapsed) status line still registers —
            // else a waiting agent falls through to the idle shell-prompt rule
            // and shows BLUE. Keep in sync with the stream detector above.
            done: [
                /╭─+╮[\s\S]*│\s*>/,
                /╰─+╯/,
                /│\s*>\s*│/,
                /│\s*>\s*$/m,
                /bypass\s*permissions\s*on/i,
                /accept\s*edits\s*on/i,
                /plan\s*mode\s*on/i,
                /shift\s*\+?\s*tab\s*to\s*cycle/i,
                /⏵⏵/,
                // Codex CLI idle: "› " composer prompt + "<model> <reasoning> · <cwd>" status line.
                /(?:^|\n)\s*›\s/m,
                /\b(?:gpt-[\w.-]+|o[134](?:-[\w-]+)?|codex[\w.-]*)\s+(?:minimal|low|medium|high|xhigh)\s*·/i,
            ],
            // See the stream detector above: attention is narrow — only genuine
            // choice/permission prompts. Idle placeholders and prose that just
            // mentions approve/confirm must NOT trigger a red status.
            attention: [
                /❯\s+(?:Yes|No|Allow once|Allow always|Deny|Accept|Reject)\b/i,
                /❯\s*\d+\.\s*(?:Yes|No|Allow|Deny|Accept|Reject)/i,
                /─{10,}[\s\S]{0,200}☐/,
                /☐\s+\S+[\s\S]{0,300}❯\s+\d+\./,
                /Do you want to (?:proceed|continue|make this change|accept|create|run|overwrite|delete)/i,
                /\(y\/n\)/i,
                /\[Y\/n\]/i,
                /\(Y\)es\s*\/\s*\(N\)o/i,
                /Allow\s+(?:Read|Write|Edit|Bash|Execute|NotebookEdit|WebFetch|WebSearch|Agent|LSP|Monitor)\b/i,
                /\bPermission\s+(?:required|needed)\b/i,
                // Codex CLI approval modal ("No, and tell Codex what to do differently").
                /tell Codex what to do/i,
                /Would you like to (?:run|approve|allow)\b/i,
            ],
            shellPrompt: /(?:^|\n)[^\n]{0,80}?(?:[➜❯▶►»](?:\s|$)|[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+[^\n]*[\$#%]\s*$)/m,
        });
    }

    _pollAgentStatusForTab(id) {
        const DET = this._getDetector();
        const rt = this.tabs.get(id);
        if (!rt || !rt._opened) return;
        // If the stream detector recently fired for this tab, skip the buffer
        // poll to avoid conflicting state transitions.
        if (this._streamBuf) {
            const sb = this._streamBuf.get(id);
            if (sb && performance.now() - sb.lastDetect < 600) return;
        }
        try {
            const buf = rt.term.buffer.active;
            const totalRows = rt.term.rows;
            const startRow = buf.baseY + Math.max(0, totalRows - 20);
            const endRow = buf.baseY + totalRows;
            let visible = '';
            for (let r = startRow; r < endRow; r++) {
                const line = buf.getLine(r);
                if (line) visible += line.translateToString(true) + '\n';
            }
            if (!visible.trim()) return;

            // Debug: log buffer content for active tab (open DevTools console)
            if (id === this.activeId && window.__SOA_DEBUG_AGENT) {
                console.log(`[agent-detect] tab=${id} visible=`, JSON.stringify(visible.split('\n').map((l,i) => `${i}: ${l}`)));
            }

            // Bottom lines for attention/done detection — AskUser UI can be
            // 15+ lines tall, so use a wider window for attention checks.
            const visibleLines = visible.split('\n');
            const bottomLines = visibleLines.slice(-7).join('\n');
            const bottomWide = visibleLines.slice(-20).join('\n');

            let next;
            let activity = '';
            // Priority: error > working > attention > done > idle. An API/
            // connection failure must surface as RED even while idle (the error
            // sits on screen with no new output to drive the stream detector).
            if (DET.error.some(p => p.test(bottomWide))) {
                next = 'error';
                activity = 'API error';
            } else if (DET.working.some(p => p.test(visible))) {
                next = 'working';
                const vm = visible.match(/\b(Thinking|Pondering|Crafting|Running|Executing|Processing|Working|Reading|Writing|Editing|Searching|Fetching|Analyzing|Wrangling|Brewing|Planning|Compiling|Installing|Building|Testing|Formatting|Linting|Deploying|Pushing|Pulling|Cloning|Downloading|Uploading|Generating|Updating|Checking|Scanning|Indexing|Resolving|Compacting|Streaming|Connecting|Waiting|Loading|Preparing|Initializing|Starting|Applying|Committing|Merging|Rebasing|Diffing)\b/i);
                activity = vm ? vm[1] + '...' : 'Working...';
            } else if (DET.attention.some(p => p.test(bottomWide))) {
                next = 'attention';
                activity = 'Needs input';
                for (const p of DET.attention) {
                    const m = bottomWide.match(p);
                    if (m) { activity = m[0].trim().slice(0, 40); break; }
                }
            } else if (DET.done.some(p => p.test(bottomLines))) {
                next = 'done';
                activity = 'Awaiting next prompt';
            } else if (DET.shellPrompt.test(bottomLines)) {
                next = 'idle';
                activity = '';
            } else {
                next = null;
            }

            // Extract last meaningful line for tile summary
            const lines = visible.split('\n').filter(l => l.trim() && !/^[\s─╰╭│]*$/.test(l));
            const lastLine = lines.length ? lines[lines.length - 1].trim().slice(0, 80) : '';

            // Extract Claude Code status line (e.g. "Thinking… (16s · ↑ 133 tokens)" or "✳ Compacting conversation…")
            const statusLineMatch = visible.match(/✳\s*[^\n]{3,60}/) ||
                visible.match(/\b(?:Thinking|Pondering|Crafting|Running|Executing|Processing|Working|Reading|Writing|Editing|Searching|Fetching|Analyzing|Wrangling|Brewing|Planning|Compiling|Installing|Building|Testing|Formatting|Linting|Deploying|Pushing|Pulling|Cloning|Downloading|Uploading|Generating|Updating|Checking|Scanning|Indexing|Resolving|Compacting|Streaming|Connecting|Waiting|Loading|Preparing|Initializing|Starting|Applying|Committing|Merging|Rebasing|Diffing)\b[.…]*(?:\s*\([^)]*\))?[^\n]*/i);
            const statusLine = statusLineMatch ? statusLineMatch[0].trim().slice(0, 80) : '';

            // Extract current action line (starts with ⏺)
            const actionMatch = visible.match(/⏺\s+(.+)/);
            const actionLine = actionMatch ? actionMatch[1].trim().slice(0, 80) : '';

            let s = this._agentBuf.get(id);
            if (!s) {
                s = { buf: '', status: 'idle', pending: null, pendingStatus: null, lastChange: 0, activity: '', lastLine: '', statusLine: '', actionLine: '' };
                this._agentBuf.set(id, s);
            }
            s.lastLine = lastLine;
            if (statusLine) s.statusLine = statusLine;
            if (actionLine) s.actionLine = actionLine;
            // Clear stale action/status when idle or done
            if (next === 'idle' || next === 'done') { s.statusLine = ''; s.actionLine = ''; }
            // Update activity: use detected label, or fall back to last line as context
            if (activity) {
                s.activity = activity;
            } else if (next === 'idle' && lastLine) {
                s.activity = lastLine.slice(0, 50);
            }

            // Debug: log detected state and matching pattern
            if (id === this.activeId && window.__SOA_DEBUG_AGENT) {
                const current = this._agentStatus.get(id) || '(none)';
                console.log(`[agent-detect] tab=${id} current=${current} next=${next} activity="${activity}"`);
                if (next === 'working') {
                    const matched = DET.working.find(p => p.test(visible));
                    console.log(`[agent-detect]   matched working: ${matched}`);
                }
            }

            if (next == null) return;
            const current = this._agentStatus.get(id) || 'idle';
            // On first detection (no prior status set), apply immediately
            if (!this._agentStatus.has(id)) {
                this._setStatus(id, next);
                return;
            }
            if (next === current) {
                if (s.pending) { clearTimeout(s.pending); s.pending = null; s.pendingStatus = null; }
                return;
            }

            // Debounce: attention is urgent, working is quick, done/idle wait
            const delay = next === 'error'     ? 100
                        : next === 'attention' ? 100
                        : next === 'working'   ? 100
                        : 400;

            if (s.pendingStatus === next) return;
            if (s.pending) clearTimeout(s.pending);
            s.pendingStatus = next;
            s.pending = setTimeout(() => {
                s.pending = null;
                s.pendingStatus = null;
                this._setStatus(id, next);
            }, delay);
        } catch (_) {}
    }

    // Browser-style tab drag and drop.
    //
    // Each .tab is a drag source. The tabs row is the single drop target;
    // during dragover we locate the tab under the pointer and decide whether
    // to insert before or after it based on the midpoint of its bounding box,
    // drawing a thin indicator on that edge. On drop we optimistically reorder
    // this.order + the DOM, then send MOVE_TAB — the server's SNAPSHOT is
    // authoritative and will correct us if the move is rejected.
    _attachTabDrag(node, id) {
        node.addEventListener('dragstart', (e) => {
            this._dragId = id;
            node.classList.add('dragging');
            try {
                // Firefox requires dataTransfer to be populated for drag to start.
                e.dataTransfer.setData('text/plain', String(id));
                e.dataTransfer.effectAllowed = 'move';
            } catch (_) {}
        });
        node.addEventListener('dragend', () => {
            node.classList.remove('dragging');
            this._clearDropIndicator();
            this._dragId = null;
        });
    }

    // Touch parity for the desktop dblclick/rightclick/drag combo. Long-press
    // (550ms) on a tab opens a bottom sheet with the same actions phones
    // otherwise can't reach: rename, reorder, close. The touch listener only
    // arms on coarse-pointer devices so it doesn't interfere with mouse
    // right-click → rename on desktop. Movement beyond a small threshold
    // cancels the timer so the user can still scroll the tab row by dragging.
    _attachTabLongPress(node, id) {
        if (!window.matchMedia('(pointer: coarse)').matches) return;
        let timer = null;
        let startX = 0, startY = 0;
        const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
        node.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) { cancel(); return; }
            const t = e.touches[0];
            startX = t.clientX; startY = t.clientY;
            cancel();
            timer = setTimeout(() => {
                timer = null;
                try { if (navigator.vibrate) navigator.vibrate(12); } catch (_) {}
                this._openTabMenu(id);
            }, 550);
        }, { passive: true });
        node.addEventListener('touchmove', (e) => {
            if (!timer) return;
            const t = e.touches[0];
            if (Math.abs(t.clientX - startX) > 8 || Math.abs(t.clientY - startY) > 8) cancel();
        }, { passive: true });
        node.addEventListener('touchend', cancel, { passive: true });
        node.addEventListener('touchcancel', cancel, { passive: true });
    }

    // Bottom-sheet action menu for a tab. Built once, reused; re-binds to the
    // current tab id each open. Sits above the terminal with a scrim — tap
    // outside or the Cancel row to dismiss.
    _openTabMenu(id) {
        const idx = this.order.indexOf(id);
        if (idx === -1) return;
        const tab = this.tabs.get(id);
        if (!tab) return;
        // Moves edit the manual order, so they only make sense in Manual sort.
        const manual = this._org.sort === 'manual';
        const canMoveLeft  = manual && idx > 0;
        const canMoveRight = manual && idx < this.order.length - 1;

        const close = () => { sheet.remove(); };
        const act = (fn) => () => { close(); fn(); };

        const row = (label, onClick, opts = {}) => el('button', {
            class: 'soa-tabmenu-row' + (opts.danger ? ' danger' : '') + (opts.disabled ? ' disabled' : ''),
            disabled: opts.disabled ? 'disabled' : null,
            onclick: opts.disabled ? null : onClick,
            text: label,
        });

        const title = tab.title || tr('tab.default', { id });
        const header = el('div', { class: 'soa-tabmenu-title', text: title });
        const children = [
            row(tr('tab.rename_prompt') || 'Rename', act(() => this._promptRename(id, tab.title))),
            row('← ' + (tr('tab.move_left')  || 'Move left'),  act(() => this._moveRelative(id, -1)), { disabled: !canMoveLeft }),
            row('→ ' + (tr('tab.move_right') || 'Move right'), act(() => this._moveRelative(id, +1)), { disabled: !canMoveRight }),
            row('Archive', act(() => this._setTabArchived(id, true))),
            row('× ' + (tr('tab.close') || 'Close'),
                act(() => this._requestCloseTab(id)),
                { danger: true }),
        ];
        // Offer restore when the session has anything archived. Menu only
        // surfaces the top-of-stack; toast + Cmd/Ctrl+Shift+Z cover the rest.
        if (this.graveyard && this.graveyard.length) {
            const top = this.graveyard[this.graveyard.length - 1];
            children.push(row(
                tr('tab.restore_specific', { title: top.title }) || '⟲ Restore',
                act(() => this._restoreClosedTab(top.id)),
            ));
        }
        children.push(row(tr('common.cancel') || 'Cancel', close));
        const rows = el('div', { class: 'soa-tabmenu-rows' }, children);

        const sheet = el('div', { class: 'soa-tabmenu', onclick: (e) => { if (e.target === sheet) close(); } },
            [el('div', { class: 'soa-tabmenu-panel' }, [header, rows])]);
        document.body.appendChild(sheet);
        this.audio.play('panels');
    }

    // Move a tab one slot in `direction` (−1 left, +1 right). Reuses the
    // same MOVE_TAB protocol the drag-drop path uses so the server stays
    // authoritative on ordering.
    _moveRelative(id, direction) {
        const idx = this.order.indexOf(id);
        if (idx === -1) return;
        const targetIdx = idx + direction;
        if (targetIdx < 0 || targetIdx >= this.order.length) return;
        // beforeId is the neighbor the tab should sit in front of, or -1
        // when moving to the end.
        let beforeId;
        if (direction < 0) {
            beforeId = this.order[targetIdx]; // sit before the left neighbor
        } else {
            beforeId = targetIdx + 1 < this.order.length ? this.order[targetIdx + 1] : -1;
        }
        this._applyMove(id, { beforeId });
    }

    // Single close funnel. All three close paths (× button, tab-menu, hotkey)
    // go through here so the confirm modal and restore toast behave the same
    // everywhere. The modal can be skipped for the rest of the session via
    // the "don't ask again" checkbox.
    _requestCloseTab(id) {
        const tab = this.tabs.get(id);
        if (!tab) return;
        const fire = () => {
            this.audio.play('denied');
            // Remember what we just asked to close so we can show a toast
            // once the server confirms by dropping the tab from the snapshot.
            this._pendingClose = { id, title: tab.title || tr('tab.default', { id }) };
            this.bridge.input(INPUT_KIND.CLOSE_TAB, { id });
        };
        if (this._skipCloseConfirm) { fire(); return; }
        this._confirmClose(tab, fire);
    }

    // Tiny non-blocking confirm dialog. Escape / backdrop click = cancel,
    // Enter = confirm, checkbox = "don't ask again this session".
    _confirmClose(tab, onOk) {
        const title = tab.title || tr('tab.default', { id: tab.id });
        const backdrop = el('div', { class: 'soa-confirm', role: 'dialog', 'aria-modal': 'true' });
        const cb = el('input', { type: 'checkbox', id: 'soa-confirm-remember' });
        const cbWrap = el('label', { class: 'soa-confirm-remember', for: 'soa-confirm-remember' },
            [cb, el('span', { text: tr('tab.confirm_close.remember') || "Don't ask again this session" })]);
        const ok = el('button', { class: 'soa-confirm-btn danger', type: 'button',
            text: tr('tab.confirm_close.ok') || 'Close tab' });
        const cancel = el('button', { class: 'soa-confirm-btn', type: 'button',
            text: tr('tab.confirm_close.cancel') || 'Keep tab' });
        const panel = el('div', { class: 'soa-confirm-panel' }, [
            el('h3', { class: 'soa-confirm-title', text: tr('tab.confirm_close.title') || 'Close this tab?' }),
            el('p', { class: 'soa-confirm-body',
                text: tr('tab.confirm_close.body', { title }) || `Close "${title}"?` }),
            cbWrap,
            el('div', { class: 'soa-confirm-actions' }, [cancel, ok]),
        ]);
        backdrop.appendChild(panel);
        const close = () => {
            document.removeEventListener('keydown', onKey, true);
            backdrop.remove();
        };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
            else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); accept(); }
        };
        const accept = () => {
            if (cb.checked) this._skipCloseConfirm = true;
            close();
            onOk();
        };
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
        cancel.addEventListener('click', close);
        ok.addEventListener('click', accept);
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(backdrop);
        this.audio.play('panels');
        // Focus the cancel action by default so a stray Enter doesn't close
        // the tab. The user has to move to OK (Tab) or hit Enter twice — this
        // matches browser tab-close conventions.
        requestAnimationFrame(() => cancel.focus());
    }

    // Mirror the server graveyard locally. Called from HELLO and SNAPSHOT.
    // When a new entry appears, surface the restore toast — that's the only
    // moment we can tie it to an actual user-initiated close (versus, say,
    // a reload where the graveyard is pre-populated from a prior session).
    _updateGraveyard(list) {
        if (!Array.isArray(list)) return;
        const prev = this.graveyard || [];
        this.graveyard = list.slice();
        this._tabsUISig = null;
        // Find the first id that's new relative to prev (newest is at end).
        const prevIds = new Set(prev.map(g => g.id));
        const added = this.graveyard.find(g => !prevIds.has(g.id));
        if (added && this._pendingClose && added.id === this._pendingClose.id) {
            this._showRestoreToast(added);
            this._pendingClose = null;
        }
    }

    // Non-blocking toast with an UNDO action. Auto-dismisses after 6s.
    // Only one toast lives at a time — a newer close replaces the older one
    // (the older tab is still recoverable via menu or Cmd/Ctrl+Shift+Z).
    _showRestoreToast(entry) {
        const existing = document.getElementById('soa-restore-toast');
        if (existing) existing.remove();
        const undo = el('button', { class: 'soa-toast-action', type: 'button',
            text: tr('tab.undo') || 'UNDO' });
        const msg = tr('tab.closed_toast', { title: entry.title }) || `Closed "${entry.title}"`;
        const toast = el('div', {
            id: 'soa-restore-toast',
            class: 'soa-toast soa-toast--restore',
            role: 'status', 'aria-live': 'polite',
        }, [
            el('div', { class: 'soa-toast-body' }, [el('p', { class: 'soa-toast-title', text: msg })]),
            undo,
        ]);
        const dismiss = () => {
            clearTimeout(timer);
            toast.removeAttribute('data-show');
            setTimeout(() => toast.remove(), 320);
        };
        undo.addEventListener('click', () => { dismiss(); this._restoreClosedTab(entry.id); });
        const timer = setTimeout(dismiss, 6000);
        document.body.appendChild(toast);
        requestAnimationFrame(() => toast.setAttribute('data-show', '1'));
    }

    // Ask the server to restore a graveyard entry. No id = most-recent.
    // The server responds by spawning a fresh tab, SNAPSHOT drives the UI
    // update, and the PTY delivers the seeded scrollback via TERM_DATA.
    _restoreClosedTab(id) {
        if (!this.graveyard || !this.graveyard.length) return;
        const target = id != null
            ? this.graveyard.find(g => g.id === id)
            : this.graveyard[this.graveyard.length - 1];
        if (!target) return;
        const size = this._sendSize();
        // This device restored the tab from the graveyard — follow the new id.
        this._adoptNewTabIds = new Set(this.tabs.keys());
        this.bridge.input(INPUT_KIND.RESTORE_TAB, { id: target.id, ...size });
        this.audio.play('granted');
    }

    _installTabsDrop() {
        if (this._tabsDropInstalled) return;
        this._tabsDropInstalled = true;
        const row = this.tabsEl;
        row.addEventListener('dragover', (e) => {
            if (this._dragId == null) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const target = this._dropTarget(e.clientX);
            this._paintDropIndicator(target);
        });
        row.addEventListener('dragleave', (e) => {
            // Only clear when the pointer truly leaves the row, not when it
            // crosses between child tabs (those fire dragleave too).
            if (e.target === row) this._clearDropIndicator();
        });
        row.addEventListener('drop', (e) => {
            if (this._dragId == null) return;
            e.preventDefault();
            const target = this._dropTarget(e.clientX);
            this._clearDropIndicator();
            const dragId = this._dragId;
            this._dragId = null;
            this._applyMove(dragId, target);
        });
    }

    // Given a pointer X, return { beforeId } where beforeId is the id of the
    // tab the dragged tab should be inserted before, or -1 to append.
    _dropTarget(clientX) {
        const nodes = Array.from(this.tabsEl.querySelectorAll('.tab[data-tab-id]'));
        for (const n of nodes) {
            const r = n.getBoundingClientRect();
            if (clientX < r.left + r.width / 2) {
                return { beforeId: Number(n.dataset.tabId), node: n, side: 'left' };
            }
        }
        const last = nodes[nodes.length - 1];
        return { beforeId: -1, node: last || null, side: 'right' };
    }

    _paintDropIndicator({ node, side }) {
        this._clearDropIndicator();
        if (!node) return;
        node.classList.add(side === 'left' ? 'drop-before' : 'drop-after');
        this._dropIndicatorNode = node;
    }

    _clearDropIndicator() {
        const n = this._dropIndicatorNode;
        if (n) { n.classList.remove('drop-before', 'drop-after'); }
        this._dropIndicatorNode = null;
    }

    _applyMove(dragId, { beforeId }) {
        // A sorted view is display-only — reordering it would silently rewrite
        // the manual order underneath. Drag is off there; this catches the rest.
        if (this._org.sort !== 'manual') return;
        // No-op when dropping onto self or onto the slot immediately after self.
        const curIdx = this.order.indexOf(dragId);
        if (curIdx === -1) return;
        let targetIdx;
        if (beforeId === -1) targetIdx = this.order.length;
        else targetIdx = this.order.indexOf(beforeId);
        if (targetIdx === -1) return;
        if (targetIdx === curIdx || targetIdx === curIdx + 1) return;

        const next = this.order.filter(x => x !== dragId);
        const insertAt = beforeId === -1 ? next.length : next.indexOf(beforeId);
        next.splice(insertAt === -1 ? next.length : insertAt, 0, dragId);
        this.order = next;
        this._tabsUISig = null;
        this._syncTabsUI();
        this.audio.play('panels');
        this.bridge.input(INPUT_KIND.MOVE_TAB, { id: dragId, before: beforeId });
    }

    _setStatus(id, status) {
        const prev = this._agentStatus.get(id);
        if (prev === status) return;
        this._agentStatus.set(id, status);
        // Audible cue when an agent FINISHES a turn (working → done). Gated on the
        // agentDoneSound setting and on prev === 'working' so loading a fleet of
        // already-done tabs (prev === undefined) stays silent — no chime storm.
        if (status === 'done' && prev === 'working' && getSettings().agentDoneSound) {
            this.audio.play('agentdone', 'tab' + id);
        }
        // Track when this status started for elapsed time display
        const s = this._agentBuf.get(id);
        if (s) s.lastChange = Date.now();
        // Status drives only a CSS color/pulse via the tab button's
        // data-agent attribute (and, in tiles mode, the tile node updated
        // below). Swap that one attribute instead of nulling the whole
        // tab-row cache and replaceChildren-rebuilding all N buttons + pies
        // on every working↔done flip — the dominant DOM churn with many live
        // tabs. Fall back to a full sync only if the node isn't rendered yet.
        const tabNode = this.tabsEl.querySelector(`[data-tab-id="${CSS.escape(String(id))}"]`);
        if (tabNode) tabNode.setAttribute('data-agent', this._displayAgent(id));
        else if (!this._isTabArchived(id)) { this._tabsUISig = null; this._syncTabsUI(); }
        // A status flip usually means new activity/status-line text — repaint the
        // subtitle now rather than waiting for the next poll tick.
        this._updateTabPreview(id);
        // Live-update the tile if in tiles mode without a full re-render.
        if (this.viewMode === 'tiles' && this._tilesGridEl) {
            const node = this._tilesGridEl.querySelector(`[data-tile-id="${id}"]`);
            if (node) this._updateTileNode(node, id);
        }
        // Notify on a *meaningful* status change (needs-input / finished / error).
        // Never on the very first classification of a tab (prev === undefined):
        // that's just the startup seed from the server supervisor and would fire
        // a notification storm on load. Debounced so a brief working→done→working
        // flicker stays quiet. Fires an OS-level notification (see _notifyStatus)
        // when you're not already looking at that tab.
        if (!this._statusTimers) this._statusTimers = new Map();
        clearTimeout(this._statusTimers.get(id));
        this._statusTimers.delete(id);
        const meaningful = (status === 'attention' || status === 'done' || status === 'error');
        if (meaningful && prev !== undefined && prev !== status) {
            this._statusTimers.set(id, setTimeout(() => {
                this._statusTimers.delete(id);
                if (this._agentStatus.get(id) === status) this._notifyStatus(id, status);
            }, status === 'attention' ? 2000 : 1200));
        }
        // Visual debug overlay — shows detected status on screen
        this._updateDebugOverlay(id, status, prev);
    }

    _updateDebugOverlay(id, status, prev) {
        if (!window.__SOA_DEBUG_AGENT) return;
        let overlay = document.getElementById('soa-agent-debug');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'soa-agent-debug';
            overlay.style.cssText = 'position:fixed;bottom:4px;right:4px;z-index:99999;font:10px/1.3 monospace;background:rgba(0,0,0,0.85);color:#aacfd1;padding:6px 8px;border-radius:4px;max-width:300px;pointer-events:none;';
            document.body.appendChild(overlay);
        }
        const entries = [];
        for (const [tid, st] of this._agentStatus) {
            const color = st === 'working' ? '#50fa7b' : st === 'done' ? '#ffb86c' : (st === 'attention' || st === 'error') ? '#ff5555' : '#6272a4';
            entries.push(`<span style="color:${color}">tab${tid}:${st}</span>`);
        }
        overlay.innerHTML = entries.join(' | ') + `<br><span style="color:#888">last: tab${id} ${prev}→${status}</span>`;
    }

    // Route a meaningful status change to an OS notification (when you're not
    // already looking at the tab) plus an in-app toast for the urgent ones.
    _notifyStatus(id, status) {
        const tab = this.tabs.get(id);
        const title = (tab && tab.title) || tr('tab.default', { id });
        const label = status === 'attention' ? 'needs your input'
                    : status === 'error'     ? 'hit an error'
                    :                          'finished — awaiting next prompt';
        const msg = `${title} ${label}`;
        // Skip the OS notification only when the window is focused AND this exact
        // tab is the one on screen — anything else (backgrounded window, another
        // tab open, tiles grid) means the user could miss it, so notify.
        const focused = (typeof document.hasFocus === 'function') ? document.hasFocus() : !document.hidden;
        const lookingRightAtIt = focused && !this._browserWorkspace?.visible && this.activeId === id && this.viewMode !== 'tiles';
        if (!lookingRightAtIt) this._osNotify(msg, id);
        if (status === 'attention' || status === 'error') this._showStatusToast(msg, id);
    }

    // Notification navigation selects a session; the user's current view is
    // independent. A closed/replaced tab must not open an unrelated session.
    _openNotificationTab(id, expectedTab) {
        id = Number(id);
        const tab = this.tabs.get(id);
        if (!tab || (expectedTab && tab !== expectedTab)) return false;
        this._activate(id);
        return true;
    }

    // Fire an OS-level (browser) notification. tag+renotify so repeated alerts
    // for the same tab replace rather than stack; click focuses + opens the tab.
    _osNotify(body, id) {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        const tab = this.tabs.get(id);
        if (!tab) return;
        try {
            const n = new Notification('Son of Anton', {
                body, tag: 'soa-tab-' + id, renotify: true, silent: false,
            });
            n.onclick = () => { try { window.focus(); } catch (_) {} this._openNotificationTab(id, tab); n.close(); };
        } catch (_) {}
    }

    _showStatusToast(text, tabId) {
        const tab = this.tabs.get(tabId);
        const existing = document.getElementById('soa-agent-toast');
        if (existing) existing.remove();
        const toast = el('div', { id: 'soa-agent-toast', class: 'soa-toast soa-toast--agent', role: tab ? 'button' : 'alert', tabindex: tab ? '0' : '-1', 'aria-live': 'assertive' }, [
            el('div', { class: 'soa-toast-icon', 'aria-hidden': 'true', text: '!' }),
            el('div', { class: 'soa-toast-body' }, [
                el('p', { class: 'soa-toast-title', text }),
            ]),
        ]);
        document.body.appendChild(toast);
        requestAnimationFrame(() => toast.setAttribute('data-show', '1'));
        const dismiss = () => { toast.removeAttribute('data-show'); setTimeout(() => toast.remove(), 320); };
        const open = () => { if (tab) this._openNotificationTab(tabId, tab); dismiss(); };
        toast.addEventListener('click', open);
        toast.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
        });
        setTimeout(dismiss, 4000);
    }

    // ── Localhost preview detection ─────────────────────────────────────────

    // Scan a raw PTY chunk for dev-server URL patterns. Called on every
    // TERM_DATA chunk (and replay). When a new URL is found for a tab the
    // toggle button appears in the strip.
    _detectDevServer(id, data) {
        // Only scan if we don't already have a URL for this tab (first-wins,
        // avoids repeated regex work on busy streams). To reset, the tab must
        // be closed. The "most recent" strategy could be added later if needed.
        if (this._previewUrls.has(id)) return;
        if (!data) return;
        // Cheap gate before the expensive part. Everything below is four full
        // regex passes that each allocate a new copy of the chunk, and it ran on
        // every chunk of every tab — twenty-odd busy agents' entire output,
        // scanned four times over, on the thread that has to scroll. A dev
        // server announcement always contains a URL, and a substring test costs
        // effectively nothing, so the ~99% of chunks that cannot match now stop
        // here.
        if (data.indexOf('http') === -1) return;

        // Strip ANSI escape sequences before matching.
        const clean = data
            .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
            .replace(/\x1b\][^\x07]*\x07/g, '')
            .replace(/\x1b[()][AB012]/g, '')
            .replace(/\x1b\x5b[0-9;]*[mGHJKfsu]/g, '');

        // Patterns ordered by specificity (most specific first).
        // IMPORTANT: each pattern must require startup-message context so a
        // stray localhost URL in logs / curl output / error text doesn't trigger
        // detection. The old first-pass generic URL pattern was removed because
        // it matched every http://localhost:PORT occurrence, including the SoA
        // server's own port in scrollback and tool output.
        const patterns = [
            // "Local:  http://…" (Vite, Next.js, SvelteKit, Astro, Nuxt…)
            /[Ll]ocal[:\s]+https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/g,
            // "Network: http://…" companion line (Vite)
            /[Nn]etwork[:\s]+https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d+)/g,
            // "running at http://…" / "ready on http://…"
            /running at https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d+)/gi,
            /ready on https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/gi,
            // "started server on …:N" / "started on …:N"
            /started(?: server| on)[^:]*:(\d+)/gi,
            // "Listening on http://…" (Deno, Fastify, Hono…)
            /[Ll]istening on https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d+)/g,
            // Generic "listening on :N" / "listening on port N"
            /[Ll]istening on (?:port )?:?(\d{4,5})\b/g,
            // Flask/Django: "Running on http://127.0.0.1:5000"
            /Running on https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d+)/g,
            // Django: "Starting development server at http://…"
            /Starting development server at https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/gi,
            // python -m http.server: "Serving HTTP on … port N"
            /Serving HTTP on .+ port (\d+)/gi,
            // "Server running at http://…" / "Server listening on http://…"
            /[Ss]erver (?:running|listening) (?:at|on) https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d+)/g,
        ];

        // Derive the backend port from the actual configured backend URL so
        // both :7332 (personal fleet) and :4010 (product instance) are always
        // skipped — whichever one this page is connected to AND the other one.
        let backendPort = this._ownPort;
        try {
            const beUrl = new URL((window.__SOA_WEB__ || {})._resolvedBackend || location.origin);
            backendPort = parseInt(beUrl.port, 10) || (beUrl.protocol === 'https:' ? 443 : 80);
        } catch (_) {}
        // Well-known non-dev-server ports to skip.
        const SKIP_PORTS = new Set([22, 25, 53, 80, 443, 3306, 5432, 27017,
            this._ownPort, backendPort,
            4010, 7332,   // both SoA instance ports, always
        ]);

        for (const pat of patterns) {
            pat.lastIndex = 0;
            let m;
            while ((m = pat.exec(clean)) !== null) {
                const port = parseInt(m[1], 10);
                if (!port || port < 1024 || port > 65535) continue;
                if (SKIP_PORTS.has(port)) continue;
                const url = `http://localhost:${port}/`;
                this._setPreviewUrl(id, url);
                return;
            }
        }
    }

    // Store a detected preview URL for a tab and update the tab strip UI.
    _setPreviewUrl(id, url) {
        this._previewUrls.set(id, url);
        this._updatePreviewToggle(id, url);
    }

    // Show/update the preview toggle button for a tab without rebuilding the
    // whole tab row. Adds data-has-preview and updates the button title.
    _updatePreviewToggle(id, url) {
        const tabNode = this.tabsEl.querySelector(`[data-tab-id="${CSS.escape(String(id))}"]`);
        if (!tabNode) {
            // Tab button not yet in DOM (or just rebuilt) — null the cache so
            // the next _syncTabsUI call picks up the URL.
            this._tabsUISig = null;
            this._syncTabsUI();
            return;
        }
        tabNode.setAttribute('data-has-preview', '1');
        const pvBtn = tabNode.querySelector('.tab-preview-btn');
        if (pvBtn) {
            pvBtn.title = `Toggle preview  ${url}`;
            pvBtn.setAttribute('data-preview-id', String(id));
            // Flash the button briefly to draw attention.
            pvBtn.classList.add('preview-btn-pulse');
            setTimeout(() => pvBtn.classList.remove('preview-btn-pulse'), 2000);
        }
    }

    // Toggle the preview pane for a tab: off → visible → off.
    _togglePreviewPane(id) {
        const wasVisible = !!this._previewVisible.get(id);
        const nowVisible = !wasVisible;
        this._previewVisible.set(id, nowVisible);
        // Update the toggle button state immediately.
        const pvBtn = this.tabsEl.querySelector(`[data-preview-id="${CSS.escape(String(id))}"]`);
        if (pvBtn) pvBtn.classList.toggle('preview-on', nowVisible);
        // Only manipulate the DOM for the active tab.
        if (id === this.activeId) {
            this._syncPreviewPaneVisibility(id, nowVisible);
        }
    }

    // Create or destroy the preview pane DOM for `id`. `show` controls whether
    // to display it. Safe to call repeatedly — idempotent.
    _syncPreviewPaneVisibility(id, show) {
        const PANE_ID = 'preview-pane-' + id;

        if (!show) {
            const existing = document.getElementById(PANE_ID);
            if (existing) existing.remove();
            return;
        }

        const url = this._previewUrls.get(id);
        if (!url) return;

        // Derive the proxy path so the iframe stays same-origin (avoids mixed
        // content and CORS issues when the dashboard is served over HTTPS).
        let iframeSrc;
        try {
            const parsed = new URL(url);
            const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
            iframeSrc = `/preview/${port}/`;
        } catch (_) {
            iframeSrc = url;
        }

        // Reuse an existing pane (e.g. switching back to this tab).
        let pane = document.getElementById(PANE_ID);
        if (pane) {
            pane.style.display = '';
            return;
        }

        // Build the pane.
        const bar = el('div', { class: 'preview-split-bar' }, [
            el('span', { class: 'psb-url', text: url, title: url }),
            el('button', {
                class: 'psb-btn', type: 'button', title: 'Reload preview',
                text: '↺',
                onclick: () => {
                    const iframe = pane.querySelector('.preview-split-frame');
                    if (iframe) { try { iframe.contentWindow.location.reload(); } catch (_) { iframe.src = iframe.src; } }
                },
            }),
            el('button', {
                class: 'psb-btn', type: 'button', title: 'Open in new tab',
                text: '⧉',
                onclick: () => window.open(iframeSrc, '_blank'),
            }),
            el('button', {
                class: 'psb-btn psb-back', type: 'button', title: 'Back to terminal',
                text: '← Terminal',
                onclick: () => this._togglePreviewPane(id),
            }),
        ]);
        const iframe = el('iframe', {
            class: 'preview-split-frame',
            src: iframeSrc,
            sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals',
            // allow: 'fullscreen',  -- not in el() props; set manually below
        });
        try { iframe.allow = 'fullscreen'; } catch (_) {}

        pane = el('div', {
            id: PANE_ID,
            class: 'preview-split-pane',
        }, [bar, iframe]);

        this.termsEl.appendChild(pane);
        // Trigger reflow of the active terminal after the pane appears so
        // xterm fills the updated (narrower) container.
        requestAnimationFrame(() => requestAnimationFrame(() => {
            const rt = this.tabs.get(id);
            if (rt) rt.fitNow();
        }));
    }

    // ── end localhost preview ───────────────────────────────────────────────

    _promptRename(id, current) {
        const next = window.prompt(
            (tr('tab.rename_prompt') || 'Rename tab') + '\n' +
            (tr('tab.rename_clear_hint') || '(Clear to revert to auto-naming)'),
            current || tr('tab.default', { id })
        );
        if (next == null) return;
        const title = next.trim().slice(0, 64);
        if (title === current) return;
        // Empty string clears the user-rename flag on the server, reverting
        // to auto-naming (cwd folder name). Non-empty pins the title.
        const rt = this.tabs.get(id);
        if (rt) { rt.title = title || current; this._tabsUISig = null; this._syncTabsUI(); }
        this.bridge.input(INPUT_KIND.RENAME_TAB, { id, title });
    }

    // ── Agent groups ────────────────────────────────────────────────────────
    // Assign one agent to a group. Empty reverts it to the auto project group
    // (the cwd folder name). Membership is server-persisted, keyed by cwd.
    _promptSetGroup(id) {
        const current = this._agentGroup.get(id) || '';
        const next = window.prompt(
            'Group for this agent\n(Clear to revert to the auto project group)',
            current === 'ungrouped' ? '' : current
        );
        if (next == null) return;
        this._setGroup({ id, group: next });
    }

    // Rename a whole group → reassigns every current member.
    _promptRenameGroup(group) {
        const next = window.prompt(
            `Rename group "${group}" — moves every agent in it`,
            group === 'ungrouped' ? '' : group
        );
        if (next == null) return;
        const name = next.trim().slice(0, 40);
        if (name === group) return;
        const ids = this.order.filter(id => (this._agentGroup.get(id) || 'ungrouped') === group);
        if (this._collapsedGroups.delete(group) && name) this._collapsedGroups.add(name);
        ids.forEach(id => this._setGroup({ id, group: name }, false));
        this._reflowGroups();
    }

    // POST the override (authed → works from desktop and phone). Optimistically
    // moves the agent locally; the server's pushed 'manager' snapshot reconciles.
    _setGroup({ id, cwd, group }, render = true) {
        const g = (group || '').trim().slice(0, 40);
        if (id != null) this._agentGroup.set(id, g || 'ungrouped');
        if (render) this._reflowGroups();
        const cfg = window.__SOA_WEB__ || {};
        const base = String(cfg._resolvedBackend || cfg.backend || '').replace(/\/+$/, '');
        const url = new URL(base + '/api/manager/group', location.origin);
        if (cfg._resolvedToken) url.searchParams.set('t', cfg._resolvedToken);
        fetch(url.toString(), {
            method: 'POST', credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id, cwd, group: g }),
        }).catch(() => { /* next manager frame reconciles truth */ });
    }

    // Re-render the group-aware surfaces (tiles sections + tab chips) at once.
    _reflowGroups() {
        this._groupSig = null;
        if (this.viewMode === 'tiles') this._renderTiles();
        this._tabsUISig = null;
        this._syncTabsUI();
    }

    _fitActive() {
        const rt = this.tabs.get(this.activeId);
        if (!rt) return;
        // xterm's renderer finalizes cell metrics over a couple of frames —
        // especially the first time the container becomes visible. One fit
        // catches the initial 80×24, the next frame catches the real size
        // after layout settles. fitNow() triggers xterm's onResize, which
        // the TabRuntime.attach debouncer forwards to the server — we
        // intentionally do NOT send TERM_RESIZE here: a drag-grown window
        // would otherwise fire 3 redundant resizes per frame and shift any
        // in-flight output.
        const fitAndReplay = () => { rt.fitNow(); rt.flushPendingReplay(); };
        rt.fitNow();
        requestAnimationFrame(() => { fitAndReplay(); requestAnimationFrame(fitAndReplay); });
        // Also the recovery point for the renderer: on a cold load _activate
        // runs while #shell is still hidden, so the terminal is not open yet and
        // attachRenderer() bails. This path runs again once the container has a
        // real size, which is exactly when the renderer can be created.
        rt.attachRenderer();
        this._paintRendererStatus();
        rt.flushPendingReplay();
        this._broadcastSizeSoon();
    }

    // Say it when the terminal is not on the GPU.
    //
    // This is the single biggest lever on how a streamed terminal feels, and
    // until now it has been invisible unless you opened a panel and knew what
    // to look for. Everything else about the stream is already cheap: measured
    // on this install the emulator parses an agent's output at ~20 MB/s against
    // a live rate of 20 KB/s, and the transcript bands cost 0.02ms a repaint.
    // What is left is the cost of drawing, and that is decided entirely by
    // which renderer xterm ended up with. Checked on every activation, since a
    // context can be lost at any time and the fallback is silent.
    _paintRendererStatus() {
        const el = document.getElementById('status-renderer');
        if (!el) return;
        const rt = this.tabs.get(this.activeId);
        const kind = rt ? rt.rendererKind() : '';
        const slow = kind === 'dom' || kind.startsWith('canvas');
        el.hidden = !slow;
        if (!slow) return;
        el.textContent = `terminal on ${kind} · no GPU`;
        el.title = 'This terminal is drawn on the CPU because WebGL was not available to it. '
            + 'It will work, but a full-screen agent UI repaints many times a second and that '
            + 'is the expensive case. Check chrome://gpu, or close some GPU-heavy tabs.';
    }

    // The status bar hides itself, but it still has news occasionally.
    //
    // Two rules, and they are the whole feature: anything that CHANGES down
    // there shows the bar for a few seconds, and a connection that is not up
    // pins it open until it is. A MutationObserver reads the changes rather than
    // every writer calling in, so a line added to that bar later gets the
    // behaviour for free instead of quietly not having it.
    _watchStatusBar() {
        const bar = document.querySelector('.status-bar');
        const stage = document.querySelector('.stage');
        if (!bar || !stage || typeof MutationObserver === 'undefined') return;
        const conn = bar.querySelector('#status-conn');
        const syncPinned = () => {
            const bad = !!conn && !conn.classList.contains('ok');
            stage.classList.toggle('status-pinned', bad);
        };
        const peek = () => {
            syncPinned();
            stage.classList.add('status-show');
            if (this._statusPeekT) clearTimeout(this._statusPeekT);
            this._statusPeekT = setTimeout(() => {
                this._statusPeekT = null;
                stage.classList.remove('status-show');
            }, 2600);
        };
        new MutationObserver(peek).observe(bar, {
            subtree: true, childList: true, characterData: true,
            attributes: true, attributeFilter: ['class', 'style'],
        });
        syncPinned();
    }

    // Coming back to the front is a real geometry event: while this window was
    // hidden the daemon ignored its viewport, so the PTY may now be wider than
    // this emulator can draw — which is the wrapping corruption, not a cosmetic
    // gutter. Re-declare the moment we are visible again, and release the claim
    // the moment we are not.
    _watchVisibility() {
        if (this._visWatched) return;
        this._visWatched = true;
        this._lastLocalInput = performance.now();
        const redeclare = () => {
            const rt = this.tabs.get(this.activeId);
            if (!rt || !rt.term) return;
            // What this screen MEASURED, not the grid it is rendering: that one
            // may be another device's size adopted from the daemon, and
            // declaring it back would ratchet the PTY to it.
            const { cols, rows } = rt._desired || rt.term;
            if (!(cols > 1 && rows > 1)) return;
            // Force the send: the size has NOT changed, only who is looking, and
            // _broadcastSize dedupes on the size alone.
            if (this._sentSize) this._sentSize.delete(this.activeId);
            this.bridge.input(INPUT_KIND.TERM_RESIZE,
                { id: this.activeId, cols, rows, hidden: this._notLooking() });
            if (!docHidden()) this._fitActive();
        };
        document.addEventListener('visibilitychange', redeclare);
        // The device you are USING sizes the terminal. A PTY has one grid, and
        // the daemon takes the smallest viewer that is looking; "looking" used to
        // mean only "page visible", so an iPad on the couch held the Mac's
        // terminals at iPad width all day, and the Mac held the iPad wide in
        // turn. A screen with no input for VIEWER_IDLE_MS now releases its
        // claim exactly as a hidden one does, and the next touch, click, key or
        // wheel takes it back. Nothing changes when one device is attached, and
        // when every device is idle the daemon counts them all again — the old
        // smallest-wins grid — so this can only ever widen a screen.
        let idle = false;
        const wake = () => {
            this._lastLocalInput = performance.now();
            if (idle) { idle = false; redeclare(); }
        };
        for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
            window.addEventListener(ev, wake, { passive: true, capture: true });
        setInterval(() => {
            if (!idle && this._viewerIdle()) { idle = true; redeclare(); }
        }, 15000);
    }

    _viewerIdle() {
        return performance.now() - (this._lastLocalInput || 0) > (window.__soaViewerIdleMs || VIEWER_IDLE_MS);
    }

    // What the daemon should treat as "not looking": a hidden page, or a
    // visible one nobody has touched lately (see _watchVisibility).
    _notLooking() {
        return docHidden() || this._viewerIdle();
    }

    // Every tab shares ONE terminal area, so the active tab's measurement is
    // the right size for all of them — but only the active tab has a painted
    // xterm to measure, so a tab you have not visited since it was spawned (or
    // restored) never told its PTY anything and kept the 120-column spawn
    // default. On a wide window that agent then wraps its whole TUI at 120
    // columns inside a ~180-column emulator and leaves the remaining third as
    // a dead black slab down the right-hand side. Push the measured grid to
    // every tab so background agents wrap at the width you are looking at.
    _broadcastSize(cols, rows) {
        if (!(cols > 1 && rows > 1)) return;
        if (!this._sentSize) this._sentSize = new Map();
        const key = cols + 'x' + rows;
        for (const id of this.order) {
            const known = this._sentSize.get(id);
            if (known === key) continue;
            // A background tab is told a size EXACTLY ONCE — enough to lift it
            // off the 120x32 spawn default so its agent wraps sensibly before
            // you ever look at it. After that it is left alone until you switch
            // to it, where _activate fits it properly.
            //
            // Sending every size change to every tab turned one resize of the
            // visible terminal into twenty-two SIGWINCHes, and a SIGWINCH makes
            // Claude repaint its entire screen. Twenty-two full repaints at once,
            // arriving through a daemon whose event loop is already stalling, is
            // how the layout ends up shredded — and it got worse with every tab
            // added, which is exactly the reported shape.
            if (known && id !== this.activeId) continue;
            this._sentSize.set(id, key);
            this.bridge.input(INPUT_KIND.TERM_RESIZE, { id, cols, rows, hidden: this._notLooking() });
        }
    }

    // Coalesced: a window drag fires a fit per frame, and each PTY resize is a
    // SIGWINCH that repaints whatever full-screen UI the agent is drawing. Wait
    // for the size to settle, then tell every tab once.
    _broadcastSizeSoon() {
        if (this._bcTimer) clearTimeout(this._bcTimer);
        this._bcTimer = setTimeout(() => {
            this._bcTimer = null;
            const rt = this.tabs.get(this.activeId);
            // The size we REQUEST is what this window measured, not the grid
            // we adopted — reporting the adopted minimum back would ratchet it
            // down a little further every time.
            if (rt && rt._opened) {
                const want = rt._desired || { cols: rt.term.cols, rows: rt.term.rows };
                this._broadcastSize(want.cols, want.rows);
            }
        }, 250);
    }

    _sendSize() {
        const rt = this.tabs.get(this.activeId);
        if (!rt) return { cols: 120, rows: 32 };
        const sz = rt.fitNow();
        return { cols: sz.cols, rows: sz.rows };
    }

    async _onPasteImage(e) {
        // Only when a terminal is focused — otherwise leave inputs/modals alone.
        const focused = document.activeElement;
        const inTerm = focused && focused.closest && focused.closest('.xterm');
        if (!inTerm) return;
        const items = (e.clipboardData && e.clipboardData.items) || [];
        let imgItem = null;
        for (const it of items) { if (it.type && it.type.indexOf('image/') === 0) { imgItem = it; break; } }
        if (!imgItem) return;   // plain text paste → let xterm handle it normally
        e.preventDefault();
        e.stopPropagation();
        const id = this.activeId;
        if (id == null) return;
        const blob = imgItem.getAsFile && imgItem.getAsFile();
        if (!blob) { this._pasteFallbackCtrlV(id); return; }
        // Upload the image to a temp file on the machine running the shell, then
        // type its path into the prompt — like dragging a file into Claude Code.
        try {
            const p = await this._uploadPastedImage(blob);
            if (p) { this._pasteImagePath(id, p); return; }
        } catch (err) {
            console.warn('[paste-image] upload failed, falling back to Ctrl+V', err);
        }
        this._pasteFallbackCtrlV(id);
    }

    // Deliver an uploaded image's path as a *bracketed paste* (ESC[200~ …
    // ESC[201~), not typed keystrokes — that's how a drag-drop reaches Claude
    // Code, which is what makes it attach the image (vs. plain text).
    _pasteImagePath(id, p) {
        this.bridge.input(INPUT_KIND.TERM_KEYS, { id, text: '\x1b[200~' + this._shellQuote(p) + '\x1b[201~' });
        this.audio.play('granted');
    }

    // Top-bar camera: take a photo (or pick an image) and send it to the
    // active terminal through the same upload + bracketed paste as a pasted
    // clipboard image. The overlay is loaded on first use.
    async _openCamera() {
        const btn = $('#toggle-camera');
        let mod;
        try {
            mod = await import('/assets/cameraCapture.js?v=camera-20261220d');
        } catch (err) {
            console.warn('[camera] module failed to load', err);
            this._showCameraLoadError();
            return;
        }
        if (btn) btn.setAttribute('aria-expanded', 'true');
        this.audio.play('panels');
        mod.openCameraCapture({
            targetLabel: () => {
                const id = this.activeId;
                if (id == null) return '';
                const rt = this.tabs.get(id);
                return '#' + id + ((rt && rt.title) ? ' ' + rt.title : '');
            },
            send: async (blob) => {
                // The tab active at the moment of Send, not when the overlay opened.
                const id = this.activeId;
                if (id == null || !this.tabs.has(id)) throw new Error('no terminal tab is open');
                const p = await this._uploadPastedImage(blob);
                this._pasteImagePath(id, p);
            },
            onClose: () => {
                if (btn) btn.setAttribute('aria-expanded', 'false');
                const rt = this.tabs.get(this.activeId);
                if (this._browserWorkspace.visible) $('#toggle-more')?.focus();
                else if (rt && this.viewMode === 'tabs') this._focusTerm(rt);
            },
        });
    }

    // The camera overlay could not be fetched (offline, a tunnel blip): say so
    // in the .soa-toast chrome (red "!" icon) rather than leave the button
    // doing nothing. Top placement, like _showStatusToast; the bottom
    // .soa-toast--restore placement is kept for "Photo sent" only.
    _showCameraLoadError() {
        const old = document.getElementById('soa-camera-toast');
        if (old) old.remove();
        const toast = el('div', {
            id: 'soa-camera-toast', class: 'soa-toast', role: 'alert', 'aria-live': 'assertive',
        }, [el('div', { class: 'soa-toast-icon', 'aria-hidden': 'true', text: '!' }),
            el('div', { class: 'soa-toast-body' }, [el('p', { class: 'soa-toast-title',
                text: 'Camera could not load. Check the connection and try again.' })])]);
        document.body.appendChild(toast);
        requestAnimationFrame(() => toast.setAttribute('data-show', '1'));
        setTimeout(() => { toast.removeAttribute('data-show'); setTimeout(() => toast.remove(), 320); }, 6000);
    }

    _pasteFallbackCtrlV(id) {
        // Couldn't upload (endpoint missing / offline) — forward Ctrl+V so a
        // same-machine Claude Code can still read the system clipboard.
        this.bridge.input(INPUT_KIND.TERM_KEYS, { id, text: '\x16' });
    }

    async _uploadPastedImage(blob) {
        const cfg = window.__SOA_WEB__ || {};
        const base = String(cfg._resolvedBackend || cfg.backend || '').replace(/\/+$/, '');
        const tok = cfg._resolvedToken || cfg.token || '';
        const url = base + '/api/paste-image' + (tok ? '?t=' + encodeURIComponent(tok) : '');
        const res = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': blob.type || 'image/png' },
            body: blob,
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!data || !data.ok || !data.path) throw new Error('bad response');
        return data.path;
    }

    // Quote a path for the prompt only if it has characters that would split it.
    _shellQuote(p) {
        if (/^[\w@%+=:,./-]+$/.test(p)) return p;
        return "'" + String(p).replace(/'/g, "'\\''") + "'";
    }

    // A `tts` frame arrived (Claude finished a turn; the Stop hook sent its text).
    _onTTS(d) {
        if (!this._ttsEnabled) return;
        // A meeting is N agents finishing turns at once, so every member's Stop
        // hook fires a `tts` frame within seconds of the others. _speak cancels
        // the previous utterance, so the room would come out as a stutter of
        // half-sentences talking over each other. Read the transcript instead.
        if (this.viewMode === 'meeting') return;
        const text = d && d.text;
        if (!text) return;
        // Speak only the tab you're looking at by default, so multiple Claude
        // sessions don't talk over each other. tab === null = server couldn't tag.
        const tab = d.tab;
        if (tab != null && this.activeId != null && tab !== this.activeId) return;
        this._speak(text);
    }

    _speak(text) {
        try {
            const synth = window.speechSynthesis;
            if (!synth) return;
            if (!this._ttsVoice) this._ttsVoice = this._pickVoice();
            synth.cancel(); // interrupt any in-progress utterance
            const u = new SpeechSynthesisUtterance(String(text).slice(0, 4000));
            u.rate = 1.05; u.pitch = 1.0;
            if (this._ttsVoice) u.voice = this._ttsVoice;
            synth.speak(u);
        } catch (_) {}
    }

    _pickVoice() {
        try {
            const voices = window.speechSynthesis.getVoices() || [];
            if (!voices.length) return null;
            return voices.find(v => /Samantha|Karen|Daniel|Google US English/i.test(v.name) && /^en/i.test(v.lang))
                || voices.find(v => /en[-_]US/i.test(v.lang))
                || voices.find(v => /^en/i.test(v.lang))
                || null;
        } catch (_) { return null; }
    }

    _hotkey(e) {
        // Ctrl/Cmd+Shift+Up / Down — step to the previous or next turn in the
        // conversation. Works while the terminal has focus, which is where you
        // are when you want it, and does not collide with xterm's own
        // Shift+PageUp scrolling.
        if (!this._browserWorkspace.visible && (e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            const rt = this.tabs.get(this.activeId);
            if (rt) {
                e.preventDefault();
                rt.jumpToTurn(e.key === 'ArrowUp' ? -1 : 1);
                return;
            }
        }
        // Escape in tiles overlay → back to grid
        if (!this._browserWorkspace.visible && e.key === 'Escape' && this.viewMode === 'tiles' && this._tileOverlayId != null) {
            e.preventDefault();
            this._closeTileTerminal();
            return;
        }
        const focused = document.activeElement;
        const inInput = focused && (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA' || focused.tagName === 'SELECT' || focused.isContentEditable);
        const inTerm  = focused && focused.closest('.xterm');
        // Arrows and digits walk the strip as shown: archived tabs skipped, sort applied.
        const web = this._browserWorkspace;
        const shown = (!inInput && !inTerm) ? [...this._displayOrder(), ...web.pages.map(p => p.id)] : [];
        if (shown.length > 1) {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                const idx = shown.indexOf(web.selectedId ?? this.activeId);
                const next = e.key === 'ArrowLeft'
                    ? shown[(idx - 1 + shown.length) % shown.length]
                    : shown[(idx + 1) % shown.length];
                this._activate(next);
                return;
            }
            const digit = e.key >= '1' && e.key <= '9' ? +e.key - 1
                        : e.key === '0' ? 9 : -1;
            if (digit !== -1 && digit < shown.length && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                this._activate(shown[digit]);
                return;
            }
        }
        // Ctrl/Cmd+Shift+F — find, sort and archive tabs (Ctrl+Shift+K is the context canvas).
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
            e.preventDefault();
            this._toggleTabManager();
            return;
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't') {
            e.preventDefault();
            this.audio.play('granted');
            // This device opened the new tab — focus its new id when it lands.
            this._adoptNewTabIds = new Set(this.tabs.keys());
            this.bridge.input(INPUT_KIND.NEW_TAB, this._sendSize());
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'w') {
            e.preventDefault();
            if (web.visible) web.close(web.selectedId);
            else if (this.activeId != null) this._requestCloseTab(this.activeId);
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            this._restoreClosedTab();
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'b') {
            e.preventDefault();
            $('#toggle-sidebar').click();
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's') {
            e.preventDefault();
            openSettingsModal();
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
            e.preventDefault();
            this._toggleViewMode();
        }
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'h') {
            e.preventDefault();
            if (this._toggleActions) this._toggleActions();
        }
        // Ctrl/Cmd+Shift+\ — cycle the panel layout (standard → swapped → both
        // left). By code: Shift turns the key into '|' on US layouts and into
        // something else elsewhere.
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'Backslash') {
            e.preventDefault();
            if (this._toggleSides) this._toggleSides();
        }
    }

    // Resolve the saved theme setting, set <html data-theme> (re-themes the CSS
    // chrome instantly), and swap every live terminal's xterm palette to match.
    _applyTheme() {
        const resolved = applyThemeAttr(getSettings().theme);
        const xt = xtermTheme(resolved);
        for (const rt of this.tabs.values()) {
            try { if (rt.term) rt.term.options.theme = xt; } catch (_) {}
        }
        paintThemeAction(resolved);
        return resolved;
    }

    // Toolbar quick-toggle: dark <-> light (Settings has the full Auto/Dark/Light/Dim).
    _toggleTheme() {
        const next = resolveTheme(getSettings().theme) === 'dark' ? 'light' : 'dark';
        saveSettings({ theme: next });   // → 'soa:settings' → _applySettings → _applyTheme
        if (this.audio) this.audio.play('panels');
    }

    _applySettings(s) {
        for (const rt of this.tabs.values()) rt.applySettings(s);
        this._applyTheme();
        this._fitActive();
        if (this.audio) {
            if (typeof this.audio.setEnabled === 'function') this.audio.setEnabled(!!s.audio);
            if (typeof this.audio.setVolume === 'function')  this.audio.setVolume(s.audioVolume);
            if (typeof this.audio.setFeedbackEnabled === 'function') this.audio.setFeedbackEnabled(!s.disableFeedbackAudio);
        }
        const audioBtn = $('#toggle-audio');
        if (audioBtn) {
            audioBtn.dataset.state = s.audio ? 'on' : 'off';
            audioBtn.textContent = s.audio ? tr('topbar.audio_on') : tr('topbar.audio_off');
        }
        // Re-apply which view-switcher cells the user chose to show.
        this._applyViewButtonsVisibility(s);
    }

    // ── User profile chip ──────────────────────────────────────────────────

    async _initUserProfile() {
        const chip = $('#user-chip');
        if (!chip) return;

        // Open Settings → Profile tab on click
        chip.addEventListener('click', () => {
            this.audio.play('panels');
            openSettingsModal({ tab: 'profile' });
        });

        // Refresh chip whenever profile is saved from settings
        window.addEventListener('soa:profile-updated', e => this._updateUserChip(e.detail));
        // The profile pane broadcasts the egress country as it polls — mirror its
        // flag onto the always-visible chip.
        window.addEventListener('soa:user-geo', e => this._setChipFlag(e.detail && e.detail.flag));
        // The CLAUDE sidebar widget deep-links here: manager view, USAGE pane.
        window.addEventListener('soa:open-usage', () => {
            if (!this._managerEnabled()) return; // entitlement gate: no manager deep-link when unentitled
            this.viewMode = 'manager';
            try { localStorage.setItem('soa_web_view_mode', 'manager'); } catch (_) {}
            this._applyViewMode();
            this._setManagerSub('usage');
        });

        // Load current profile from server
        try {
            const { ok, profile } = await this._apiJson('/api/user/profile');
            if (ok && profile) {
                this._updateUserChip(profile);
                // Start GPS watcher if user previously permitted
                if (profile.locationPermission && navigator.geolocation) {
                    this._startGeoWatch(profile.displayName || 'You');
                }
            }
        } catch (_) {}

        // Seed the chip's country flag immediately (don't wait for the pane to open).
        try {
            const stats = await this._apiJson('/api/user/stats');
            if (stats && stats.ok) this._setChipFlag(iso2ToFlagEmoji(stats.country));
        } catch (_) {}
    }

    // Small same-origin JSON GET that carries the resolved backend + token.
    async _apiJson(path) {
        const cfg = window.__SOA_WEB__ || {};
        // Same reason as settings.js _apiFetch: an empty base must resolve
        // against the page, not throw an Invalid URL at the caller.
        const url = new URL((cfg._resolvedBackend || '') + path, location.href);
        if (cfg._resolvedToken) url.searchParams.set('t', cfg._resolvedToken);
        const res = await fetch(url.toString(), { credentials: 'include' });
        return res.json();
    }

    _setChipFlag(flag) {
        const el = $('#user-chip .user-chip-flag');
        if (!el) return;
        // Hide the generic globe so the chip stays clean until we know the country.
        if (!flag || flag === '🌍') { el.textContent = ''; return; }
        el.textContent = flag;
    }

    _updateUserChip(profile) {
        const chip = $('#user-chip');
        if (!chip) return;
        const avatar = chip.querySelector('.user-avatar');
        const nameEl = chip.querySelector('.user-chip-name');
        const name = (profile.displayName || 'User').trim();
        const color = profile.avatarColor || '#4a6566';
        if (avatar) {
            avatar.dataset.initial = name.charAt(0).toUpperCase();
            avatar.style.background = color;
        }
        if (nameEl) nameEl.textContent = name;
        chip.title = `${name} — click to edit profile`;
    }

    _startGeoWatch(displayName) {
        if (this._geoWatchId != null) return; // already watching
        this._geoWatchId = navigator.geolocation.watchPosition(
            pos => {
                window.dispatchEvent(new CustomEvent('soa:user-location', {
                    detail: { lat: pos.coords.latitude, lon: pos.coords.longitude, name: displayName },
                }));
            },
            () => {},
            { timeout: 15_000, maximumAge: 5 * 60_000 },
        );
    }

    // ── Tiles view ──────────────────────────────────────────────────────

    _toggleViewMode() {
        // Cycle: tabs → dashboard (flat tiles) → grouped (category rows) → tabs.
        if (this.viewMode !== 'tiles') { this.viewMode = 'tiles'; this.tilesGrouped = false; }
        else if (!this.tilesGrouped) { this.tilesGrouped = true; }
        else { this.viewMode = 'tabs'; this.tilesGrouped = false; }
        try {
            localStorage.setItem('soa_web_view_mode', this.viewMode);
            localStorage.setItem('soa_web_tiles_grouped', this.tilesGrouped ? '1' : '0');
        } catch (_) {}
        this._applyViewMode();
        this._updateViewBtn();
        this.audio.play('panels');
    }

    // Direct view selection from the unified switcher. SELECT semantics (unlike
    // the toggle-* methods the keyboard shortcuts use): a cell click enters that
    // view; clicking TILES again toggles the grouped sub-layout.
    _setView(mode) {
        if (mode === 'manager' && !this._managerEnabled()) return;
        if (mode === 'tiles') {
            if (this.viewMode !== 'tiles') { this.viewMode = 'tiles'; this.tilesGrouped = false; }
            else { this.tilesGrouped = !this.tilesGrouped; }
        } else if (!mode || mode === 'tabs') {
            this.viewMode = 'tabs'; this.tilesGrouped = false;
        } else {
            this.viewMode = mode;   // manager | chat | meeting | monitor
        }
        try {
            localStorage.setItem('soa_web_view_mode', this.viewMode);
            localStorage.setItem('soa_web_tiles_grouped', this.tilesGrouped ? '1' : '0');
        } catch (_) {}
        this._applyViewMode();
        this._syncViewSwitch();
        this.audio.play('panels');
    }

    // Single source of truth for the switcher chrome: highlight the active
    // view's cell, refresh the chat unread badge, and re-apply cell visibility
    // (settings + manager entitlement). Every legacy _update*Btn name delegates
    // here so all existing call sites keep the switcher in sync.
    _syncViewSwitch() {
        const sw = $('#view-switch');
        if (!sw) return;
        const active = this.viewMode || 'tabs';
        sw.querySelectorAll('.view-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.view === active);
        });
        const badge = sw.querySelector('#view-chat .chat-badge');
        if (badge) {
            const n = (active === 'chat' && !this._browserWorkspace?.visible) ? 0 : (this._chatUnread || 0);
            badge.textContent = n > 99 ? '99+' : String(n);
            badge.hidden = !n;
        }
        this._applyViewButtonsVisibility(getSettings());
    }

    // Show/hide each switcher cell per the user's Settings preference (all shown
    // by default). The manager cell is additionally gated on the entitlement.
    _applyViewButtonsVisibility(s) {
        const sw = $('#view-switch');
        if (!sw) return;
        const pref = (s && s.viewButtons) || {};
        sw.querySelectorAll('.view-btn').forEach(btn => {
            const v = btn.dataset.view;           // tabs|tiles|manager|chat|meeting|monitor
            let show = pref[v] !== false;         // default: shown unless explicitly off
            if (v === 'manager') show = show && this._managerEnabled();
            if (v === 'tabs') show = true;        // never hide the escape hatch to the terminal
            btn.hidden = !show;
        });
    }

    // Back-compat shims — the toggle-* flows and entitlement code call these.
    _updateViewBtn()    { this._syncViewSwitch(); }

    _applyViewMode() {
        this._browserWorkspace?.hide();
        const shell = $('#shell');
        // Leaving the monitor → stop its stream + poll before switching away.
        if (this.viewMode !== 'monitor') this._teardownMonitor();
        if (this.viewMode !== 'manager') this._teardownManager();
        if (this.viewMode !== 'chat') this._teardownChat();
        if (this.viewMode !== 'meeting') this._teardownMeeting();
        if (this.viewMode === 'tiles') {
            shell.setAttribute('data-view', 'tiles');
            this._closeTileTerminal();
            this._renderTiles();
            for (const [, rt] of this.tabs) rt.container.classList.remove('active');
        } else if (this.viewMode === 'monitor') {
            shell.setAttribute('data-view', 'monitor');
            this._removeTilesGrid();
            this._removeTileOverlay();
            for (const [, rt] of this.tabs) rt.container.classList.remove('active');
            this._enterMonitor();
        } else if (this.viewMode === 'manager') {
            shell.setAttribute('data-view', 'manager');
            this._removeTilesGrid();
            this._removeTileOverlay();
            for (const [, rt] of this.tabs) rt.container.classList.remove('active');
            this._enterManager();
        } else if (this.viewMode === 'chat') {
            shell.setAttribute('data-view', 'chat');
            this._removeTilesGrid();
            this._removeTileOverlay();
            for (const [, rt] of this.tabs) rt.container.classList.remove('active');
            this._enterChat();
        } else if (this.viewMode === 'meeting') {
            shell.setAttribute('data-view', 'meeting');
            this._removeTilesGrid();
            this._removeTileOverlay();
            // Dropping .active off every terminal is not cosmetic: .term only
            // paints when it has .active, and a live xterm left painted under an
            // absolutely-positioned overlay bleeds through it.
            for (const [, rt] of this.tabs) rt.container.classList.remove('active');
            this._enterMeeting();
        } else {
            shell.removeAttribute('data-view');
            this._removeTilesGrid();
            this._removeTileOverlay();
            const rt = this.tabs.get(this.activeId);
            if (rt) {
                rt.container.classList.add('active');
                rt.fitNow();
                rt.followOnShow();
                this._focusTerm(rt);
            }
        }
        this._updateManagerBtn();
        this._updateChatBtn();
    }

    // ── MONITOR view ────────────────────────────────────────────────────────
    // One screen showing every agent's OWN live browser (per-tab isolated
    // instances) plus every open localhost port. Browser frames arrive over the
    // WS stamped with their tab id and get routed to the matching cell.
    _toggleMonitor() {
        this.viewMode = this.viewMode === 'monitor' ? 'tabs' : 'monitor';
        try { localStorage.setItem('soa_web_view_mode', this.viewMode); } catch (_) {}
        this._applyViewMode();
        this._updateViewBtn();
        this._updateMonitorBtn();
        this.audio.play('panels');
    }

    _updateMonitorBtn() { this._syncViewSwitch(); }

    _enterMonitor() {
        if (!this._monitorEl) {
            this._monitorGridEl = el('div', { class: 'monitor-grid', 'data-empty': 'Loading…' });
            this._monitorPortsEl = el('div', { class: 'monitor-ports' });
            this._monitorEl = el('div', { class: 'monitor-view' }, [
                el('div', { class: 'monitor-head', text: '◉ AGENT BROWSERS' }),
                this._monitorGridEl,
                el('div', { class: 'monitor-head', text: '⊞ LOCALHOST PORTS' }),
                this._monitorPortsEl,
            ]);
            this.termsEl.appendChild(this._monitorEl);
        }
        this._monitorEl.style.display = '';
        if (!this._monitorFrames) this._monitorFrames = new Map();
        // Watch every agent browser instance; the server streams each one's
        // frames stamped with its tab id (routed by _onBrowserFrame).
        try { this.bridge.input(INPUT_KIND.BROWSER_SUBSCRIBE, { id: '*' }); } catch (_) {}
        this._monitorSubscribed = true;
        this._renderMonitor();
        if (this._monitorTimer) clearInterval(this._monitorTimer);
        // Re-list instances/ports periodically so new browsers + ports appear.
        this._monitorTimer = setInterval(() => { if (!document.hidden) this._renderMonitor(); }, 4000);
    }

    _teardownMonitor() {
        if (this._monitorTimer) { clearInterval(this._monitorTimer); this._monitorTimer = null; }
        if (this._monitorSubscribed) {
            try { this.bridge.input(INPUT_KIND.BROWSER_UNSUBSCRIBE, { id: '*' }); } catch (_) {}
            this._monitorSubscribed = false;
        }
        if (this._monitorEl) this._monitorEl.style.display = 'none';
    }

    _onBrowserFrame(d) {
        if (!d || d.tabId == null) return;
        const key = String(d.tabId);
        // Cache the latest frame for every instance, unconditionally. CDP emits
        // the initial screencast frame the instant the cast starts — often the
        // ONLY frame for an idle page — and it can land BEFORE the 4s instance
        // poll has built this tab's grid cell. Without this cache that first
        // frame was dropped and the cell stayed blank forever (the bug).
        if (d.data) {
            if (!this._monitorFrames) this._monitorFrames = new Map();
            this._monitorFrames.set(key, d.data);
        }
        if (this.viewMode !== 'monitor' || !this._monitorGridEl) return;
        // Build the cell on demand so the first frame paints immediately rather
        // than waiting up to 4s for the next _renderMonitor poll to create it.
        const cell = this._ensureMonitorCell(key);
        const img = cell && cell.querySelector('.mon-frame');
        if (img && d.data) img.src = 'data:image/jpeg;base64,' + d.data;
    }

    // Create (or fetch) the grid cell for an agent-browser instance, painting
    // any cached frame so a cell is never blank while we already hold a frame.
    _ensureMonitorCell(key) {
        if (!this._monitorGridEl) return null;
        let cell = this._monitorGridEl.querySelector(`[data-mon-tab="${CSS.escape(key)}"]`);
        if (!cell) {
            cell = el('div', { class: 'mon-cell', 'data-mon-tab': key }, [
                el('div', { class: 'mon-bar' }, [
                    el('span', { class: 'mon-title', text: 'tab ' + key }),
                    el('span', { class: 'mon-url' }),
                ]),
                el('img', { class: 'mon-frame', alt: '' }),
            ]);
            this._monitorGridEl.appendChild(cell);
            this._monitorGridEl.dataset.empty = '';
        }
        const cached = this._monitorFrames && this._monitorFrames.get(key);
        const img = cell.querySelector('.mon-frame');
        if (cached && img && !img.getAttribute('src')) img.src = 'data:image/jpeg;base64,' + cached;
        return cell;
    }

    async _fetchBrowserInstances() {
        try {
            const backend = (window.__SOA_WEB__ || {})._resolvedBackend || '';
            const token = (window.__SOA_WEB__ || {})._resolvedToken || '';
            // apiUrl adds the password unlock beside the token: the endpoint is
            // authenticated now, and a cookie-less client needs both.
            const res = await fetch(apiUrl(backend, token, '/api/agent-browser'), {
                method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'list' }),
            });
            if (!res.ok) return [];
            const j = await res.json();
            return (j && j.instances) || [];
        } catch (_) { return []; }
    }

    async _renderMonitor() {
        if (this.viewMode !== 'monitor' || !this._monitorGridEl) return;
        const instances = await this._fetchBrowserInstances();
        if (this.viewMode !== 'monitor' || !this._monitorGridEl) return; // re-check post-await
        const seen = new Set();
        for (const inst of instances) {
            const key = String(inst.tabId);
            seen.add(key);
            const cell = this._ensureMonitorCell(key);
            const tab = this.tabs.get(Number(inst.tabId));
            cell.querySelector('.mon-title').textContent = (tab && tab.title) || ('tab ' + inst.tabId);
            cell.querySelector('.mon-url').textContent = inst.url || '';
        }
        for (const node of [...this._monitorGridEl.querySelectorAll('.mon-cell')]) {
            if (!seen.has(node.dataset.monTab)) {
                if (this._monitorFrames) this._monitorFrames.delete(node.dataset.monTab);
                node.remove();
            }
        }
        this._monitorGridEl.dataset.empty = instances.length ? ''
            : 'No agent browsers yet — when an agent runs `soa-browser open …` its session appears here.';
        this._renderMonitorPorts();
    }

    async _renderMonitorPorts() {
        if (!this._monitorPortsEl) return;
        let ports = [];
        try {
            const backend = (window.__SOA_WEB__ || {})._resolvedBackend || '';
            const token = (window.__SOA_WEB__ || {})._resolvedToken || '';
            const url = new URL(backend + '/api/ports');
            if (token) url.searchParams.set('t', token);
            const res = await fetch(url.toString(), { credentials: 'include' });
            if (res.ok) { const { data } = await res.json(); ports = (data && data.ports) || []; }
        } catch (_) { return; }
        if (this.viewMode !== 'monitor' || !this._monitorPortsEl) return;
        this._monitorPortsEl.replaceChildren(...ports.map(p => el('button', {
            class: 'mon-port', type: 'button',
            title: `Open localhost:${p.port} (${p.process}) in the preview`,
            text: `:${p.port} — ${p.process}`,
            onclick: async () => {
                try { const wp = await import('/assets/previewPanel.js?v=multi-chat-20261228'); wp.openPreviewModal(this, String(p.port)); }
                catch (err) { console.warn('[monitor] preview open failed', err); }
            },
        })));
        if (!ports.length) this._monitorPortsEl.dataset.empty = 'No open localhost ports.';
        else this._monitorPortsEl.dataset.empty = '';
    }

    // ── Manager entitlement (premium gate) ───────────────────────────────────
    // The fleet-manager view is manager-only. Fetch the entitlement on boot;
    // fails safe — on any error the default (manager: false → hidden) stands.
    async _loadCapabilities() {
        try {
            const { ok, capabilities } = await this._apiJson('/api/capabilities');
            if (ok && capabilities) this._caps = capabilities;
        } catch (_) { /* keep fail-safe default (manager hidden) */ }
        this._applyManagerEntitlement();
    }

    _managerEnabled() { return !!(this._caps && this._caps.manager); }

    // Show/hide the fleet-manager entry point based on the entitlement, and
    // bounce out of the manager view if we somehow landed there unentitled
    // (e.g. a stale localStorage view mode).
    _applyManagerEntitlement() {
        if (!this._managerEnabled() && this.viewMode === 'manager') {
            this.viewMode = 'tabs';
            try { localStorage.setItem('soa_web_view_mode', 'tabs'); } catch (_) {}
            this._applyViewMode();
        }
        // _syncViewSwitch re-applies cell visibility, which gates the manager
        // cell on the entitlement (and the user's Settings preference).
        this._syncViewSwitch();
    }

    // ── MANAGER view — interactive fleet dashboard ──────────────────────────
    // Desktop mirror of the mobile DASH: live fleet counts, the per-session
    // oversight list with actions, the shared manager to-do list, agent
    // browsers + ports, a chat line into the manager agent's terminal, and a
    // cohort broadcast (CAST). Reads the same `manager` WS snapshot the fleet
    // bar uses; actions go over the WS input path (term-keys / hotkey — the
    // same reliable path the keyboard uses) and the /api/manager endpoints.
    _toggleManager() {
        // Entitlement gate: never switch into the manager view when unentitled.
        if (!this._managerEnabled()) { if (this.viewMode === 'manager') this.viewMode = 'tabs'; return; }
        this.viewMode = this.viewMode === 'manager' ? 'tabs' : 'manager';
        try { localStorage.setItem('soa_web_view_mode', this.viewMode); } catch (_) {}
        this._applyViewMode();
        this._updateViewBtn();
        this._updateMonitorBtn();
        this.audio.play('panels');
    }

    _updateManagerBtn() { this._syncViewSwitch(); }

    async _managerApi(path, body) {
        const backend = (window.__SOA_WEB__ || {})._resolvedBackend || '';
        const token = (window.__SOA_WEB__ || {})._resolvedToken || '';
        const url = new URL(backend + path);
        if (token) url.searchParams.set('t', token);
        const res = await fetch(url.toString(), body == null
            ? { credentials: 'include' }
            : { method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
    }

    // Freshen the fleet snapshot (todos included). The WS `manager` frame keeps
    // it live afterwards; the fetch avoids a cold first paint on entry.
    async _pullManager() {
        try {
            const d = await this._managerApi('/api/manager');
            if (d && d.ok !== false && d.counts) { this._manager = d; this._renderManagerView(); }
        } catch (_) { /* keep the last WS frame */ }
    }

    // The manager agent's tab: server-designated when available, else best
    // effort by title so chat still lands somewhere sensible.
    _managerTabId() {
        const d = this._manager || {};
        if (d.managerTabId != null) return d.managerTabId;
        const s = (d.sessions || []).find(x => /manager|chef/i.test(x.title || ''));
        return s ? s.id : null;
    }

    _enterManager() {
        if (!this._managerEl) this._buildManagerView();
        this._managerEl.style.display = '';
        this._renderManagerView();
        this._pullManager();
        this._refreshManagerMonitor();
        if (this._managerTimer) clearInterval(this._managerTimer);
        // Sessions update live via WS manager frames; this poll only freshens
        // what has no push channel (to-dos edited by the manager agent, ports).
        this._managerTimer = setInterval(() => {
            if (document.hidden || this.viewMode !== 'manager') return;
            this._pullManager();
            if (this._mgrvSub === 'monitor') this._refreshManagerMonitor();
            if (this._mgrvSub === 'usage') this._refreshManagerUsage();
        }, 10_000);
    }

    _teardownManager() {
        if (this._managerTimer) { clearInterval(this._managerTimer); this._managerTimer = null; }
        if (this._mgruTimer) { clearInterval(this._mgruTimer); this._mgruTimer = null; }
        if (this._managerEl) this._managerEl.style.display = 'none';
    }

    // ── CHAT view — IM-style messaging with any agent (or the manager) ──────────
    // Desktop port of the mobile CHAT. Talk to a chosen session in plain bubbles
    // instead of the raw terminal: your line is typed into that session's PTY
    // (the same term-keys path the keyboard uses), and the agent's turn-final
    // messages — the `tts` frames the Stop hook / soa-msg emit, each tagged with
    // its source tab — come back as summarized bubbles in that agent's thread.
    // A target picker lets you message the MANAGER agent from anywhere, regardless
    // of which terminal tab happens to be active (the gap that made "where is the
    // manager chat?" confusing).
    _toggleChat() {
        this.viewMode = this.viewMode === 'chat' ? 'tabs' : 'chat';
        try { localStorage.setItem('soa_web_view_mode', this.viewMode); } catch (_) {}
        this._applyViewMode();
        this._updateViewBtn();
        this._updateManagerBtn();
        this.audio.play('panels');
    }

    _updateChatBtn() { this._syncViewSwitch(); }

    _enterChat() {
        if (!this._chatEl) this._buildChatView();
        this._chatUnread = 0;
        this._chatEl.style.display = '';
        this._renderChatHead();
        this._renderChat();
        this._renderChatStatus();
        this._updateChatBtn();
        setTimeout(() => maybeFocus(this._chatInput), 0);
    }

    _teardownChat() {
        if (this._chatEl) this._chatEl.style.display = 'none';
    }

    // Built once; only the log/targets/status re-render on frames, so typing in
    // the composer never loses focus.
    _buildChatView() {
        this._chatHeadLabel = el('span', { class: 'chat-head-target' });
        this._chatStatusEl = el('div', { class: 'chat-status' }, [
            el('span', { class: 'chat-status-dot' }),
            el('span', { class: 'chat-status-text' }),
        ]);
        this._chatHeadEl = el('div', { class: 'chat-head' }, [
            el('span', { class: 'chat-head-label', text: 'CHATTING WITH' }),
            this._chatHeadLabel,
            this._chatStatusEl,
        ]);
        this._chatLogEl = el('div', { class: 'chat-log' });
        this._chatInput = el('textarea', { class: 'chat-input', rows: '1', autocomplete: 'off', spellcheck: 'true',
            placeholder: 'Message this agent — lands in its terminal…' });
        this._chatInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this._sendChat(); }
        });
        const composer = el('form', { class: 'chat-composer',
            onsubmit: (e) => { e.preventDefault(); this._sendChat(); } }, [
            this._chatInput,
            el('button', { class: 'chat-send', type: 'submit', title: 'Send', text: '➤' }),
        ]);
        this._chatEl = el('div', { class: 'chat-view' }, [
            this._chatHeadEl,
            this._chatLogEl,
            composer,
        ]);
        this.termsEl.appendChild(this._chatEl);
    }

    // Who the CHAT is talking to = the active tab (selected via the top strip).
    _chatTitleFor(id) {
        if (id == null) return null;
        const s = ((this._manager && this._manager.sessions) || []).find(x => x.id === id);
        if (s && s.title) return s.title;
        const rt = this.tabs.get(id);
        return (rt && rt.title) || ('tab ' + id);
    }

    _renderChatHead() {
        if (!this._chatHeadLabel) return;
        const id = this.activeId;
        if (id == null) { this._chatHeadLabel.textContent = '—'; return; }
        const isMgr = id === this._managerTabId();
        this._chatHeadLabel.textContent =
            (isMgr ? '🧭 ' : '') + '#' + id + ' ' + this._chatTitleFor(id) + (isMgr ? '  (manager)' : '');
    }

    _pushChat(tabId, msg) {
        if (tabId == null) return;
        if (!this._chatThreads.has(tabId)) this._chatThreads.set(tabId, []);
        const thread = this._chatThreads.get(tabId);
        thread.push(msg);
        if (thread.length > 200) thread.shift();   // cap memory per thread
    }

    // Every agent turn-final message becomes a bubble in that agent's thread —
    // independent of whether speech is on or which tab is live.
    _onAgentMessage(d) {
        const text = d && d.text;
        if (!text) return;
        const tab = (d.tab != null) ? d.tab : this.activeId;
        if (tab == null) return;
        this._pushChat(tab, { from: 'agent', full: String(text), t: Date.now() });
        if (!this._browserWorkspace?.visible && this.viewMode === 'chat' && tab === this.activeId) {
            this._renderChat();
        } else {
            this._chatUnread++;
            this._updateChatBtn();
            // A meeting turns every member's turn-final message into a banner,
            // so a 4-agent room would stack toasts over the transcript the user
            // is trying to read. The room itself is the notification.
            if (this.viewMode !== 'meeting') this._showImBanner(tab, String(text));
        }
    }

    // iOS-style notification banner for an incoming IM. Rendered on <body> via the
    // shared .soa-toast (fixed, top, safe-area-aware, width-capped) so it can never
    // clip the way the in-tray corner badge does. Tap → open that agent's thread.
    _showImBanner(tabId, text) {
        const tab = this.tabs.get(tabId);
        const existing = document.getElementById('soa-im-banner');
        if (existing) existing.remove();
        const banner = el('div', { id: 'soa-im-banner', class: 'soa-toast soa-toast--im', role: 'button', tabindex: '0', 'aria-live': 'polite' }, [
            el('div', { class: 'soa-toast-icon', 'aria-hidden': 'true', text: '🗨︎' }),
            el('div', { class: 'soa-toast-body' }, [
                el('p', { class: 'soa-toast-title', text: '#' + tabId + ' ' + this._chatTitleFor(tabId) }),
                el('p', { class: 'soa-toast-text', text: String(text).replace(/\s+/g, ' ').trim() }),
            ]),
        ]);
        document.body.appendChild(banner);
        requestAnimationFrame(() => banner.setAttribute('data-show', '1'));
        const dismiss = () => {
            banner.removeAttribute('data-show');
            clearTimeout(this._imBannerTimer);
            setTimeout(() => banner.remove(), 320);
        };
        const open = () => {
            if (tab) this._openNotificationTab(tabId, tab);
            dismiss();
        };
        banner.addEventListener('click', open);
        banner.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
        });
        clearTimeout(this._imBannerTimer);
        this._imBannerTimer = setTimeout(dismiss, 5000);
    }

    _sendChat() {
        const raw = (this._chatInput && this._chatInput.value || '').trim();
        if (!raw) return;
        const id = this.activeId;
        if (id == null) return;
        // Type it into the PTY (newline submits, like Enter in the terminal).
        this.bridge.input(INPUT_KIND.TERM_KEYS, { id, text: raw + '\r' });
        this._pushChat(id, { from: 'you', full: raw, t: Date.now() });
        this._chatInput.value = '';
        this._chatInput.style.height = 'auto';
        this._renderChat();
        // 'granted', not 'tabSwitch': there is no tabSwitch cue in audiofx.js
        // CUES, so the old name silently played nothing on every send.
        this.audio.play('granted');
    }

    _summarizeChat(text, limit = 60) {
        const clean = String(text).replace(/\s+/g, ' ').trim();
        const words = clean.split(' ');
        if (words.length <= limit) return { short: clean, truncated: false };
        return { short: words.slice(0, limit).join(' ') + '…', truncated: true };
    }

    _renderChat() {
        if (!this._chatLogEl) return;
        const thread = this._chatThreads.get(this.activeId) || [];
        if (!thread.length) {
            this._chatLogEl.replaceChildren(el('div', { class: 'chat-empty' }, [
                'No messages yet with this agent.', el('br'),
                'Type below — your line goes into its terminal, and its replies appear here (summarized). Switch tabs up top to talk to the manager or another agent.',
            ]));
            return;
        }
        const frag = document.createDocumentFragment();
        for (const m of thread) {
            const bubble = el('div', { class: 'chat-msg ' + (m.from === 'you' ? 'you' : 'agent') });
            if (m.from === 'agent') {
                const { short, truncated } = this._summarizeChat(m.full);
                if (truncated) {
                    bubble.classList.add('expandable');
                    bubble.dataset.expanded = '0';
                    bubble.textContent = short;
                    bubble.appendChild(el('span', { class: 'chat-more', text: ' more' }));
                    bubble.addEventListener('click', () => {
                        const exp = bubble.dataset.expanded === '1';
                        bubble.dataset.expanded = exp ? '0' : '1';
                        bubble.textContent = exp ? short : m.full.replace(/\s+/g, ' ').trim();
                        if (exp) bubble.appendChild(el('span', { class: 'chat-more', text: ' more' }));
                        this._scrollChatBottom();
                    });
                } else {
                    bubble.textContent = short;
                }
            } else {
                bubble.textContent = m.full;
            }
            frag.appendChild(bubble);
        }
        this._chatLogEl.replaceChildren(frag);
        this._scrollChatBottom();
    }

    _scrollChatBottom() {
        if (this._chatLogEl) this._chatLogEl.scrollTop = this._chatLogEl.scrollHeight;
    }

    // Reflect the target agent's live state (from the fleet snapshot) so you can
    // see it's thinking / waiting on you even between final messages.
    _renderChatStatus() {
        if (!this._chatStatusEl) return;
        const s = ((this._manager && this._manager.sessions) || []).find(x => x.id === this.activeId);
        const textEl = this._chatStatusEl.querySelector('.chat-status-text');
        let state = '', label = 'ready';
        if (s) {
            if (s.status === 'working')        { state = 'working';   label = 'working'; }
            else if (s.status === 'attention') { state = 'input';     label = 'awaiting your input'; }
            else if (s.status === 'done')      { state = 'completed'; label = 'done'; }
            else                               { state = '';          label = 'idle'; }
            if (s.ctxPct != null) label += ' · ctx ' + s.ctxPct + '%';
        }
        if (state) this._chatStatusEl.setAttribute('data-state', state);
        else this._chatStatusEl.removeAttribute('data-state');
        if (textEl) textEl.textContent = label;
    }

    // ── MEETING view — one groupchat room, several agents at once ───────────────
    // The desktop face of `soa-meet`. Where CHAT is N private threads (your line
    // is typed into ONE agent's PTY), a meeting is ONE thread with many speakers:
    // your message is a single POST to the server, which appends it to a shared
    // ledger and relays it to every member. That difference is the whole feature
    // — a fan-out into N terminals gives each agent only YOUR text and never each
    // other's, which is exactly the "agents talking past each other" bug meetings
    // exist to fix. So nothing in here ever sends term-keys or _broadcastRaw, and
    // it must not: /api/sessions (the agent-facing half `soa-meet` speaks) is
    // loopback-only and unreachable from a tunneled browser anyway.
    //
    // Everything on screen is server truth: the transcript comes from the ledger
    // (WS `meeting` frames plus a ?since= delta refetch on entry) and the roster
    // + budgets come from `meetView` (WS `manager` frames). Pacing is structural
    // and MUST be visible — only a human message recharges the relay budget, so
    // once relayHops >= relayMax the agents deliberately go quiet, and a room
    // that looks silent for no stated reason reads as a broken feature.
    _enterMeeting() {
        if (!this._meetEl) this._buildMeetingView();
        this._meetEl.style.display = '';
        // Paint from cache first so the switch is instant, then reconcile.
        this._renderMeetHead();
        this._renderMeetRoster();
        this._renderMeetLog();
        this._refreshMeeting();
        if (this._meetTimer) clearInterval(this._meetTimer);
        // Rooms are pushed (`meeting` for lines, `manager` for status), so this
        // poll is only a safety net for a frame missed across a reconnect — the
        // ?since= delta makes it nearly free.
        this._meetTimer = setInterval(() => {
            if (document.hidden || this.viewMode !== 'meeting') return;
            this._refreshMeeting();
        }, 15_000);
        setTimeout(() => maybeFocus(this._meetInput), 0);
    }

    _teardownMeeting() {
        if (this._meetTimer) { clearInterval(this._meetTimer); this._meetTimer = null; }
        if (this._meetEl) this._meetEl.style.display = 'none';
        // Leaving the view disarms the two-step ADJOURN, so coming back can't
        // fire a close the user armed minutes ago and forgot about.
        this._meetEndArmed = false;
    }

    // Built ONCE. Only the log, the roster, the head and the picker's candidate
    // chips re-render on frames — never the composer or the room-name input, so
    // an inbound line from another agent can't eat the character you were typing.
    _buildMeetingView() {
        this._meetTitleEl = el('span', { class: 'chat-head-target' });
        this._meetRoomSel = el('select', {
            class: 'meet-room-sel', title: 'Which room to show',
            onchange: () => this._setMeetRoom(this._meetRoomSel.value),
        });
        this._meetMetersEl = el('div', { class: 'meet-meters' });
        this._meetStatusEl = el('div', { class: 'chat-status' }, [
            el('span', { class: 'chat-status-dot' }),
            el('span', { class: 'chat-status-text' }),
        ]);
        this._meetHeadEl = el('div', { class: 'chat-head' }, [
            el('span', { class: 'chat-head-label', text: 'MEETING' }),
            this._meetTitleEl,
            this._meetRoomSel,
            this._meetMetersEl,
            this._meetStatusEl,
        ]);

        this._meetRosterEl = el('div', { class: 'meet-roster' });
        this._meetLogEl = el('div', { class: 'chat-log' });
        this._meetQuietEl = el('div', { class: 'meet-quiet', hidden: '' });
        this._meetClosedEl = el('div', { class: 'meet-closed', hidden: '' });

        // Actions.
        this._meetConveneBtn = el('button', {
            class: 'mgrv-chip', type: 'button', text: '＋ CONVENE',
            title: 'Open a new room and pick which agents sit in it',
            onclick: () => this._toggleMeetPicker('convene'),
        });
        this._meetAddBtn = el('button', {
            class: 'mgrv-chip', type: 'button', text: '＋ MEMBER',
            title: 'Add another agent to this room mid-meeting',
            onclick: () => this._toggleMeetPicker('add'),
        });
        this._meetEndBtn = el('button', {
            class: 'mgrv-chip', type: 'button', text: '■ ADJOURN',
            title: 'Close this room — the members stop being relayed',
            onclick: () => this._meetAdjourn(),
        });
        this._meetActionsEl = el('div', { class: 'meet-actions' }, [
            this._meetConveneBtn,
            this._meetAddBtn,
            el('span', { class: 'meet-actions-spacer' }),
            this._meetEndBtn,
        ]);

        // Convene / add-member picker.
        this._meetNameInput = el('input', {
            class: 'mgrv-input', type: 'text', maxlength: '40',
            autocomplete: 'off', spellcheck: 'false',
            placeholder: 'Room name — e.g. standup',
        });
        this._meetNameRow = el('div', { class: 'meet-picker-row' }, [
            el('span', { class: 'mgrv-label', text: 'ROOM' }),
            this._meetNameInput,
            // 'free' = everyone answers every line; 'round' = roster order, which
            // is calmer and cheaper with many agents. Neither picked = the server
            // decides from the roster size, which is the right default.
            el('button', { class: 'mgrv-chip', type: 'button', text: 'FREE',
                title: 'Every member may answer every message',
                onclick: (e) => this._setMeetMode('free', e.currentTarget) }),
            el('button', { class: 'mgrv-chip', type: 'button', text: 'ROUND',
                title: 'Members answer in roster order — calmer and cheaper with 5+ agents',
                onclick: (e) => this._setMeetMode('round', e.currentTarget) }),
        ]);
        this._meetCandsEl = el('div', { class: 'meet-cands' });
        this._meetPickerGoBtn = el('button', {
            class: 'mgrv-send', type: 'button', text: 'CONVENE',
            onclick: () => this._meetPickerGo(),
        });
        this._meetPickerHintEl = el('div', { class: 'meet-hint' });
        this._meetPickerEl = el('div', { class: 'meet-picker', hidden: '' }, [
            this._meetNameRow,
            el('span', { class: 'mgrv-label', text: 'WHO IS IN THE ROOM' }),
            this._meetCandsEl,
            this._meetPickerHintEl,
            el('div', { class: 'meet-picker-row' }, [
                this._meetPickerGoBtn,
                el('button', { class: 'mgrv-chip', type: 'button', text: 'CANCEL',
                    onclick: () => this._closeMeetPicker() }),
            ]),
        ]);

        this._meetInput = el('textarea', { class: 'chat-input', rows: '1', autocomplete: 'off', spellcheck: 'true',
            placeholder: 'Say something to the ROOM — relayed to every member…' });
        this._meetInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this._sendMeet(); }
        });
        this._meetSendBtn = el('button', { class: 'chat-send', type: 'submit', title: 'Send to the room', text: '➤' });
        this._meetComposerEl = el('form', { class: 'chat-composer',
            onsubmit: (e) => { e.preventDefault(); this._sendMeet(); } }, [
            this._meetInput,
            this._meetSendBtn,
        ]);

        this._meetEl = el('div', { class: 'meet-view' }, [
            this._meetHeadEl,
            this._meetRosterEl,
            this._meetLogEl,
            this._meetQuietEl,
            this._meetClosedEl,
            this._meetActionsEl,
            this._meetPickerEl,
            this._meetComposerEl,
        ]);
        this.termsEl.appendChild(this._meetEl);
    }

    // ── Meeting transport ───────────────────────────────────────────────────

    /**
     * One meeting REST call. Deliberately NOT _managerApi: that one throws on a
     * non-2xx, which discards the response BODY — and the body is where a 409
     * policy refusal keeps the reason ("meeting adjourned", "#7 is already in
     * meeting x"). A meeting must render those as sentences, so this returns
     * `{status, data}` and never throws.
     */
    async _meetApi(path, body) {
        const backend = (window.__SOA_WEB__ || {})._resolvedBackend || '';
        const token = (window.__SOA_WEB__ || {})._resolvedToken || '';
        const url = new URL(backend + path);
        if (token) url.searchParams.set('t', token);
        try {
            const res = await fetch(url.toString(), body == null
                ? { credentials: 'include', cache: 'no-store' }
                : { method: 'POST', credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body) });
            let data = null;
            try { data = await res.json(); } catch (_) { /* non-JSON error page */ }
            return { status: res.status, data };
        } catch (_) {
            return { status: 0, data: null };
        }
    }

    // Turn a refusal into a sentence a human can act on. The server writes a
    // specific `error` whenever it knows the specifics (which agent, which other
    // room), so that always wins; the map is the wording for everything else.
    // A generic "request failed" here is what makes a working policy look like a
    // bug, which is why 409 is handled per code rather than lumped in.
    _meetErrText(status, data) {
        const byCode = {
            ROOM_CLOSED: 'This meeting has adjourned — convene a new room to keep talking.',
            NOT_MEMBER:  'That agent is not in this meeting.',
            BUDGET:      'This meeting spent its whole message budget, so it adjourned itself.',
            MEMBER_BUSY: 'That agent is already sitting in another meeting.',
            ROSTER_CAP:  'That is too many members — every extra agent is another Claude turn per round.',
            ROOM_OPEN:   'A room with that name is already open.',
            NO_ROOM:     'That room no longer exists.',
        };
        if (data && data.error) return String(data.error);
        const code = data && data.code;
        if (code && byCode[code]) return byCode[code];
        if (status === 400) return 'The server rejected that — check the room name and who you picked.';
        if (status === 403) return 'This backend has not entitled you to run meetings.';
        if (status === 404) return 'That room no longer exists.';
        if (status === 409) return 'The room would not allow that right now.';
        if (status === 503) return 'No active session on the backend yet — open a terminal tab first.';
        if (status === 0)   return 'Could not reach the server.';
        return 'That did not work (HTTP ' + status + ').';
    }

    // In-view toast, same element/vocabulary as the manager view's.
    _meetToast(text) {
        if (!this._meetEl) return;
        if (!this._meetToastEl || !this._meetToastEl.isConnected) {
            this._meetToastEl = el('div', { class: 'mgrv-toast' });
            this._meetEl.appendChild(this._meetToastEl);
        }
        this._meetToastEl.textContent = text;
        this._meetToastEl.classList.add('show');
        clearTimeout(this._meetToastTimer);
        this._meetToastTimer = setTimeout(() => this._meetToastEl.classList.remove('show'), 3200);
    }

    // Full reconcile: the room list + candidates, then the transcript delta.
    async _refreshMeeting() {
        await this._pullMeetRooms();
        await this._pullMeetRoom();
    }

    // GET /api/meetings — every room (open first) plus the picker's candidates in
    // ONE request, which is why the picker never races /api/manager for a roster.
    async _pullMeetRooms() {
        const { status, data } = await this._meetApi('/api/meetings');
        if (status !== 200 || !data || !data.ok) {
            // Toast once per NEW failure, not once per poll: a standing 403 (the
            // feature is off for this account) or a dropped tunnel would
            // otherwise pop the same sentence every 15s forever.
            if (this._meetEl && status !== 200 && this._meetLastErrStatus !== status) {
                this._meetToast(this._meetErrText(status, data));
            }
            this._meetLastErrStatus = status;
            return false;
        }
        this._meetLastErrStatus = 0;
        this._meetRooms = Array.isArray(data.rooms) ? data.rooms : [];
        this._meetCandidates = Array.isArray(data.candidates) ? data.candidates : [];
        // Stay on the room we were looking at while it still exists (even once
        // adjourned — the transcript is still worth reading), else fall to the
        // first OPEN one. The server already sorts open-first, most recent next.
        const still = this._meetRooms.find(r => r.room === this._meetRoom);
        const want = still || this._meetRooms.find(r => r.open) || null;
        if (!want) this._resetMeetRoom(null);
        else if (want.room !== this._meetRoom) this._resetMeetRoom(want.room);
        this._meetView = want || null;
        this._renderMeetHead();
        this._renderMeetRoster();
        if (this._meetPickerEl && !this._meetPickerEl.hidden) this._renderMeetCands();
        return true;
    }

    // GET /api/meetings/:room?since= — the transcript DELTA. Refetching with the
    // cursor is what makes re-entering the view cheap: the ledger hands back only
    // what this client has not seen, so a long room never re-downloads.
    async _pullMeetRoom() {
        const room = this._meetRoom;
        if (!room) return;
        // Number(), NOT `| 0`: a seq is an epoch-ms timestamp (~1.8e12), and a
        // bitwise coerce truncates it to 32 bits — which silently sends a much
        // SMALLER cursor, so every poll re-downloads the whole tail and the
        // delta this endpoint exists for stops happening.
        const path = '/api/meetings/' + encodeURIComponent(room)
            + '?since=' + (Number(this._meetCursor) || 0) + '&limit=100';
        const { status, data } = await this._meetApi(path);
        if (this._meetRoom !== room) return;   // the user switched rooms mid-await
        if (status !== 200 || !data || !data.ok) {
            if (status === 404) this._pullMeetRooms();
            return;
        }
        if (data.room) this._meetView = data.room;
        for (const m of (data.msgs || [])) this._pushMeet(m);
        if (data.cursor != null) this._meetCursor = Math.max(this._meetCursor, Number(data.cursor) || 0);
        // The backlog is in. Live pushes may now seed the log and move the cursor
        // (see _onMeeting) — before this point they must not, or they would move
        // the cursor past history this client never fetched.
        this._meetPrimed = true;
        this._renderMeetHead();
        this._renderMeetRoster();
        this._renderMeetLog();
    }

    // Point the view at a different room: the log and the cursor belong to ONE
    // room, so both must reset or the new room inherits the old one's bubbles and
    // then asks for a delta from a seq that room never reached.
    _resetMeetRoom(room) {
        this._meetRoom = room || null;
        this._meetLog = [];
        this._meetCursor = 0;
        this._meetPrimed = false;
        this._meetView = null;
        this._meetEndArmed = false;
        try {
            if (this._meetRoom) localStorage.setItem('soa_web_meet_room', this._meetRoom);
            else localStorage.removeItem('soa_web_meet_room');
        } catch (_) {}
    }

    _setMeetRoom(room) {
        if (!room || room === this._meetRoom) return;
        this._resetMeetRoom(room);
        this._meetView = this._meetRooms.find(r => r.room === room) || null;
        this._renderMeetHead();
        this._renderMeetRoster();
        this._renderMeetLog();
        this._pullMeetRoom();
        this.audio.play('panels');
    }

    /**
     * Add one ledger message to the in-memory thread. Returns whether it was new.
     *
     * Dedup is on `seq` and has to be: sending pushes the appended message back
     * in the POST response AND the daemon pushes the same line out as a `meeting`
     * frame, so every line you say arrives twice. `seq` is the ledger's monotonic
     * cursor currency (never a line count — the ledger trims), so it is the only
     * safe identity.
     */
    _pushMeet(msg) {
        if (!msg || msg.seq == null) return false;
        const seq = Number(msg.seq);
        if (!Number.isFinite(seq)) return false;
        if (this._meetLog.some(m => Number(m.seq) === seq)) return false;
        this._meetLog.push(msg);
        // A WS frame can land while a ?since= refetch is in flight, so order by
        // seq rather than by arrival.
        this._meetLog.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
        while (this._meetLog.length > 200) this._meetLog.shift();   // cap memory, like _pushChat
        if (seq > this._meetCursor) this._meetCursor = seq;
        return true;
    }

    // A `meeting` frame — pushed the instant a line is said, so the room reads
    // live instead of on the 3s supervisor tick.
    _onMeeting(d) {
        const room = d && d.room;
        if (!room) return;
        // A line in a room that is not on screen: there is nothing to paint, and
        // the room list's own counters arrive on the `manager` frame that follows
        // this one, so drop it rather than corrupting the on-screen thread.
        if (room !== this._meetRoom) return;
        // Not backfilled yet. `_meetRoom` is restored from localStorage at
        // construction, so on a reload this fires for a room whose history this
        // client has never fetched — and seeding the log from a push would drag
        // `_meetCursor` up to the ledger head, making the first `?since=` skip
        // the entire backlog. Permanently: nothing ever asks for it again.
        // Drop the push; the pending `?since=0` returns these same lines anyway.
        if (!this._meetPrimed) return;
        let added = 0, fromOthers = 0;
        for (const m of (d.msgs || [])) {
            if (!this._pushMeet(m)) continue;
            added++;
            if (m.who !== 'user') fromOthers++;
        }
        if (!added || this.viewMode !== 'meeting') return;
        this._renderMeetLog();
        // Your own line comes back down this same channel — the daemon pushes it
        // before the say POST even resolves — and _sendMeet already cued that.
        // Only cue what somebody ELSE said, or every send double-beeps.
        if (fromOthers) this.audio.play('stdout');
    }

    // Roster + meters from the `manager` snapshot (see _onManager). Candidates are
    // refreshed from the same frame using the SAME field names the /api/meetings
    // candidates array uses, so the picker stays live without a second endpoint.
    _meetSyncFromManager(d) {
        if (!this._meetEl) return;
        if (Array.isArray(d && d.meetings)) this._meetRooms = d.meetings;
        if (Array.isArray(d && d.sessions)) {
            this._meetCandidates = d.sessions.map(s => ({
                id: s.id, title: s.title, cwd: s.cwd, group: s.group,
                status: s.status, ctxPct: s.ctxPct, lifecycle: s.lifecycle, meeting: s.meeting,
            }));
        }
        const view = this._meetRooms.find(r => r.room === this._meetRoom);
        if (view) this._meetView = view;
        this._renderMeetHead();
        this._renderMeetRoster();
        if (this._meetPickerEl && !this._meetPickerEl.hidden) this._renderMeetCands();
    }

    // ── Meeting rendering ───────────────────────────────────────────────────

    _renderMeetHead() {
        if (!this._meetEl) return;
        const v = this._meetView;
        // Rebuild the room <option>s only when the room list actually changes:
        // replacing them under an OPEN select closes the popup and throws away
        // the click the user was in the middle of.
        const sig = this._meetRooms.map(r => r.room + ':' + (r.open ? '1' : '0') + ':' + (r.members || []).length).join('|');
        if (sig !== this._meetRoomsSig) {
            this._meetRoomsSig = sig;
            this._meetRoomSel.replaceChildren(...this._meetRooms.map(r => {
                const n = (r.members || []).length;
                return el('option', { value: r.room,
                    text: (r.open ? '● ' : '○ ') + r.room + ' · ' + n + (n === 1 ? ' member' : ' members') });
            }));
            this._meetRoomSel.hidden = this._meetRooms.length < 2;
        }
        if (this._meetRoom && this._meetRoomSel.value !== this._meetRoom) this._meetRoomSel.value = this._meetRoom;

        const hops = v ? (v.relayHops | 0) : 0;
        const max = v ? (v.relayMax | 0) : 0;
        const quiet = !!v && v.open && hops >= max;
        const meters = [];
        if (v) {
            meters.push(el('span', {
                class: 'fleet-chip' + (quiet ? ' fleet-attention' : ''),
                title: 'Agent-only relay rounds since your last message. Only YOUR message resets it.',
                text: 'relay ' + hops + '/' + max,
            }));
            meters.push(el('span', {
                class: 'fleet-chip' + ((v.msgBudget | 0) <= 5 ? ' fleet-ctx' : ''),
                title: 'Messages this room may still spend before it adjourns itself.',
                text: 'budget ' + (v.msgBudget | 0),
            }));
            meters.push(el('span', {
                class: 'fleet-chip' + (v.live < (v.members || []).length ? ' fleet-stuck' : ''),
                title: 'Members whose tab the server can still resolve.',
                text: v.live + '/' + (v.members || []).length + ' live',
            }));
            meters.push(el('span', { class: 'fleet-chip',
                title: v.mode === 'round' ? 'Members answer in roster order' : 'Every member may answer every message',
                text: 'mode ' + v.mode }));
        }
        this._meetMetersEl.replaceChildren(...meters);

        this._meetTitleEl.textContent = v ? (v.title || v.room) : 'no room open';

        const textEl = this._meetStatusEl.querySelector('.chat-status-text');
        let state = '', label = 'no room';
        if (v && !v.open)  { state = 'completed'; label = 'adjourned' + (v.closedWhy ? ' · ' + v.closedWhy : ''); }
        else if (quiet)    { state = 'input';     label = 'waiting for you'; }
        else if (v)        { state = 'working';   label = 'live · ' + v.live + ' here'; }
        if (state) this._meetStatusEl.setAttribute('data-state', state);
        else this._meetStatusEl.removeAttribute('data-state');
        if (textEl) textEl.textContent = label;

        // The pacing bar. relayHops >= relayMax is not an error and not a stall:
        // the agents have used their allowance of answering each other and are
        // waiting on the human by design. Say so in words — a room that just goes
        // silent is the single most "this feature is broken" moment there is.
        this._meetQuietEl.hidden = !quiet;
        if (quiet) {
            this._meetQuietEl.textContent = max === 0
                ? 'Waiting for you — this room relays nothing between agents, so every turn needs a message from you.'
                : 'Waiting for you — the agents have used all ' + max + ' relay round' + (max === 1 ? '' : 's')
                  + ' since your last message and stay quiet on purpose. Your next message lets them answer each other again.';
        }
        const closed = !!v && !v.open;
        this._meetClosedEl.hidden = !closed;
        if (closed) {
            this._meetClosedEl.textContent = 'This meeting adjourned'
                + (v.closedWhy ? ' (' + v.closedWhy + ')' : '')
                + '. The transcript stays readable — convene a new room to keep going.';
        }

        // Composer + actions follow the room's actual state, so the UI can never
        // invite a message the server is bound to refuse.
        const canSay = !!v && v.open;
        this._meetInput.disabled = !canSay;
        this._meetSendBtn.disabled = !canSay;
        this._meetInput.placeholder = canSay
            ? 'Say something to the ROOM — relayed to every member…'
            : 'No open room — convene one to start talking.';
        this._meetAddBtn.hidden = !canSay;
        this._meetEndBtn.hidden = !canSay;
        if (!this._meetEndArmed) this._meetEndBtn.textContent = '■ ADJOURN';
    }

    // Basename of a cwd — what a member is called when its tab is gone and the
    // server has no live title to hand us.
    _meetShortCwd(cwd) {
        const parts = String(cwd == null ? '' : cwd).split('/').filter(Boolean);
        return parts.length ? parts[parts.length - 1] : '?';
    }

    // Stable speaker colour. Hashed from `who` (a tab id STRING, or 'user') so a
    // speaker keeps its colour as members join and leave — indexing by roster
    // position would recolour the whole backlog every time someone drops out.
    _meetColorFor(who) {
        const s = String(who == null ? '' : who);
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 9973;
        return (h % 6) + 1;
    }

    _renderMeetRoster() {
        if (!this._meetEl) return;
        const v = this._meetView;
        const members = (v && v.members) || [];
        if (!members.length) {
            this._meetRosterEl.replaceChildren(el('span', { class: 'meet-roster-empty',
                text: v ? 'Nobody left in this room.' : 'No room on screen — use ＋ CONVENE to open one.' }));
            return;
        }
        const frag = document.createDocumentFragment();
        for (const m of members) {
            let cls = 'fleet-chip';
            let note = m.status || 'idle';
            // An unresolvable member stays VISIBLE and says why. The server hands
            // us `resolved` precisely so the roster can explain a missing agent
            // instead of silently shrinking, which reads as data loss.
            if (m.resolved === 'gone')           { cls += ' fleet-stuck';     note = 'tab gone'; }
            else if (m.resolved === 'ambiguous') { cls += ' fleet-stuck';     note = 'two tabs share this folder'; }
            else if (m.status === 'working')     { cls += ' fleet-working';   note = 'working'; }
            else if (m.status === 'attention')   { cls += ' fleet-attention'; note = 'needs input'; }
            else if (m.status === 'stuck')       { cls += ' fleet-stuck'; }
            const label = (m.id != null ? '#' + m.id + ' ' : '') + (m.title || this._meetShortCwd(m.cwd));
            const chip = el('span', { class: cls, title: (m.cwd || '') + ' · ' + note }, [
                el('span', { text: label }),
                el('span', { class: 'meet-note', text: note }),
            ]);
            if (v && v.open) {
                chip.appendChild(el('button', {
                    class: 'meet-kick', type: 'button', text: '✕',
                    title: 'Remove ' + label + ' from this meeting',
                    onclick: () => this._meetKick(m),
                }));
            }
            frag.appendChild(chip);
        }
        this._meetRosterEl.replaceChildren(frag);
    }

    _renderMeetLog() {
        if (!this._meetLogEl) return;
        // Measure BEFORE the swap: replaceChildren resets the scroll geometry, so
        // "was the user already following the tail?" is unanswerable afterwards.
        // A four-agent room pushes lines constantly, and yanking the viewport down
        // while somebody reads back is worse than letting a line arrive off-screen.
        const gap = this._meetLogEl.scrollHeight - this._meetLogEl.scrollTop - this._meetLogEl.clientHeight;
        const following = gap < 80;
        if (!this._meetLog.length) {
            this._meetLogEl.replaceChildren(el('div', { class: 'chat-empty' }, [
                this._meetRoom ? 'Nothing said in this room yet.' : 'No meeting on screen.', el('br'),
                'Your message goes to the ROOM, not to one terminal: the server appends it to a shared ledger and relays it to every member — which is what lets the agents answer each other instead of talking past you.',
            ]));
            return;
        }
        const frag = document.createDocumentFragment();
        for (const m of this._meetLog) {
            const mine = m.who === 'user';
            const sys = m.who === 'system' || m.via === 'system';
            const bubble = el('div', { class: 'chat-msg ' + (sys ? 'system' : mine ? 'you' : 'agent') });
            if (!sys && !mine) bubble.setAttribute('data-c', String(this._meetColorFor(m.who)));
            // textContent / createTextNode ONLY, never innerHTML. Every agent line
            // here is untrusted text that arrived from a Claude session (which may
            // itself have been prompt-injected by a file or a web page), and this
            // page holds the manager's cookie. Markup would be a stored XSS with
            // the whole fleet as the delivery mechanism.
            bubble.appendChild(el('span', { class: 'meet-time',
                text: m.t ? new Date(Number(m.t)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '' }));
            // `from` is the display identity the server already formatted
            // ('you (manager)' / '#7 api' / 'system') — the whole point of one
            // thread with many speakers is that every bubble says who spoke.
            bubble.appendChild(el('span', { class: 'meet-who', text: String(m.from || m.who || '?') }));
            bubble.appendChild(document.createTextNode(String(m.text == null ? '' : m.text)));
            frag.appendChild(bubble);
        }
        this._meetLogEl.replaceChildren(frag);
        if (following) this._scrollMeetBottom();
    }

    _scrollMeetBottom() {
        if (this._meetLogEl) this._meetLogEl.scrollTop = this._meetLogEl.scrollHeight;
    }

    // ── Meeting actions ─────────────────────────────────────────────────────

    async _sendMeet() {
        const raw = (this._meetInput && this._meetInput.value || '').trim();
        if (!raw) return;
        const room = this._meetRoom;
        const v = this._meetView;
        if (!room || !v || !v.open) { this._meetToast('No open room — use ＋ CONVENE to start one.'); return; }
        // Clear optimistically so typing feels immediate, but keep the text: on a
        // refusal it goes back in the box rather than being lost to a 409.
        this._meetInput.value = '';
        this._meetInput.style.height = 'auto';
        const { status, data } = await this._meetApi(
            '/api/meetings/' + encodeURIComponent(room) + '/say', { text: raw });
        if (status === 200 && data && data.ok) {
            if (data.roomView) this._meetView = data.roomView;
            // The same message also arrives as a `meeting` frame; _pushMeet
            // dedups on seq, so whichever lands first wins and neither doubles.
            if (data.msg) this._pushMeet(data.msg);
            this.audio.play('granted');
            this._renderMeetHead();
            this._renderMeetRoster();
            this._renderMeetLog();
            // Your own send always wins the scroll, even if you were reading back.
            this._scrollMeetBottom();
            return;
        }
        if (!this._meetInput.value) this._meetInput.value = raw;
        this._meetToast(this._meetErrText(status, data));
        this.audio.play('denied');
        // A refusal usually means the room changed under us (adjourned, budget
        // spent) — resync so the chrome stops offering what is no longer allowed.
        this._pullMeetRooms();
    }

    // Two-step, no modal: the first click arms and relabels, the second closes the
    // room. An accidental adjourn ends every member's relay, so it should cost two
    // clicks — but it does not deserve a dialog either.
    async _meetAdjourn() {
        const room = this._meetRoom;
        if (!room) return;
        if (!this._meetEndArmed) {
            this._meetEndArmed = true;
            this._meetEndBtn.textContent = '■ ADJOURN?';
            clearTimeout(this._meetEndArmTimer);
            this._meetEndArmTimer = setTimeout(() => {
                this._meetEndArmed = false;
                if (this._meetEndBtn) this._meetEndBtn.textContent = '■ ADJOURN';
            }, 4000);
            this._meetToast('Click ADJOURN again to close "' + room + '".');
            return;
        }
        clearTimeout(this._meetEndArmTimer);
        this._meetEndArmed = false;
        const { status, data } = await this._meetApi('/api/meetings', { op: 'end', room, why: 'closed' });
        if (status === 200 && data && data.ok) {
            this.audio.play('granted');
            this._meetToast('Adjourned "' + room + '".');
        } else {
            this._meetToast(this._meetErrText(status, data));
            this.audio.play('denied');
        }
        this._refreshMeeting();
    }

    // Remove a member mid-meeting. Keyed by cwd, not id: a 'gone' or 'ambiguous'
    // member has NO live tab id, and those are exactly the rows a user wants to
    // clear out of the roster. The server ends a room that loses its last member.
    async _meetKick(m) {
        const room = this._meetRoom;
        if (!room || !m) return;
        // Prefer the RESOLVED tab id. Keying on cwd alone makes the server pick
        // whichever stored member matches that directory, which is the wrong
        // agent when two sibling tabs share it (api-1 / api-2) — it would excuse
        // a member the user never clicked. Fall back to cwd only for a member
        // that has no live tab to name (resolved 'gone'/'ambiguous').
        const spec = m.id != null ? { id: m.id } : { cwd: m.cwd };
        const { status, data } = await this._meetApi('/api/meetings', { op: 'leave', room, ...spec });
        if (status === 200 && data && data.ok) this.audio.play('granted');
        else { this._meetToast(this._meetErrText(status, data)); this.audio.play('denied'); }
        this._refreshMeeting();
    }

    _setMeetMode(mode, btn) {
        this._meetMode = this._meetMode === mode ? null : mode;
        for (const b of this._meetNameRow.querySelectorAll('.mgrv-chip')) b.classList.remove('on');
        if (this._meetMode && btn) btn.classList.add('on');
    }

    _toggleMeetPicker(mode) {
        if (!this._meetPickerEl.hidden && this._meetPickerMode === mode) { this._closeMeetPicker(); return; }
        this._meetPickerMode = mode;
        this._meetPick.clear();
        this._meetPickerEl.hidden = false;
        // In 'add' mode the room already exists, so its name and mode are settled
        // — showing those inputs again would invite an edit the API cannot make.
        this._meetNameRow.hidden = mode !== 'convene';
        this._meetPickerGoBtn.textContent = mode === 'convene' ? 'CONVENE' : 'ADD TO ROOM';
        if (mode === 'convene' && !this._meetNameInput.value) this._meetNameInput.value = 'standup';
        this._renderMeetCands();
        this.audio.play('expand');
        // select() only holds once the field is focused, so both go in the same
        // deferred tick — the suggested name should be typed over, not edited.
        setTimeout(() => {
            try {
                if (mode !== 'convene') { this._meetPickerGoBtn.focus(); return; }
                if (maybeFocus(this._meetNameInput)) this._meetNameInput.select();
            } catch (_) {}
        }, 0);
    }

    _closeMeetPicker() {
        this._meetPickerEl.hidden = true;
        this._meetPick.clear();
    }

    // Candidate chips. Rebuilt on refresh — and ONLY this container, never the
    // room-name input beside it, so a `manager` frame cannot wipe a half-typed
    // room name.
    _renderMeetCands() {
        if (!this._meetCandsEl) return;
        // Keyed on the RESOLVED member id, not cwd: a sibling tab that merely
        // shares a member's directory is a different agent, is not in the room,
        // and the server would happily seat it — filtering by cwd would hide it
        // from the user for no reason.
        const inRoom = new Set(((this._meetView && this._meetView.members) || [])
            .map(m => m.id).filter(id => id != null));
        const cands = (this._meetCandidates || []).filter(c => {
            // Adding an agent already in THIS room is a no-op; the manager tab
            // must not be a member (it would prompt itself).
            if (this._meetPickerMode === 'add' && inRoom.has(c.id)) return false;
            return c.id !== this._managerTabId();
        });
        if (!cands.length) {
            this._meetCandsEl.replaceChildren(el('span', { class: 'meet-cands-empty',
                text: 'No other agents available — open a terminal tab for each project you want in the room.' }));
            this._meetPickerHintEl.textContent = '';
            return;
        }
        const frag = document.createDocumentFragment();
        for (const c of cands) {
            const busy = !!c.meeting;
            const picked = this._meetPick.has(c.id);
            const bits = [];
            if (busy) bits.push('in "' + c.meeting + '"');
            else if (c.status) bits.push(c.status);
            if (c.lifecycle && c.lifecycle !== 'active') bits.push(c.lifecycle);
            if (c.ctxPct != null) bits.push('ctx ' + c.ctxPct + '%');
            const chip = el('button', {
                class: 'mgrv-chip' + (picked ? ' on' : '') + (busy ? ' busy' : ''),
                type: 'button',
                title: (c.cwd || '') + (bits.length ? ' · ' + bits.join(' · ') : ''),
                text: '#' + c.id + ' ' + (c.title || this._meetShortCwd(c.cwd)) + (bits.length ? '  (' + bits.join(' · ') + ')' : ''),
                onclick: () => this._toggleMeetPick(c),
            });
            frag.appendChild(chip);
        }
        this._meetCandsEl.replaceChildren(frag);
        this._renderMeetPickHint();
    }

    _renderMeetPickHint() {
        const n = this._meetPick.size;
        this._meetPickerHintEl.textContent = n
            ? n + ' picked — every member costs one Claude turn per round, so keep a room small ('
              + this._meetSoftCap + ' max).'
            : 'Pick the agents that actually need to hear each other. Each one is a real Claude turn per round.';
    }

    _toggleMeetPick(c) {
        if (!c || c.id == null) return;
        // An agent may sit in only one open room at a time — two rooms poking one
        // terminal would interleave two conversations into one prompt stream. The
        // server refuses with MEMBER_BUSY; say it here so the user never queues a
        // pick that is bound to fail.
        if (c.meeting && !this._meetPick.has(c.id)) {
            this._meetToast('#' + c.id + ' is already in meeting "' + c.meeting + '".');
            this.audio.play('denied');
            return;
        }
        if (this._meetPick.has(c.id)) this._meetPick.delete(c.id);
        else if (this._meetPick.size >= this._meetSoftCap) {
            this._meetToast('A room caps at ' + this._meetSoftCap + ' members — every extra agent is another Claude turn per round.');
            this.audio.play('denied');
            return;
        } else this._meetPick.add(c.id);
        this._renderMeetCands();
    }

    _meetPickerGo() {
        if (this._meetPickerMode === 'add') this._meetAddMembers();
        else this._meetConvene();
    }

    async _meetConvene() {
        const room = (this._meetNameInput.value || '').trim().slice(0, 40);
        if (!room) { this._meetToast('Give the room a name first.'); return; }
        const ids = [...this._meetPick];
        if (!ids.length) { this._meetToast('Pick at least one agent for the room.'); return; }
        const { status, data } = await this._meetApi('/api/meetings', {
            op: 'start', room, title: room,
            // undefined is dropped by JSON.stringify, which is how "let the
            // server choose free|round from the roster size" is expressed.
            mode: this._meetMode || undefined,
            members: ids.map(id => ({ id })),
        });
        if (status !== 200 || !data || !data.ok) {
            this._meetToast(this._meetErrText(status, data));
            this.audio.play('denied');
            return;
        }
        this._closeMeetPicker();
        this._resetMeetRoom(room);
        this._meetView = data.room || null;
        this.audio.play('granted');
        this._meetToast('"' + room + '" is open — say something to get the agents talking.');
        await this._refreshMeeting();
        maybeFocus(this._meetInput);
    }

    // Join is one call per agent: the API takes a single member per op, and doing
    // them in sequence means a MEMBER_BUSY on one pick cannot cancel the others.
    async _meetAddMembers() {
        const room = this._meetRoom;
        if (!room) return;
        const ids = [...this._meetPick];
        if (!ids.length) { this._meetToast('Pick who should join.'); return; }
        const failed = [];
        for (const id of ids) {
            const { status, data } = await this._meetApi('/api/meetings', { op: 'join', room, id });
            if (status !== 200 || !data || !data.ok) failed.push('#' + id + ': ' + this._meetErrText(status, data));
        }
        this._closeMeetPicker();
        if (failed.length) { this._meetToast(failed[0]); this.audio.play('denied'); }
        else { this.audio.play('granted'); this._meetToast('Added to "' + room + '".'); }
        this._refreshMeeting();
    }

    _setManagerSub(sub) {
        this._mgrvSub = sub;
        if (sub === 'monitor') this._refreshManagerMonitor();
        if (sub === 'usage') this._refreshManagerUsage();
        // The USAGE pane gets its own 5s cadence while on screen — the shared
        // 10s manager poll reads as "delayed" for a live burn/cost readout.
        if (this._mgruTimer) { clearInterval(this._mgruTimer); this._mgruTimer = null; }
        if (sub === 'usage') {
            this._mgruTimer = setInterval(() => {
                if (document.hidden || this.viewMode !== 'manager' || this._mgrvSub !== 'usage') return;
                this._refreshManagerUsage();
            }, 5000);
        }
        this._renderManagerView();
    }

    // Static chrome, built once. Only the lists/chips re-render on snapshots,
    // so typing in the chat / to-do / cast inputs never loses focus.
    _buildManagerView() {
        this._mgrvSub = 'sessions';
        this._mgrvCohort = 'attention';
        this._mgrvCastOpen = false;
        this._mgrvCastPre = null;

        this._mgrvHeadEl = el('div', { class: 'mgrv-head' });

        this._mgrvTodoBadge = el('span', { class: 'mgrv-badge', hidden: '' });
        const seg = (key, label, extra) => el('button', {
            class: 'mgrv-seg-btn', type: 'button', 'data-seg': key,
            onclick: () => this._setManagerSub(key),
        }, [label, extra]);
        this._mgrvSegBtns = [
            seg('sessions', 'SESSIONS'),
            seg('monitor', 'MONITOR'),
            seg('usage', 'USAGE'),
            seg('todos', 'TO-DO', this._mgrvTodoBadge),
        ];
        const castBtn = el('button', {
            class: 'mgrv-cast-btn', type: 'button', text: '⇄ CAST',
            title: 'Broadcast a command to a cohort of sessions',
            onclick: () => this._toggleManagerCast(),
        });
        const toolbar = el('div', { class: 'mgrv-toolbar' }, [
            el('div', { class: 'mgrv-seg' }, this._mgrvSegBtns),
            castBtn,
        ]);

        // CAST panel (hidden until ⇄ CAST) — cohort chips + presets + command.
        this._mgrvCastCohortsEl = el('div', { class: 'mgrv-cast-cohorts' });
        this._mgrvCastInput = el('input', {
            class: 'mgrv-input', type: 'text', spellcheck: 'false',
            placeholder: 'e.g. continue, /compact, npm test…',
        });
        this._mgrvCastEnter = el('input', { type: 'checkbox', checked: '' });
        const presets = [
            { label: 'continue', text: 'continue' },
            { label: '/compact', text: '/compact' },
            { label: '/clear', text: '/clear' },
            { label: 'Esc', key: '\x1b' },
            { label: 'Ctrl-C', key: '\x03' },
        ];
        const presetsEl = el('div', { class: 'mgrv-cast-presets' }, presets.map(p =>
            el('button', { class: 'mgrv-chip', type: 'button', text: p.label,
                onclick: () => this._sendManagerCast(p) })));
        const castForm = el('form', { class: 'mgrv-cast-form',
            onsubmit: (e) => { e.preventDefault(); this._sendManagerCast(); } }, [
            this._mgrvCastInput,
            el('button', { class: 'mgrv-send', type: 'submit', text: 'SEND' }),
        ]);
        this._mgrvCastEl = el('div', { class: 'mgrv-cast', hidden: '' }, [
            el('div', { class: 'mgrv-label', text: 'TARGET COHORT' }),
            this._mgrvCastCohortsEl,
            el('div', { class: 'mgrv-label', text: 'COMMAND' }),
            presetsEl,
            castForm,
            el('label', { class: 'mgrv-enter' }, [this._mgrvCastEnter, ' press Enter after sending']),
        ]);

        // Panes.
        this._mgrvSessionsEl = el('div', { class: 'mgrv-pane mgrv-cards' });
        this._mgrvMonitorEl = el('div', { class: 'mgrv-pane', hidden: '' });
        this._mgrvUsageEl = el('div', { class: 'mgrv-pane mgru', hidden: '' });
        this._mgrvTodoListEl = el('div', { class: 'mgrv-todo-list' });
        this._mgrvTodoInput = el('input', {
            class: 'mgrv-input', type: 'text', autocomplete: 'off',
            placeholder: 'Add a to-do for the fleet…',
        });
        const todoForm = el('form', { class: 'mgrv-todo-form',
            onsubmit: (e) => {
                e.preventDefault();
                const text = this._mgrvTodoInput.value.trim();
                if (text) { this._managerTodoOp({ op: 'add', text, source: 'user' }); this._mgrvTodoInput.value = ''; }
            } }, [
            this._mgrvTodoInput,
            el('button', { class: 'mgrv-send', type: 'submit', text: '＋ ADD' }),
        ]);
        this._mgrvTodosEl = el('div', { class: 'mgrv-pane', hidden: '' }, [todoForm, this._mgrvTodoListEl]);

        // Chat line into a session's terminal — defaults to the manager agent.
        this._mgrvTargetSel = el('select', { class: 'mgrv-target', title: 'Which session receives the message' });
        this._mgrvChatInput = el('input', {
            class: 'mgrv-input', type: 'text', autocomplete: 'off', spellcheck: 'true',
            placeholder: 'Message the manager agent — lands in its terminal…',
        });
        const chatForm = el('form', { class: 'mgrv-chat',
            onsubmit: (e) => { e.preventDefault(); this._sendManagerChat(); } }, [
            this._mgrvTargetSel,
            this._mgrvChatInput,
            el('button', { class: 'mgrv-send', type: 'submit', text: 'SEND ➤' }),
        ]);

        this._managerEl = el('div', { class: 'manager-view' }, [
            this._mgrvHeadEl,
            toolbar,
            this._mgrvCastEl,
            this._mgrvSessionsEl,
            this._mgrvMonitorEl,
            this._mgrvUsageEl,
            this._mgrvTodosEl,
            chatForm,
        ]);
        this.termsEl.appendChild(this._managerEl);
    }

    _renderManagerView() {
        if (this.viewMode !== 'manager' || !this._managerEl) return;
        this._renderManagerHead();
        const open = ((this._manager && this._manager.todos) || []).filter(t => !t.done).length;
        this._mgrvTodoBadge.textContent = open ? String(open) : '';
        this._mgrvTodoBadge.hidden = !open;
        const sub = this._mgrvSub || 'sessions';
        for (const b of this._mgrvSegBtns) b.classList.toggle('active', b.dataset.seg === sub);
        this._mgrvSessionsEl.hidden = sub !== 'sessions';
        this._mgrvMonitorEl.hidden = sub !== 'monitor';
        this._mgrvUsageEl.hidden = sub !== 'usage';
        this._mgrvTodosEl.hidden = sub !== 'todos';
        if (sub === 'sessions') this._renderManagerSessions();
        else if (sub === 'todos') this._renderManagerTodos();
        else if (sub === 'monitor') this._renderManagerMonitor();
        else if (sub === 'usage') this._renderManagerUsage();
        this._renderManagerTargets();
        if (this._mgrvCastOpen) this._renderManagerCast();
    }

    _renderManagerHead() {
        const d = this._manager;
        if (!d || !d.counts || !d.counts.total) {
            this._mgrvHeadEl.replaceChildren(el('div', { class: 'mgrv-empty',
                text: 'No fleet yet — the supervisor reports sessions here as they open.' }));
            return;
        }
        const c = d.counts;
        const row = el('div', { class: 'fleet-row' });
        row.appendChild(el('span', { class: 'fleet-title', text: `◉ FLEET · ${c.total}` }));
        const mgrId = this._managerTabId();
        const mgrS = mgrId != null && (d.sessions || []).find(s => s.id === mgrId);
        if (mgrS) row.appendChild(el('span', { class: 'fleet-chip mgrv-mgr-chip', text: `◉ manager: ${mgrS.title}` }));
        const chip = (label, n, cls) => {
            if (n > 0) row.appendChild(el('span', { class: `fleet-chip ${cls}`, text: `${n} ${label}` }));
        };
        chip('working',    c.working,     'fleet-working');
        chip('need input', c.attention,   'fleet-attention');
        chip('stuck',      c.stuck,       'fleet-stuck');
        chip('idle',       c.idle,        'fleet-idle');
        chip('high ctx',   c.highContext, 'fleet-ctx');
        chip('limited',    c.limited,     'fleet-limited');
        this._mgrvHeadEl.replaceChildren(row);
    }

    // ── USAGE pane ──────────────────────────────────────────────────────
    // The fleet's live Claude bill: 5h window + burn + projection, today with
    // the per-model split, a 30-minute burn chart, and the per-session
    // leaderboard (which session is burning the most — subagents folded into
    // their parent). Fed by /api/claude-usage; the leaderboard needs the v2
    // usage engine and degrades to a restart hint on an older backend.

    _mgruFmtTok(n) {
        n = n || 0;
        if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k';
        return String(Math.round(n));
    }
    _mgruFmtUsd(n) {
        n = n || 0;
        if (n >= 1000) return '$' + (n / 1000).toFixed(1) + 'k';
        if (n >= 100) return '$' + n.toFixed(0);
        return '$' + n.toFixed(2);
    }
    _mgruFmtDur(ms) {
        const s = Math.max(0, Math.round(ms / 1000));
        const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
        return h ? `${h}h ${m}m` : `${m}m`;
    }

    // ── Usage-cap calibration ────────────────────────────────────────────────
    // "How much until the cap" needs the cap value, which /usage knows (from
    // Anthropic) but the local cost engine doesn't. We calibrate it: the user
    // enters the % /usage currently shows, and we back-solve cap = liveCost /
    // (pct/100). Cost is a fine proxy for cap-share (the limit is ~proportional
    // to weighted consumption, and this fleet is opus-dominated). Stored in
    // localStorage so it's live with no daemon restart; the user re-enters a %
    // anytime to re-calibrate. Seeded with a rough estimate so it works day-one.
    _usageCapCfg() {
        if (this._usageCap) return this._usageCap;
        let c = null;
        try { c = JSON.parse(localStorage.getItem('soa-web:usage-cap') || 'null'); } catch (_) {}
        if (!c || typeof c !== 'object') c = {};
        if (!(c.block5hUsd > 0)) { c.block5hUsd = 313; c.estimated = true; }   // ≈ 5h cap, calibrated 2026-07-30
        if (!(c.weekUsd > 0)) { c.weekUsd = 6300; c.weekEstimated = true; }    // ≈ weekly cap (needs engine d.week)
        return (this._usageCap = c);
    }
    _saveUsageCap(patch) {
        const c = { ...this._usageCapCfg(), ...patch };
        this._usageCap = c;
        try { localStorage.setItem('soa-web:usage-cap', JSON.stringify(c)); } catch (_) {}
    }
    // Prompt for the current /usage % and back-solve the cap from live cost.
    _calibrateUsageCap(scope, liveCost) {
        const label = scope === 'week' ? 'weekly' : '5-hour';
        const raw = window.prompt(`What % does /usage show for the ${label} limit right now?\n(Enter just the number, e.g. 44)`, '');
        if (raw == null) return;
        const pct = parseFloat(String(raw).replace('%', '').trim());
        if (!(pct > 0) || pct > 100 || !(liveCost > 0)) { this._mgrvToast && this._mgrvToast('Calibration needs a live cost + a 1–100 %'); return; }
        const cap = liveCost / (pct / 100);
        this._saveUsageCap(scope === 'week'
            ? { weekUsd: cap, weekCalibAt: Date.now(), weekEstimated: false }
            : { block5hUsd: cap, calibAt: Date.now(), estimated: false });
        this._renderManagerUsage();
        this._mgrvToast && this._mgrvToast(`Calibrated ${label} cap ≈ ${this._mgruFmtUsd(cap)} (${pct}% = ${this._mgruFmtUsd(liveCost)})`);
    }

    async _refreshManagerUsage() {
        if (this._mgruBusy) return;
        this._mgruBusy = true;
        try {
            const j = await this._managerApi('/api/claude-usage');
            if (j && j.ok !== false && j.data) { this._usage = j.data; this._usageErr = null; }
        } catch (e) {
            this._usageErr = e;
        } finally {
            this._mgruBusy = false;
        }
        if (this.viewMode === 'manager' && this._mgrvSub === 'usage') this._renderManagerUsage();
    }

    _renderManagerUsage() {
        const root = this._mgrvUsageEl;
        if (!root) return;
        const d = this._usage;
        if (!d) {
            const msg = this._usageErr && /\b404\b/.test(String(this._usageErr.message || this._usageErr))
                ? 'The usage engine is not live on this backend yet — restart the local daemon to enable it.'
                : (this._usageErr ? 'Usage endpoint unreachable — retrying…' : 'Reading transcripts…');
            root.replaceChildren(el('div', { class: 'mgrv-empty', text: msg }));
            return;
        }
        const fmtTok = (n) => this._mgruFmtTok(n), fmtUsd = (n) => this._mgruFmtUsd(n);
        const head = (label, right) => el('div', { class: 'mgru-head' }, [
            el('span', { class: 'mgru-head-l', text: label }),
            right || null,
        ]);
        const big = (usd) => el('div', { class: 'mgru-big' }, [
            el('span', { class: 'mgru-approx', text: '≈' }), fmtUsd(usd),
        ]);

        // 5H WINDOW — the number that maps to Claude's rolling limit block.
        const b = d.block || {};
        let windowCard;
        if (b.active) {
            windowCard = el('div', { class: 'mgru-card mgru-window' }, [
                head('5H WINDOW', el('span', { class: 'mgru-reset', text: `resets in ${this._mgruFmtDur(b.remainingMs)}` })),
                big(b.cost),
                el('div', { class: 'mgru-dim', text: `${fmtTok((b.tokens || {}).total)} tok · ${b.requests} req` }),
                el('div', { class: 'mgru-gauge', title: `${Math.round(b.pct || 0)}% of the 5h window elapsed` }, [
                    el('span', { class: 'mgru-gauge-fill', style: `width:${Math.min(100, b.pct || 0)}%` }),
                ]),
                el('div', { class: 'mgru-kline' }, [
                    el('span', {}, ['burn ', el('b', { text: `${fmtTok(b.burnRatePerMin)}/min` })]),
                    el('span', {}, ['projected ', el('b', { text: `≈${fmtUsd(b.projectedCost || 0)}` }), ' by reset']),
                ]),
            ]);
        } else {
            windowCard = el('div', { class: 'mgru-card mgru-window idle' }, [
                head('5H WINDOW'),
                el('div', { class: 'mgru-big mgru-idle-big', text: 'idle' }),
                el('div', { class: 'mgru-dim', text: d.hasData ? 'window reset — next request opens a fresh block' : 'no recent usage' }),
                el('div', { class: 'mgru-gauge' }, [el('span', { class: 'mgru-gauge-fill', style: 'width:0%' })]),
            ]);
        }

        // TODAY — totals since local midnight + how they split across models.
        const t = d.today || { tokens: {}, cost: 0, requests: 0 };
        // Drop rows that would render as ≈$0.00 (stray records with no model).
        const models = (d.models || []).filter(m => m.cost >= 0.005);
        const maxModel = Math.max(1, ...models.map(m => m.cost));
        const todayCard = el('div', { class: 'mgru-card mgru-today' }, [
            head('TODAY'),
            big(t.cost),
            el('div', { class: 'mgru-dim', text: `${fmtTok((t.tokens || {}).total)} tok · ${t.requests} req` }),
            el('div', { class: 'mgru-models' }, models.slice(0, 4).map(m =>
                el('div', { class: 'mgru-model', title: `${m.tier}: ${fmtTok(m.tokens)} tok · ${m.requests} req`
                    + (m.input != null ? `\n${fmtTok(m.input)} in · ${fmtTok(m.output)} out · ${fmtTok(m.cacheRead)} cache-read · ${fmtTok(m.cacheCreate)} cache-write` : '') }, [
                    el('span', { class: 'mgru-model-name', text: m.tier }),
                    el('span', { class: 'mgru-model-bar' }, [
                        el('span', { class: 'mgru-model-fill', style: `width:${Math.max(2, (m.cost / maxModel) * 100)}%` }),
                    ]),
                    el('span', { class: 'mgru-model-val', text: '≈' + fmtUsd(m.cost) }),
                ]))),
        ]);

        // BURN — per-minute token series, painted in the active accent so it
        // re-tints across UI languages for free.
        const spark = el('canvas', { class: 'mgru-spark', width: 720, height: 64 });
        this._paintUsageSpark(spark, d.series || []);
        const burnCard = el('div', { class: 'mgru-card mgru-burn' }, [
            head(`BURN · LAST ${d.seriesMinutes || 30} MIN`),
            spark,
        ]);

        // SESSIONS — the leaderboard. Bars scale to the top burner; the inner
        // brighter segment is the share its subagents spent.
        const scope = this._mgruScope || d.sessionScope || 'today';
        const scopeBtn = (key, label) => el('button', {
            class: 'mgrv-chip mgru-scope' + (scope === key ? ' active' : ''), type: 'button', text: label,
            onclick: () => { this._mgruScope = key; this._renderManagerUsage(); },
        });
        let sessBody;
        if (!d.sessions) {
            sessBody = [el('div', { class: 'mgrv-empty', text: 'Per-session rows need the updated backend — restart the local daemon to enable them.' })];
        } else {
            const rows = d.sessions
                .map(s => ({ s, sc: (scope === 'block' ? s.block : s.today) || {} }))
                .filter(x => x.sc.tok > 0)
                .sort((a, z) => z.sc.cost - a.sc.cost);
            const maxCost = Math.max(0.01, ...rows.map(x => x.sc.cost));
            sessBody = rows.length ? rows.map(({ s, sc }, i) => {
                const subShare = sc.cost > 0 ? sc.subCost / sc.cost : 0;
                const tip = [
                    `${s.project || '?'} — ${s.slug || s.shortId || ''}`,
                    `5h window: ${fmtTok((s.block || {}).tok)} tok · ≈${fmtUsd((s.block || {}).cost)} · ${(s.block || {}).req || 0} req`,
                    `today: ${fmtTok((s.today || {}).tok)} tok · ≈${fmtUsd((s.today || {}).cost)} · ${(s.today || {}).req || 0} req`,
                ];
                if (subShare > 0.005) tip.push(`subagents: ${Math.round(subShare * 100)}% of this scope's cost`);
                return el('div', { class: 'mgru-sess' + (i === 0 ? ' top' : ''), title: tip.join('\n') }, [
                    el('span', { class: 'mgru-rank', text: String(i + 1).padStart(2, '0') }),
                    el('div', { class: 'mgru-sess-main' }, [
                        el('div', { class: 'mgru-sess-name' }, [
                            el('span', { class: 'mgru-sess-proj', text: s.project || '?' }),
                            el('span', { class: 'mgru-sess-slug', text: s.slug || s.shortId || '' }),
                        ]),
                        el('div', { class: 'mgru-sess-bar' }, [
                            el('span', { class: 'mgru-sess-fill', style: `width:${Math.max(1.5, (sc.cost / maxCost) * 100)}%` },
                                subShare > 0.005 ? [el('span', { class: 'mgru-sess-sub', style: `width:${Math.min(100, subShare * 100)}%` })] : []),
                        ]),
                        el('div', { class: 'mgru-sess-meta', text: `${fmtTok(sc.tok)} tok · ${sc.req || 0} req` + (subShare > 0.005 ? ` · ${Math.round(subShare * 100)}% subagents` : '') }),
                    ]),
                    el('span', { class: 'mgru-sess-cost', text: '≈' + fmtUsd(sc.cost) }),
                ]);
            }) : [el('div', { class: 'mgrv-empty', text: scope === 'block' ? 'No usage in the current 5h window.' : 'No usage today yet.' })];
        }
        const sessCard = el('div', { class: 'mgru-card mgru-sessions' }, [
            head('SESSIONS', el('span', { class: 'mgru-scopes' }, [scopeBtn('block', '5H'), scopeBtn('today', 'TODAY')])),
            ...sessBody,
            el('div', { class: 'mgru-note', text: 'cost is an API-list-price estimate — a flat-rate seat does not pay per token' }),
        ]);

        // USAGE CAP — the headline "how much until the cap" the user cares about.
        // % of the plan limit spent, computed live from cost / a cap calibrated to
        // /usage. The 5h block works with no restart (block.cost is already live);
        // the weekly row appears once the engine ships d.week (7-day window).
        const cap = this._usageCapCfg();
        const bcost = b.cost || 0;
        const blockCapUsd = cap.block5hUsd || 0;
        const blockPct = blockCapUsd > 0 ? (bcost / blockCapUsd) * 100 : 0;
        const tokTotal = (b.tokens && b.tokens.total) || 0;
        const burnUsdMin = tokTotal > 0 ? (bcost / tokTotal) * (b.burnRatePerMin || 0) : 0;
        const leftUsd = Math.max(0, blockCapUsd - bcost);
        const etaCapMin = burnUsdMin > 0 ? leftUsd / burnUsdMin : Infinity;
        const resetMin = (b.remainingMs || 0) / 60000;
        const projPct = blockCapUsd > 0 ? ((b.projectedCost || bcost) / blockCapUsd) * 100 : 0;
        const capLevel = (p) => p >= 90 ? 'crit' : p >= 70 ? 'warn' : 'ok';
        const capRow = (label, pct, sub, onCalibrate, estimated) => el('div', { class: 'mgru-cap-row' }, [
            el('div', { class: 'mgru-cap-top' }, [
                el('span', { class: 'mgru-cap-label', text: label }),
                el('span', { class: 'mgru-cap-pct', 'data-level': capLevel(pct || 0), text: (pct != null ? Math.round(pct) : '—') + '%' + (estimated ? ' est' : '') }),
                el('button', { class: 'mgru-cap-cal', type: 'button', title: 'Calibrate to the % /usage shows now', text: 'calibrate', onclick: onCalibrate }),
            ]),
            el('div', { class: 'mgru-gauge mgru-cap-gauge', 'data-level': capLevel(pct || 0) }, [
                el('span', { class: 'mgru-gauge-fill', style: `width:${Math.min(100, pct || 0)}%` }),
            ]),
            el('div', { class: 'mgru-cap-sub', text: sub }),
        ]);
        const blockSub = !b.active ? 'block idle — resets on the next request'
            : blockCapUsd > 0
                ? `≈${fmtUsd(bcost)} of ≈${fmtUsd(blockCapUsd)} · ≈${fmtUsd(leftUsd)} left`
                  + (isFinite(etaCapMin) && etaCapMin < resetMin ? ` · cap in ~${Math.round(etaCapMin)}m` : ` · resets in ${this._mgruFmtDur(b.remainingMs || 0)}`)
                : 'calibrate to see headroom';
        const capCard = el('div', { class: 'mgru-card mgru-cap' }, [
            head('USAGE CAP', el('span', { class: 'mgru-reset', text: 'calibrated to /usage' })),
            capRow('5H BLOCK', b.active ? blockPct : 0, blockSub, () => this._calibrateUsageCap('block', bcost), cap.estimated),
        ]);
        if (d.week && d.week.cost != null) {
            const wcost = d.week.cost;
            const wcap = cap.weekUsd || d.week.capUsd || 0;
            const wpct = wcap > 0 ? (wcost / wcap) * 100 : (d.week.pctOfCap || 0);
            const wsub = `≈${fmtUsd(wcost)}` + (wcap ? ` of ≈${fmtUsd(wcap)} · ≈${fmtUsd(Math.max(0, wcap - wcost))} left` : '')
                + (d.week.resetTs ? ` · resets ${new Date(d.week.resetTs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : '');
            capCard.appendChild(capRow('WEEK', wpct, wsub, () => this._calibrateUsageCap('week', wcost), cap.weekEstimated));
        }
        if (b.active && projPct > 0) capCard.appendChild(el('div', { class: 'mgru-note', text: `projected ≈${Math.round(projPct)}% of the 5h cap by reset at the current burn` + (cap.estimated ? ' · cap is an estimate — hit “calibrate”' : '') }));

        // WHAT'S DRIVING USAGE — the /usage "what's contributing to your limits"
        // breakdown, estimated from local transcripts over a rolling 24h. Shares
        // are independent characteristics (not a partition), so they don't sum to
        // 100. Only appears once the engine ships it (needs a daemon restart).
        const ins = d.insights;
        let insightsCard = null;
        if (ins && ins.cost > 0) {
            const defs = [
                ['subagentPct',     'from subagent-heavy sessions', 'Each subagent runs its own requests — be deliberate about spawning them, and consider a cheaper model for simple ones.'],
                ['highContextPct',  'at >150k context',            'Longer sessions cost more even when cached. /compact mid-task; /clear when switching tasks.'],
                ['longSessionPct',  'from 8+ hour sessions',       'Often background/loop sessions — continuous burn adds up, so make sure it is intentional.'],
                ['parallelPct',     'while 4+ sessions ran in parallel', 'All sessions share one limit — queue when you don’t need them all at once.'],
            ].map(([k, label, tip]) => ({ pct: ins[k] || 0, label, tip }))
             .filter(r => r.pct > 0)
             .sort((a, z) => z.pct - a.pct);
            insightsCard = el('div', { class: 'mgru-card mgru-insights' }, [
                head("WHAT’S DRIVING USAGE", el('span', { class: 'mgru-reset', text: `est · last ${ins.windowHours || 24}h` })),
                ...defs.map(r => el('div', { class: 'mgru-insight', title: r.tip }, [
                    el('span', { class: 'mgru-insight-pct', text: r.pct + '%' }),
                    el('div', { class: 'mgru-insight-main' }, [
                        el('div', { class: 'mgru-insight-label', text: r.label }),
                        el('div', { class: 'mgru-insight-bar' }, [
                            el('span', { class: 'mgru-insight-fill', style: `width:${Math.min(100, r.pct)}%` }),
                        ]),
                        el('div', { class: 'mgru-insight-tip', text: r.tip }),
                    ]),
                ])),
                el('div', { class: 'mgru-note', text: 'approximate, from local transcripts — independent characteristics, not a 100% split' }),
            ]);
        }

        root.replaceChildren(...[
            el('div', { class: 'mgru-grid' }, [windowCard, todayCard]),
            capCard,
            insightsCard,
            burnCard,
            sessCard,
        ].filter(Boolean));
    }

    _paintUsageSpark(canvas, series) {
        const ctx = canvas.getContext('2d');
        const w = canvas.width, h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        const n = series.length;
        if (!n) return;
        const cs = getComputedStyle(document.documentElement);
        const acc = (cs.getPropertyValue('--soa-accent-rgb') || '0,229,255').trim();
        const max = Math.max(1, ...series);
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
            const x = (i / (n - 1)) * w;
            const y = h - (series[i] / max) * (h - 4) - 2;
            i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.strokeStyle = `rgba(${acc}, 0.9)`;
        ctx.lineWidth = 1.75;
        ctx.stroke();
        ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath();
        ctx.fillStyle = `rgba(${acc}, 0.10)`;
        ctx.fill();
        // Faint midline so an empty-ish chart still reads as instrumentation.
        ctx.strokeStyle = `rgba(${acc}, 0.12)`;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 5]);
        ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
        ctx.setLineDash([]);
    }

    _renderManagerSessions() {
        const sessions = (this._manager && this._manager.sessions) || [];
        if (!sessions.length) {
            this._mgrvSessionsEl.replaceChildren(el('div', { class: 'mgrv-empty', text: 'No sessions yet.' }));
            return;
        }
        const ago = (ms) => {
            const s = Math.round(ms / 1000);
            if (s < 60) return s + 's';
            const m = Math.round(s / 60);
            return m < 60 ? m + 'm' : Math.round(m / 60) + 'h';
        };
        const hhmm = (ms) => { const t = new Date(ms); return t.getHours() + ':' + String(t.getMinutes()).padStart(2, '0'); };
        const statusLabel = (s) => ({
            working: 'Working…', attention: 'Needs input', done: 'Awaiting next prompt', idle: 'Idle',
        })[s] || 'Shell ready';
        const mgrId = this._managerTabId();
        this._mgrvPreEls = new Map();
        const tile = (s) => {
            const flags = [];
            if (s.id === mgrId) flags.push(el('span', { class: 'mgrv-fl mgrv-fl-mgr', text: '◉ MGR' }));
            if (s.stuck) flags.push(el('span', { class: 'mgrv-fl mgrv-fl-stuck', text: 'STUCK' }));
            if (s.attention) flags.push(el('span', { class: 'mgrv-fl mgrv-fl-attn', text: 'NEEDS YOU' }));
            if (s.highContext) flags.push(el('span', { class: 'mgrv-fl mgrv-fl-ctx', text: 'HIGH CTX' }));
            if (s.limited) {
                const when = s.resumeAt ? `resume ${hhmm(s.resumeAt)}` : (s.limitResetAt ? `resets ${hhmm(s.limitResetAt)}` : 'limited');
                flags.push(el('span', { class: 'mgrv-fl mgrv-fl-limit', text: '⏾ ' + when }));
            }
            // Dashboard tile: rich local data (status/activity/live preview) when
            // this client has the buffer, else the manager snapshot + the daemon's
            // scrollback tail (async, see _mgrvFillTails) so tiles are never blank.
            const status = this._agentStatus.get(s.id) || s.status || 'idle';
            const pct = (this._ctxPct.get(s.id) != null ? this._ctxPct.get(s.id) : s.ctxPct) || 0;
            const buf = this._agentBuf.get(s.id);
            const fallback = (s.status === 'idle' || s.status === 'done') && s.idleMs != null
                ? `${statusLabel(s.status)} · ${ago(s.idleMs)}`
                : statusLabel(s.status);
            const activity = (buf && buf.activity) || fallback;
            const statusLine = (buf && buf.statusLine) || '';
            const actionLine = (buf && buf.actionLine) || '';
            const pie = el('span', { class: 'tile-pie', title: `Context ${pct}% used` });
            this._paintTilePie(pie, pct);
            const pctEl = el('span', { class: 'mgrv-pct', text: pct ? pct + '%' : '' });
            const icon = el('img', {
                class: 'tile-icon', alt: '', loading: 'lazy', decoding: 'async',
                src: `/api/tabs/${s.id}/icon`,
                onload: () => { if (icon.naturalWidth) icon.classList.add('show'); },
                onerror: () => icon.remove(),
            });
            const group = s.group || this._agentGroup.get(s.id) || '';
            // Hide the chip when the title already ends with the group name
            // (e.g. "#23 iPlan" + "iPlan") — avoid showing the name twice.
            const gl = group.trim().toLowerCase();
            const grpRedundant = gl && String(s.title || '').trim().toLowerCase().endsWith(gl);
            const grpChip = (group && group !== 'ungrouped' && !grpRedundant)
                ? el('span', { class: 'tile-group-chip mgrv-grp', text: group }) : null;
            const pre = el('pre', { class: 'tile-preview', text: this._mgrvTailFor(s.id) });
            this._mgrvPreEls.set(s.id, pre);
            const act = (label, fn, title) => el('button', {
                class: 'mgrv-act', type: 'button', text: label, title: title || '',
                onclick: (e) => { e.stopPropagation(); fn(); } });
            return el('div', { class: 'tile mgrv-tile', 'data-agent': this._displayAgent(s.id, status), 'data-status': s.status || 'idle' }, [
                pie, pctEl,
                el('div', { class: 'tile-head', onclick: () => this._openFromManager(s.id) }, [
                    icon,
                    el('span', { class: 'tile-title', text: `#${s.id} ${s.title}` }),
                    grpChip,
                ]),
                flags.length ? el('div', { class: 'mgrv-flags' }, flags) : null,
                el('span', { class: 'tile-status-line', text: statusLine }),
                el('span', { class: 'tile-action-line', text: actionLine ? '⏺ ' + actionLine : '' }),
                pre,
                el('span', { class: 'tile-activity', text: activity }),
                el('div', { class: 'mgrv-acts' }, [
                    act('OPEN', () => this._openFromManager(s.id), 'Jump into this terminal'),
                    act('STOP', () => {
                        this.bridge.input(INPUT_KIND.HOTKEY, { id: s.id, combo: 'ctrl+c' });
                        this._mgrvToast('Ctrl-C → #' + s.id);
                    }, 'Interrupt (Ctrl-C)'),
                    act('CMP', () => {
                        this.bridge.input(INPUT_KIND.TERM_KEYS, { id: s.id, text: '/compact' });
                        setTimeout(() => this.bridge.input(INPUT_KIND.TERM_KEYS, { id: s.id, text: '\r' }), 160);
                        this._mgrvToast('/compact → #' + s.id);
                    }, 'Run /compact'),
                    act('CAST', () => this._openManagerCast([s.id]), 'Broadcast starting from this session'),
                ]),
            ]);
        };
        // Triage sections — the dashboard read: what needs me, what's moving,
        // what's parked. Severity-ordered inside NEEDS YOU.
        const needs = [], working = [], resting = [];
        for (const s of sessions) {
            const live = this._agentStatus.get(s.id) || s.status;
            if (s.attention || s.stuck || s.limited || s.highContext || live === 'attention' || live === 'error') needs.push(s);
            else if (live === 'working') working.push(s);
            else resting.push(s);
        }
        const sev = (s) => s.stuck ? 0 : s.attention ? 1 : s.limited ? 2 : 3;
        needs.sort((a, b) => sev(a) - sev(b) || a.id - b.id);
        const sec = (label, cls, arr) => !arr.length ? [] : [
            el('div', { class: 'mgrv-sec ' + cls }, [
                el('span', { class: 'mgrv-sec-name', text: label }),
                el('span', { class: 'mgrv-sec-count', text: String(arr.length) }),
            ]),
            ...arr.map(tile),
        ];
        this._mgrvSessionsEl.replaceChildren(
            ...sec('▲ NEEDS YOU', 'mgrv-sec-attn', needs),
            ...sec('● WORKING', 'mgrv-sec-work', working),
            ...sec('○ IDLE / DONE', 'mgrv-sec-idle', resting),
        );
        this._mgrvFillTails(sessions.map(s => s.id));
    }

    // ── Manager tile previews — daemon scrollback fallback ──────────────────
    // The local xterm buffer only exists for tabs this client has streamed;
    // after a reload (or for a never-opened tab) it's empty and the tile looks
    // like a bare box. The daemon's scrollback covers every session, so fetch
    // the tail for blank tiles ({action:'read'} — loopback-trusted, so this
    // works on the desktop at localhost and fails quiet through a tunnel).
    _mgrvCleanTail(text, n = 4) {
        const clean = String(text || '')
            .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '')   // OSC titles/links
            .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')             // CSI colors/moves
            .replace(/^[0-9;]{2,}m/gm, '')                       // clipped SGR residue
            .replace(/\x1b/g, '');
        const lines = clean.split(/\r\n|\r|\n/).map(l => l.replace(/\s+$/, '')).filter(l => l.trim());
        return lines.slice(-n).join('\n');
    }

    _mgrvTailFor(id) {
        const local = this._tileTailText(id);
        if (local) return local;
        const c = this._mgrvReadCache && this._mgrvReadCache.get(id);
        return (c && c.text) || '';
    }

    _mgrvFillTails(ids) {
        if (!this._mgrvReadCache) this._mgrvReadCache = new Map();
        const now = Date.now();
        const stale = ids.filter(id => {
            if (this._tileTailText(id)) return false;
            const c = this._mgrvReadCache.get(id);
            return !c || (now - c.ts > 9000);
        }).slice(0, 16);
        for (const id of stale) {
            const prev = this._mgrvReadCache.get(id);
            this._mgrvReadCache.set(id, { ts: now, text: (prev && prev.text) || '' });
            this._managerApi('/api/sessions', { action: 'read', id, lines: 12 })
                .then(r => {
                    if (!r || r.ok === false) return;
                    const text = this._mgrvCleanTail(r.text, 4);
                    this._mgrvReadCache.set(id, { ts: Date.now(), text });
                    const pre = this._mgrvPreEls && this._mgrvPreEls.get(id);
                    if (text && pre && pre.isConnected && !this._tileTailText(id)) pre.textContent = text;
                })
                .catch(() => {});
        }
    }

    _openFromManager(id) {
        this.viewMode = 'tabs';
        try { localStorage.setItem('soa_web_view_mode', 'tabs'); } catch (_) {}
        this._applyViewMode();
        this._updateViewBtn();
        if (this.tabs.has(id)) this._activate(id);
    }

    // ── Manager to-dos (shared with the manager agent + mobile DASH) ────────
    _renderManagerTodos() {
        const todos = (this._manager && this._manager.todos) || [];
        if (!todos.length) {
            this._mgrvTodoListEl.replaceChildren(el('div', { class: 'mgrv-empty',
                text: 'No to-dos. Add one above — the fleet manager sees it too.' }));
            return;
        }
        this._mgrvTodoListEl.replaceChildren(...todos.map(td => el('div', {
            class: 'mgrv-todo' + (td.done ? ' done' : '') }, [
            el('button', { class: 'mgrv-todo-check', type: 'button', text: td.done ? '☑' : '☐',
                onclick: () => this._managerTodoOp({ op: 'toggle', id: td.id }) }),
            el('span', { class: 'mgrv-todo-text' }, [
                td.text,
                td.tab != null ? el('span', { class: 'mgrv-todo-tab', text: ` #${td.tab}` }) : null,
                td.source === 'manager' ? el('span', { class: 'mgrv-todo-src', text: ' ◉ mgr' }) : null,
            ]),
            el('button', { class: 'mgrv-todo-del', type: 'button', text: '×',
                onclick: () => this._managerTodoOp({ op: 'del', id: td.id }) }),
        ])));
    }

    async _managerTodoOp(body) {
        try {
            const r = await this._managerApi('/api/manager/todo', body);
            if (r && r.todos) {
                if (!this._manager) this._manager = {};
                this._manager.todos = r.todos;
                this._renderManagerView();
            }
        } catch (_) { this._mgrvToast('To-do API unavailable on this server.'); }
    }

    // ── Manager monitor pane — agent browsers + localhost ports ─────────────
    async _refreshManagerMonitor() {
        const [instances, ports] = await Promise.all([
            this._fetchBrowserInstances(),
            this._managerApi('/api/ports').then(j => (j && j.data && j.data.ports) || []).catch(() => []),
        ]);
        this._mgrvMonitorData = { instances, ports };
        this._renderManagerMonitor();
    }

    _renderManagerMonitor() {
        if (!this._mgrvMonitorEl) return;
        const d = this._mgrvMonitorData || { instances: [], ports: [] };
        const cells = d.instances.length
            ? d.instances.map(ins => {
                const tab = this.tabs.get(Number(ins.tabId));
                return el('div', { class: 'mon-cell mgrv-mon-cell' }, [
                    el('div', { class: 'mon-bar' }, [
                        el('span', { class: 'mon-title', text: (tab && tab.title) || ('tab ' + ins.tabId) }),
                        el('span', { class: 'mon-url', text: ins.url || 'idle' }),
                    ]),
                ]);
            })
            : [el('div', { class: 'mgrv-empty', text: 'No agent browsers yet — `soa-browser open …` sessions appear here.' })];
        const ports = d.ports.length
            ? d.ports.map(p => el('button', {
                class: 'mon-port', type: 'button',
                title: `Open localhost:${p.port} (${p.process}) in the preview`,
                text: `:${p.port} — ${p.process}`,
                onclick: async () => {
                    try { const wp = await import('/assets/previewPanel.js?v=multi-chat-20261228'); wp.openPreviewModal(this, String(p.port)); }
                    catch (err) { console.warn('[manager] preview open failed', err); }
                } }))
            : [el('div', { class: 'mgrv-empty', text: 'No open localhost ports.' })];
        this._mgrvMonitorEl.replaceChildren(
            el('div', { class: 'monitor-head', text: '◉ AGENT BROWSERS' }),
            el('div', { class: 'mgrv-mon-grid' }, cells),
            el('div', { class: 'monitor-head', text: '⊞ LOCALHOST PORTS' }),
            el('div', { class: 'monitor-ports' }, ports),
            el('div', { class: 'mgrv-hint', text: 'Live browser streams: ⋯ MORE → ⊡ MON.' }),
        );
    }

    // ── Chat to a session (manager agent by default) ─────────────────────────
    _renderManagerTargets() {
        const sel = this._mgrvTargetSel;
        if (!sel) return;
        const sessions = (this._manager && this._manager.sessions) || [];
        const mgrId = this._managerTabId();
        const prev = sel.value;
        sel.replaceChildren(...sessions.map(s => el('option', {
            value: String(s.id),
            text: (s.id === mgrId ? '◉ ' : '') + `#${s.id} ${s.title}`,
        })));
        // Keep the user's pick across re-renders; default to the manager tab.
        if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
        else if (mgrId != null) sel.value = String(mgrId);
    }

    _sendManagerChat() {
        const id = Number(this._mgrvTargetSel && this._mgrvTargetSel.value);
        const text = ((this._mgrvChatInput && this._mgrvChatInput.value) || '').trim();
        if (!id || !text) return;
        this.bridge.input(INPUT_KIND.TERM_KEYS, { id, text });
        // Discrete Enter a beat later so the TUI submits instead of treating a
        // glued CR as a pasted newline (same trick as the broadcast modal).
        setTimeout(() => this.bridge.input(INPUT_KIND.TERM_KEYS, { id, text: '\r' }), 160);
        this._mgrvChatInput.value = '';
        this.audio.play('granted');
        this._mgrvToast('Sent to #' + id + '.');
    }

    // ── CAST — fan a command to a cohort ─────────────────────────────────────
    _toggleManagerCast() {
        this._mgrvCastOpen = !this._mgrvCastOpen;
        if (!this._mgrvCastOpen) this._mgrvCastPre = null;
        this._mgrvCastEl.hidden = !this._mgrvCastOpen;
        if (this._mgrvCastOpen) { this._renderManagerCast(); maybeFocus(this._mgrvCastInput); }
    }

    _openManagerCast(preIds) {
        this._mgrvCastPre = Array.isArray(preIds) ? preIds : null;
        if (this._mgrvCastPre) this._mgrvCohort = 'selected';
        this._mgrvCastOpen = true;
        this._mgrvCastEl.hidden = false;
        this._renderManagerCast();
        maybeFocus(this._mgrvCastInput);
    }

    _managerCohortIds(c) {
        const ss = (this._manager && this._manager.sessions) || [];
        if (c === 'selected') return (this._mgrvCastPre || []).slice();
        if (c === 'all') return ss.map(s => s.id);
        if (c === 'working') return ss.filter(s => s.status === 'working').map(s => s.id);
        const key = { attention: 'attention', stuck: 'stuck', idle: 'idle', highContext: 'highContext' }[c];
        return key ? ss.filter(s => s[key]).map(s => s.id) : [];
    }

    _renderManagerCast() {
        const cohorts = [
            ['all', 'All'], ['attention', 'Needs you'], ['stuck', 'Stuck'],
            ['idle', 'Idle'], ['working', 'Working'], ['highContext', 'High ctx'],
        ];
        if (this._mgrvCastPre) cohorts.unshift(['selected', '#' + this._mgrvCastPre.join(', #')]);
        this._mgrvCastCohortsEl.replaceChildren(...cohorts.map(([key, label]) => {
            const n = this._managerCohortIds(key).length;
            return el('button', {
                class: 'mgrv-chip' + (key === this._mgrvCohort ? ' on' : '') + (n ? '' : ' empty'),
                type: 'button', text: `${label} · ${n}`,
                onclick: () => { this._mgrvCohort = key; this._renderManagerCast(); },
            });
        }));
    }

    _sendManagerCast(preset) {
        const ids = this._managerCohortIds(this._mgrvCohort);
        if (!ids.length) { this._mgrvToast('No sessions in that cohort.'); return; }
        if (preset && preset.key != null) {
            this._broadcastRaw(preset.key, ids);
        } else {
            const text = preset ? preset.text : ((this._mgrvCastInput.value) || '').trim();
            if (!text) { this._mgrvCastInput.focus(); return; }
            this._broadcastRaw(text, ids);
            const wantEnter = preset ? true : this._mgrvCastEnter.checked;
            if (wantEnter) setTimeout(() => this._broadcastRaw('\r', ids), 160);
            if (!preset) this._mgrvCastInput.value = '';
        }
        this.audio.play('granted');
        this._mgrvToast(`Sent to ${ids.length} session${ids.length > 1 ? 's' : ''}.`);
    }

    _mgrvToast(text) {
        if (!this._managerEl) return;
        if (!this._mgrvToastEl || !this._mgrvToastEl.isConnected) {
            this._mgrvToastEl = el('div', { class: 'mgrv-toast' });
            this._managerEl.appendChild(this._mgrvToastEl);
        }
        this._mgrvToastEl.textContent = text;
        this._mgrvToastEl.classList.add('show');
        clearTimeout(this._mgrvToastTimer);
        this._mgrvToastTimer = setTimeout(() => this._mgrvToastEl.classList.remove('show'), 1800);
    }

    _renderTiles() {
        if (this.viewMode !== 'tiles') return;
        if (!this._tilesGridEl) {
            this._tilesGridEl = el('div', { class: 'tiles-grid' });
            this.termsEl.appendChild(this._tilesGridEl);
        }
        this._tilesGridEl.style.display = '';
        this._tilesGridEl.classList.toggle('tiles-grouped', !!this.tilesGrouped);
        this._installTilesDrop();
        const existing = new Map();
        for (const node of this._tilesGridEl.querySelectorAll('.tile')) {
            existing.set(Number(node.dataset.tileId), node);
        }
        // Diff-render: reuse a live tile node when we already have one.
        const takeTile = (id) => {
            let node = existing.get(id);
            if (node) { existing.delete(id); this._updateTileNode(node, id); }
            else node = this._createTileNode(id);
            node.style.display = '';
            node.draggable = this._org.sort === 'manual';
            return node;
        };
        const fragment = document.createDocumentFragment();
        if (this.tilesGrouped) {
            // Grouped view: ONE horizontal-scrolling row per category. Tiles keep
            // their dashboard size; the user scrolls each category sideways.
            const buckets = new Map();
            for (const id of this._displayOrder()) {
                const g = this._agentGroup.get(id) || 'ungrouped';
                if (!buckets.has(g)) buckets.set(g, []);
                buckets.get(g).push(id);
            }
            const groupNames = [...buckets.keys()].sort((a, b) => (
                a === 'ungrouped' ? 1 : b === 'ungrouped' ? -1 : a.localeCompare(b)
            ));
            for (const g of groupNames) {
                const ids = buckets.get(g);
                const collapsed = this._collapsedGroups.has(g);
                const strip = el('div', { class: 'cat-strip' });
                if (!collapsed) for (const id of ids) {
                    const n = takeTile(id); n.classList.add('cat-tile'); strip.appendChild(n);
                }
                fragment.appendChild(el('div', { class: 'cat-row' + (collapsed ? ' collapsed' : '') }, [
                    this._tileGroupHeader(g, ids.length),
                    strip,
                ]));
            }
        } else {
            // Flat dashboard: every tile in one wrapping grid, no categories.
            for (const id of this._displayOrder()) {
                const n = takeTile(id); n.classList.remove('cat-tile');
                fragment.appendChild(n);
            }
        }
        for (const old of existing.values()) old.remove();
        // Rebuild the tiles, then restore the fleet summary above them.
        this._tilesGridEl.replaceChildren(fragment);
        this._renderFleetBar();
    }

    // Broadcast a command/keystroke to EVERY terminal at once. Built for fleet
    // recovery — switching model across all agents, or nudging them all to
    // retry/resume after an internet drop or provider outage. Pure client-side:
    // it types into each tab's PTY via TERM_KEYS, the same path a keypress takes,
    // so it needs no server support and can't desync tab state.
    _openBroadcast() {
        const ids = this.order.slice();
        const n = ids.length;
        const backdrop = el('div', { class: 'soa-modal-backdrop' });
        const card = el('div', { class: 'soa-modal soa-bcast' });
        const close = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };

        // Which tabs receive the broadcast. Restore the LAST selection (persisted)
        // so a 7-of-10 pick isn't reset to "all" each time — intersect with the
        // tabs that still exist. Fall back to ALL when there's no usable saved set
        // (first run, or every saved tab is gone). The chips + checkboxes below
        // let you re-narrow it.
        let _savedSel = null;
        try { _savedSel = JSON.parse(localStorage.getItem('soa_bcast_selection') || 'null'); } catch (_) {}
        const _savedSet = Array.isArray(_savedSel) ? new Set(_savedSel.filter(id => this.tabs.has(id))) : null;
        const selected = (_savedSet && _savedSet.size) ? _savedSet : new Set(ids);
        const persistSel = () => { try { localStorage.setItem('soa_bcast_selection', JSON.stringify([...selected])); } catch (_) {} };

        // ---- target selector: one checkbox row per tab --------------------
        const STATUS_LABELS = { working: 'Working', attention: 'Needs input', done: 'Done', idle: 'Idle' };
        const KIND_LABELS = { claude: 'Claude', codex: 'Codex' };
        const rows = ids.map((id) => {
            const rt = this.tabs.get(id);
            const title = (rt && rt.title) || tr('tab.default', { id });
            const status = this._agentStatus.get(id) || 'idle';
            const pct = this._ctxPct.get(id) || 0;
            const kind = KIND_LABELS[this._agentKind.get(id)] ? this._agentKind.get(id) : '';
            const chk = el('input', { type: 'checkbox', class: 'bcast-row-chk' });
            chk.checked = selected.has(id);
            const row = el('label', { class: 'bcast-row', 'data-agent': status, 'data-kind': kind || 'shell' }, [
                chk,
                el('span', { class: 'bcast-row-dot' }),
                el('span', { class: 'bcast-row-title', text: title }),
                kind ? el('span', { class: 'bcast-row-kind', text: KIND_LABELS[kind] }) : null,
                el('span', { class: 'bcast-row-ctx', text: pct ? pct + '%' : '' }),
            ].filter(Boolean));
            chk.addEventListener('change', () => {
                if (chk.checked) selected.add(id); else selected.delete(id);
                refresh(); persistSel();
            });
            return { row, chk, id, status, kind };
        });
        const listEl = el('div', { class: 'bcast-list' }, rows.map(r => r.row));

        // Quick-select chips: All / None, plus one per agent status present, so
        // "send to everyone that needs input" is a single tap.
        // The agent filter (All / Claude / Codex) hides the other agent's tabs
        // and takes them out of the selection, so a Claude command never lands
        // in a Codex prompt. The status chips then pick within what is shown.
        // Shown only when the fleet holds more than one kind of tab.
        let kindSel = 'all';
        try { const k = localStorage.getItem('soa_bcast_kind'); if (KIND_LABELS[k]) kindSel = k; } catch (_) {}
        const kindsPresent = [...new Set(rows.map(r => r.kind))];
        if (!kindsPresent.includes(kindSel)) kindSel = 'all';
        const inKind = (r) => kindSel === 'all' || r.kind === kindSel;
        const shown = () => rows.filter(inKind);
        const setSel = (predicate) => {
            selected.clear();
            for (const r of rows) {
                r.chk.checked = inKind(r) && predicate(r);
                if (r.chk.checked) selected.add(r.id);
            }
            refresh(); persistSel();
        };
        const quickEl = el('div', { class: 'bcast-quick-row' });
        const renderQuick = () => {
            const vis = shown();
            const present = [...new Set(vis.map(r => r.status))].filter(s => STATUS_LABELS[s]);
            quickEl.replaceChildren(
                el('button', { class: 'bcast-quick', type: 'button', text: `All ${vis.length}`, onclick: () => setSel(() => true) }),
                el('button', { class: 'bcast-quick', type: 'button', text: 'None', onclick: () => setSel(() => false) }),
                ...present.map(s => el('button', {
                    class: 'bcast-quick', type: 'button', 'data-agent': s,
                    text: STATUS_LABELS[s], onclick: () => setSel(r => r.status === s),
                })),
            );
        };
        const kindEl = el('div', { class: 'bcast-kind-row', role: 'group', 'aria-label': 'Agent' });
        const renderKinds = () => {
            const opts = [['all', 'All agents', rows.length],
                ...Object.keys(KIND_LABELS).map(k => [k, KIND_LABELS[k], rows.filter(r => r.kind === k).length]).filter(o => o[2])];
            kindEl.replaceChildren(...opts.map(([k, label, c]) => {
                const b = el('button', { class: 'bcast-kind' + (k === kindSel ? ' is-on' : ''), type: 'button', 'data-kind': k,
                    'aria-pressed': k === kindSel ? 'true' : 'false', onclick: () => pickKind(k) }, [
                    label, el('span', { class: 'bcast-kind-n', text: String(c) }),
                ]);
                return b;
            }));
        };
        // Hide the rows outside the filter and drop them from the selection.
        const applyKind = () => {
            for (const r of rows) {
                r.row.hidden = !inKind(r);
                if (r.row.hidden && r.chk.checked) { r.chk.checked = false; selected.delete(r.id); }
            }
            renderKinds(); renderQuick(); renderPresets();
        };
        // Choosing Claude or Codex selects all of that agent's tabs; All agents
        // shows everything again and leaves the selection as it was.
        const pickKind = (k) => {
            kindSel = k;
            try { localStorage.setItem('soa_bcast_kind', k); } catch (_) {}
            applyKind();
            if (k !== 'all') setSel(() => true); else { refresh(); persistSel(); }
        };
        const countEl = el('span', { class: 'bcast-count' });

        const input = el('input', { class: 'bcast-input', type: 'text', spellcheck: 'false',
            placeholder: 'Command to send to the selected terminals…' });
        const enterChk = el('input', { type: 'checkbox', id: 'bcast-enter', checked: 'checked' });
        const enterLbl = el('label', { class: 'bcast-chk', for: 'bcast-enter' }, [enterChk, ' auto-press Enter to submit']);

        // Briefly highlight the selector when the user tries to send with nothing
        // selected — cheaper than a disabled-button explanation.
        const flashEmpty = () => { quickEl.classList.remove('bcast-flash'); void quickEl.offsetWidth; quickEl.classList.add('bcast-flash'); };

        // Recovery presets. A preset with `key` blasts a bare control key to the
        // selected tabs immediately; otherwise it just fills the input to review
        // first. `claude --continue` resumes the most recent conversation in each
        // tab's cwd in-place — the fix for "tabs reopened after a restart but
        // Claude is a dead shell". (Bare `claude` would start fresh and lose context.)
        // With the Codex filter on, the resume and model presets are Codex's own.
        const keyPresets = [
            { label: 'Enter ⏎ (retry)', key: '\r' },
            { label: 'Esc', key: '\x1b' },
            { label: 'Ctrl-C', key: '\x03' },
        ];
        const presetsFor = (k) => (k === 'codex' ? [
            { label: 'Resume ⟲ (codex resume --last)', text: 'codex resume --last' },
            { label: 'codex resume (pick)', text: 'codex resume' },
            { label: '/model', text: '/model' },
        ] : [
            { label: 'Resume ⟲ (claude -c)', text: 'claude --continue' },
            { label: 'claude --resume (pick)', text: 'claude --resume' },
            { label: '/model opus', text: '/model opus' },
        ]).concat(keyPresets);
        const chips = el('div', { class: 'bcast-presets' });
        const renderPresets = () => chips.replaceChildren(...presetsFor(kindSel).map(p => el('button', {
            class: 'bcast-chip', type: 'button', text: p.label,
            onclick: () => {
                if (p.key != null) {
                    if (!selected.size) { flashEmpty(); return; }
                    persistSel();
                    this._broadcastRaw(p.key, [...selected]); this.audio.play('granted'); close();
                } else { input.value = p.text; maybeFocus(input); }
            },
        })));

        const sendBtn = el('button', { class: 'bcast-send', type: 'button', text: `SEND TO ALL ${n}` });
        const cancelBtn = el('button', { class: 'bcast-cancel', type: 'button', text: 'Cancel' });
        const doSend = () => {
            if (!selected.size) { flashEmpty(); return; }
            const text = input.value;
            if (!text.trim() && !enterChk.checked) { input.focus(); return; }
            const targets = [...selected];
            persistSel();
            // Auto-submit: after the command text lands, send a DISCRETE Enter
            // (CR) so every selected agent actually RUNS the command — the user
            // shouldn't have to press Enter in each tab. Claude Code's TUI can
            // treat a CR glued to the text (or arriving too fast) as a pasted
            // newline that inserts instead of submits, so the CR goes as its own
            // keystroke a beat later. Under a many-tab fan-out the slowest PTY
            // needs more headroom than the single-tab case, so 160ms (was 90ms,
            // which left commands typed-but-unsubmitted on big broadcasts).
            if (text) this._broadcastRaw(text, targets);
            if (enterChk.checked) {
                setTimeout(() => this._broadcastRaw('\r', targets), text ? 160 : 0);
            }
            this.audio.play('granted');
            close();
        };
        sendBtn.addEventListener('click', doSend);
        cancelBtn.addEventListener('click', close);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSend(); } });

        // Keep the count read-out and the send-button label in sync with the
        // current selection.
        const refresh = () => {
            const k = selected.size;
            const m = shown().length;
            countEl.textContent = kindSel === 'all' ? `${k} of ${n} selected` : `${k} of ${m} ${KIND_LABELS[kindSel]} selected`;
            sendBtn.textContent = k === n ? `SEND TO ALL ${n}` : `SEND TO ${k}`;
            sendBtn.classList.toggle('is-empty', k === 0);
        };
        applyKind();
        if (kindsPresent.length < 2) kindEl.hidden = true;
        refresh();

        card.append(
            el('div', { class: 'bcast-title', text: 'BROADCAST' }),
            el('div', { class: 'bcast-sub', text: 'Types into the selected terminals at once — resume Claude or Codex after a restart, switch model, or recover from a disruption. Pick targets below; defaults to all.' }),
            kindEl,
            quickEl,
            countEl,
            listEl,
            chips,
            input,
            enterLbl,
            el('div', { class: 'bcast-actions' }, [cancelBtn, sendBtn]),
        );
        backdrop.appendChild(card);
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
        document.addEventListener('keydown', onKey);
        document.body.appendChild(backdrop);
        maybeFocus(input);
    }

    // Type raw bytes into a set of tabs' PTYs. `ids` defaults to every tab
    // (legacy broadcast-to-all). Returns the number of live tabs reached.
    _broadcastRaw(text, ids) {
        if (!text) return 0;
        const targets = (ids && ids.length) ? ids : this.order;
        let n = 0;
        for (const id of targets) {
            if (!this.tabs.has(id)) continue;
            this.bridge.input(INPUT_KIND.TERM_KEYS, { id, text, via: 'broadcast' });
            n++;
        }
        return n;
    }

    async _newTabPick(kind) {
        if (kind === 'terminal') {
            const cwd = await pickFolder();
            if (!cwd) return;
            this.audio.play('granted');
            // This device opened the new tab — focus its new id when it lands.
            this._adoptNewTabIds = new Set(this.tabs.keys());
            this.bridge.input(INPUT_KIND.NEW_TAB, { ...this._sendSize(), cwd });
            return;
        }
        let target = '';
        if (kind === 'localhost') {
            const raw = window.prompt('Local port (e.g. 5555):');
            if (raw == null) return;
            target = String(raw).trim().replace(/[^\d]/g, '');
            if (!/^\d{1,5}$/.test(target)) return;
        }
        this._browserWorkspace.show(target);
    }

    // Read the last `n` non-blank lines from a tab's terminal buffer, so the
    // tile can show a live peek of what each project is doing right now. This
    // is the raw PTY tail — complementary to the agent-detected status lines.
    _tileTailText(id, n = 4) {
        const rt = this.tabs.get(id);
        if (!rt || !rt._opened) return '';
        try {
            const buf = rt.term.buffer.active;
            const end = buf.baseY + rt.term.rows; // exclusive bottom of viewport
            const out = [];
            for (let row = end - 1; row >= 0 && out.length < n; row--) {
                const line = buf.getLine(row);
                if (!line) continue;
                const text = line.translateToString(true).replace(/\s+$/, '');
                if (!text) continue;
                out.unshift(text);
            }
            return out.join('\n');
        } catch (_) { return ''; }
    }

    // Tile header: optional per-project icon + title. The icon is hidden until
    // it actually loads — a 404 (project has no icon) removes the <img>, so
    // icon-less tiles look exactly as before with no broken-image glyph.
    // Full-width group section header in the tiles grid. Click toggles collapse;
    // the ✎ button renames the whole group (reassigns every member agent).
    _tileGroupHeader(group, count) {
        const collapsed = this._collapsedGroups.has(group);
        const caret = el('span', { class: 'tile-group-caret', text: collapsed ? '▸' : '▾' });
        const name = el('span', { class: 'tile-group-name', text: group });
        const cnt = el('span', { class: 'tile-group-count', text: String(count) });
        const edit = el('button', {
            class: 'tile-group-edit', title: 'Rename this group', text: '✎',
            onclick: (e) => { e.stopPropagation(); this._promptRenameGroup(group); },
        });
        const header = el('div', {
            class: 'tile-group-header' + (collapsed ? ' collapsed' : ''),
            'data-group': group,
            title: collapsed ? 'Expand group' : 'Collapse group',
            onclick: () => {
                if (this._collapsedGroups.has(group)) this._collapsedGroups.delete(group);
                else this._collapsedGroups.add(group);
                this._renderTiles();
            },
        }, [caret, name, cnt, edit]);
        return header;
    }

    _tileHead(id, title) {
        const icon = el('img', {
            class: 'tile-icon', alt: '', loading: 'lazy', decoding: 'async',
            src: `/api/tabs/${id}/icon`,
            onload: () => { if (icon.naturalWidth) icon.classList.add('show'); },
            onerror: () => icon.remove(),
        });
        // Two-line head: the NAME gets the full first line (was being crushed to
        // "so…"/"P." by the fixed-width badges); model/effort/group chips drop to
        // a compact meta line below. Right-click the head reassigns the group
        // (the chip — the usual affordance — is hidden when it just echoes the
        // name, so this keeps grouping reachable). See _syncTileGroupChip.
        const head = el('div', {
            class: 'tile-head',
            oncontextmenu: (e) => { e.preventDefault(); e.stopPropagation(); this._promptSetGroup(id); },
        }, [
            icon,
            el('span', { class: 'tile-title', text: title }),
        ]);
        const meta = el('div', { class: 'tile-meta' });
        const badge = this._makeModelBadge(id);
        if (badge) meta.appendChild(badge);
        const effBadge = this._makeEffortBadge(id);
        if (effBadge) meta.appendChild(effBadge);
        head.appendChild(meta);   // group chip is appended into .tile-meta later
        return head;
    }

    _createTileNode(id) {
        const rt = this.tabs.get(id);
        const title = (rt && rt.title) || tr('tab.default', { id });
        const status = this._agentStatus.get(id) || 'idle';
        const disp = this._displayAgent(id);
        const pct = this._ctxPct.get(id) || 0;
        const s = this._agentBuf.get(id);
        const activity = disp === 'delegating' ? this._statusLabel('delegating') : ((s && s.activity) || this._statusLabel(status));
        const statusLine = (s && s.statusLine) || '';
        const actionLine = (s && s.actionLine) || '';
        const elapsed = (s && s.lastChange) ? this._formatElapsed(s.lastChange) : '';
        const tail = this._tileTailText(id);

        const closeBtn = el('button', { class: 'tile-close', text: '×', onclick: (e) => {
            e.stopPropagation();
            this._requestCloseTab(id);
        }});
        const pie = el('span', { class: 'tile-pie' });
        this._paintTilePie(pie, pct);

        const node = el('div', {
            class: 'tile',
            'data-tile-id': String(id),
            'data-agent': disp,
            draggable: 'true',
            onclick: () => {
                if (this._tileDragDidMove) { this._tileDragDidMove = false; return; }
                this._openTileTerminal(id);
            },
        }, [
            closeBtn,
            pie,
            this._tileHead(id, title),
            el('span', { class: 'tile-status-line', text: statusLine }),
            el('span', { class: 'tile-action-line', text: actionLine ? '⏺ ' + actionLine : '' }),
            el('pre', { class: 'tile-preview', text: tail }),
            el('span', { class: 'tile-activity', text: activity }),
            el('span', { class: 'tile-elapsed', text: elapsed }),
        ]);

        node.addEventListener('dragstart', (e) => {
            this._tileDragId = id;
            this._tileDragDidMove = false;
            node.classList.add('dragging');
            e.dataTransfer.setData('text/plain', String(id));
            e.dataTransfer.effectAllowed = 'move';
        });
        node.addEventListener('dragend', () => {
            node.classList.remove('dragging');
            this._tileDragId = null;
            this._clearTileDropTarget();
        });

        this._syncTileGroupChip(node, id);
        return node;
    }

    // Group chip in a tile head — shows the agent's group, click to reassign.
    // Kept in sync on both create and in-place update so a group change (which
    // re-renders via _updateTileNode without rebuilding the head) is reflected.
    _syncTileGroupChip(node, id) {
        const head = node.querySelector('.tile-head');
        if (!head) return;
        const meta = head.querySelector('.tile-meta') || head;
        const group = this._agentGroup.get(id) || '';
        const rt = this.tabs.get(id);
        const title = (rt && rt.title) || '';
        // Suppress the chip when it would just echo the tab name — the title line
        // already shows it, so a redundant "api · api" is noise.
        // Right-clicking the head still reassigns the group (see _tileHead).
        const redundant = group && title && group.trim().toLowerCase() === title.trim().toLowerCase();
        let chip = meta.querySelector('.tile-group-chip');
        if (group && group !== 'ungrouped' && !redundant) {
            if (!chip) {
                chip = el('span', {
                    class: 'tile-group-chip',
                    title: "Click to set this agent's group",
                    onclick: (e) => { e.stopPropagation(); this._promptSetGroup(id); },
                });
                meta.appendChild(chip);
            }
            if (chip.textContent !== group) chip.textContent = group;
        } else if (chip) {
            chip.remove();
        }
    }

    _updateTileNode(node, id) {
        const rt = this.tabs.get(id);
        const title = (rt && rt.title) || tr('tab.default', { id });
        const status = this._agentStatus.get(id) || 'idle';
        const disp = this._displayAgent(id);
        const pct = this._ctxPct.get(id) || 0;
        const s = this._agentBuf.get(id);
        const activity = disp === 'delegating' ? this._statusLabel('delegating') : ((s && s.activity) || this._statusLabel(status));
        const statusLine = (s && s.statusLine) || '';
        const actionLine = (s && s.actionLine) || '';
        const elapsed = (s && s.lastChange) ? this._formatElapsed(s.lastChange) : '';

        node.setAttribute('data-agent', disp);
        const titleEl = node.querySelector('.tile-title');
        if (titleEl && titleEl.textContent !== title) titleEl.textContent = title;
        const statusEl = node.querySelector('.tile-status-line');
        if (statusEl && statusEl.textContent !== statusLine) statusEl.textContent = statusLine;
        const actionEl = node.querySelector('.tile-action-line');
        const actionText = actionLine ? '⏺ ' + actionLine : '';
        if (actionEl && actionEl.textContent !== actionText) actionEl.textContent = actionText;
        const actEl = node.querySelector('.tile-activity');
        if (actEl && actEl.textContent !== activity) actEl.textContent = activity;
        const previewEl = node.querySelector('.tile-preview');
        if (previewEl) { const tail = this._tileTailText(id); if (previewEl.textContent !== tail) previewEl.textContent = tail; }
        const elapsedEl = node.querySelector('.tile-elapsed');
        if (elapsedEl && elapsedEl.textContent !== elapsed) elapsedEl.textContent = elapsed;
        const pie = node.querySelector('.tile-pie');
        if (pie) this._paintTilePie(pie, pct);
        this._syncTileGroupChip(node, id);
    }

    // Server sampler: tabId → running background subagents, read from the
    // session transcript + task output files on disk. The stream classifier
    // stays the status of record ('working'/'done'/…) — delegation is a
    // DISPLAY overlay only, so chimes, notifications and cohort filters keep
    // their existing, battle-tested semantics.
    _onTabAgents(d) {
        const agents = (d && d.agents) || {};
        const touched = new Set(this._tabAgents.keys());
        this._tabAgents = new Map();
        for (const k of Object.keys(agents)) {
            const id = Number(k);
            this._tabAgents.set(id, agents[k] | 0);
            touched.add(id);
        }
        for (const id of touched) this._refreshAgentAttr(id);
    }

    // What the tab/tile should LOOK like: 'delegating' (breathing green) while
    // background subagents run — unless the agent needs input right now, which
    // outranks everything and stays red.
    _displayAgent(id, base) {
        const st = base || this._agentStatus.get(id) || 'idle';
        if (st === 'attention' || st === 'error') return st;
        return (this._tabAgents.get(id) | 0) > 0 ? 'delegating' : st;
    }

    _refreshAgentAttr(id) {
        const disp = this._displayAgent(id);
        const tabNode = this.tabsEl.querySelector(`[data-tab-id="${CSS.escape(String(id))}"]`);
        if (tabNode && tabNode.getAttribute('data-agent') !== disp) tabNode.setAttribute('data-agent', disp);
        if (this.viewMode === 'tiles' && this._tilesGridEl) {
            const node = this._tilesGridEl.querySelector(`[data-tile-id="${id}"]`);
            if (node) this._updateTileNode(node, id);
        }
    }

    _statusLabel(status) {
        if (status === 'delegating') return 'Waiting on subagents…';
        if (status === 'working') return 'Working...';
        if (status === 'done') return 'Awaiting next prompt';
        if (status === 'attention') return 'Needs input';
        if (status === 'error') return 'API error';
        return 'Shell ready';
    }

    _formatElapsed(since) {
        const ms = Date.now() - since;
        if (ms < 5000) return 'just now';
        const s = Math.floor(ms / 1000);
        if (s < 60) return s + 's';
        const m = Math.floor(s / 60);
        if (m < 60) return m + 'm';
        const h = Math.floor(m / 60);
        return h + 'h ' + (m % 60) + 'm';
    }

    _refreshTileElapsed() {
        if (this.viewMode !== 'tiles' || !this._tilesGridEl) return;
        // Skip the per-second 17-tile buffer scan while backgrounded (phone
        // screen off / app in another tab) — it resumes on foreground.
        if (document.hidden) return;
        for (const node of this._tilesGridEl.querySelectorAll('.tile')) {
            const id = Number(node.dataset.tileId);
            // Live terminal tail — refreshed for every tile, even idle shells.
            const previewEl = node.querySelector('.tile-preview');
            if (previewEl) { const tail = this._tileTailText(id); if (previewEl.textContent !== tail) previewEl.textContent = tail; }
            const s = this._agentBuf.get(id);
            if (!s) continue;
            if (s.lastChange) {
                const elapsedEl = node.querySelector('.tile-elapsed');
                if (elapsedEl) elapsedEl.textContent = this._formatElapsed(s.lastChange);
            }
            const statusEl = node.querySelector('.tile-status-line');
            if (statusEl && statusEl.textContent !== (s.statusLine || '')) statusEl.textContent = s.statusLine || '';
            const actionEl = node.querySelector('.tile-action-line');
            const actionText = s.actionLine ? '⏺ ' + s.actionLine : '';
            if (actionEl && actionEl.textContent !== actionText) actionEl.textContent = actionText;
        }
    }

    _paintTilePie(pie, pct) {
        const empty = 'var(--soa-line-soft)';
        if (pct <= 0) {
            pie.style.background = empty;
        } else {
            const color = this._ctxColor(pct);
            pie.style.background = `conic-gradient(${color} ${pct}%, ${empty} 0%)`;
        }
        pie.title = pct > 0 ? `Context: ${pct}%` : '';
    }

    // Overarching supervisor summary — same data as the mobile FLEET bar.
    // The daemon streams `manager` frames whenever supervisor state changes;
    // this pins them as a card at the top of the tiles dashboard. Display
    // only: it never sends anything, so it can't disturb the daemon or the
    // sessions it reports on.
    _onManager(d) {
        // A frame from an older server build may omit todos/managerTabId —
        // keep the last known values instead of wiping the manager view.
        if (d && !d.todos && this._manager && this._manager.todos) d.todos = this._manager.todos;
        if (d && d.managerTabId == null && this._manager && this._manager.managerTabId != null) {
            d.managerTabId = this._manager.managerTabId;
        }
        this._manager = d;
        // Fold each agent's group (server-resolved: cwd auto-group or manual
        // override) into a client map. Only re-render structure when the group
        // mapping actually changes — status-only manager frames must stay cheap.
        const groups = new Map();
        const models = new Map();
        const agents = new Map();
        let sig = '';
        for (const s of (d.sessions || [])) {
            const g = s.group || 'ungrouped';
            groups.set(s.id, g);
            const metadata = sessionMetadata(s, this._agentKind.get(s.id));
            this.tabs.get(s.id)?.setAgent(metadata.agent);
            if (metadata.agent) agents.set(s.id, metadata.agent);
            if (metadata.model) models.set(s.id, metadata.model);
            if (metadata.effort) this._agentEffort.set(s.id, metadata.effort);
            else this._agentEffort.delete(s.id);
            // Model + effort fold into the signature too: a /model or /effort
            // switch is rare but must rebuild the tab row so the badge updates.
            sig += s.id + ':' + g + ':' + (metadata.agent || '') + ':' + (metadata.model || '') + ':' + (metadata.effort || '') + ';';
        }
        this._agentGroup = groups;
        this._agentModel = models;
        this._agentKind = agents;
        if (this.viewMode === 'tiles') this._renderFleetBar();
        if (this.viewMode === 'manager') this._renderManagerView();
        if (this.viewMode === 'chat') { this._renderChatHead(); this._renderChatStatus(); }
        // The manager snapshot is also the meeting room's live status channel:
        // `meetings[]` carries each room's resolved roster and its relay/message
        // budgets, and the daemon broadcasts one right after every meetSay. So
        // the roster and the meters refresh from HERE — without this, a member
        // going working→done (or dropping out) never shows until the next poll.
        if (this.viewMode === 'meeting') this._meetSyncFromManager(d);
        if (sig !== this._groupSig) {
            this._groupSig = sig;
            if (this.viewMode === 'tiles') this._renderTiles();
            this._tabsUISig = null;   // force the tab row to rebuild with fresh chips
            this._syncTabsUI();
        }
    }

    _renderFleetBar() {
        if (!this._tilesGridEl) return;
        const d = this._manager;
        if (!d || !d.counts || !d.counts.total) {
            if (this._fleetBarEl) { this._fleetBarEl.remove(); this._fleetBarEl = null; }
            return;
        }
        if (!this._fleetBarEl || !this._fleetBarEl.isConnected) {
            this._fleetBarEl = el('div', { class: 'dashboard-fleet-bar' });
        }
        // Keep the fleet summary above the session tiles.
        if (this._tilesGridEl.firstChild !== this._fleetBarEl) {
            this._tilesGridEl.insertBefore(this._fleetBarEl, this._tilesGridEl.firstChild);
        }
        const c = d.counts;
        const row = el('div', { class: 'fleet-row' });
        row.appendChild(el('span', { class: 'fleet-title', text: `FLEET · ${c.total}` }));
        const chip = (label, n, cls) => {
            if (n > 0) row.appendChild(el('span', { class: `fleet-chip ${cls}`, text: `${n} ${label}` }));
        };
        chip('working',    c.working,     'fleet-working');
        chip('need input', c.attention,   'fleet-attention');
        chip('stuck',      c.stuck,       'fleet-stuck');
        chip('idle',       c.idle,        'fleet-idle');
        chip('high ctx',   c.highContext, 'fleet-ctx');
        chip('limited',    c.limited,     'fleet-limited');
        const attention = (d.sessions || []).filter(s => s.attention).map(s => s.title);
        const stuck     = (d.sessions || []).filter(s => s.stuck).map(s => s.title);
        const callout = [];
        if (attention.length) callout.push(`⚠ awaiting you: ${attention.slice(0, 3).join(', ')}${attention.length > 3 ? '…' : ''}`);
        if (stuck.length) callout.push(`◷ stuck: ${stuck.slice(0, 3).join(', ')}`);
        const kids = [row];
        if (callout.length) kids.push(el('div', { class: 'fleet-callout', text: callout.join('  ·  ') }));
        this._fleetBarEl.replaceChildren(...kids);
    }

    _removeTilesGrid() {
        if (this._tilesGridEl) { this._tilesGridEl.remove(); this._tilesGridEl = null; this._tilesDropInstalled = false; }
    }

    _installTilesDrop() {
        if (this._tilesDropInstalled || !this._tilesGridEl) return;
        this._tilesDropInstalled = true;
        const grid = this._tilesGridEl;
        grid.addEventListener('dragover', (e) => {
            if (this._tileDragId == null) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const beforeId = this._tileDropTarget(e);
            this._paintTileDropTarget(beforeId);
        });
        grid.addEventListener('dragleave', (e) => {
            if (e.target === grid) this._clearTileDropTarget();
        });
        grid.addEventListener('drop', (e) => {
            if (this._tileDragId == null) return;
            e.preventDefault();
            this._tileDragDidMove = true;
            const beforeId = this._tileDropTarget(e);
            this._clearTileDropTarget();
            const dragId = this._tileDragId;
            this._tileDragId = null;
            this._applyMove(dragId, { beforeId });
        });
    }

    _tileDropTarget(e) {
        const tiles = Array.from(this._tilesGridEl.querySelectorAll('.tile'));
        for (let i = 0; i < tiles.length; i++) {
            const r = tiles[i].getBoundingClientRect();
            if (e.clientY >= r.top && e.clientY <= r.bottom &&
                e.clientX >= r.left && e.clientX <= r.right) {
                const midX = r.left + r.width / 2;
                if (e.clientX < midX) {
                    return Number(tiles[i].dataset.tileId);
                } else {
                    return i + 1 < tiles.length ? Number(tiles[i + 1].dataset.tileId) : -1;
                }
            }
        }
        return -1;
    }

    _paintTileDropTarget(beforeId) {
        this._clearTileDropTarget();
        if (beforeId === -1) return;
        const node = this._tilesGridEl.querySelector(`[data-tile-id="${beforeId}"]`);
        if (node) { node.classList.add('drop-target'); this._tileDropNode = node; }
    }

    _clearTileDropTarget() {
        if (this._tileDropNode) { this._tileDropNode.classList.remove('drop-target'); this._tileDropNode = null; }
    }

    _openTileTerminal(id) {
        if (this.viewMode !== 'tiles') return;
        const rt = this.tabs.get(id);
        if (!rt) return;

        this._tileOverlayId = id;
        this.activeId = id;
        if (this._tilesGridEl) this._tilesGridEl.style.display = 'none';

        if (!this._tileOverlayEl) {
            this._tileOverlayEl = el('div', { class: 'tile-terminal-overlay' });
            this.termsEl.appendChild(this._tileOverlayEl);
        }

        const body = el('div', { class: 'tile-terminal-body' });
        body.appendChild(rt.container);
        rt.container.classList.add('active');
        rt.container.style.display = 'block';

        this._tileOverlayEl.replaceChildren(body);
        this._tileOverlayEl.style.display = '';

        // Show topbar BACK button
        const backBtn = document.getElementById('tile-back');
        if (backBtn) {
            backBtn.style.display = '';
            backBtn.onclick = () => this._closeTileTerminal();
        }

        requestAnimationFrame(() => {
            rt.fitNow();
            rt.flushPendingReplay();
            rt.followOnShow();
            this._focusTerm(rt);
            this._pollDirty.add(id);   // re-scan ctx%/status after the flush paint
        });

        this.bridge.input(INPUT_KIND.SWITCH_TAB, { id });
        this.audio.play('panels');
    }

    _closeTileTerminal() {
        if (!this._tileOverlayEl) return;
        const id = this._tileOverlayId;
        this._tileOverlayId = null;

        // Hide topbar BACK button
        const backBtn = document.getElementById('tile-back');
        if (backBtn) backBtn.style.display = 'none';

        // Move the terminal container back to #terms
        if (id != null) {
            const rt = this.tabs.get(id);
            if (rt) {
                rt.container.classList.remove('active');
                rt.container.style.display = '';
                this.termsEl.appendChild(rt.container);
            }
        }

        this._tileOverlayEl.replaceChildren();
        this._tileOverlayEl.style.display = 'none';
        if (this._tilesGridEl) this._tilesGridEl.style.display = '';
        this._renderTiles();
    }

    _removeTileOverlay() {
        if (this._tileOverlayId != null) {
            const rt = this.tabs.get(this._tileOverlayId);
            if (rt) {
                rt.container.classList.remove('active');
                rt.container.style.display = '';
                this.termsEl.appendChild(rt.container);
            }
        }
        this._tileOverlayId = null;
        if (this._tileOverlayEl) { this._tileOverlayEl.remove(); this._tileOverlayEl = null; }
    }
}

// ── Boot ──────────────────────────────────────────────────────────────────
async function resolveBackend() {
    const fromURL = pickBackendFromURL();
    if (fromURL) {
        const probed = await probePing(fromURL.backend, fromURL.token, 3500);
        if (probed && (probed.ok || probed.loginOffered)) {
            const acc = await ensureAccess(fromURL.backend, fromURL.token, probed);
            if (acc) {
                saveBackend(fromURL.backend, acc.token, acc.unlock);
                return { backend: fromURL.backend, token: acc.token };
            }
        }
        // Pairing via deep link failed — say so, but keep going: a saved or
        // local backend may still be reachable (previously this dead-ended).
        console.warn('[soa-web] ?backend= pairing failed (unreachable):', fromURL.backend);
        const bs = $('#boot-status');
        if (bs) bs.textContent = tr('boot.negotiating') + ' (pairing link unreachable — trying known backends)';
    }
    const saved = loadSaved();
    if (saved) {
        const probed = await probePing(saved.backend, saved.token, 2500);
        if (probed && (probed.ok || probed.loginOffered)) {
            const acc = await ensureAccess(saved.backend, saved.token, probed);
            if (acc) {
                if (acc.token !== saved.token || acc.unlock !== saved.unlock) saveBackend(saved.backend, acc.token, acc.unlock);
                return { backend: saved.backend, token: acc.token };
            }
        }
        // Do NOT clear the pairing on one failed ping — a daemon restart or a
        // transient outage used to permanently un-pair the browser here and
        // funnel boot into the sandbox fallback. Keep it; it is re-probed on
        // every load and the user can overwrite it via ?backend= any time.
        console.warn('[soa-web] saved backend unreachable, keeping pairing:', saved.backend);
        // The desktop may still be up behind another of its public links.
        const door = saved.token ? await findWorkingDoor({ token: saved.token, unlock: saved.unlock, exclude: [saved.backend] }).catch(() => null) : null;
        if (door) {
            // Saved only once it is confirmed below: a door that fails the
            // check must not replace the pairing.
            const p2 = await probePing(door, saved.token, 3000);
            const acc2 = p2 && p2.ok ? await ensureAccess(door, saved.token, p2) : null;
            if (acc2) {
                saveBackend(door, acc2.token, acc2.unlock);
                try { sessionStorage.setItem('soa.doors.switched', door); } catch (_) {}
                return { backend: door, token: acc2.token };
            }
        }
    }
    const cfgBackend = usableBackend(CFG.backend);
    if (cfgBackend) {
        const probed = await probePing(cfgBackend, '', 2000);
        if (probed && (probed.ok || probed.loginOffered)) {
            const acc = await ensureAccess(cfgBackend, '', probed);
            if (acc) return { backend: cfgBackend, token: acc.token };
        }
    }
    if (CFG.mode !== 'webcontainer') {
        const same = location.origin.replace(/\/+$/, '');
        const probed = await probePing(same, '', 1500);
        if (probed && probed.ok) return { backend: same, token: '' };
    }
    // Last-chance probe for a locally-installed backend (scripts/install.sh
    // drops a launchd/systemd service that binds 127.0.0.1:4010). Runs in
    // both server and webcontainer modes so a visitor who runs the install
    // gets auto-upgraded to real-shell mode on their next reload — no deep
    // link, no pasting. Skipped on http pages when talking to https (mixed
    // content) and vice-versa; and on localhost itself it's a no-op (the
    // same-origin probe above already covered it).
    if (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') {
        // Browsers allow https → http://localhost since Chrome 94 / Safari 18
        // (treated as a "potentially trustworthy" origin). If a browser still
        // blocks it the fetch just fails and we fall through to sandbox.
        // Use localhost (not 127.0.0.1) when on HTTPS — browsers treat localhost
        // as a secure origin but block http://IP as mixed content.
        const local = location.protocol === 'https:' ? 'http://localhost:4010' : 'http://127.0.0.1:4010';
        // A single 1s probe here was the #1 "cannot find backend after
        // installing" cause: immediately after install.sh the daemon is cold
        // (node start + restoring any saved tabs) and its first /api/ping can
        // exceed 1s — the probe timed out and we fell SILENTLY into the sandbox.
        // Give it a generous first budget, and one longer retry, so a freshly
        // installed local backend is reliably found. (Only the failure path pays
        // the extra wait, so pure sandbox visitors aren't penalised much.)
        for (const ms of [2500, 4000]) {
            const probed = await probePing(local, '', ms);
            if (probed && probed.ok) return { backend: local, token: '' };
        }
    }
    return null;
}

async function bootServerMode({ backend, token }) {
    const crossOrigin = backend !== location.origin.replace(/\/+$/, '');
    // A paired remote desktop: this browser has made its choice, exactly like
    // the ?backend= deep link the welcome gate already steps aside for. Without
    // this, a later cold load while that desktop is down stopped at the
    // first-run wizard instead of the recovery panel that keeps trying.
    if (crossOrigin && token) { try { localStorage.setItem('soa_web_welcomed', '1'); } catch (_) {} }
    CFG._resolvedBackend = backend;
    CFG._resolvedToken = token || '';
    $('#boot-status').textContent = tr('boot.negotiating');
    try { await fetch(apiUrl(backend, token, '/api/me'), FETCH_INIT); } catch (_) {}

    $('#boot-status').textContent = tr('boot.opening');
    const s0 = getSettings();
    const audio = new AudioFX({ enabled: s0.audio, volume: s0.audioVolume, feedbackEnabled: !s0.disableFeedbackAudio });
    const bridge = new Bridge({ url: wsUrl(backend, token) });
    const shell = new Shell(bridge, { audio, backend, token });
    CFG._bridge = bridge;
    CFG._shell = shell;
    bridge.connect();
    // Backup doors (doors.js): once this backend has been unreachable ~10s, move
    // to another public link of the same desktop, saved and reloaded exactly
    // like a picked pairing (same token, same unlock).
    attachDesktopFailover({
        bridge, backend, token, getUnlock: () => UNLOCK,
        switchTo: (origin) => { saveBackend(origin, token, UNLOCK); location.reload(); },
    });
    $('#status-session').textContent = crossOrigin ? new URL(backend).host : location.host;

    mountSidebar($('#sidebar'), { audio, backend, token });
    // One canvas for the page; it rebinds as the active tab's Claude session
    // changes instead of ever mounting a second one.
    shell.contextPanel = mountContextPanel($('#context'), {
        backend,
        // The Code view reaches the file service through the daemon's
        // /preview/ proxy with the same pairing token + unlock.
        token,
        unlock: UNLOCK,
        showPanel: () => { if (shell._setContextOff && $('#context')?.closest('.stage')?.classList.contains('no-context')) shell._setContextOff(false); },
        // RECALL (the rail's retrieval tab) restores snapshots through the shell.
        shell,
        getCwd: () => shell._tabCwd.get(shell.activeId) || null,
        // The message queue is per TAB, not per workspace: three tabs on one
        // repo are three agents, each with its own turn to wait for.
        getTabId: () => (shell.activeId != null ? shell.activeId : null),
        // A width drag changes the terminal column, so re-fit the grid as it moves.
        onResize: () => shell._fitActive(),
    });

    setTimeout(() => {
        $('#boot').classList.add('hidden');
        $('#shell').classList.remove('hidden');
        shell._fitActive();
        // Views whose chrome is built lazily need an explicit _applyViewMode on
        // boot: the constructor only restores the viewMode STRING, so a mode
        // missing from this list comes back as an empty stage after a reload.
        if (shell.viewMode === 'tiles' || shell.viewMode === 'manager' || shell.viewMode === 'meeting') shell._applyViewMode();
        audio.play('theme');
    }, s0.nointro ? 0 : 250);

    import('/assets/timemachine.js?v=5')
        .then(tm => tm.startTimemachine(shell))
        .catch(err => console.warn('[timemachine] boot failed', err));
}

async function _doBoot() {
    // A touch screen can switch to the phone companion (⋯ → Phone layout), and
    // reopens there when that was the last choice (/m/layoutPrefs.js).
    if (isPhone()) {
        try {
            const lp = await import('/m/layoutPrefs.js?v=bcast-kind-20261112');
            if (lp.mountDashboardLayout({ touch: true, saved: loadSaved })) return;
        } catch (_) {}
    }
    if (isPhone()) armTouchFullscreen();
    wireLangSelector();
    wireReleaseLink();
    wireVersion();
    applyStatic();
    let backend = await resolveBackend();
    // Establish-on-init resilience: if we have a SAVED/pinned backend but it
    // wasn't reachable on the first pass, it's almost always just starting (cold
    // daemon after install/restart) or briefly flaky (tunnel re-adopting). Retry
    // the full resolution a few times before dead-ending to the sandbox, so the
    // connection reliably comes up at boot instead of silently downgrading.
    // Pure sandbox visitors (no saved backend) skip this entirely — no extra wait.
    if (!backend && loadSaved()) {
        for (let attempt = 1; attempt <= 3 && !backend; attempt++) {
            const bs = $('#boot-status');
            if (bs) bs.textContent = tr('boot.negotiating') + ` (reconnecting… ${attempt}/3)`;
            await new Promise(r => setTimeout(r, 1500));
            backend = await resolveBackend();
        }
    }
    // Paired, but the desktop answers on none of its links right now: open the
    // pairing anyway, offline. The recovery panel shows, the bridge keeps
    // reconnecting, and backup links (doors.js) keep being tried, instead of
    // dropping a paired browser into the sandbox until the next manual reload.
    if (!backend && !isPhone()) {
        const saved = loadSaved();
        if (saved && saved.token && doorsSupported()) {
            UNLOCK = saved.unlock || '';
            CFG._resolvedUnlock = UNLOCK;
            backend = { backend: saved.backend, token: saved.token };
        }
    }
    if (backend) {
        await bootServerMode(backend);
        return;
    }
    // On a phone with no paired desktop there's nothing to boot — the sandbox
    // needs a desktop browser. Show the companion welcome instead of a failure.
    if (isPhone()) { renderMobileWelcome(); return; }
    // No reachable backend — hand off to the in-browser sandbox. The import
    // is guarded: if ANY module in the sandbox graph fails to fetch, Chrome
    // rejects with "Failed to fetch dynamically imported module: app-wc.js"
    // naming only the top-level file. Without the guard that error killed
    // boot dead with no retry and no way to pair a backend.
    try {
        await import('/assets/app-wc.js?v=multi-chat-20261228');
    } catch (err) {
        console.error('[soa-web] sandbox module graph failed to load', err);
        // Name the actual failing resource(s) — the error string won't.
        try {
            const bad = performance.getEntriesByType('resource')
                .filter(e => (e.initiatorType === 'script' || e.initiatorType === 'other')
                    && e.transferSize === 0 && e.decodedBodySize === 0
                    && /\/assets\/|esm\.sh|webcontainer/.test(e.name));
            if (bad.length) console.error('[soa-web] suspect resources:', bad.map(e => e.name));
        } catch (_) {}
        renderSandboxFailure(err);
    }
}

// Sandbox failed to load (CDN/network/deploy hiccup). Give the user real
// options instead of a dead boot screen: retry, or pair a backend directly
// (the manual-connect prompt normally lives inside app-wc.js — unreachable
// when the import itself is what failed).
function renderSandboxFailure(err) {
    const node = $('#boot-status');
    if (!node) return;
    const detail = err && err.message ? err.message : String(err);
    node.textContent = tr('boot.failed', { detail });
    const actions = document.createElement('div');
    actions.style.cssText = 'margin-top:12px;display:flex;gap:10px;justify-content:center;';
    const mkBtn = (label, fn) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.style.cssText = 'padding:6px 14px;background:transparent;border:1px solid currentColor;color:inherit;cursor:pointer;font:inherit;';
        b.addEventListener('click', fn);
        return b;
    };
    actions.appendChild(mkBtn('RETRY', () => location.reload()));
    actions.appendChild(mkBtn('CONNECT BACKEND…', () => {
        const backend = window.prompt('Backend URL (e.g. http://localhost:4010, or from `npm run selfhost`):', 'http://localhost:4010');
        if (!backend) return;
        const token = window.prompt('Session token (leave empty if none):') || '';
        saveBackend(backend, token.trim());
        location.reload();
    }));
    node.insertAdjacentElement('afterend', actions);
}

// A phone can't host the in-browser WebContainer sandbox (it needs a desktop
// browser) and the install wizard is desktop-only — so a mobile visitor with no
// paired desktop would otherwise hit a failed boot. Detect that case up front.
function isPhone() {
    try {
        // A touch-only pointer at any width: phones and tablets alike. iPadOS
        // asks for the desktop site by default and reports a Mac user agent,
        // so a "Mac" with touch points is an iPad whatever the viewport says.
        if (window.matchMedia('(pointer: coarse)').matches
            && window.matchMedia('(hover: none)').matches) return true;
        return /Mac/.test(navigator.platform || '') && navigator.maxTouchPoints > 1;
    } catch (_) { return false; }
}
// On a touch device the dashboard defaults to full screen, as the phone
// companion does: a page may only request it from a gesture, so the first tap
// asks. Leaving full screen (Esc, swipe, Back) is respected until the tab is
// reloaded. Launches with nothing left to hide (a `fullscreen` install, an
// iOS Home Screen app, the native shell) and browsers with no element
// fullscreen (iPhone Safari) are left alone. An Android `standalone` install
// is NOT: it still shows the system navigation bar, so it asks too.
function armTouchFullscreen() {
    const root = document.documentElement;
    const request = root.requestFullscreen || root.webkitRequestFullscreen;
    const chromeless = () => navigator.standalone === true || !!window.Capacitor
        || matchMedia('(display-mode: fullscreen)').matches;
    const active = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (!request || chromeless()) return;
    try { if (sessionStorage.getItem('soa.fsAuto') === 'off') return; } catch (_) {}
    const kinds = ['touchend', 'click'];
    const disarm = () => kinds.forEach(k => document.removeEventListener(k, onTap, true));
    const onTap = () => {
        disarm();
        if (chromeless() || active()) return;
        Promise.resolve(root.requestFullscreen
            ? root.requestFullscreen({ navigationUI: 'hide' })
            : root.webkitRequestFullscreen()).catch(() => {});
    };
    kinds.forEach(k => document.addEventListener(k, onTap, true));
    let was = false;
    const onChange = () => {
        const now = active();
        if (was && !now) {
            disarm();
            try { sessionStorage.setItem('soa.fsAuto', 'off'); } catch (_) {}
        }
        was = now;
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
}

// A tablet has room for the full dashboard, so it is offered the choice.
// Where a pairing made on a touch screen opens: the phone companion for a
// phone browser; the full dashboard for a tablet, or for a phone that asked
// for the desktop site (it then sends a computer's user agent). No width rule.
// A layout picked on this device (soa-web:layout) wins.
function companionByDefault() {
    try {
        const pref = localStorage.getItem('soa-web:layout');
        if (pref === 'phone' || pref === 'full') return pref === 'phone';
    } catch (_) {}
    const ua = navigator.userAgent || '';
    return /iPhone|iPod/.test(ua) || (/Android/.test(ua) && /Mobile/.test(ua));
}
// The companion on THIS address, pointed at the desktop, instead of a walk to
// the desktop's own (tunnel) address: a Home Screen app shows Safari's bars on
// any address but its own. Only where the desktop accepts this page (its own
// origin, or the public site), and never https → http. '' = navigate instead.
function companionHere(url, token, alt, backend) {
    try {
        let primary = (backend || new URL(url).origin).replace(/\/+$/, '');
        let second = alt || '';
        const secure = location.protocol === 'https:';
        if (secure && /^http:/.test(primary) && /^https:/.test(second)) [primary, second] = [second, primary];
        if (secure && /^http:/.test(primary)) return '';
        const same = new URL(primary).origin === location.origin;
        if (!same && !/^(www\.)?s0a\.app$/.test(location.hostname)) return '';
        const h = new URLSearchParams({ t: token });
        if (!same) h.set('backend', primary);
        if (second) h.set('alt', second);
        return location.origin + '/m/#' + h.toString();
    } catch (_) { return ''; }
}

// Friendly mobile landing. A phone with no paired desktop gets ONE decisive
// action — pair with the camera — and a quiet second path for visitors who
// haven't installed the desktop yet.
//
// The camera is the whole point. This screen used to say "scan the QR on your
// desktop" while offering nothing to scan with, so the only way through was the
// system camera app — which on iOS hands the URL to Safari, a different storage
// context from a home-screen PWA, dropping the token where the app can't read
// it. Scanning here keeps the pairing inside the browser the user is already in.
function renderMobileWelcome() {
    const boot = $('#boot');
    if (boot) boot.classList.add('hidden');
    const prior = document.querySelector('.mwel');
    if (prior) prior.remove();   // rebuilt in place on a language switch

    // One error line, shared by the scanner and the paste fallback.
    const errEl = el('p', { class: 'mwel-err', role: 'alert', hidden: '' });
    const showErr = (m) => { errEl.textContent = m || ''; errEl.hidden = !m; };

    // ── Pair by camera (primary action) ───────────────────────────────────
    let scanner = null;

    // Where the pairing lands: the phone companion at /m/, or this dashboard.
    // Every touch screen gets the switch; it starts on companionByDefault()
    // and a tap is remembered as this device's layout.
    const openAs = { value: companionByDefault() ? 'companion' : 'desktop' };
    let openAsEl = null;
    {
        // Three labels, kept here rather than in i18n.js so this screen does
        // not need every importer of that module re-versioned.
        const OPENAS_T = {
            en: ['Open as', 'Full dashboard', 'Phone companion'],
            zh: ['打开为', '完整仪表盘', '手机伴侣'],
            fr: ['Ouvrir en', 'Tableau de bord complet', 'Compagnon mobile'],
            de: ['Öffnen als', 'Volles Dashboard', 'Handy-Begleiter'],
            es: ['Abrir como', 'Panel completo', 'Compañero móvil'],
        };
        const oa = OPENAS_T[getLang()] || OPENAS_T.en;
        const mk = (v, label) => {
            const b = el('button', { class: 'mwel-openas-o' + (openAs.value === v ? ' on' : ''), type: 'button',
                role: 'radio', 'aria-checked': String(openAs.value === v), text: label });
            b.addEventListener('click', () => {
                openAs.value = v;
                try { localStorage.setItem('soa-web:layout', v === 'desktop' ? 'full' : 'phone'); } catch (_) {}
                openAsEl.querySelectorAll('.mwel-openas-o').forEach((o) => {
                    const on = o === b; o.classList.toggle('on', on); o.setAttribute('aria-checked', String(on));
                });
            });
            return b;
        };
        openAsEl = el('div', { class: 'mwel-openas', role: 'radiogroup', 'aria-label': oa[0] }, [
            el('span', { class: 'mwel-openas-l', text: oa[0] }),
            mk('desktop', oa[1]),
            mk('companion', oa[2]),
        ]);
    }

    const connectFromScan = async (raw) => {
        const { parsePairingPayload } = await import('/m/qrscan.js');
        const p = parsePairingPayload(raw);
        if (!p) { showErr(tr('mwel.err_code')); return false; }
        if (!p.token) {
            // A bare link (no QR token): fine when the desktop lets its pairing
            // password stand in for the token — ask for it, right here.
            const backend = (p.backend || p.origin).replace(/\/+$/, '');
            const probed = await probePing(backend, '', 3000);
            const info = probed && probed.info;
            if (!info || !info.passwordLogin) { showErr(tr('mwel.err_token')); return false; }
            manual.open = true; pwRow.hidden = false;
            if (!pwInput.value) { showErr(ut('lead_login')); try { pwInput.focus(); } catch (_) {} return false; }
            const r = await unlockWithPassword(backend, pwInput.value);
            if (!r.ok) { showErr(r.error); return false; }
            if (!r.pairToken) { showErr(ut('no_login')); return false; }
            p.token = r.pairToken;
            UNLOCK = r.unlockToken || '';
            CFG._resolvedUnlock = UNLOCK;
            saveBackend(backend, p.token, UNLOCK);   // the deep link below boots without a second prompt
        }
        if (scanner) { scanner.stop(); scanner = null; }
        // A tablet that chose the full dashboard takes the desktop deep link:
        // this page pointed at the paired daemon — exactly the `?backend=&t=`
        // the desktop QR encodes for a second computer.
        if (openAs.value === 'desktop') {
            const dest = new URL(location.origin + location.pathname);
            dest.searchParams.set('backend', p.backend || p.origin);
            dest.searchParams.set('t', p.token);
            try { localStorage.setItem('soa_web_welcomed', '1'); } catch (_) {}
            location.href = dest.toString();
            return true;
        }
        // The companion at /m/ owns a paired session — its own storage, its own
        // service worker, its own touch UI. Hand the pairing URL over rather
        // than trying to drive someone else's desktop shell from this page.
        //
        // Carry `alt` and `backend` across in the hash, which is where /m/
        // reads them: `alt` is the second transport (LAN↔tunnel), so dropping
        // it costs the phone its failover and forces a re-pair the next time
        // the network flips.
        const here = companionHere(p.url, p.token, p.altOrigin, p.backend);
        if (here) { location.href = here; return true; }
        const target = new URL(p.url);
        if (!target.searchParams.get('t')) target.searchParams.set('t', p.token);
        const hash = new URLSearchParams();
        if (p.altOrigin) hash.set('alt', p.altOrigin);
        if (p.backend) hash.set('backend', p.backend);
        const h = hash.toString();
        if (h) target.hash = h;
        location.href = target.toString();
        return true;
    };

    const scanBtn = el('button', { class: 'mwel-scan', type: 'button' }, [
        el('span', { class: 'mwel-scan-ico', 'aria-hidden': 'true' },
            [el('i'), el('i'), el('i'), el('i')]),
        el('span', { class: 'mwel-scan-label', text: tr('mwel.scan') }),
    ]);
    scanBtn.addEventListener('click', async () => {
        showErr('');
        let mod;
        try { mod = await import('/m/qrscan.js'); }
        catch (_) { showErr(tr('mwel.err_cam')); manual.open = true; return; }
        if (!mod.QrScanner.supported) { showErr(tr('mwel.err_cam')); manual.open = true; return; }
        scanner = new mod.QrScanner({
            onResult: (v) => connectFromScan(v),
            onError: (e) => {
                showErr((e && e.message) || tr('mwel.err_cam'));
                if (scanner) { scanner.stop(); scanner = null; }
                // A denied or missing camera must not be a dead end — open the
                // paste fallback instead of leaving the user on a bare error.
                manual.open = true;
            },
            labels: {
                cancel: tr('mwel.scan_cancel'),
                hint: tr('mwel.scan_hint'),
                torch: tr('mwel.scan_light'),
                errNoCam: tr('mwel.err_cam'),
                errDenied: tr('mwel.err_denied'),
                // Left uninterpolated on purpose — the scanner fills {detail}
                // in with the underlying camera error.
                errOpen: tr('mwel.err_open'),
            },
        });
        scanner.start();
    });

    // ── Paste fallback, collapsed until it's needed ───────────────────────
    const urlInput = el('input', {
        class: 'mwel-url', type: 'url', inputmode: 'url', autocapitalize: 'off',
        autocorrect: 'off', spellcheck: 'false', placeholder: 'https://…/m/?t=…',
    });
    const goBtn = el('button', { class: 'mwel-go', type: 'button', text: tr('mwel.connect') });
    const go = () => { const v = urlInput.value.trim(); if (v) connectFromScan(v); };
    goBtn.addEventListener('click', go);
    urlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); go(); }
    });
    // Revealed only when a pasted link turns out to need the desktop's password.
    const pwInput = el('input', {
        class: 'mwel-url', type: 'password', autocapitalize: 'off', autocorrect: 'off',
        spellcheck: 'false', autocomplete: 'current-password', placeholder: ut('placeholder'),
    });
    pwInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    const pwRow = el('div', { class: 'mwel-manual-row', hidden: '' }, [pwInput]);
    const manual = el('details', { class: 'mwel-manual' }, [
        el('summary', { text: tr('mwel.manual') }),
        el('div', { class: 'mwel-manual-row' }, [urlInput, goBtn]),
        pwRow,
    ]);

    // ── Secondary path: no desktop installed yet ──────────────────────────
    const copyBtn = el('button', { class: 'mwel-btn', type: 'button', text: tr('mwel.copy') });
    copyBtn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText('https://www.s0a.app'); copyBtn.textContent = tr('mwel.copied'); }
        catch (_) { copyBtn.textContent = 'www.s0a.app'; }
        setTimeout(() => { copyBtn.textContent = tr('mwel.copy'); }, 1800);
    });

    const sandboxBtn = el('button', { class: 'mwel-ghost', type: 'button', text: tr('mwel.sandbox') });
    sandboxBtn.addEventListener('click', () => {
        if (scanner) { scanner.stop(); scanner = null; }
        const v = document.querySelector('.mwel'); if (v) v.remove();
        if (boot) boot.classList.remove('hidden');
        const bs = $('#boot-status'); if (bs) bs.textContent = tr('boot.opening');
        import('/assets/app-wc.js?v=multi-chat-20261228').catch((err) => renderSandboxFailure(err));
    });

    // Language switcher — flips the page and re-renders the welcome in place.
    const langNav = el('nav', { class: 'mwel-langs', 'aria-label': 'Language' },
        LANGS.map(l => {
            const btn = el('button', {
                class: 'mwel-lang' + (l.code === getLang() ? ' on' : ''),
                type: 'button', text: l.label, 'aria-pressed': l.code === getLang() ? 'true' : 'false',
            });
            btn.addEventListener('click', () => {
                if (scanner) { scanner.stop(); scanner = null; }
                setLang(l.code); renderMobileWelcome();
            });
            return btn;
        })
    );

    const view = el('div', { class: 'mwel' }, [
        langNav,
        el('div', { class: 'mwel-inner' }, [
            el('header', { class: 'mwel-head' }, [
                el('h1', { class: 'mwel-title', text: 'SON OF ANTON' }),
                el('p', { class: 'mwel-sub', text: tr('brand.sub') }),
            ]),
            el('p', { class: 'mwel-lead', text: tr('mwel.lead') }),
            el('section', { class: 'mwel-pair' }, [
                scanBtn,
                el('p', { class: 'mwel-scan-p', text: tr('mwel.scan_p') }),
                ...(openAsEl ? [openAsEl] : []),
                errEl,
                manual,
            ]),
            el('div', { class: 'mwel-or' }, [el('span', { text: tr('mwel.or') })]),
            el('section', { class: 'mwel-get' }, [
                el('h2', { class: 'mwel-get-h', text: tr('mwel.get_h') }),
                el('p', { class: 'mwel-get-p', text: tr('mwel.get_p') }),
                copyBtn,
            ]),
            el('ul', { class: 'mwel-feats' }, [
                el('li', { text: tr('mwel.feat1') }),
                el('li', { text: tr('mwel.feat2') }),
                el('li', { text: tr('mwel.feat3') }),
            ]),
            el('nav', { class: 'mwel-foot' }, [
                el('a', { class: 'mwel-ghost', href: 'https://github.com/SimonSaysGiveMeSmile/SoA-Web', target: '_blank', rel: 'noopener', text: 'github ↗' }),
                sandboxBtn,
            ]),
            el('p', { class: 'mwel-credit' }, [
                'Made by ',
                el('a', { class: 'mwel-credit-link', href: 'https://github.com/SimonSaysGiveMeSmile', target: '_blank', rel: 'noopener', text: 'Simon Says ↗' }),
            ]),
        ]),
    ]);
    document.body.appendChild(view);
}

function bootFailed(err) {
    console.error('[soa-web] boot failed', err);
    const detail = err && err.stack
        ? err.stack.split('\n').slice(0, 3).join(' | ')
        : String(err);
    const node = $('#boot-status');
    if (node) node.textContent = tr('boot.failed', { detail });
}

// What's new: a once-per-release note card plus ⋯ More → What's new. The
// module waits for itself until the welcome, pairing and boot screens are
// gone, so it is safe to start here. Loaded lazily: it never blocks boot.
function mountWhatsNewLater() {
    import('/assets/whatsNew.js')
        .then(m => m.mountWhatsNew({ layout: 'desktop' }))
        .catch(err => console.warn('[whats-new] unavailable', err));
}

async function boot() {
    const html = document.documentElement;
    mountWhatsNewLater();
    // Welcome gate: first visit stops here, but we expose __soaBootNow so
    // the "ENTER TERMINAL" button can drop the gate and finish boot
    // without a full reload. The .catch matters: this path used to swallow
    // boot errors entirely (first visits never saw boot.failed).
    if (html.dataset.welcome === '1') {
        window.__soaBootNow = () => _doBoot().catch(bootFailed);
        return;
    }
    await _doBoot();
}

boot().catch(bootFailed);
