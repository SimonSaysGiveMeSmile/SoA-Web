// Computers this phone can reach: the Mac it is paired with and the cloud VMs
// it has been paired with, so a phone whose Mac is off (asleep, lid shut,
// tunnel gone) can still open the VM's own SoA.
//
// Stored ONLY in this origin's localStorage ('soa.computers.v1'). A VM is
// TAILNET ONLY: it is never reachable from the internet. It is added by
// scanning the QR in VM VIEW on the Mac's own screen, which opens
// https://<vm>.<tailnet>.ts.net/m/#t=…&vm=1&tn=<tailnet> (tailscale serve on
// the VM); recordCurrent keeps that page as a VM ONLY because the QR said so
// (vm=1) and only on the tailnet it named (tn): the kind is never guessed from
// the host's shape (a Mac behind its own tailscale serve stays a Mac), and a
// *.ts.net name alone does not prove tailnet-only (a Funnel'd host has the
// same name; vmdash refuses Funnel on the VM). A VM entry whose backend is not
// a tailnet origin (*.ts.net, 100.64.0.0/10, fd7a:115c:a1e0::/48), or whose
// MagicDNS name is off its recorded tailnet, is never stored, opened or
// offered, and one saved by an older build (a public tunnel) is purged on
// load (purgeComputers). The phone reaches a VM only while it is on the
// tailnet. A token is only ever used against the backend it belongs to:
// switching to a VM never carries the Mac's token anywhere, and the token
// appears in no list UI.
//
// The pure helpers (validation, upsert, fallback choice, switch plan) are
// exported for server/test/computers.test.js; the DOM and fetch parts take
// their dependencies as arguments.

export const KEY = 'soa.computers.v1';
export const MAX = 8;
export const PING_TIMEOUT_MS = 4000;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ID_RE = /^(mac|vm):[A-Za-z0-9._:-]{1,200}$/;
// Page origins every SoA daemon accepts cross-origin (its CORS allowlist), so
// a page served from one of them can talk to ANY computer in place. A page
// served from a computer's own tunnel can only talk to that computer.
export const IN_PLACE_ORIGINS = ['https://www.s0a.app', 'https://s0a.app', 'capacitor://localhost', 'ionic://localhost', 'http://localhost'];

const LOOPBACK_RE = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i;
const LAN_RE = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+\.local)$/i;

function pageIsLoopback(pageOrigin) {
    try { return LOOPBACK_RE.test(new URL(pageOrigin).hostname); } catch (_) { return false; }
}

/** An https origin (or loopback/LAN http when the page itself is loopback), else null. */
export function validOrigin(raw, pageOrigin = '') {
    if (typeof raw !== 'string' || !raw || raw.length > 300) return null;
    let u;
    try { u = new URL(raw); } catch (_) { return null; }
    if (u.username || u.password) return null;
    if (u.protocol === 'https:') return u.origin;
    if (u.protocol === 'http:' && pageIsLoopback(pageOrigin) && (LOOPBACK_RE.test(u.hostname) || LAN_RE.test(u.hostname))) return u.origin;
    return null;
}

// `<machine>.<tailnet>.ts.net`, the shape MagicDNS hands out (and the name
// tailscale serve's certificate is for).
const TS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/;

/**
 * The origin when `raw` is a TAILNET https origin, else null: https, no
 * userinfo, and a MagicDNS name or a Tailscale IP (100.64.0.0/10,
 * fd7a:115c:a1e0::/48). The same rule as soa-vms' cleanTailnetUrl and the
 * desktop VM panel's isTailnetOrigin.
 */
export function isTailnetOrigin(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 300) return null;
    let u;
    try { u = new URL(raw); } catch (_) { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname || u.port) return null;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4) {
        const o = v4.slice(1).map(Number);
        return o.every(n => n <= 255) && o[0] === 100 && o[1] >= 64 && o[1] <= 127 ? u.origin : null;
    }
    if (host.includes(':')) return /^fd7a:115c:a1e0:/.test(host) ? u.origin : null;
    return TS_NAME_RE.test(host) ? u.origin : null;
}

export function validToken(t) {
    return typeof t === 'string' && TOKEN_RE.test(t);
}

