/**
 * vmPanel — the sidebar's VMs section: connect to, monitor and control your
 * cloud VMs without leaving Son of Anton.
 *
 * The browser never talks to a VM. Everything goes through scripts/soa-vms, a
 * loopback service behind the daemon's authenticated /preview/6087/ proxy
 * (same tunnel, same pairing gate, no daemon restart); it reaches each VM's
 * status agent over Tailscale. CONNECT opens a SoA tab and types `ssh <alias>`
 * into it, through the page's own tab API.
 *
 * VM VIEW offers the VM on its own: "Only this VM" opens the VM's own SoA
 * dashboard (its TAILNET link, paired with its own token) in a new browser tab,
 * so nothing from this Mac is in it; "Terminal" is CONNECT; and a QR pairs a
 * phone that is on your tailnet with the VM directly, so the phone keeps
 * reaching the VM when this Mac is off.
 *
 * Tailnet only: a VM is never reachable from the internet. The link is
 * https://<vm>.<tailnet>.ts.net (tailscale serve on the VM, never Funnel, a
 * quick tunnel or a door); anything else is refused by soa-vms and again here
 * (isTailnetOrigin) before it can reach a button or a QR. The link + token are
 * shown only on this Mac's own screen: soa-vms refuses POST /pair over the
 * tunnel (LOCAL_ONLY), and the panel does not even ask when /api/health says
 * this page is not local. They are fetched only when VM VIEW is opened (never
 * by the poll) and are dropped when it closes or after PAIR_TTL_MS.
 *
 *   mountVmPanel(container, { urlFor, openShell }) → { refresh, destroy }
 *     urlFor(path)          '/api/vms' → absolute URL under /preview/6087
 *     openShell(title, line) opens a tab and runs one line in it
 */

export const VMS_PORT = 6087;
export const VMS_PREFIX = '/preview/' + VMS_PORT;

const VER = 'vms-20261220d';
const TIMEOUT_MS = 14000;
const JOB_POLL_MS = 2000;
const JOB_MAX_MS = 90000;
// The same shape soa-vms enforces; checked again before anything is typed.
const SSH_RE = /^(?:[a-z_][a-z0-9_.-]{0,31}@)?[a-z0-9](?:[a-z0-9._-]{0,252})$/i;
const CONFIRM_MS = 4000;
const PAIR_TTL_MS = 120000;
const LOCAL_ONLY_HINT = 'VM VIEW works only on this Mac\'s own screen, at http://127.0.0.1:4010. On this Mac already (e.g. www.s0a.app)? Open http://127.0.0.1:4010, or add this page\'s origin to SOA_VMS_LOCAL_ORIGINS.';
const FIX_STEPS = 'On the VM run vm/vmdash/tailnet-only.sh (it turns on tailscale serve, never Funnel), then put the phone on Tailscale.';

// The rule soa-vms enforces (cleanTailnetUrl), checked again before a link
// reaches a button or a QR: https, no userinfo, and a MagicDNS machine name
// (<machine>.<tailnet>.ts.net) or a Tailscale IP (100.64.0.0/10,
// fd7a:115c:a1e0::/48). → the origin, or null.
const TS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/;
export function isTailnetOrigin(u) {
    if (typeof u !== 'string' || !u || u.length > 2048) return null;
    let x; try { x = new URL(u); } catch (_) { return null; }
    if (x.protocol !== 'https:' || x.username || x.password || !x.hostname || x.port) return null;
    const h = x.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (v4) {
        const o = v4.slice(1).map(Number);
        return o.every(n => n <= 255) && o[0] === 100 && o[1] >= 64 && o[1] <= 127 ? x.origin : null;
    }
    if (h.includes(':')) return /^fd7a:115c:a1e0:/.test(h) ? x.origin : null;
    return TS_NAME_RE.test(h) ? x.origin : null;
}

// A MagicDNS link must sit on the tailnet soa-vms pinned (the name shape
// alone does not prove tailnet-only: a Funnel'd host has the same name).
function onTailnet(u, tailnet) {
    let h; try { h = new URL(u).hostname.toLowerCase(); } catch (_) { return false; }
    if (!h.endsWith('.ts.net')) return true;                     // a Tailscale IP
    return typeof tailnet === 'string' && !!tailnet && h.endsWith('.' + tailnet.toLowerCase());
}

const $el = (tag, props = {}, children = []) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else if (v != null && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of [].concat(children)) if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return n;
};
const SVG = 'http://www.w3.org/2000/svg';