function cleanName(name, backend) {
    const s = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) : '';
    if (s) return s;
    try { return new URL(backend).hostname.split('.')[0] || 'Computer'; } catch (_) { return 'Computer'; }
}

const SUFFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/;
/** A MagicDNS tailnet suffix ("tailc845ea.ts.net"), else null. */
export function cleanTailnet(v) {
    const s = typeof v === 'string' ? v.trim().toLowerCase().replace(/^\.+|\.+$/g, '') : '';
    return SUFFIX_RE.test(s) ? s : null;
}

/** A VM backend is kept only on the tailnet its QR named (IPs need none). */
function vmOnTailnet(backend, tailnet) {
    if (!isTailnetOrigin(backend)) return false;
    const h = new URL(backend).hostname.toLowerCase();
    if (!h.endsWith('.ts.net')) return true;
    return !!tailnet && h.endsWith('.' + tailnet);
}

const time = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** Validate one stored/learned entry; null when anything is off. */
export function sanitizeEntry(e, pageOrigin = '') {
    if (!e || typeof e !== 'object') return null;
    const kind = e.kind === 'vm' ? 'vm' : e.kind === 'mac' ? 'mac' : null;
    const backend = validOrigin(e.backend, pageOrigin);
    if (!kind || !backend) return null;
    // A VM lives on the tailnet only: never keep a public link to one, nor a
    // name on another tailnet than the one its QR named.
    const tailnet = kind === 'vm' ? cleanTailnet(e.tailnet) : null;
    if (kind === 'vm' && !vmOnTailnet(backend, tailnet)) return null;
    // A token-less entry is a way BACK to a computer whose own origin holds
    // the token (see backEntry); any token that is present must look right.
    if (e.token != null && !validToken(e.token)) return null;
    const id = typeof e.id === 'string' && ID_RE.test(e.id) ? e.id : `${kind}:${backend}`;
    const out = {
        id, name: cleanName(e.name, backend), kind, backend,
        token: e.token == null ? null : e.token,
        learnedAt: time(e.learnedAt), lastOkAt: time(e.lastOkAt),
    };
    if (kind === 'vm') out.tailnet = tailnet;
    return out;
}

export function readComputers(storage, pageOrigin = '') {
    try {
        const raw = JSON.parse(storage.getItem(KEY) || 'null');
        if (!raw || raw.v !== 1 || !Array.isArray(raw.list)) return [];
        const out = [];
        for (const e of raw.list) {
            const c = sanitizeEntry(e, pageOrigin);
            if (c && !out.some(o => o.id === c.id || o.backend === c.backend)) out.push(c);
        }
        return out.slice(0, MAX);
    } catch (_) { return []; }
}

export function writeComputers(storage, list) {
    try { storage.setItem(KEY, JSON.stringify({ v: 1, list: list.slice(0, MAX) })); } catch (_) { /* private mode */ }
}

/**
 * Rewrite the saved list when it holds anything readComputers drops (above
 * all a VM saved with a public link by an older build), so the dropped
 * entries and their tokens leave localStorage. → how many were dropped.
 */
export function purgeComputers(storage, pageOrigin = '') {
    let raw;
    try { raw = JSON.parse(storage.getItem(KEY) || 'null'); } catch (_) { raw = null; }
    if (!raw || raw.v !== 1 || !Array.isArray(raw.list)) return 0;
    const kept = readComputers(storage, pageOrigin);
    const dropped = raw.list.length - kept.length;
    if (dropped > 0) writeComputers(storage, kept);
    return Math.max(0, dropped);
}

const recency = (c) => Math.max(c.lastOkAt || 0, c.learnedAt || 0);

/**
 * Insert or refresh `entry` (matched by id, then by backend). A token-less
 * entry never erases a token already known for the same computer. Over the
 * cap the least recently seen entries go, never the one just written.
 */
export function upsertComputer(list, entry, { now = Date.now(), pageOrigin = '', max = MAX } = {}) {
    const c = sanitizeEntry(entry, pageOrigin);
    if (!c) return list.slice();
    const prev = list.find(o => o.id === c.id) || list.find(o => o.backend === c.backend);
    const merged = {
        ...c,
        // A learned name wins over a host-derived default.
        name: entry.name ? c.name : (prev ? prev.name : c.name),
        token: c.token || (prev && prev.backend === c.backend ? prev.token : null),
        learnedAt: (prev && prev.learnedAt) || c.learnedAt || now,
        lastOkAt: Math.max(c.lastOkAt || 0, (prev && prev.lastOkAt) || 0),
    };
    const rest = list.filter(o => o.id !== merged.id && o.backend !== merged.backend);
    const sorted = rest.slice().sort((a, b) => recency(b) - recency(a));
    return [merged, ...sorted].slice(0, max);
}