const fmtBytes = b => {
    if (!b) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
};
const fmtUp = s => {
    s = Math.max(0, Math.floor(s || 0));
    const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const fmtPct = p => (p == null ? '—' : `${p < 10 ? p.toFixed(1) : Math.round(p)}%`);
const shortUnit = u => u.replace(/^com\.soa-web\./, '').replace(/^app\.s0a\.web\.local/, 'daemon').replace(/\.service$/, '');

class VmError extends Error {
    /** kind: down (service not running) | auth | http | net; code: soa-vms' error code */
    constructor(kind, message, status, code) { super(message); this.kind = kind; this.status = status || 0; this.code = code || null; }
}

function sameOrigin(url) {
    try { return new URL(url, location.href).origin === location.origin; } catch (_) { return false; }
}

async function call(urlFor, path, { method = 'GET', body, timeout = TIMEOUT_MS } = {}) {
    const url = urlFor(path);
    const headers = { 'x-soa-vms': '1' };
    // text/plain, not JSON: the daemon's global JSON parser would consume a
    // JSON body before its /preview proxy forwards it (soa-code does the same).
    if (body !== undefined) headers['content-type'] = 'text/plain;charset=utf-8';
    if (!sameOrigin(url)) headers['ngrok-skip-browser-warning'] = '1';
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    let r;
    try {
        r = await fetch(url, {
            method, headers, credentials: 'include', cache: 'no-store', signal: ac.signal,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    } catch (_) {
        throw new VmError('net', ac.signal.aborted ? 'timed out' : 'unreachable');
    } finally { clearTimeout(timer); }
    // The daemon's proxy answers 502 (HTML) when nothing listens on the port.
    if (r.status === 401) throw new VmError('auth', 'pairing required', 401);
    const type = r.headers.get('content-type') || '';
    if (!/json/i.test(type)) {
        throw new VmError(r.status >= 500 ? 'down' : 'http', 'VM service not running', r.status);
    }
    let j = null;
    try { j = await r.json(); } catch (_) {}
    if (!r.ok || !j || j.ok === false) throw new VmError('http', (j && j.error) || `error ${r.status}`, r.status, j && typeof j.code === 'string' ? j.code : null);
    return j;
}

function ensureCss() {
    if (document.querySelector('link[data-vm-panel]')) return;
    document.head.appendChild($el('link', {
        rel: 'stylesheet', 'data-vm-panel': '1',
        href: new URL(`./vmPanel.css?v=${VER}`, import.meta.url).href,
    }));
}

function sparkline(points, idx, cls) {
    const w = 60, h = 14;
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('class', 'vm-spark ' + (cls || ''));
    svg.setAttribute('aria-hidden', 'true');
    const vals = (points || []).map(p => p[idx]).filter(v => typeof v === 'number');
    if (vals.length > 1) {
        const max = Math.max(10, ...vals);
        const step = w / (vals.length - 1);
        const pl = document.createElementNS(SVG, 'polyline');
        pl.setAttribute('points', vals.map((v, i) => `${(i * step).toFixed(1)},${(h - 1 - (v / max) * (h - 2)).toFixed(1)}`).join(' '));
        svg.appendChild(pl);
    }
    return svg;
}

function meter(label, pct, title, spark) {
    const lvl = pct == null ? '' : pct >= 90 ? ' bad' : pct >= 75 ? ' warn' : '';
    return $el('div', { class: 'vm-meter' + lvl, title: title || '' }, [
        $el('span', { class: 'vm-meter-k', text: label }),
        spark || null,
        $el('span', { class: 'vm-meter-bar' }, [$el('i', { style: `width:${Math.min(100, Math.max(0, pct || 0))}%` })]),
        $el('span', { class: 'vm-meter-v', text: fmtPct(pct) }),
    ]);
}

export function mountVmPanel(container, ctx) {
    ensureCss();
    const urlFor = ctx.urlFor;
    const openShell = ctx.openShell;
    const root = $el('div', { class: 'vm-panel' });
    container.appendChild(root);

    let vms = [];
    let lastError = null;
    let loaded = false;
    let destroyed = false;
    let busy = false;
    let again = false;               // a refresh asked for while one was in flight
    let lastDrawn = '';
    const open = new Set();          // ids whose details are expanded
    const details = new Map();       // id → {data, error, loading}
    const output = new Map();        // id → {unit, action, text, exit}
    let adding = false;
    let addError = '';
    const armed = new Map();         // key → timeout id (two-tap confirm)
    const connectError = new Map();  // id → message
    // id → {mode: 'menu', seq, loading, error, info, timer}. `info`
    // holds the VM's pairing token: it never goes into the redraw signature,
    // and it is dropped with the entry (close, a TTL, destroy).
    const views = new Map();
    let viewSeq = 0;
    // Is this page on this Mac's own screen? null = not asked yet. soa-vms
    // answers from the request (no tunnel forwarding headers, loopback
    // Origin/Referer); advisory only, the hard gate is on POST /pair.
    let local = null;

    const toolbar = $el('div', { class: 'vm-toolbar' });
    const list = $el('div', { class: 'vm-list' });
    const form = $el('div', { class: 'vm-add' });
    form.hidden = true;
    root.append(toolbar, form, list);

    function arm(key, btn, label, run) {
        if (armed.has(key)) {
            clearTimeout(armed.get(key)); armed.delete(key);
            btn.classList.remove('armed');
            return run();
        }
        const prev = btn.textContent;
        btn.textContent = label;
        btn.classList.add('armed');
        armed.set(key, setTimeout(() => { armed.delete(key); btn.textContent = prev; btn.classList.remove('armed'); }, CONFIRM_MS));
    }

    function renderToolbar() {
        const total = vms.reduce((s, v) => s + ((v.status && v.status.plan && v.status.plan.monthly) || v.monthly || 0), 0);
        const up = vms.filter(v => v.status && v.status.reachable).length;
        toolbar.replaceChildren(
            $el('span', { class: 'vm-sum', text: vms.length ? `${up}/${vms.length} up${total ? ` · $${total.toFixed(2)}/mo` : ''}` : '' }),
            $el('button', {
                class: 'vm-btn ghost', type: 'button', text: adding ? 'CANCEL' : '+ ADD VM',
                onclick: () => { adding = !adding; addError = ''; renderForm(); renderToolbar(); },
            }),
        );
    }

    function renderForm() {
        if (!adding) { form.replaceChildren(); form.hidden = true; return; }
        form.hidden = false;
        const f = (name, ph, attrs = {}) => $el('input', Object.assign({ class: 'vm-in', name, placeholder: ph, autocomplete: 'off', spellcheck: 'false' }, attrs));
        const name = f('name', 'Name (e.g. soa-vm)', { maxlength: '40' });
        const host = f('host', 'Tailscale IP or name (100.x.y.z)');
        const ssh = f('ssh', 'ssh alias or user@host (optional)');
        const port = f('port', '4020', { inputmode: 'numeric', class: 'vm-in short' });
        const price = f('monthly', '$/mo', { inputmode: 'decimal', class: 'vm-in short' });
        const err = $el('div', { class: 'vm-err', text: addError });
        const save = $el('button', {
            class: 'vm-btn', type: 'button', text: 'ADD',
            onclick: async () => {
                save.disabled = true;
                try {
                    await call(urlFor, '/api/vms', { method: 'POST', body: {
                        name: name.value, host: host.value, ssh: ssh.value,
                        port: port.value || undefined, monthly: price.value || undefined,
                    } });
                    adding = false; addError = '';
                    renderForm(); await refresh();
                } catch (e) {
                    addError = e.message; err.textContent = e.message; save.disabled = false;
                }
            },
        });
        form.replaceChildren(
            name, host, ssh,
            $el('div', { class: 'vm-row' }, [port, price, save]),
            $el('div', { class: 'vm-hint', text: 'The VM runs the vmdash status agent on its Tailscale address (port 4020). Only Tailscale addresses are accepted.' }),
            err,
        );
        name.focus();
    }

    function statusDot(s) {
        const lvl = !s || !s.reachable ? 'down' : s.level;
        return $el('span', { class: 'vm-dot ' + lvl, title: !s ? '' : !s.reachable ? (s.error || 'unreachable') : (s.issues.length ? s.issues.join(' · ') : 'all good') });
    }

    function card(vm) {
        const s = vm.status || {};
        const isOpen = open.has(vm.id);
        const head = $el('div', { class: 'vm-head' }, [
            statusDot(s),
            $el('span', { class: 'vm-name', text: vm.name, title: `${vm.host}:${vm.port}` }),
            $el('span', { class: 'vm-meta', text: s.reachable ? `up ${fmtUp(s.uptime)}` : 'offline' }),
        ]);
        const kids = [head];
        if (s.reachable) {
            kids.push(
                meter('CPU', s.cpu, s.cpus ? `${s.cpus} vCPU · load ${(s.load || []).join(' ')}` : '', sparkline(s.spark, 0, 'cpu')),
                meter('MEM', s.mem && s.mem.pct, s.mem ? `${fmtBytes(s.mem.used)} of ${fmtBytes(s.mem.total)}` : '', sparkline(s.spark, 1, 'mem')),
                meter('DISK', s.disk && s.disk.pct, s.disk ? `${fmtBytes(s.disk.used)} of ${fmtBytes(s.disk.total)}` : ''),
            );
            const agents = s.agents || [];
            const byKind = k => agents.filter(a => a.kind === k).length;
            const bits = [
                `${agents.length} agent${agents.length === 1 ? '' : 's'}${agents.length ? ` (${[byKind('claude') && `${byKind('claude')} claude`, byKind('codex') && `${byKind('codex')} codex`].filter(Boolean).join(', ')})` : ''}`,
                s.soa ? (s.soa.ping ? `SoA ✓${s.soa.tabs != null ? ` ${s.soa.tabs} tab${s.soa.tabs === 1 ? '' : 's'}` : ''}` : 'SoA ✕') : null,
                s.plan && s.plan.monthly ? `$${Number(s.plan.monthly).toFixed(2)}/mo` : null,
            ].filter(Boolean);
            kids.push($el('div', { class: 'vm-line', text: bits.join(' · ') }));
            if (s.issues && s.issues.length) kids.push($el('div', { class: 'vm-issues ' + s.level, text: s.issues.join(' · ') }));
        } else {
            kids.push($el('div', { class: 'vm-issues bad', text: s.error || 'unreachable' }));
            if (s.code === 'UNRESOLVED' || s.code === 'DOWN' || s.code === 'TIMEOUT') kids.push($el('div', { class: 'vm-hint', text: 'Is Tailscale on here, and the VM running?' }));
        }
        const actions = $el('div', { class: 'vm-actions' }, [
            vm.ssh && SSH_RE.test(vm.ssh) ? $el('button', {
                class: 'vm-btn', type: 'button', text: 'CONNECT', title: `Open a tab and run: ssh ${vm.ssh}`,
                onclick: ev => connect(vm, ev.currentTarget),
            }) : null,
            viewToggle(vm, 'menu', 'VM VIEW', 'Use this VM on its own: its dashboard, a terminal, or a QR for a phone on your tailnet'),
            $el('button', {
                class: 'vm-btn ghost', type: 'button', text: isOpen ? 'LESS ▴' : 'MORE ▾', 'aria-expanded': String(isOpen),
                onclick: () => { if (open.has(vm.id)) open.delete(vm.id); else { open.add(vm.id); loadDetails(vm.id); } render(); },
            }),
            $el('a', {
                class: 'vm-btn ghost', text: 'DASH ↗', target: '_blank', rel: 'noopener noreferrer',
                href: `http://${vm.host.includes(':') ? `[${vm.host}]` : vm.host}:${vm.port}/`,
                title: 'The VM\'s own dashboard (opens only on a device on your tailnet)',
            }),
        ]);
        kids.push(actions);
        if (views.has(vm.id)) kids.push(viewBox(vm));
        if (connectError.has(vm.id)) kids.push($el('div', { class: 'vm-issues bad', text: connectError.get(vm.id) }));
        if (isOpen) kids.push(detailView(vm));
        return $el('div', { class: 'vm-card lvl-' + (!s.reachable ? 'down' : s.level) }, kids);
    }

    async function connect(vm, btn) {
        if (btn) btn.disabled = true;
        try { await openShell(`VM ${vm.name}`, `ssh ${vm.ssh}`); connectError.delete(vm.id); }
        catch (e) { connectError.set(vm.id, 'Could not open a tab: ' + e.message); render(); }
        finally { if (btn) btn.disabled = false; }
    }

    // ── VM VIEW ────────────────────────────────────────────────────────
    // Same treatment as MORE ▾ / LESS ▴: a ghost button whose chevron says
    // whether its section is open.
    function viewToggle(vm, mode, label, title) {
        const on = !!(views.has(vm.id) && views.get(vm.id).mode === mode);
        return $el('button', {
            class: 'vm-btn ghost', type: 'button', text: `${label} ${on ? '▴' : '▾'}`,
            'aria-expanded': String(on), title, onclick: () => toggleView(vm, mode),
        });
    }

    function closeView(id) {
        const v = views.get(id);
        if (!v) return;
        clearTimeout(v.timer);
        views.delete(id);
    }

    function toggleView(vm, mode) {
        const cur = views.get(vm.id);
        closeView(vm.id);
        if (!cur || cur.mode !== mode) {
            const v = { mode, seq: ++viewSeq, loading: true, error: null, errorKind: null, info: null, expires: Date.now() + PAIR_TTL_MS };
            v.timer = setTimeout(() => { if (views.get(vm.id) === v) { closeView(vm.id); render(); } }, PAIR_TTL_MS);
            views.set(vm.id, v);
            local = null;                                  // ask again on every open: a page can become local
            loadPair(vm, v);
        }
        render();
    }

    async function checkLocal() {
        if (local !== null) return local;
        try { const h = await call(urlFor, '/api/health'); local = h.local !== false; }
        catch (_) { return true; }                     // unknown: let POST /pair decide
        return local;
    }

    async function loadPair(vm, v) {
        try {
            if (!(await checkLocal())) {
                if (views.get(vm.id) !== v) return;
                v.errorKind = 'local';
            } else {
                const info = await call(urlFor, `/api/vms/${encodeURIComponent(vm.id)}/pair`, { method: 'POST', body: { qr: true } });
                if (views.get(vm.id) !== v) return;          // closed or reopened meanwhile
                // Never trust a link off the tailnet, whatever soa-vms let through.
                if (info.url != null && (!isTailnetOrigin(info.url) || !onTailnet(info.url, info.tailnet))) v.errorKind = 'public';
                else v.info = info;
            }
        } catch (e) {
            if (views.get(vm.id) !== v) return;
            v.error = e.message;
            v.errorKind = e.code === 'LOCAL_ONLY' ? 'local' : e.code === 'BAD_PAIR' ? 'public' : (e.kind || null);
        }
        if (v.errorKind === 'local') { v.error = null; local = false; }
        v.loading = false;
        v.seq = ++viewSeq;
        if (!destroyed && !armed.size) render();
    }

    // The empty state: no tailnet link yet (serve off), or Funnel on (the VM
    // would be public, so vmdash withholds the link).
    function noLinkHelp(info) {
        if (info.funnel || info.state === 'funnel-on') {
            return [
                $el('div', { class: 'vm-issues bad', text: 'FUNNEL IS ON · THIS VM IS PUBLIC · NO QR' }),
                $el('div', { class: 'vm-hint', text: 'On the VM run: sudo tailscale funnel reset, then vm/vmdash/tailnet-only.sh. A VM must never be reachable from the internet.' }),
            ];
        }
        return [
            $el('div', { class: 'vm-issues warn', text: 'NO TAILNET LINK ON THIS VM YET' + (info.state && info.state !== 'idle' ? ` · ${String(info.state).toUpperCase()}` : '') }),
            $el('div', { class: 'vm-hint', text: FIX_STEPS + ' A phone reaches the VM only while it is on your tailnet.' }),
            info.reason ? $el('div', { class: 'vm-hint', text: info.reason }) : null,
        ].filter(Boolean);
    }

    // Same as MOBILE LINK's copy: the label flips to ✓ for ~1.4s.
    function copyText(btn, text) {
        const label = btn.textContent;
        const done = () => { btn.textContent = '✓'; setTimeout(() => { btn.textContent = label; }, 1400); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, () => {});
            return;
        }
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); done(); } catch (_) {}
        document.body.removeChild(ta);
    }

    function viewBox(vm) {
        const v = views.get(vm.id);
        const info = v.info;
        const kids = [];
        const head = $el('div', { class: 'vm-out-h' }, [
            $el('span', { text: 'VM VIEW' }),
            $el('button', { class: 'vm-mini', type: 'button', text: '✕', title: 'Close', 'aria-label': 'Close', onclick: () => { closeView(vm.id); render(); } }),
        ]);
        kids.push(head);
        const body = $el('div', { class: 'vm-view-b' });
        kids.push(body);
        if (v.mode === 'menu') {
            const only = v.loading
                ? $el('button', { class: 'vm-btn', type: 'button', text: 'ONLY THIS VM…', disabled: true, title: 'Asking the VM for its link…' })
                : info && info.url && info.dashUrl
                    ? $el('button', {
                        class: 'vm-btn', type: 'button', text: 'ONLY THIS VM ↗',
                        title: `Open ${info.url} in a new tab — the VM's own dashboard, nothing from this Mac`,
                        // A button, not a link: the token-bearing URL never sits in an
                        // href (middle/Cmd-click would skip a click handler), and the
                        // view (with the token) is dropped the moment it is used.
                        onclick: () => {
                            const u = info.dashUrl;
                            closeView(vm.id); render();
                            window.open(u, '_blank', 'noopener,noreferrer');
                        },
                    })
                    : $el('button', { class: 'vm-btn', type: 'button', text: 'ONLY THIS VM', disabled: true, title: 'Needs the VM\'s tailnet link, see below' });
            const term = vm.ssh && SSH_RE.test(vm.ssh)
                ? $el('button', { class: 'vm-btn', type: 'button', text: 'TERMINAL', title: `Open a tab and run: ssh ${vm.ssh}`, onclick: ev => connect(vm, ev.currentTarget) })
                : $el('button', { class: 'vm-btn', type: 'button', text: 'TERMINAL', disabled: true, title: 'Add an ssh alias to this VM first' });
            body.append(
                $el('div', { class: 'vm-view-opt' }, [only, $el('span', { class: 'vm-hint', text: 'The VM\'s own dashboard in a new tab · tailnet only · nothing from this Mac' })]),
                $el('div', { class: 'vm-view-opt' }, [term, $el('span', { class: 'vm-hint', text: vm.ssh ? `A tab here running ssh ${vm.ssh}` : 'Needs an ssh alias' })]),
            );
        }
        if (v.loading) body.appendChild($el('div', { class: 'vm-hint', text: 'Asking the VM for its link…' }));
        else if (v.errorKind === 'local') {
            body.append(
                $el('div', { class: 'vm-issues warn', text: 'LOCAL DESKTOP ONLY · NO QR HERE' }),
                $el('div', { class: 'vm-hint', text: LOCAL_ONLY_HINT }),
            );
        }
        else if (v.errorKind === 'public') {
            body.append(
                $el('div', { class: 'vm-issues bad', text: 'THE VM\'S LINK IS NOT ON YOUR TAILNET · NO QR' }),
                $el('div', { class: 'vm-hint', text: (v.error ? v.error + '. ' : '') + FIX_STEPS }),
            );
        }
        else if (v.error) {
            body.appendChild($el('div', { class: 'vm-issues bad', text: 'Could not get the VM\'s link: ' + v.error }));
            if (v.errorKind === 'net') body.appendChild($el('div', { class: 'vm-hint', text: 'Is Tailscale on here, and the VM running?' }));
        }
        else if (info && !info.url) body.append(...noLinkHelp(info));
        else if (info && !info.dashUrl) body.appendChild($el('div', { class: 'vm-issues warn', text: 'The VM has a tailnet link but sent no pairing token' + (info.reason ? `: ${info.reason}` : '') }));
        else if (info) {
            if (info.qr) {
                body.append(
                    // MOBILE LINK's QR frame (.mqr-qr/.mqr-img), so both QRs read the same.
                    $el('div', { class: 'mqr-qr' }, [
                        $el('img', { class: 'mqr-img vm-qr', alt: 'pairing QR for this VM', src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(info.qr) }),
                    ]),
                    $el('div', { class: 'vm-hint', text: 'Scan with a phone that is on your tailnet. It pairs with the VM itself, so it keeps working when this Mac is off.' + (info.passwordSet ? ' The VM asks for its pairing password once.' : '') }),
                );
            } else body.appendChild($el('div', { class: 'vm-issues warn', text: 'Could not draw the QR here: soa-vms has no qrcode module. Use the link below.' }));
            // MOBILE LINK's URL row (.mqr-urls/.mqr-url/.mqr-copy), with its ✓ flip.
            const link = `${info.url}/m/`;
            body.appendChild($el('div', { class: 'mqr-urls' }, [
                $el('div', { class: 'mqr-url' }, [
                    $el('span', { class: 'mqr-tag', text: 'TAILNET' }),
                    $el('span', { class: 'mqr-u', text: link }),
                    $el('button', { class: 'mqr-copy', type: 'button', text: 'copy', title: 'Copy the VM\'s tailnet link', onclick: ev => copyText(ev.currentTarget, link) }),
                ]),
            ]));
            const at = new Date(v.expires).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            body.appendChild($el('div', { class: 'vm-hint', text: `This view closes at ${at}` }));
        }
        if (!v.loading && !v.error && info && info.url && info.token && info.passwordSet === false) {
            body.appendChild($el('div', { class: 'vm-issues warn', text: 'No pairing password on this VM: anyone on your tailnet with its link gets its shell. Set one under MOBILE LINK → PAIRING PASSWORD.' }));
        }
        return $el('div', { class: 'vm-out vm-view' }, kids);
    }

    function detailView(vm) {
        const d = details.get(vm.id);
        const box = $el('div', { class: 'vm-detail' });
        if (!d || (d.loading && !d.data)) { box.appendChild($el('div', { class: 'vm-hint', text: 'Loading…' })); return box; }
        if (d.error && !d.data) box.appendChild($el('div', { class: 'vm-issues bad', text: d.error }));
        const data = d.data;
        if (data) {
            const s = data.status || {};
            box.appendChild($el('div', { class: 'vm-sub', text: 'SYSTEM' }));
            box.appendChild($el('div', { class: 'vm-kv' }, [
                $el('span', { text: s.os || '' }), $el('span', { text: s.kernel || '' }),
                $el('span', { text: s.tailscale ? `${s.tailscale.name || ''} ${s.tailscale.ip || ''}`.trim() : '' }),
                $el('span', { text: s.net ? `net ↓${fmtBytes(s.net.rx)}/s ↑${fmtBytes(s.net.tx)}/s` : '' }),
            ]));
            const sec = data.security || {};
            box.appendChild($el('div', { class: 'vm-sub', text: 'SECURITY' }));
            const flag = (ok, label) => $el('span', { class: 'vm-flag ' + (ok ? 'ok' : 'bad'), text: (ok ? '✓ ' : '✕ ') + label });
            box.appendChild($el('div', { class: 'vm-flags' }, [
                flag(sec.ufw === 'active', 'firewall'),
                flag(sec.sshPassword === 'no', 'no ssh passwords'),
                flag(['prohibit-password', 'without-password', 'no'].includes(sec.sshRoot), sec.sshRoot === 'no' ? 'no root login' : 'root key-only'),
                flag(!sec.rebootRequired, sec.rebootRequired ? 'reboot needed' : 'no reboot due'),
                flag(!sec.securityUpdates, sec.securityUpdates ? `${sec.securityUpdates} security updates` : 'patched'),
            ]));
            const agents = s.agents || [];
            if (agents.length) {
                box.appendChild($el('div', { class: 'vm-sub', text: 'AGENTS' }));
                for (const a of agents) box.appendChild($el('div', { class: 'vm-agent', title: a.cwd || '' }, [
                    $el('span', { class: 'vm-tag ' + a.kind, text: a.kind }),
                    $el('span', { class: 'vm-cwd', text: (a.cwd || '').replace(/^\/home\/[^/]+/, '~') || '?' }),
                    $el('span', { class: 'vm-rss', text: fmtBytes(a.rss) }),
                ]));
            }
            box.appendChild($el('div', { class: 'vm-sub', text: `SERVICES (${(data.units || []).length})` }));
            const units = (data.units || []).slice().sort((a, b) => (a.active === 'failed' ? -1 : 0) - (b.active === 'failed' ? -1 : 0) || a.unit.localeCompare(b.unit));
            for (const u of units) {
                const st = u.active === 'failed' ? 'bad' : u.active === 'active' ? 'ok' : 'idle';
                const row = $el('div', { class: 'vm-unit', title: `${u.unit}\n${u.active}/${u.sub}${u.since ? '\nsince ' + u.since : ''}${u.next ? '\nnext ' + u.next : ''}` }, [
                    $el('span', { class: 'vm-dot sm ' + st }),
                    $el('span', { class: 'vm-unit-n', text: shortUnit(u.unit) + (u.kind === 'timer' ? ' ⏱' : '') }),
                    $el('button', { class: 'vm-mini', type: 'button', text: 'LOGS', onclick: () => action(vm, 'logs', u.unit) }),
                ]);
                if (u.kind === 'service') {
                    const btn = $el('button', { class: 'vm-mini', type: 'button', text: '↻', title: 'Restart (tap twice)' });
                    btn.addEventListener('click', () => arm(`${vm.id}|${u.unit}`, btn, 'SURE?', () => action(vm, 'restart', u.unit)));
                    row.appendChild(btn);
                }
                box.appendChild(row);
            }
            const out = output.get(vm.id);
            if (out) {
                box.appendChild($el('div', { class: 'vm-out' }, [
                    $el('div', { class: 'vm-out-h' }, [
                        $el('span', { text: `${out.action} ${shortUnit(out.unit)}${out.exit != null ? ` · exit ${out.exit}` : ''}` }),
                        $el('button', { class: 'vm-mini', type: 'button', text: '✕', onclick: () => { output.delete(vm.id); render(); } }),
                    ]),
                    $el('pre', { class: 'vm-pre', 'data-vm': vm.id, text: out.text || (out.pending ? 'working…' : '(no output)') }),
                ]));
            }
            const peers = data.peers || [];
            if (peers.length) {
                box.appendChild($el('div', { class: 'vm-sub', text: 'TAILNET PEERS' }));
                box.appendChild($el('div', { class: 'vm-flags' }, peers.map(p => $el('span', { class: 'vm-flag ' + (p.online ? 'ok' : 'idle'), text: `${p.online ? '●' : '○'} ${p.name || p.ip}` }))));
            }
        }
        const rm = $el('button', { class: 'vm-mini danger', type: 'button', text: 'REMOVE FROM LIST' });
        rm.addEventListener('click', () => arm(`rm|${vm.id}`, rm, 'TAP AGAIN TO REMOVE', async () => {
            try { await call(urlFor, `/api/vms/${encodeURIComponent(vm.id)}/remove`, { method: 'POST', body: {} }); open.delete(vm.id); details.delete(vm.id); await refresh(); }
            catch (e) { lastError = e; render(); }
        }));
        box.appendChild($el('div', { class: 'vm-foot' }, [
            $el('span', { class: 'vm-hint', text: 'Removing only forgets it here; the VM keeps running.' }), rm,
        ]));
        return box;
    }

    async function loadDetails(id) {
        const prev = details.get(id);
        details.set(id, { data: prev && prev.data, error: null, loading: true });
        try {
            const data = await call(urlFor, `/api/vms/${encodeURIComponent(id)}`);
            details.set(id, { data, error: null, loading: false });
        } catch (e) {
            details.set(id, { data: prev && prev.data, error: e.message, loading: false });
        }
        if (!destroyed && !armed.size) render();
    }

    async function action(vm, act, unit) {
        output.set(vm.id, { action: act, unit, text: '', pending: true });
        render();
        try {
            let r = await call(urlFor, `/api/vms/${encodeURIComponent(vm.id)}/action`, { method: 'POST', body: { action: act, unit } });
            // Long actions (a restart can take a minute) come back as a job to poll.
            const t0 = Date.now();
            while (r && !r.done && r.job && !destroyed) {
                if (Date.now() - t0 > JOB_MAX_MS) throw new VmError('http', 'still running on the VM; check again shortly');
                output.set(vm.id, { action: act, unit, text: 'still working on the VM…', pending: true });
                render();
                await new Promise(res => setTimeout(res, JOB_POLL_MS));
                r = await call(urlFor, `/api/jobs/${encodeURIComponent(r.job)}`);
            }
            if (r.error) throw new VmError('http', r.error);
            output.set(vm.id, { action: act, unit, text: r.output, exit: r.exit });
            if (act === 'restart') { loadDetails(vm.id); refresh(); }
        } catch (e) {
            output.set(vm.id, { action: act, unit, text: 'failed: ' + e.message });
        }
        if (!destroyed) render();
    }

    // A redraw replaces every button, so any armed confirm is dropped with it
    // (otherwise the next single tap on the fresh button would fire at once).
    function disarm() {
        for (const t of armed.values()) clearTimeout(t);
        armed.clear();
    }

    function render() {
        if (destroyed) return;
        renderToolbar();
        if (lastError && !vms.length) {
            const e = lastError;
            const msg = e.kind === 'down'
                ? 'The VM service (soa-vms) is not running on this computer.'
                : e.kind === 'auth' ? 'Pair this device first.' : e.message;
            const kids = [$el('div', { class: 'vm-issues bad', text: msg })];
            if (e.kind === 'down') kids.push($el('div', { class: 'vm-hint', text: 'Start it: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.soa-web.vms.plist' }));
            lastDrawn = ''; disarm(); list.replaceChildren(...kids);
            return;
        }
        if (!loaded) { lastDrawn = ''; disarm(); list.replaceChildren($el('div', { class: 'vm-hint', text: 'Loading…' })); return; }
        if (!vms.length) {
            lastDrawn = ''; disarm(); list.replaceChildren($el('div', { class: 'vm-hint', text: 'No VMs yet. Add one with + ADD VM.' }));
            return;
        }
        // Nothing changed → leave the DOM alone (keeps focus, selection, scroll).
        // Views go in by sequence number only, never with their link/token.
        const sig = JSON.stringify([vms, [...open], [...details].map(([k, d]) => [k, d.data, d.error, !!d.loading]), [...output], [...connectError], [...views].map(([k, v]) => [k, v.mode, v.seq]), lastError && lastError.message]);
        if (sig === lastDrawn) return;
        lastDrawn = sig;
        const scroll = list.scrollTop;
        const preScroll = new Map([...list.querySelectorAll('.vm-pre')].map(el => [el.dataset.vm, el.scrollTop]));
        disarm(); list.replaceChildren(...vms.map(card));
        list.scrollTop = scroll;
        for (const el of list.querySelectorAll('.vm-pre')) if (preScroll.has(el.dataset.vm)) el.scrollTop = preScroll.get(el.dataset.vm);
        if (lastError) list.appendChild($el('div', { class: 'vm-hint', text: 'Last refresh failed: ' + lastError.message }));
    }

    async function refresh() {
        if (destroyed) return;
        if (busy) { again = true; return; }
        busy = true;
        try {
            const j = await call(urlFor, '/api/vms');
            vms = Array.isArray(j.vms) ? j.vms : [];
            lastError = null;
        } catch (e) {
            lastError = e;
        } finally { busy = false; loaded = true; }
        // A change (add/remove/restart) landed mid-fetch: that answer is stale.
        if (again) { again = false; return refresh(); }
        for (const id of open) if (vms.some(v => v.id === id)) loadDetails(id);
        for (const id of [...views.keys()]) if (!vms.some(v => v.id === id)) closeView(id);
        // Never redraw under an armed confirm: the user is mid-tap.
        if (!armed.size) render();
    }

    render();
    return {
        refresh,
        destroy() {
            destroyed = true;
            disarm();
            for (const id of [...views.keys()]) closeView(id);
            root.remove();
        },
    };
}