/**
 * The computer this page is connected to, just now. A computer already known
 * keeps its id, kind and name. A new backend is a VM only when `vm` (the
 * hint a VM VIEW QR left: {origin, tailnet}, see readVmHint) names this very
 * backend; it is then named after its first label. Anything else is a Mac
 * named after its host, whatever the shape of its name.
 */
export function recordCurrent(list, { backend, token, vm = null, now = Date.now(), pageOrigin = '' }) {
    const b = validOrigin(backend, pageOrigin);
    if (!b || !validToken(token)) return list.slice();
    const prev = list.find(o => o.backend === b);
    if (prev) return upsertComputer(list, { ...prev, token, lastOkAt: now }, { now, pageOrigin });
    const isVm = !!(vm && validOrigin(vm.origin, pageOrigin) === b && isTailnetOrigin(b));
    const entry = isVm ? { kind: 'vm', tailnet: vm.tailnet, backend: b, token, learnedAt: now, lastOkAt: now }
        : { kind: 'mac', backend: b, token, learnedAt: now, lastOkAt: now };
    return upsertComputer(list, entry, { now, pageOrigin });
}

export const VM_HINT_KEY = 'soa.computers.vmhint';
/** readToken: the QR's #vm=1&tn=<tailnet> for this page, kept until recorded. */
export function rememberVmHint(storage, hashParams, origin) {
    if (!hashParams || hashParams.get('vm') !== '1') return;
    try { storage.setItem(VM_HINT_KEY, JSON.stringify({ origin, tailnet: cleanTailnet(hashParams.get('tn')) })); } catch (_) {}
}
export function readVmHint(storage) {
    try {
        const h = JSON.parse(storage.getItem(VM_HINT_KEY) || 'null');
        return h && typeof h.origin === 'string' ? { origin: h.origin, tailnet: cleanTailnet(h.tailnet) } : null;
    } catch (_) { return null; }
}

export function forgetComputer(list, id) {
    return list.filter(c => c.id !== id);
}

/** Drop every entry a forgotten saved connection covers (same token or backend). */
export function forgetLinked(list, { token, backend } = {}) {
    return list.filter(c => !(token && c.token === token) && !(backend && c.backend === backend));
}

/** The token-less way back to the computer a navigation came FROM. */
export function backEntry(from, pageOrigin = '', now = Date.now()) {
    const backend = validOrigin(from, pageOrigin);
    if (!backend || backend === validOrigin(pageOrigin, pageOrigin)) return null;
    return sanitizeEntry({ kind: 'mac', backend, token: null, learnedAt: now }, pageOrigin);
}

/** Store the way back (from readToken's #from=) in this origin's list. */
export function rememberBack(storage, from, pageOrigin = '', now = Date.now()) {
    const e = backEntry(from, pageOrigin, now);
    if (!e) return;
    const list = readComputers(storage, pageOrigin);
    // Already known (with a token, from an earlier visit): just keep it.
    if (list.some(c => c.backend === e.backend)) return;
    writeComputers(storage, upsertComputer(list, e, { now, pageOrigin }));
}

/**
 * The best VM to offer when the current link is down: a tailnet VM (sanitized
 * lists hold no other kind) with a token, not the current backend, judged reachable by `reachable(entry)` (a ping result
 * map or function), most recently seen first.
 */
export function chooseFallback(list, { current = '', reachable = () => true } = {}) {
    const ok = typeof reachable === 'function' ? reachable : (c) => !!(reachable && (reachable.get ? reachable.get(c.id) : reachable[c.id]));
    return list.filter(c => c.kind === 'vm' && c.token && c.backend !== current && ok(c))
        .sort((a, b) => recency(b) - recency(a))[0] || null;
}

/** Candidates worth pinging for the fallback, best first. */
export function fallbackCandidates(list, current = '') {
    return list.filter(c => c.kind === 'vm' && c.token && c.backend !== current)
        .sort((a, b) => recency(b) - recency(a));
}

/**
 * How to switch this page to `target`.
 *   { mode: 'in-place', record }  write record to 'son-of-anton.session', reload
 *   { mode: 'navigate', url }     open the target's own /m/ (its token rides
 *                                 in the FRAGMENT, never the query, so it is
 *                                 not sent to any server; readToken erases it)
 * Only target.token ever appears, and only in a URL on target.backend.
 */
export function switchPlan(target, { pageOrigin = '', currentBackend = '', now = Date.now() } = {}) {
    const t = sanitizeEntry(target, pageOrigin);
    if (!t) return null;
    const page = String(pageOrigin || '');
    if (t.token && (IN_PLACE_ORIGINS.includes(page) || t.backend === page)) {
        return { mode: 'in-place', record: {
            token: t.token, origin: page,
            backend: t.backend === page ? null : t.backend,
            altOrigin: null, ts: now,
        } };
    }
    if (!t.token) return { mode: 'navigate', url: t.backend + '/m/' };
    let frag = 't=' + encodeURIComponent(t.token);
    const from = validOrigin(currentBackend, pageOrigin);
    if (from && from !== t.backend) frag += '&from=' + encodeURIComponent(from);
    return { mode: 'navigate', url: t.backend + '/m/#' + frag };
}

/* ── network (fetch injected for tests) ─────────────────────────────── */

/**
 * Load `${backend}/m/icon-192.png` as an image. The daemon serves /m/
 * statically without auth, so a decoded image means a real SoA answered; a
 * tunnel edge's error page for a dead or rotated host (trycloudflare and
 * ngrok answer every hostname with a 530/404 HTML page) fails to decode.
 */
export function imageProbe(backend, timeoutMs = PING_TIMEOUT_MS) {
    return new Promise((resolve) => {
        if (typeof Image !== 'function') { resolve(false); return; }
        const img = new Image();
        let done = false;
        const end = (v) => { if (done) return; done = true; clearTimeout(timer); img.onload = img.onerror = null; resolve(v); };
        const timer = setTimeout(() => { end(false); try { img.src = ''; } catch (_) {} }, timeoutMs);
        img.onload = () => end(img.naturalWidth > 0);
        img.onerror = () => end(false);
        img.src = backend + '/m/icon-192.png?_=' + Date.now();
    });
}

/**
 * 'ok' — the computer answered as soa-web (a readable /api/ping, or, when
 * this page's origin is not one it accepts, its own /m/ icon decoded);
 * 'down' — anything else. There is deliberately no "something answered"
 * state: a dead tunnel's edge always answers.
 */
export async function pingComputer(backend, { fetchImpl = globalThis.fetch, probeImpl = imageProbe, pageOrigin = '', timeoutMs = PING_TIMEOUT_MS } = {}) {
    const url = backend + '/api/ping';
    const cross = backend !== pageOrigin;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const r = await fetchImpl(url, { cache: 'no-store', credentials: 'omit', signal: ac.signal,
            ...(cross ? { headers: { 'ngrok-skip-browser-warning': '1' } } : {}) });
        if (!r.ok) return 'down';
        const j = await r.json().catch(() => null);
        return j && j.name === 'soa-web' ? 'ok' : 'down';
    } catch (_) {
        if (!cross || ac.signal.aborted) return 'down';
    } finally { clearTimeout(timer); }
    // The fetch failed before an answer: a CORS refusal (this page's origin is
    // not on that daemon's allowlist) or a dead host. The image tells them apart.
    try { return (await probeImpl(backend, timeoutMs)) ? 'ok' : 'down'; } catch (_) { return 'down'; }
}

/* ── the sheet ─────────────────────────────────────────────────────── */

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

let _sheet = null;
// Forget is two-tap (SoA's "tap again" confirm, as in the desktop VM panel).
const CONFIRM_MS = 4000;

/**
 * ⋯ → Computers. Lists every saved computer with a live dot, Switch and
 * Forget. `onSwitch(entry)` performs the switch (app.js owns the session).
 */
export function openComputersSheet({ storage, pageOrigin, currentBackend, onSwitch }) {
    if (!_sheet) {
        const overlay = h('div', { id: 'computers-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'computers-title' });
        const body = h('div', { class: 'cmp-body' });
        const close = h('button', { type: 'button', class: 'settings-close', id: 'computers-close', 'aria-label': 'Close', text: '×' });
        overlay.append(h('div', { class: 'cmp-sheet' }, [
            h('div', { class: 'settings-handle' }, [h('span')]),
            h('div', { class: 'cmp-header' }, [h('div', { class: 'cmp-title', id: 'computers-title', text: 'Computers' }), close]),
            body,
        ]));
        document.body.appendChild(overlay);
        const hide = () => overlay.classList.remove('visible');
        close.addEventListener('click', hide);
        overlay.addEventListener('click', e => { if (e.target === overlay) hide(); });
        overlay.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); });
        _sheet = { overlay, body, close, hide, gen: 0 };
    }
    const s = _sheet;
    const gen = ++s.gen;
    const render = () => {
        const list = readComputers(storage, pageOrigin);
        s.body.replaceChildren();
        if (!list.length) {
            s.body.append(h('p', { class: 'cmp-empty', text: 'No other computers yet. To add a cloud VM, open VM VIEW on your Mac and scan its QR with this phone. It works while this phone is on your tailnet.' }));
            return;
        }
        // From a computer's own tunnel origin a switch is a navigation: an
        // installed iOS app opens it in a browser sheet with its own storage.
        if (!IN_PLACE_ORIGINS.includes(String(pageOrigin || '')) && list.some(c => c.backend !== currentBackend)) {
            s.body.append(h('p', { class: 'cmp-empty', text: 'Switching opens the other computer in your browser, not in this app. Install the app from www.s0a.app to switch in place.' }));
        }
        for (const c of list) {
            const current = c.backend === currentBackend;
            const dotLabel = current ? 'connected' : 'checking…';
            const dot = h('span', { class: 'cmp-dot', 'data-state': current ? 'ok' : 'checking', role: 'img', title: dotLabel, 'aria-label': dotLabel });
            let host = c.backend;
            try { host = new URL(c.backend).host; } catch (_) {}
            const row = h('div', { class: 'cmp-row' + (current ? ' current' : '') }, [
                dot,
                h('div', { class: 'cmp-main' }, [
                    h('div', { class: 'cmp-name' }, [h('span', { class: 'cmp-n', text: c.name }), h('span', { class: 'cmp-kind', text: c.kind === 'vm' ? 'VM' : 'Mac' })]),
                    h('div', { class: 'cmp-host', text: current ? 'this connection · ' + host : host }),
                ]),
                // Actions get their own full-width line (the Health sheet's
                // .hl-proc layout), so the name keeps the width and the armed
                // label fits on a narrow phone.
                current ? null : h('div', { class: 'cmp-actions' }, [
                    h('button', { type: 'button', class: 'cmp-btn', text: 'Switch', onclick: () => { s.hide(); onSwitch(c); } }),
                    h('button', { type: 'button', class: 'cmp-btn cmp-forget', 'aria-label': 'Forget ' + c.name, text: 'Forget',
                        title: 'Forget ' + c.name + ' on this phone (tap twice)',
                        onclick: (e) => {
                            const b = e.currentTarget;
                            if (!b.classList.contains('armed')) {
                                b.classList.add('armed');
                                b.textContent = 'Tap again to forget';
                                b._disarm = setTimeout(() => { b.classList.remove('armed'); b.textContent = 'Forget'; }, CONFIRM_MS);
                                return;
                            }
                            clearTimeout(b._disarm);
                            writeComputers(storage, forgetComputer(readComputers(storage, pageOrigin), c.id));
                            render();
                        } }),
                ]),
            ]);
            s.body.append(row);
            if (!current) pingComputer(c.backend, { pageOrigin }).then(st => {
                if (gen !== s.gen) return;
                dot.dataset.state = st;
                dot.title = st === 'ok' ? 'reachable' : 'not reachable';
                dot.setAttribute('aria-label', dot.title);
            });
        }
    };
    render();
    s.overlay.classList.add('visible');
    // Focus into the dialog, as the Health sheet does, so Escape works at once.
    setTimeout(() => s.close.focus({ preventScroll: true }), 60);
    return s;
}
