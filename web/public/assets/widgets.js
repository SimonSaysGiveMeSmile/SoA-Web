import { QuotaAccountsView } from '/m/quotaAccountsView.js?v=usage-hover-20261103';
/**
 * Sidebar widgets — small, self-contained, all driven from JSON endpoints.
 *
 * Each widget exports `mount(parent, ctx)`. `ctx` carries shared utilities
 * (audio cue player, log helpers). Each widget owns its own DOM subtree and
 * polls or subscribes for updates as needed.
 *
 * Polling is deliberate: the server is local, the data is cheap. Simpler than
 * a streaming feed, and individual widgets can be paused/resumed by the host
 * without coordinating an extra channel.
 */

import { t as tr } from '/assets/i18n.js?v=35';
import { getSettings, saveSettings, onSettings } from '/assets/settings.js?v=google-signin-20261225';
import { AnimatedWorldView } from '/assets/animated-world-view.js?v=world-view-animated-20260928';
import { perfStart, perfStop, perfSnapshot, perfVerdict } from '/assets/perf.js?v=2';
import { Dictation, isEditable } from '/m/dictation.js?v=web-20261102';
import { HealthClient, HealthPanel, HEALTH_PREFIX, sameOrigin } from '/m/health.js?v=web-20261102';
import { PermissionsClient, PermissionsPanel, PERMS_PREFIX, flash as permFlash } from '/m/permissions.js?v=permissions-20261103';
import { loadLayout, saveLayout } from '/assets/sidebarLayout.js?v=perms-low-20261124';

const $el = (tag, props = {}, children = []) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k === 'class') n.className = v;
        else if (k === 'html') n.innerHTML = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else if (v != null) n.setAttribute(k, v);
    }
    for (const c of [].concat(children)) if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return n;
};

const fmtBytes = b => {
    if (!b) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return `${b.toFixed(b >= 100 ? 0 : 1)} ${u[i]}`;
};

const fmtUptime = s => {
    const d = Math.floor(s / 86400); s %= 86400;
    const h = Math.floor(s / 3600);  s %= 3600;
    const m = Math.floor(s / 60);
    return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m`;
};

// Route API URLs through the configured backend. The active backend + token
// are stored on window.__SOA_WEB__ by app.js before mountSidebar runs, so
// widgets don't need to thread either through their constructors.
function currentBackend() {
    const c = window.__SOA_WEB__ || {};
    return (c._resolvedBackend || c.backend || '').replace(/\/+$/, '') || location.origin;
}
function currentToken() {
    return (window.__SOA_WEB__ || {})._resolvedToken || '';
}
const MQR_SCAN_LABEL = {
    en: 'SCAN A DESKTOP QR', zh: '扫描桌面二维码', fr: 'SCANNER UN QR DE BUREAU',
    de: 'DESKTOP-QR SCANNEN', es: 'ESCANEAR QR DE ESCRITORIO',
};
function _mqrLang() { try { return localStorage.getItem('soa-web:lang') || (navigator.language || 'en').slice(0, 2).toLowerCase(); } catch (_) { return 'en'; } }

function api(path) {
    if (path.startsWith('http')) return path;
    const u = new URL(currentBackend() + path);
    const t = currentToken();
    if (t) u.searchParams.set('t', t);
    // The pairing-password unlock, for clients whose cookies are dropped
    // (home-screen PWAs, cross-site dashboards). app.js publishes it.
    const un = (window.__SOA_WEB__ || {})._resolvedUnlock;
    if (un) u.searchParams.set('u', un);
    return u.toString();
}
// Live accent for canvas paints (sparklines, charts, globe). Canvases can't
// use CSS var() directly, so read the token off :root — this is what lets the
// MINIMAL UI language re-tint every hand-painted pixel without code forks.
function accentRGB() {
    try {
        const v = getComputedStyle(document.documentElement).getPropertyValue('--soa-accent-rgb').trim();
        if (v) return v;
    } catch (_) {}
    return '170, 207, 209';
}

// Widgets call this to decide which data path to use. mountSandboxSidebar
// sets _sandbox=true before starting widgets; mountSidebar leaves it false.
// Keeping the decision in a flag (rather than inspecting the network on
// every tick) means widgets stay synchronous and don't spam 404s.
function isSandbox() { return !!(window.__SOA_WEB__ && window.__SOA_WEB__._sandbox); }

async function jget(url) {
    const r = await fetch(api(url), { credentials: 'include' });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return r.json();
}
// /api/pair/password answers flat ({ ok, enabled, login, … }); older code
// read it as { data }, so the password row never rendered. Accept both.
const pwBody = (r) => (r && r.data && typeof r.data === 'object' ? r.data : r) || {};
async function jpost(url, body) {
    const r = await fetch(api(url), {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
    });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return r.json();
}

// Pause every widget's polling while the page is in a background tab. A single
// document-level listener drives all live widgets, so a dozen sidebar widgets
// don't each attach their own. Hidden tabs stop firing fetches entirely — which
// also means far fewer in-flight requests to abort during a network change.
const _liveWidgets = new Set();
let _visBound = false;
let _sidebarHidden = false;

// Widgets run only when actually visible: the tab is foregrounded AND the
// sidebar is open. Collapsing the sidebar (the common full-screen terminal
// state) otherwise leaves ~14 widgets polling /api/* against an invisible pane.
function _widgetsActive() {
    const fullscreen = document.fullscreenElement || document.webkitFullscreenElement;
    return !document.hidden && !_sidebarHidden && !fullscreen?.classList.contains('bw-player');
}
function _applyWidgetActivity() {
    const active = _widgetsActive();
    for (const w of _liveWidgets) {
        try { active ? w._resume() : w._suspend(); } catch (_) {}
    }
}
function _bindWidgetVisibility() {
    if (_visBound) return;
    _visBound = true;
    document.addEventListener('visibilitychange', _applyWidgetActivity);
    // Fullscreen video covers the sidebar without hiding the dashboard tab.
    document.addEventListener('fullscreenchange', _applyWidgetActivity);
    document.addEventListener('webkitfullscreenchange', _applyWidgetActivity);
}

// Called by the shell when the sidebar collapses/expands so widgets pause while
// hidden. Combines with document.hidden via _widgetsActive().
export function setSidebarHidden(hidden) {
    hidden = !!hidden;
    if (hidden === _sidebarHidden) return;
    _sidebarHidden = hidden;
    _applyWidgetActivity();
}

// Collapsed sections of merged widgets, { "<widgetId>/<sectionKey>": true }.
const SECTIONS_KEY = 'soa-web:sidebar-sections';
function _readSections() {
    try { const v = JSON.parse(localStorage.getItem(SECTIONS_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
}
function _writeSection(id, collapsed) {
    try {
        const v = _readSections();
        if (collapsed) v[id] = true; else delete v[id];
        localStorage.setItem(SECTIONS_KEY, JSON.stringify(v));
    } catch (_) {}
}

class Widget {
    /**
     * embedded: render as one section of a merged card (CompositeWidget)
     * instead of a card of its own — a collapsible head and the same body.
     * A widget built into a CompositeWidget slot is embedded automatically,
     * and takes the slot's section title, so no body class needs to know.
     */
    constructor({ title, titleKey, helpKey, parent, intervalMs, embedded }) {
        const slot = parent && parent.classList && parent.classList.contains('widget-sec-slot') ? parent : null;
        this.embedded = !!(embedded || slot);
        if (slot && slot.dataset.titleKey) titleKey = slot.dataset.titleKey;
        this.titleKey = titleKey || null;
        this.helpKey = helpKey || null;   // instructional prose, hidden behind the ⓘ button
        this.title = titleKey ? tr(titleKey) : title;
        this.intervalMs = intervalMs || 0;
        this._timer = null;
        this._destroyed = false;
        this._langOff = null;
        if (this.embedded) this._buildSection(slot);
        else this._buildCard();
        parent.appendChild(this.root);
        if (this.titleKey) {
            const retitle = () => {
                this.title = tr(this.titleKey);
                this._titleEl.textContent = this.title;
                if (this._infoEl) this._infoEl.textContent = tr(this.helpKey);
                if (this._infoBtn) this._infoBtn.setAttribute('aria-label', `${tr('widget.info')}: ${this.title}`);
                if (typeof this.onLangChange === 'function') this.onLangChange();
            };
            window.addEventListener('soa:lang', retitle);
            this._langOff = () => window.removeEventListener('soa:lang', retitle);
        }
    }

    // A section of a merged card: no pulse, the ⓘ inline in the section head,
    // collapsible. A collapsed section stops polling until it is opened.
    _buildSection(slot) {
        this._secId = (slot && slot.dataset.secId) || '';
        this._collapsed = !!(this._secId && _readSections()[this._secId]);
        this._titleEl = $el('span', { class: 'widget-sec-n', text: this.title });
        const bodyId = 'wsec-' + (this._secId || Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9_-]/g, '-');
        this._secBtn = $el('button', {
            type: 'button', class: 'widget-sec-h', 'aria-expanded': String(!this._collapsed), 'aria-controls': bodyId,
            onclick: () => this._setCollapsed(!this._collapsed),
        }, [this._titleEl]);
        const head = $el('div', { class: 'widget-sec-head' }, [this._secBtn]);
        this.body = $el('div', { class: 'widget-body', id: bodyId });
        this.body.hidden = this._collapsed;
        this.root = $el('section', { class: 'widget-sec' + (this._collapsed ? ' collapsed' : '') }, [head]);
        if (slot && slot.dataset.sec) this.root.dataset.section = slot.dataset.sec;
        this.root._soaWidget = this;
        if (this.helpKey) {
            this._infoEl = $el('div', { class: 'widget-info widget-sec-info', text: tr(this.helpKey) });
            this._infoEl.hidden = true;
            this._infoBtn = $el('button', {
                type: 'button', class: 'widget-info-btn', title: tr('widget.info'), 'aria-label': `${tr('widget.info')}: ${this.title}`,
                text: 'ⓘ', onclick: () => this._toggleInfo(),
            });
            head.appendChild(this._infoBtn);
            this.root.appendChild(this._infoEl);
        }
        this.root.appendChild(this.body);
    }

    _setCollapsed(collapsed) {
        if (!this.embedded || collapsed === this._collapsed) return;
        this._collapsed = !!collapsed;
        this.body.hidden = this._collapsed;
        this.root.classList.toggle('collapsed', this._collapsed);
        this._secBtn.setAttribute('aria-expanded', String(!this._collapsed));
        if (this._secId) _writeSection(this._secId, this._collapsed);
        if (this._collapsed) this._suspend();
        else if (_widgetsActive()) this._resume();
    }

    _buildCard() {
        // The '// ' prefix is applied via CSS ::before (sidebar.css) so the
        // MINIMAL UI language can drop it without touching this text node.
        this._titleEl = $el('span', { class: 'widget-title', text: this.title });
        this._pulseEl = $el('span', { class: 'widget-pulse' });
        // Header controls (info button + pulse) sit on the right; the title
        // takes the left — justify-content:space-between keeps them apart.
        this._headCtl = $el('span', { class: 'widget-h-ctl' }, [this._pulseEl]);
        const header = $el('header', { class: 'widget-h' }, [this._titleEl, this._headCtl]);
        this.root = $el('section', { class: 'widget' }, [header, $el('div', { class: 'widget-body' })]);
        this.body = this.root.querySelector('.widget-body');
        this._header = header;
        // ⓘ — a per-widget help toggle. Keeps instructions out of the body
        // (less clutter) until the user asks for them.
        if (this.helpKey) {
            this._infoEl = $el('div', { class: 'widget-info', text: tr(this.helpKey) });
            this._infoEl.hidden = true;
            this._infoBtn = $el('button', {
                class: 'widget-info-btn', title: tr('widget.info'), 'aria-label': tr('widget.info'),
                text: 'ⓘ', onclick: () => this._toggleInfo(),
            });
            this._headCtl.insertBefore(this._infoBtn, this._pulseEl);
            header.after(this._infoEl);
        }
    }

    _toggleInfo() {
        if (!this._infoEl) return;
        this._infoEl.hidden = !this._infoEl.hidden;
        if (this._infoBtn) this._infoBtn.classList.toggle('open', !this._infoEl.hidden);
    }

    start() {
        _liveWidgets.add(this);
        _bindWidgetVisibility();
        // A folded section that polls waits until it is opened; one that
        // renders once (intervalMs 0) still renders, so opening it is instant.
        if (this._collapsed && this.intervalMs) return;
        this.tick();
        // Don't arm a polling timer while the page is hidden — _resume starts it
        // when the tab is foregrounded again.
        if (this.intervalMs && !this._timer && _widgetsActive()) {
            this._timer = setInterval(() => this.tick(), this.intervalMs);
        }
    }

    stop() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
    }

    // Visibility hooks (driven by the shared listener). _suspend only pauses the
    // polling cadence; _resume refreshes once and re-arms it. Event-driven /
    // static widgets (intervalMs 0) are no-ops here.
    _suspend() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
    }

    _resume() {
        if (this._destroyed || this._collapsed || this._timer || !this.intervalMs) return;
        this.tick();
        this._timer = setInterval(() => this.tick(), this.intervalMs);
    }

    destroy() {
        this._destroyed = true;
        _liveWidgets.delete(this);
        this.stop();
        if (this._langOff) { this._langOff(); this._langOff = null; }
        this.root.remove();
    }

    tick() { /* override */ }

    setRows(rows) {
        if (this._destroyed) return;
        this.body.replaceChildren(...rows.map(([k, v, cls]) => {
            const row = $el('div', { class: 'kv' + (cls ? ' ' + cls : '') });
            row.appendChild($el('span', { class: 'k', text: k }));
            row.appendChild($el('span', { class: 'v', text: v == null ? '—' : String(v) }));
            return row;
        }));
    }
}

// ── CLOCK ────────────────────────────────────────────────────────────────
// A zone's own label. The last path segment is the city, which is what anyone
// reading a clock actually wants — 'America/New_York' is NEW YORK.
function _zoneLabel(tz) {
    if (!tz || tz === 'UTC') return 'UTC';
    return tz.split('/').pop().replace(/_/g, ' ').toUpperCase();
}

// en-CA gives ISO order, which subtracts cleanly.
function _ymdIn(now, tz) {
    try { return now.toLocaleDateString('en-CA', { timeZone: tz }); } catch (_) { return null; }
}

// Offered in the city picker. Not a closed list — the field takes any IANA
// name — just the ones worth one tap.
const ZONE_PRESETS = [
    'UTC', 'America/Los_Angeles', 'America/Denver', 'America/Chicago',
    'America/New_York', 'America/Sao_Paulo', 'Europe/London', 'Europe/Berlin',
    'Europe/Moscow', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Singapore',
    'Asia/Shanghai', 'Asia/Tokyo', 'Australia/Sydney',
];

// A segmented control, the one Apple idiom this panel borrows outright: the
// options are all visible, the current one is filled rather than ticked, and
// choosing is a single tap with nothing to open. Rendered in the terminal's own
// mono and hairlines so it reads as part of this product, not pasted in.
function _segmented(value, options, onPick) {
    const wrap = $el('div', { class: 'seg', role: 'radiogroup' });
    for (const [val, label] of options) {
        const b = $el('button', {
            class: 'seg-o' + (val === value ? ' on' : ''), type: 'button',
            role: 'radio', 'aria-checked': String(val === value), text: label,
            onclick: () => onPick(val),
        });
        wrap.appendChild(b);
    }
    return wrap;
}

// Hours/minutes/seconds in a zone, as numbers. en-GB 24h is the shortest way
// to a parseable string, and one call covers both the digits and the hands.
function _hmsIn(now, tz) {
    try {
        const s = now.toLocaleTimeString('en-GB', {
            timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
        const [h, m, sec] = s.split(':').map(Number);
        return { h, m, s: sec };
    } catch (_) { return null; }
}

class ClockWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.clock', parent, intervalMs: 1000 });

        // ⚙ — the secondary menu. Same affordance the other widgets carry for
        // ⓘ, so the header keeps one grammar.
        this._cfgBtn = $el('button', {
            class: 'widget-info-btn', type: 'button', title: tr('widget.clock.configure'),
            'aria-label': tr('widget.clock.configure'), text: '⚙',
            onclick: () => this._toggleCfg(),
        });
        this._headCtl.insertBefore(this._cfgBtn, this._pulseEl);

        this._cfg = $el('div', { class: 'clock-cfg' });
        this._cfg.hidden = true;
        this.root.querySelector('.widget-h').after(this._cfg);

        // ONE row. Local and every city sit in it as identical cells, so the
        // clock is a glance rather than a list — and the analog face is not a
        // separate mode that takes the space above, it is simply what a cell's
        // value looks like when you choose it.
        this._strip = $el('div', { class: 'clock-strip' });
        this.body.replaceChildren(this._strip);
        this._cells = new Map();
        this._stripKey = '';
        this._renderCfg();
        this._offSettings = onSettings(() => { if (!this._cfg.hidden) this._renderCfg(); });
    }

    destroy() {
        if (this._offSettings) { this._offSettings(); this._offSettings = null; }
        super.destroy();
    }

    _toggleCfg() {
        this._cfg.hidden = !this._cfg.hidden;
        this._cfgBtn.classList.toggle('open', !this._cfg.hidden);
        if (!this._cfg.hidden) this._renderCfg();
    }

    // A dial small enough to sit in a column beside four others. A hairline
    // ring and four quarter ticks — at this size twelve of them are a smudge —
    // and the second hand is the only saturated thing on it.
    _makeDial() {
        const NS = 'http://www.w3.org/2000/svg';
        const mk = (n, a) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); return e; };
        const svg = mk('svg', { class: 'clock-dial', viewBox: '0 0 100 100', 'aria-hidden': 'true' });
        svg.appendChild(mk('circle', { class: 'dial-ring', cx: 50, cy: 50, r: 46 }));
        for (let i = 0; i < 4; i++) {
            svg.appendChild(mk('line', {
                class: 'dial-tick major', x1: 50, y1: 6, x2: 50, y2: 16,
                transform: `rotate(${i * 90} 50 50)`,
            }));
        }
        const h = mk('line', { class: 'dial-h', x1: 50, y1: 50, x2: 50, y2: 30 });
        const m = mk('line', { class: 'dial-m', x1: 50, y1: 50, x2: 50, y2: 18 });
        const sec = mk('line', { class: 'dial-s', x1: 50, y1: 58, x2: 50, y2: 14 });
        svg.append(h, m, sec);
        svg.appendChild(mk('circle', { class: 'dial-pin', cx: 50, cy: 50, r: 2.4 }));
        return { svg, h, m, s: sec };
    }

    // Cells are rebuilt only when the city list or the face changes — never on
    // a tick, which just moves hands and swaps text.
    _ensureCells(keys, face) {
        const sig = face + '|' + keys.join(',');
        if (sig === this._stripKey) return;
        this._stripKey = sig;
        this._cells.clear();
        const nodes = [];
        for (const k of keys) {
            const label = $el('span', { class: 'city-k', text: k.label });
            const cell = { root: null, label };
            const kids = [label];
            if (face === 'analog') {
                cell.dial = this._makeDial();
                kids.push(cell.dial.svg);
            } else {
                cell.value = $el('span', { class: 'city-v' });
                kids.push(cell.value);
            }
            cell.delta = $el('span', { class: 'city-d' });
            kids.push(cell.delta);
            cell.root = $el('div', { class: 'city' + (k.tz ? '' : ' city--local') }, kids);
            nodes.push(cell.root);
            this._cells.set(k.key, cell);
        }
        this._strip.replaceChildren(...nodes);
    }

    _renderCfg() {
        const s = getSettings();
        const row = (label, ctl) => $el('div', { class: 'cfg-row' }, [$el('span', { class: 'cfg-k', text: label }), ctl]);

        const zones = s.clockZones.slice();
        const chips = $el('div', { class: 'cfg-chips' });
        for (const z of zones) {
            chips.appendChild($el('button', {
                class: 'chip', type: 'button', title: z, text: _zoneLabel(z) + ' ✕',
                onclick: () => saveSettings({ clockZones: zones.filter(x => x !== z) }),
            }));
        }
        const picker = $el('select', { class: 'cfg-add' });
        picker.appendChild($el('option', { value: '', text: '+ add city' }));
        for (const z of ZONE_PRESETS) {
            if (zones.includes(z)) continue;
            picker.appendChild($el('option', { value: z, text: _zoneLabel(z) }));
        }
        picker.addEventListener('change', () => {
            if (picker.value) saveSettings({ clockZones: [...zones, picker.value] });
        });

        this._cfg.replaceChildren(
            row(tr('widget.clock.face'), _segmented(s.clockFace, [['digital', 'DIGITAL'], ['analog', 'ANALOG']],
                v => saveSettings({ clockFace: v }))),
            row(tr('widget.clock.hours'), _segmented(s.clockHours, [[24, '24H'], [12, '12H']],
                v => saveSettings({ clockHours: v }))),
            row(tr('widget.clock.cities'), $el('div', { class: 'cfg-cities' }, [chips, picker])),
        );
    }

    tick() {
        const now = new Date();
        const s = getSettings();
        const analog = s.clockFace === 'analog';
        const hours12 = s.clockHours === 12;

        const keys = [{ key: '@local', label: 'LOCAL', tz: null }];
        for (const tz of (s.clockZones || [])) keys.push({ key: tz, label: _zoneLabel(tz), tz });
        this._ensureCells(keys, analog ? 'analog' : 'digital');

        const hereYmd = _ymdIn(now, undefined) || now.toISOString().slice(0, 10);
        for (const k of keys) {
            const cell = this._cells.get(k.key);
            if (!cell) continue;
            const hms = k.tz ? _hmsIn(now, k.tz) : { h: now.getHours(), m: now.getMinutes(), s: now.getSeconds() };
            if (!hms) continue;

            if (cell.dial) {
                const sec = hms.s, min = hms.m + sec / 60, hr = (hms.h % 12) + min / 60;
                cell.dial.s.setAttribute('transform', `rotate(${sec * 6} 50 50)`);
                cell.dial.m.setAttribute('transform', `rotate(${min * 6} 50 50)`);
                cell.dial.h.setAttribute('transform', `rotate(${hr * 30} 50 50)`);
            } else if (cell.value) {
                let h = hms.h, suffix = '';
                if (hours12) { suffix = h >= 12 ? 'p' : 'a'; h = h % 12 || 12; }
                cell.value.textContent =
                    `${hours12 ? h : String(h).padStart(2, '0')}:${String(hms.m).padStart(2, '0')}${suffix}`;
            }

            // The day offset only appears when it changes the answer.
            let delta = 0;
            if (k.tz) {
                const thereYmd = _ymdIn(now, k.tz);
                if (thereYmd) delta = Math.round((Date.parse(thereYmd + 'T00:00:00Z') - Date.parse(hereYmd + 'T00:00:00Z')) / 86400000);
            }
            cell.delta.textContent = delta > 0 ? `+${delta}d` : delta < 0 ? `${delta}d` : '';
        }
    }
}

// ── CLAUDE USAGE ─────────────────────────────────────────────────────────
// Live token usage for whichever agent is running here — read from the local
// transcripts by /api/claude-usage and /api/codex-usage.
//
// Account quotas come from official CLI integrations. Local transcript activity
// stays in the detail panel. Polling never changes the age of a provider report.
const _fmtTok = n => {
    n = n || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k';
    return String(Math.round(n));
};
// Dollars always carry cents (user directive 2026-11-15): $3,512.40, not $3.5k.
const _usdFmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Burn as shown: the mean of the last BURN_AVG_MIN one-minute buckets. One
// bucket swings by whole requests (a reply lands 100k+ tokens at once and ages
// out 60 s later); five minutes reads steadily, and the card and the detail
// panel show the same figure. The bar chart keeps the 1-minute buckets.
const BURN_AVG_MIN = 5;
const _burnAvg = h => {
    const v = (h || []).slice(-BURN_AVG_MIN).filter(n => n !== null);
    return v.length ? v.reduce((s, n) => s + n, 0) / v.length : null;
};
const _fmtUsd = n => '$' + _usdFmt.format(Number.isFinite(n) ? n : 0);
// Money for the CARD: same cents as everywhere else; only five-figure sums
// collapse to k so a cell never outgrows its ~100px track.
const _fmtUsdTight = n => {
    if (!Number.isFinite(n)) return '—';
    if (n >= 10000) return '$' + (n / 1000).toFixed(1) + 'k';
    return _fmtUsd(n);
};

// Live figures count up at display rate instead of jumping once per poll.
// _roll(el, [numbers], render) tweens each number from what the element shows
// now to the new value over ROLL_MS (about one poll), on one shared
// requestAnimationFrame loop. The first value, a hidden page and
// prefers-reduced-motion all set the text directly. render(values) builds the
// string, so rounding and units stay with the caller.
const ROLL_MS = 2400;
const _rolling = new Set();
let _rollRaf = 0;
const _rollReduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; } };
function _rollFrame(now) {
    _rollRaf = 0;
    for (const el of _rolling) {
        const r = el._roll;
        const k = Math.min(1, (now - r.start) / ROLL_MS);
        // Linear: with a poll every ~2.5 s the count runs continuously.
        r.cur = r.to.map((t, i) => r.from[i] + (t - r.from[i]) * k);
        el.textContent = r.render(r.cur);
        if (k >= 1) _rolling.delete(el);
    }
    if (_rolling.size) _rollRaf = requestAnimationFrame(_rollFrame);
}
function _roll(el, values, render) {
    if (!el) return;
    const to = values.map(v => (Number.isFinite(v) ? v : 0));
    const r = el._roll;
    const jump = !r || r.to.length !== to.length || document.hidden || _rollReduced();
    if (jump) {
        el._roll = { from: to, to, cur: to, start: 0, render };
        _rolling.delete(el);
        el.textContent = render(to);
        return;
    }
    if (to.every((t, i) => t === r.to[i])) { r.render = render; if (!_rolling.has(el)) el.textContent = render(r.cur); return; }
    el._roll = { from: r.cur, to, cur: r.cur, start: performance.now(), render };
    _rolling.add(el);
    if (!_rollRaf) _rollRaf = requestAnimationFrame(_rollFrame);
}
// Any other write to a rolled element ('—', a translated message) ends its tween.
function _unroll(el) { if (el) { _rolling.delete(el); el._roll = null; } }
// Per-session "leaning hard on the model" thresholds (est. USD) — mirror the
// soa-usage-alert push watchdog's defaults so the dashboard highlight and the
// phone alert agree. block = the active 5h usage-limit window, today = midnight.
const HOT_COST = { block: 20, today: 60 };
// Claude's window is five hours, so hours+minutes was always enough. codex
// reports a WEEKLY one, and "resets in 126h 6m" is not a thing anyone reads.
const _fmtDur = ms => {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
    return h ? `${h}h ${m}m` : `${m}m`;
};

let usagePanelSequence = 0;

class ClaudeUsageWidget extends Widget {
    constructor({ parent }) {
        // 2.5s poll: the server memoizes compute() for 1.2s and tails only
        // appended bytes, so the fast cadence is cheap — the remaining lag is
        // transcript flush timing (a record lands when its message completes).
        super({ titleKey: 'widget.claude', title: 'TOKEN USAGE', parent, intervalMs: 2500 });
        // Two matching, independently labeled windows per provider.
        // Missing windows remain unknown; reset time is text, never a ring.
        // Start compact on every load; details open only from a usage circle.
        this._open = null;
        try { localStorage.removeItem('soa_usage_open'); } catch (_) {}
        this._codexSeen = true;
        this._quota = {};
        this._quotaFresh = false;
        this._quotaAt = null;
        this._claude = null;
        this._codex = null;
        this._codexAt = null;
        this._claudeAt = null;
        this._requests = {};
        this._failures = {};
        this._controllers = new Set();
        this._codexFresh = false;
        this._claudeFresh = false;
        this._codexChecked = false;
        this._fetching = null;
        this._health = $el('span', { class: 'usage-health', text: 'Connecting', role: 'status',
            title: 'Claude updates after API responses; Codex quota is checked every 15 seconds.' });
        this._headCtl.prepend(this._health);
        this.root.dataset.usageStatus = 'waiting';
        this._online = () => {
            this._claudeAt = this._codexAt = this._quotaAt = null;
            if (_widgetsActive()) this.tick();
        };
        window.addEventListener('online', this._online);
        this._cards = { claude: this._makeCard('claude'), codex: this._makeCard('codex') };
        this._dials = $el('div', { class: 'usage-dials' }, [this._cards.claude.el, this._cards.codex.el]);

        // ── detail panel (persistent DOM — tick() only updates text/width/
        // canvas so the sparkline never flickers on refresh) ──
        const leg = (k) => {
            // Doubled class names on purpose: the minimal/liquid themes
            // already restyle .claude-reset / .claude-head-l, and the legend
            // is the same thing in a new place.
            const v = $el('span', { class: 'usage-leg-v claude-reset' });
            const l = $el('span', { class: 'usage-leg-l claude-head-l' });
            const row = $el('div', { class: `usage-leg usage-leg-${k}` }, [$el('i', { class: 'usage-leg-dot' }), l, v]);
            return { row, l, v };
        };
        this._legA = leg('a'); this._legB = leg('b'); this._legC = leg('c');
        this._reset = this._legA.v;        // kept under their old names: the
        this._weekPct = this._legB.v;      // session/spark code reads them
        this._sub = $el('div', { class: 'claude-sub', text: '—' });
        this._weekSub = $el('div', { class: 'claude-sub', text: '—' });
        this._spark = $el('canvas', { class: 'claude-spark', width: 240, height: 34 });
        this._series = new Array(30).fill(0);
        const kv = (k) => {
            const v = $el('span', { class: 'v' });
            const row = $el('div', { class: 'kv' }, [$el('span', { class: 'k', text: k }), v]);
            return { row, v };
        };
        this._burn = kv('BURN');
        this._today = kv('TODAY');
        this._model = kv('MODEL');
        // Per-session breakdown ("which session is burning the tokens") — fed
        // by the same endpoint; hidden until the server ships session rows.
        this._sessHead = $el('div', { class: 'claude-sess-head', text: 'TOP SESSIONS' });
        this._sessList = $el('div', { class: 'claude-sess-list' });
        this._sessHead.style.display = 'none';
        this._sessList.style.display = 'none';
        // The widget is the teaser; the full usage dashboard lives in the
        // manager view's USAGE pane. app.js listens for this event.
        this._more = $el('button', {
            class: 'usage-more', type: 'button', text: 'OPEN DASHBOARD ↗',
            onclick: (e) => { e.stopPropagation(); window.dispatchEvent(new CustomEvent('soa:open-usage')); },
        });
        this._status = $el('div', { class: 'usage-status', role: 'status' });
        this._quotaDetails = $el('div', { class: 'usage-quota-details' });
        this._detailInner = $el('div', { class: 'usage-detail-in' }, [
            this._status, this._quotaDetails,
            this._legA.row, this._legB.row, this._legC.row,
            this._sub, this._weekSub,
            this._spark,
            this._burn.row, this._today.row, this._model.row,
            this._sessHead, this._sessList,
            this._more,
        ]);
        this._detail = $el('div', { class: 'usage-detail' }, [this._detailInner]);
        this._detail.id = `usage-detail-${++usagePanelSequence}`;
        for (const c of Object.values(this._cards)) c.el.setAttribute('aria-controls', this._detail.id);
        this._mountStructure();
        this._paintCodexPresence();
        this._paintOpen();
        // The shared account view supplies the toolbar and the account list;
        // every visible account is drawn as one of the usage dials below.
        this._extraCards = new Map();
        this._accountPanel = new QuotaAccountsView({ parent: this.body, api, cards: false,
            externalDetailsId: this._detail.id,
            onDetails: src => this._toggle(src),
            onData: data => this._acceptAccounts(data) });
        this._accountPanel.root.hidden = true;
    }

    _acceptAccounts(data) {
        if (!Array.isArray(data.accounts)) return;
        if (this._accountsData && data.revision < this._accountsData.revision) return;
        this._accountsData = data;
        this._quota = data.data; this._quotaFresh = true;
        this._codexCosts = data.costs?.codex || null;
        this._accountPanel.setData(data);
        this._accountPanel.root.hidden = false;
        if (this.body.firstChild !== this._accountPanel.root) this.body.prepend(this._accountPanel.root);
        this._syncAccountCards();
        if (this._open && !this._accountShown(this._open)) { this._open = null; this._paintOpen(); }
        for (const provider of ['claude', 'codex']) this._accountPanel.setActivity(provider, this[`_${provider}`], provider === 'codex' ? this._codexCosts : null);
    }

    // Card key → account: the two local CLI accounts keep their provider keys
    // ('claude' / 'codex'); saved accounts are keyed by their account id.
    _accountFor(key) {
        return this._accountsData?.accounts.find(a => a.system ? a.provider === key : a.id === key) || null;
    }
    _accountShown(key) {
        const a = this._accountFor(key);
        return !this._accountsData || (!!a && a.visible && a.enabled && this._accountsData.monitoring);
    }

    // Saved accounts get the same dial as the local ones. Their quota is their
    // own; the local token/cost collectors are never attached to them.
    _syncAccountCards() {
        const data = this._accountsData;
        const extras = data.accounts.filter(a => !a.system && a.visible);
        const ids = new Set(extras.map(a => a.id));
        for (const [id, card] of this._extraCards) {
            if (ids.has(id)) continue;
            card.el.remove(); this._extraCards.delete(id); delete this._cards[id];
        }
        for (const a of extras) {
            let card = this._extraCards.get(a.id);
            if (!card) {
                card = this._makeCard(a.id, a.provider);
                card.el.dataset.account = 'saved';
                card.el.setAttribute('aria-controls', this._detail.id);
                this._extraCards.set(a.id, card); this._cards[a.id] = card;
            }
            card.name.textContent = a.label;
            card.name.title = [a.label, a.provider === 'codex' ? 'Codex' : 'Claude', a.quota?.connection?.plan].filter(Boolean).join(' · ');
            this._quota[a.id] = a.quota || null;
        }
        for (const a of data.accounts.filter(a => a.system)) {
            const card = this._cards[a.provider];
            if (card) card.el.dataset.accountHidden = a.visible ? '' : 'true';
        }
        this._dials.replaceChildren(this._cards.claude.el, this._cards.codex.el, ...[...this._extraCards.values()].map(c => c.el));
        this._paintCodexPresence();
    }

    _paintAccountState(key) {
        const a = this._accountFor(key), card = this._cards[key];
        if (!a || !card) return;
        const paused = !this._accountsData.monitoring || !a.enabled;
        const conn = a.quota?.connection?.state;
        const note = paused ? 'Paused' : conn === 'sign-in-required' ? 'Connect' : conn === 'reconnect' ? 'Reconnect' : '';
        card.el.dataset.accountState = paused ? 'paused' : '';
        if (note) { card.sample.textContent = note; card.sample.hidden = false; }
    }

    _makeCard(src, provider = src) {
        const NS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('viewBox', '0 0 100 100');
        svg.setAttribute('class', 'usage-ring');
        svg.setAttribute('aria-hidden', 'true');
        const metrics = {};
        // Weekly is the PRIMARY window (outer ring, first legend row): Claude
        // is retiring its 5-hour limit and codex reports weekly only. The
        // session window, while a provider still reports one, sits inside; once
        // it is retired the card draws the weekly ring alone (_cardLayout).
        for (const [key, label, radius] of [['weekly', '7d', 44], ['session', '5h', 31]]) {
            const g = document.createElementNS(NS, 'g');
            g.setAttribute('class', `ring none ${key === 'weekly' ? 'weekly' : ''}`);
            g.setAttribute('data-ring', key);
            const C = 2 * Math.PI * radius;
            let val, proj;
            // proj: where the primary window lands at its reset if the recent
            // pace holds. Drawn under the value arc so the arc stays the reading.
            for (const cls of ['track', 'proj', 'val']) {
                const circle = document.createElementNS(NS, 'circle');
                for (const [k, v] of Object.entries({ cx: 50, cy: 50, r: radius, class: cls })) circle.setAttribute(k, v);
                if (cls === 'val') {
                    val = circle;
                    val.setAttribute('stroke-dasharray', C);
                    val.setAttribute('stroke-dashoffset', C);
                }
                if (cls === 'proj') { proj = circle; proj.setAttribute('stroke-dasharray', `0 ${C}`); }
                g.appendChild(circle);
            }
            svg.appendChild(g);
            const big = $el('span', { class: 'usage-card-big', text: '—' });
            const period = $el('div', { class: 'usage-card-period', text: label });
            const cap = $el('div', { class: 'usage-card-cap', text: 'Connecting' });
            const sample = $el('div', { class: 'usage-sample' });
            const el = $el('div', { class: 'usage-metric unknown', 'data-window': key }, [
                $el('i', { class: 'usage-metric-dot', 'aria-hidden': 'true' }), period, big]);
            const detailLabel = $el('span', { class: 'usage-quota-label' });
            const detailValue = $el('span', { class: 'usage-quota-value' });
            const detail = $el('div', { class: 'usage-quota-row', 'data-quota-window': key }, [detailLabel, detailValue, cap, sample]);
            metrics[key] = { el, big, period, cap, sample, detail, detailLabel, detailValue, rings: { a: { g, val, proj, C } } };
        }
        const legend = $el('div', { class: 'usage-metrics usage-legend' }, Object.values(metrics).map(m => m.el));
        const gauge = $el('div', { class: 'usage-gauge usage-gauge-dual', 'data-layout': 'dual' }, [svg, legend]);
        const resetValue = $el('span', { text: '—' });
        const resetWindow = $el('span', { class: 'usage-reset-window' });
        const reset = $el('div', { class: 'usage-next-reset' }, [$el('span', { text: '↻', 'aria-hidden': 'true' }), resetWindow, resetValue]);
        const name = $el('div', { class: 'usage-card-name', text: tr('widget.usage.src_' + provider) });
        const sample = $el('span', { class: 'usage-provider-status' });
        const chevron = $el('span', { class: 'usage-chevron', text: '›', 'aria-hidden': 'true' });
        const readout = (key, label) => {
            const heading = $el('span', { class: 'usage-drive-label', text: label });
            const value = $el('span', { class: 'usage-drive-value', text: '—' });
            const unit = $el('span', { class: 'usage-drive-unit' });
            const el = $el('div', { class: `usage-drive-${key}` }, [heading,
                $el('div', { class: 'usage-drive-reading' }, [value, unit])]);
            return { el, heading, value, unit };
        };
        const burn = readout('burn', 'Burn');
        burn.chart = document.createElementNS(NS, 'svg');
        for (const [key, value] of Object.entries({ class: 'usage-burn-chart', viewBox: '0 0 120 24', preserveAspectRatio: 'none', role: 'img' })) {
            burn.chart.setAttribute(key, value);
        }
        burn.chartTitle = document.createElementNS(NS, 'title');
        burn.chart.style.visibility = 'hidden';
        burn.chart.appendChild(burn.chartTitle);
        const baseline = document.createElementNS(NS, 'path');
        baseline.setAttribute('d', 'M0 23.5H120');
        baseline.setAttribute('class', 'usage-burn-baseline');
        burn.chart.appendChild(baseline);
        burn.bars = Array.from({ length: 12 }, (_, i) => {
            const bar = document.createElementNS(NS, 'rect');
            for (const [key, value] of Object.entries({ x: i * 10 + 1, y: 23, width: 7, height: 0, rx: 1, class: i === 11 ? 'current' : '' })) {
                bar.setAttribute(key, value);
            }
            burn.chart.appendChild(bar);
            return bar;
        });
        burn.el.appendChild(burn.chart);
        const range = readout('range', 'Range');
        // One row per window would triple the drive's height; three captioned
        // columns cost a single line and keep the window names the rings use.
        const costCell = (key, label) => {
            const l = $el('span', { class: 'usage-cost-l usage-drive-label', text: label });
            const v = $el('span', { class: 'usage-cost-v', text: '—' });
            const el = $el('div', { class: 'usage-cost-cell', 'data-cost-window': key }, [l, v]);
            return { el, l, v };
        };
        const costCells = { block: costCell('block', 'Cost 5h'), today: costCell('today', 'Today'), week: costCell('week', '7d') };
        const cost = {
            heading: $el('span', { class: 'usage-drive-label', text: 'Cost' }),
            grid: $el('div', { class: 'usage-cost-grid' }, Object.values(costCells).map(c => c.el)),
            single: $el('div', { class: 'usage-cost-single', text: '—' }),
            cells: costCells,
        };
        cost.el = $el('div', { class: 'usage-drive-cost' }, [cost.heading, cost.grid, cost.single]);
        const drive = $el('div', { class: 'usage-drive' }, [burn.el, range.el, cost.el]);
        const el = $el('div', {
            class: 'usage-card', 'data-src': src, 'data-provider': provider, role: 'button', tabindex: '0', 'aria-expanded': 'false',
            title: 'Show details', onclick: () => this._toggle(src),
            onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!e.repeat) this._toggle(src); } },
        }, [$el('div', { class: 'usage-card-heading' }, [name, sample, chevron]),
            gauge, reset, drive]);
        return { el, name, sample, metrics, burn, range, cost, reset, resetValue, resetWindow, gauge, layout: 'dual' };
    }

    // windowStatus.session from the quota feed: 'reported' | 'not-reported' |
    // 'retired' (the provider no longer has a 5-hour limit at all).
    _sessionRetired(src) { return this._quota[src]?.windowStatus?.session === 'retired'; }
    _sessionReported(src) {
        const d = this._quota[src];
        return d?.windowStatus?.session === 'reported' || (d?.windowStatus?.session !== 'retired' && !!d?.windows?.session);
    }
    // 'single' = the weekly ring alone. A provider whose 5h limit is retired
    // draws one ring; a provider that merely does not report one (codex)
    // follows its neighbour, so the two cards side by side stay the same
    // object — both two-ring while Claude still has a session window, both
    // one-ring once it is gone.
    _cardLayout(src) {
        if (this._sessionRetired(src)) return 'single';
        if (this._sessionReported(src)) return 'dual';
        const other = src === 'claude' ? 'codex' : 'claude';
        const otherShown = other === 'claude' || this._codexSeen;
        return otherShown && this._sessionRetired(other) ? 'single' : 'dual';
    }

    _setRing(metric, pct, weekly = true) {
        const r = metric.rings.a;
        r.g.classList.toggle('weekly', weekly);
        const known = Number.isFinite(pct) && pct >= 0 && pct <= 100;
        metric.el.classList.toggle('unknown', !known);
        r.g.classList.toggle('none', !known);
        r.val.setAttribute('stroke-dashoffset', String(r.C * (1 - (known ? pct / 100 : 0))));
        r.val.style.visibility = known && pct > 0 ? '' : 'hidden';
        for (const el of [r.g, metric.el]) {
            el.classList.toggle('hot', known && pct >= 80 && pct < 95);
            el.classList.toggle('crit', known && pct >= 95);
        }
    }

    // The primary (weekly) ring's faint arc runs from the current reading to
    // where the window lands at its reset if the recent official pace holds.
    // Past 100% it goes .over: the week would run out before it resets — the
    // same fact Range states in time, and the fleet's THROTTLE trigger.
    _paintProjection(card, data) {
        const key = 'weekly';
        const other = card.metrics.session.rings.a;
        other.proj.style.visibility = 'hidden';
        other.g.classList.remove('over');
        const metric = card.metrics[key], r = metric.rings.a, w = data?.windows?.[key];
        const pace = data?.pace?.[key], now = Date.now();
        const ok = this._quotaFresh && data?.status !== 'unavailable' && this._limitCurrent(w) && Number.isFinite(w.resetsAt) &&
            pace?.updatedAt === w.updatedAt && now - w.updatedAt <= 300000 && Number.isFinite(pace?.percentPerHour) &&
            pace.percentPerHour > 0 && ['estimated', 'reset-first'].includes(pace.state);
        const from = ok ? w.usedPercent : 0;
        const to = ok ? Math.min(100, from + pace.percentPerHour * (w.resetsAt - now) / 3600000) : 0;
        const len = r.C * Math.max(0, to - from) / 100;
        r.proj.setAttribute('stroke-dasharray', `0 ${r.C * from / 100} ${len} ${r.C}`);
        r.proj.style.visibility = len >= 1 ? '' : 'hidden';
        r.g.classList.toggle('over', ok && from + pace.percentPerHour * (w.resetsAt - now) / 3600000 >= 100);
        metric.el.dataset.projected = ok ? String(Math.round(to)) : '';
    }

    _mountStructure() {
        this.body.replaceChildren(...(this._accountPanel ? [this._accountPanel.root] : []), this._dials, this._detail);
    }

    _toggle(src) {
        this._open = this._open === src ? null : src;
        this._paintOpen();
        // A freshly opened codex panel requests current numbers immediately.
        if (this._open === 'codex') this._codexAt = null;
        this._series = new Array(30).fill(0);
        this._paintDetail();
        this.tick();
    }

    _paintOpen() {
        const open = !!this._open && (this._open !== 'codex' || this._codexSeen);
        if (!open && this._detail.contains(document.activeElement)) {
            if (this._accountPanel && !this._accountPanel.root.hidden) this._accountPanel.focusAccount('local-' + (this._detail.dataset.src || 'claude'));
            else this._cards[this._detail.dataset.src || 'claude'].el.focus();
        }
        for (const [k, c] of Object.entries(this._cards)) {
            const on = open && this._open === k;
            c.el.classList.toggle('open', on);
            c.el.setAttribute('aria-expanded', on ? 'true' : 'false');
            c.el.title = on ? 'Hide details' : 'Show details';
        }
        this._detail.classList.toggle('open', open);
        this._detail.hidden = !open;
        this._detail.style.display = open ? '' : 'none';
        this._detail.inert = !open;
        this._detail.setAttribute('aria-hidden', String(!open));
        this._more.tabIndex = open ? 0 : -1;
        this._more.hidden = !window.__SOA_WEB__?._shell?._managerEnabled?.();
        this._detail.dataset.src = this._open || '';
        this._accountPanel?.setExternalOpen(open ? (this._extraCards?.has(this._open) ? this._open : 'local-' + this._open) : null);
        if (open) this._quotaDetails.replaceChildren(...Object.values(this._cards[this._open].metrics).map(m => m.detail));
    }

    // The codex dial appears only once there is codex to show, so an install
    // that has never run it sees a single, wider CLAUDE dial and nothing else.
    _paintCodexPresence() {
        if (!this._codexSeen && (document.activeElement === this._cards.codex.el ||
            (this._detail.dataset.src === 'codex' && this._detail.contains(document.activeElement)))) {
            this._cards.claude.el.focus();
        }
        for (const card of Object.values(this._cards)) {
            const local = card === this._cards.claude || card === this._cards.codex;
            card.el.hidden = card.el.dataset.accountHidden === 'true' || (card === this._cards.codex && !this._codexSeen) || (!local && !this._accountsData);
        }
        this._dials.classList.toggle('solo', Object.values(this._cards).filter(c => !c.el.hidden).length < 2);
        if (this._codexChecked && !this._codexSeen && this._open === 'codex') this._open = null;
        this._paintOpen();
    }

    async tick() {
        if (this._destroyed) return;
        if (isSandbox()) { this._note(tr('widget.claude.sandbox')); return; }
        // Concurrent ticks share each provider's pending request.
        const pending = this._refreshUsage();
        this._fetching = pending;
        try { await pending; } finally { if (this._fetching === pending) this._fetching = null; }
    }

    async _refreshUsage() {
        if (this._accountsData) {
            await this._refreshQuota();
            if (this._accountsData.monitoring) await Promise.all(this._accountsData.accounts
                .filter(a => a.system && a.visible && a.enabled).map(a => this._readUsage(a.provider)));
            return;
        }
        const now = Date.now();
        // Coalesce per provider: a slow request must not stop the other provider
        // from refreshing. Failures back off; successful sources poll at 2.5s.
        await Promise.all([this._refreshQuota(), ...['claude', 'codex'].map(src => {
            if (this._requests[src]) return this._requests[src];
            if (this[`_${src}At`] != null && !this[`_${src}Fresh`] && now - this[`_${src}At`] < 20000) return;
            this[`_${src}At`] = now;
            const pending = this._readUsage(src);
            this._requests[src] = pending;
            return pending.finally(() => { if (this._requests[src] === pending) delete this._requests[src]; });
        })]);
    }

    async _readUsage(src) {
        const controller = new AbortController();
        this._controllers.add(controller);
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
            const response = await fetch(api(`/api/${src}-usage`), {
                credentials: 'include', cache: 'no-store', signal: controller.signal,
            });
            if (!response.ok) throw new Error('Usage unavailable');
            const { data } = await response.json();
            if (!data || typeof data !== 'object') throw new Error('Invalid usage data');
            if (this._destroyed) return;
            this[`_${src}`] = data;
            this[`_${src}Fresh`] = true;
            this._failures[src] = false;
            if (src === 'codex') {
                this._codexSeen = true;
                this._codexChecked = true;
            }
        } catch (_) {
            if (!this._destroyed) { this[`_${src}Fresh`] = false; this._failures[src] = true; }
        } finally {
            clearTimeout(timeout);
            this._controllers.delete(controller);
            if (!this._destroyed) this._paintUsage();
        }
    }

    async _refreshQuota() {
        if (this._requests.quota) return this._requests.quota;
        if (this._quotaAt != null && !this._quotaFresh && Date.now() - this._quotaAt < 20000) return;
        this._quotaAt = Date.now();
        const controller = new AbortController();
        this._controllers.add(controller);
        const timeout = setTimeout(() => controller.abort(), 8000);
        const pending = (async () => {
            try {
                const response = await fetch(api('/preview/4011/api/usage-quota'), {
                    credentials: 'include', cache: 'no-store', signal: controller.signal,
                });
                if (!response.ok) throw new Error('Quota connection unavailable');
                const body = await response.json();
                if (body.service !== 'soa-usage-quota' || body.version !== 1 || !body.data?.claude || !body.data?.codex) {
                    throw new Error('Invalid quota service response');
                }
                if (!this._destroyed) {
                    this._quota = body.data; this._quotaFresh = true;
                    this._codexCosts = body.costs?.codex || null;
                    this._acceptAccounts(body);
                }
            } catch (_) { if (!this._destroyed) this._quotaFresh = false; }
            finally {
                clearTimeout(timeout); this._controllers.delete(controller);
                if (!this._destroyed) this._paintUsage();
            }
        })();
        this._requests.quota = pending;
        try { await pending; } finally { if (this._requests.quota === pending) delete this._requests.quota; }
    }

    _paintUsage() {
        if (!this.body.contains(this._dials)) this._mountStructure();
        this._paintCodexPresence();
        if (this._accountsData) {
            if (!this._quotaFresh) this._accountPanel.setOffline();
            for (const provider of ['claude', 'codex']) this._accountPanel.setActivity(provider, this[`_${provider}`], provider === 'codex' ? this._codexCosts : null);
        }
        this._paintClaudeCard(); this._paintCodexCard();
        for (const key of this._extraCards.keys()) this._paintQuotaCard(key);
        if (this._accountsData) for (const key of Object.keys(this._cards)) this._paintAccountState(key);
        this._paintDetail();
        this._health.hidden = this._quotaFresh;
        this._health.textContent = this._quotaAt == null ? 'Connecting' : 'Retrying';
        this._pulseEl.title = 'Claude: latest API response. Codex: checked every 15 seconds. Screen refreshes every 2.5 seconds.';
        this.root.dataset.usageStatus = this._quotaFresh ? 'ok' : 'waiting';
    }

    destroy() {
        super.destroy();
        for (const controller of this._controllers) controller.abort();
        this._accountPanel?.destroy();
        window.removeEventListener('online', this._online);
    }

    _resetText(w) {
        if (!Number.isFinite(w?.resetsAt) || w.resetsAt <= 0) return 'Reset not reported';
        const left = w.resetsAt - Date.now();
        return left > 0 ? `Resets in ${_fmtDur(left)}` : 'Awaiting reset update';
    }

    _age(ts) {
        if (!Number.isFinite(ts) || ts <= 0 || ts > Date.now() + 5000) return null;
        const seconds = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        return seconds < 5 ? 'just now' : seconds < 60 ? `${seconds}s ago` : `${_fmtDur(seconds * 1000)} ago`;
    }

    _limitCurrent(w) {
        // resetsAt null = the provider reports the window with nothing in it yet.
        return Number.isFinite(w?.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 &&
            (w.resetsAt == null || w.resetsAt > Date.now());
    }

    _note(text) { this.body.replaceChildren($el('div', { class: 'widget-note', text })); }

    _paintClaudeCard() { this._paintQuotaCard('claude'); }
    _paintCodexCard() { this._paintQuotaCard('codex'); }

    _paintQuotaCard(src) {
        const card = this._cards[src], data = this._quota[src];
        const labels = [];
        const connected = this._quotaFresh;
        const unavailable = !connected || data?.status === 'unavailable';
        const layout = card.layout = this._cardLayout(src);
        card.gauge.dataset.layout = layout;
        card.el.dataset.layout = layout;
        let anyStale = false;
        for (const [key, metric] of Object.entries(card.metrics)) {
            // A retired session window is not drawn, listed or announced: there
            // is no 5-hour limit left to report on.
            const gone = key === 'session' && layout === 'single';
            metric.detail.hidden = gone;
            if (gone) {
                this._setRing(metric, null, false);
                metric.sample.hidden = true;
                metric.el.classList.remove('stale');
                metric.rings.a.g.classList.remove('stale');
                metric.el.title = '';
                continue;
            }
            const w = data?.windows?.[key], known = this._limitCurrent(w);
            const minutes = w?.windowMinutes;
            const label = key === 'weekly' ? (minutes && minutes !== 10080 ? `${minutes / 1440}-day` : 'Weekly') :
                (minutes && minutes !== 300 ? (minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`) : 'Session · 5h');
            const age = this._age(w?.updatedAt || data?.updatedAt);
            const stale = known && (unavailable || !age || Date.now() - (w.updatedAt || data.updatedAt) > 300000);
            anyStale ||= stale;
            const duration = minutes || (key === 'weekly' ? 10080 : 300);
            metric.period.textContent = duration % 1440 === 0 ? `${duration / 1440}d` : duration % 60 === 0 ? `${duration / 60}h` : `${duration}m`;
            metric.big.textContent = known ? `${Math.round(w.usedPercent)}%` : '—';
            metric.detailLabel.textContent = label;
            metric.detailValue.textContent = metric.big.textContent;
            metric.cap.textContent = known ? this._resetText(w) : unavailable ? 'Unavailable' :
                data?.status === 'waiting' ? 'Awaiting report' : data?.windowStatus?.[key] === 'expired' || (Number.isFinite(w?.resetsAt) && w.resetsAt > 0 && w.resetsAt <= Date.now()) ? 'Awaiting update' : 'Not reported';
            metric.sample.textContent = stale ? `Cached · ${age || 'age unknown'}` : '';
            metric.sample.hidden = !stale;
            metric.el.classList.toggle('stale', stale);
            metric.rings.a.g.classList.toggle('stale', stale);
            const via = w?.source === 'claude-oauth-usage' ? 'from Anthropic' : w?.source === 'claude-code-statusline' ? 'from Claude Code' : '';
            const where = layout === 'single' ? 'the ring' : key === 'weekly' ? 'outer ring' : 'inner ring';
            metric.el.title = known ? `${label} (${where}): ${w.usedPercent.toFixed(1).replace(/\.0$/, '')}% used${via ? ', ' + via : ''}. Reported ${age || 'at an unknown time'}. ` +
                (w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : 'Reset time not reported.') :
                `${src === 'codex' ? 'Codex' : 'Claude'} does not report a current ${key === 'session' ? 'session' : 'weekly'} quota on this plan, ` +
                `so ${layout === 'single' ? 'the ring' : `the ${key === 'weekly' ? 'outer' : 'inner'} ring`} is empty. That is not zero usage or unlimited capacity.`;
            this._setRing(metric, known ? w.usedPercent : null, key === 'weekly');
            labels.push(`${label}: ${known ? Math.round(w.usedPercent) + ' percent used, ' + metric.cap.textContent : metric.cap.textContent}${stale ? ', ' + metric.sample.textContent : ''}`);
        }
        card.sample.textContent = !connected ? 'Offline' : data?.status === 'waiting' ? 'Waiting' : anyStale ? 'Cached' : '';
        card.sample.hidden = !card.sample.textContent;
        const next = Object.entries(data?.windows || {}).filter(([k, w]) => (k !== 'session' || layout === 'dual') &&
            card.metrics[k] && this._limitCurrent(w) && Number.isFinite(w.resetsAt))
            .sort((a, b) => a[1].resetsAt - b[1].resetsAt)[0];
        card.resetValue.textContent = next ? _fmtDur(next[1].resetsAt - Date.now()) : '—';
        card.resetWindow.textContent = next ? card.metrics[next[0]].period.textContent : '';
        this._paintProjection(card, data);
        card.reset.dataset.resetWindow = next?.[0] || '';
        card.reset.title = next ? `Next reset: ${next[0] === 'session' ? 'session' : 'weekly'} quota in ${card.resetValue.textContent}. ${new Date(next[1].resetsAt).toLocaleString()}` : 'Next reset time not reported.';
        card.reset.setAttribute('aria-label', card.reset.title);
        this._paintDrive(src);
        card.el.setAttribute('aria-label', `${card.name.textContent}. ${labels.join('. ')}. ` +
            `${card.burn.heading.textContent}: ${card.burn.value.textContent}${card.burn.unit.textContent}. ` +
            `${card.burn.chartTitle.textContent} ` +
            `${card.range.heading.textContent}: ${card.range.value.textContent}. ` +
            `${card.cost.heading.textContent}, estimated: ` +
            Object.entries(card.cost.cells).filter(([, c]) => !c.el.hidden).map(([k, c]) =>
                `${k === 'block' ? 'five hours' : k === 'today' ? 'today' : 'seven days'} ${c.v.textContent.replace('≈', 'about ')}`).join(', ') + '. ' +
            'Show usage details.');
    }

    _burnHistory(src) {
        const activity = this[`_${src}`];
        const series = activity?.series;
        const fresh = this[`_${src}Fresh`] && activity?.available !== false && activity?.hasData &&
            Number.isFinite(activity?.updatedAt) && Math.abs(Date.now() - activity.updatedAt) < 15000;
        const valid = fresh && Array.isArray(series) && series.length >= 1 && activity.seriesMinutes === series.length &&
            Number.isFinite(series.at(-1)) && series.at(-1) >= 0;
        return valid ? series.slice(-12).map(n => Number.isFinite(n) && n >= 0 ? n : null) : null;
    }

    // Both providers price local records. Account quota remains a separate,
    // official reading; API-equivalent dollars are never subscription charges.
    _costFor(src, activity) {
        const NONE = { block: null, today: null, week: null };
        if (src === 'codex') {
            const data = this._codexCosts, age = Date.now() - data?.updatedAt;
            const fresh = this._quotaFresh && data?.available && data.status === 'ready' &&
                data.basis === 'standard-api-equivalent' && Number.isFinite(age) && age >= -5000 && age <= 15000;
            const cells = { ...NONE }, partial = {}, details = {};
            const basis = 'Estimated USD at Standard API prices for tokens recorded on this device; not subscription charges.';
            const labels = { block: data?.blockBasis === 'quota-window' ? 'Current 5-hour quota window' : 'Last 5 hours',
                today: 'Today, since local midnight', week: 'Last 7 days' };
            for (const key of Object.keys(cells)) {
                const w = data?.windows?.[key];
                if (fresh && Number.isFinite(w?.cost) && w.cost >= 0) cells[key] = w.cost;
                partial[key] = !!w?.partial;
                details[key] = `${labels[key]}: ${cells[key] === null ? 'unavailable' : `≈${_fmtUsd(cells[key])}`}. ${basis}` +
                    (w?.unpriced ? ` ${w.unpriced} responses have no published rate or usable token count and are excluded (*).` : '') +
                    (data?.unreadableFiles ? ' Some local records could not be read (*).' : '');
            }
            return { heading: 'Cost', mode: 'grid', cells, partial, details,
                hot: cells.block !== null && cells.block >= HOT_COST.block,
                title: fresh ? basis : data?.status === 'indexing' ? 'Reading local Codex usage records…' : 'Codex cost data unavailable. Retrying.' };
        }
        const b = activity?.block, today = activity?.today, week = activity?.week;
        const live = !!(b && b.active && Number.isFinite(b.cost));
        const cells = {
            // Outside a live block the 5-hour figure is stale, not zero — say
            // nothing rather than imply the window was free.
            block: live ? b.cost : null,
            today: Number.isFinite(today?.cost) ? today.cost : null,
            week: Number.isFinite(week?.cost) ? week.cost : null,
        };
        if (cells.block === null && cells.today === null && cells.week === null) {
            return { heading: 'Cost', mode: 'grid', cells: NONE, hot: false,
                title: 'No usage records on this device yet, so there is nothing to price.' };
        }
        return {
            heading: 'Cost', mode: 'grid', cells, hot: live && b.cost >= HOT_COST.block,
            title: [
                'Estimated from the token records on this device at API list prices. This is NOT a bill — a subscription does not charge these amounts, and other devices are not counted.',
                !this._blockRowShown() ? '' :
                live ? `This 5-hour block: ≈${_fmtUsd(b.cost)}${Number.isFinite(b.projectedCost) ? `, on track for ≈${_fmtUsd(b.projectedCost)} by its reset` : ''}.`
                     : 'No 5-hour block is active right now, so 5H is blank.',
                Number.isFinite(today?.cost) ? `Today, since midnight: ≈${_fmtUsd(today.cost)}.` : '',
                Number.isFinite(week?.cost) ? `Last 7 days: ≈${_fmtUsd(week.cost)}.` : '',
            ].filter(Boolean).join(' '),
        };
    }

    _blockRowShown() {
        return this._cardLayout('claude') === 'dual' && (!this._codexSeen || this._cardLayout('codex') === 'dual');
    }

    _paintDrive(src) {
        const card = this._cards[src], activity = this[`_${src}`], quota = this._quota[src];
        // Each collector bucket covers one minute. The last bucket is the
        // live sixty-second rate, never a lifetime/block-average fallback.
        const history = this._burnHistory(src);
        const burn = _burnAvg(history);
        card.burn.value.textContent = burn === null ? '—' : `${activity.partialHistory && burn > 0 ? '≈' : ''}${_fmtTok(burn)}`;
        card.burn.unit.textContent = burn === null ? '' : ' tok/min';
        card.burn.el.title = burn === null ? 'Current token activity is unavailable.' :
            'Burn, 5-minute average: recorded tokens per minute over the last 5 minutes on this device. Includes input, output and cache tokens. Refreshes every 2.5 seconds as usage records arrive.' +
            (activity.partialHistory ? ' Some local history is incomplete; this rate is approximate.' : '');

        // A shared, zero-based scale makes equal-height bars comparable
        // across providers. Missing buckets remain gaps, never made-up zeros.
        const all = [this._burnHistory('claude'), this._burnHistory('codex')].flatMap(h => h || []).filter(n => n !== null);
        const peak = Math.max(0, ...all);
        const magnitude = 10 ** Math.floor(Math.log10(peak || 1));
        const ceiling = [1, 2, 5, 10].map(n => n * magnitude).find(n => n >= peak) || magnitude * 10;
        card.burn.chart.dataset.scale = String(ceiling);
        card.burn.chart.style.visibility = history ? '' : 'hidden';
        card.burn.chartTitle.textContent = history ? `${history.length} min · 1-min bars · shared scale 0–${_fmtTok(ceiling)} tok/min` : 'Burn history unavailable';
        card.burn.chart.setAttribute('aria-label', card.burn.chartTitle.textContent);
        card.burn.bars.forEach((bar, i) => {
            const n = history?.[i - (12 - history.length)] ?? null;
            const height = n === null ? 0 : 22 * n / ceiling;
            bar.setAttribute('height', String(height));
            bar.setAttribute('y', String(23 - height));
            bar.dataset.tokens = n === null ? '' : String(n);
        });

        const windows = this._quotaFresh && quota?.status !== 'unavailable' ? Object.entries(quota?.windows || {})
            .filter(([, w]) => this._limitCurrent(w) && this._age(w.updatedAt) && Date.now() - w.updatedAt <= 300000)
            .map(([key, w]) => ({ key, w, pace: quota.pace?.[key] })) : [];
        const usable = windows.filter(({ w, pace }) => pace?.updatedAt === w.updatedAt && Number.isFinite(pace?.remainingMs) && pace.remainingMs >= 0 &&
            ['limited', 'estimated', 'reset-first'].includes(pace.state));
        // Weekly is the primary guard ("never let the week run out"): Range
        // reads the weekly pace whenever there is one, and falls back to a
        // still-reported session window only when the weekly pace is missing.
        const layout = this._cardLayout(src);
        const candidates = usable.filter(({ key }) => key !== 'session' || layout === 'dual');
        const weeklyPace = candidates.find(({ key }) => key === 'weekly');
        const beforeReset = candidates.filter(({ pace }) => pace.state !== 'reset-first');
        const choice = weeklyPace || (beforeReset.length ? beforeReset : candidates).sort((a, b) => a.pace.remainingMs - b.pace.remainingMs)[0];
        const sessionFirst = choice?.key === 'weekly' && candidates.find(({ key, pace }) => key === 'session' &&
            ['limited', 'estimated'].includes(pace.state) && pace.remainingMs < choice.pace.remainingMs);
        const trend = !windows.length ? 'unknown' : windows.every(({ pace }) => pace?.state === 'steady') ? 'steady' : 'warming';
        card.range.heading.textContent = 'Range';
        card.range.value.textContent = '—';
        const rateLimited = quota?.official?.error === 'rate limited' ? 'The usage endpoint is rate limited' +
            (Number.isFinite(quota.official.retryAt) ? `; retrying at ${new Date(quota.official.retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '.') : '';
        card.range.el.title = !windows.length ? (rateLimited || 'No current quota reading is available to estimate range.') :
            trend === 'steady' ? 'The reported percentage has not moved. An unchanged percentage cannot establish unlimited range.' :
            'Range uses the last 10 minutes of official quota changes when readings are frequent, otherwise up to the last hour of readings, with at least 2 minutes of observations.' +
            (rateLimited ? ' ' + rateLimited : '');
        card.range.el.dataset.state = choice?.pace.state || trend;
        card.range.el.dataset.rangeWindow = choice?.key || '';
        if (choice) {
            const { key, w, pace } = choice;
            const windowName = key === 'weekly' ? 'Weekly' : w.windowMinutes === 300 ? '5h' : `${w.windowMinutes / 60}h`;
            card.range.value.textContent = pace.state === 'limited' ? 'At limit' : pace.state === 'reset-first' ? 'Reset first' :
                pace.remainingMs < 60000 ? '≈ <1m' : `≈ ${_fmtDur(pace.remainingMs)}`;
            card.range.el.title = pace.state === 'limited' ? `${windowName} quota is at 100% in the latest report.` :
                `${windowName} quota only. Estimated time to 100% at the recent pace, based on ${Math.round(pace.sampledMs / 60000)} minutes of official account readings. ` +
                (pace.state === 'reset-first' ? 'This quota resets before the projected limit.' : 'The estimate changes with your usage.') +
                (Number.isFinite(pace.percentPerHour) ? ` Recent consumption: ${pace.percentPerHour.toFixed(1)} percentage points/hour.` : '') +
                (sessionFirst ? ` The 5-hour session quota is on pace to run out sooner, in about ${_fmtDur(sessionFirst.pace.remainingMs)}.` : '');
        }

        const money = this._costFor(src, activity);
        // The 5-hour cost row exists only while every card on screen still has
        // a session window; otherwise it goes on BOTH cards, so the two drives
        // keep the same height side by side and TODAY carries the heading.
        const blockRow = this._blockRowShown();
        card.cost.cells.block.el.hidden = !blockRow;
        card.cost.cells.today.l.textContent = blockRow ? 'Today' : 'Cost today';
        card.cost.heading.textContent = money.heading;
        card.cost.el.title = money.title;
        card.cost.el.dataset.cost = money.mode;
        card.cost.single.textContent = money.single || '—';
        for (const [key, cell] of Object.entries(card.cost.cells)) {
            const n = money.cells[key];
            if (n === null || n === undefined) { _unroll(cell.v); cell.v.textContent = '—'; }
            else { const star = money.partial?.[key] ? '*' : ''; _roll(cell.v, [n], ([x]) => `≈${_fmtUsdTight(x)}${star}`); }
            cell.el.title = money.details?.[key] || money.title;
            cell.el.classList.toggle('unknown', n === null || n === undefined);
            // Same threshold the push watchdog and the TOP SESSIONS highlight
            // use, so all three agree on "leaning hard on the model".
            // With no 5-hour row the day carries the warning instead, at the
            // daily threshold ($60) the same alerter and TOP SESSIONS use.
            cell.el.dataset.state = key === 'block' && money.hot ? 'hot' :
                key === 'today' && !blockRow && Number.isFinite(n) && n >= HOT_COST.today ? 'hot' : '';
        }
    }

    // ── the detail panel (one source at a time) ────────────────────────
    _paintDetail() {
        if (!this._open || this._detail.inert) return;
        if (this._extraCards.has(this._open)) {
            const q = this._quota[this._open];
            this._detail.dataset.scope = 'account';
            this._status.textContent = !this._quotaFresh ? 'Offline · cached data' : q?.status === 'ready' ? '' : 'Waiting for usage';
            return;
        }
        this._detail.dataset.scope = '';
        const fresh = this._open === 'codex' ? this._codexFresh : this._claudeFresh;
        this._status.textContent = fresh ? '' : 'Offline · cached data';
        if (this._open === 'codex') { this._renderCodex(this._codex); return; }
        if (this._claude) this._render(this._claude);
    }

    _render(d) {
        const b = d.block || {};
        this._legA.l.textContent = 'QUOTA SOURCE';
        this._legB.l.textContent = '7-DAY TOKENS';
        this._legC.l.textContent = 'LOCAL WINDOW';
        // No 5-hour limit any more: the local 5h block is no longer a window
        // anything stops at, so the detail drops it and leads with the day.
        const noBlock = this._cardLayout('claude') === 'single';
        this._legC.row.style.display = noBlock ? 'none' : '';
        this._legB.row.style.display = '';
        this._reset.textContent = 'Claude Code · official';
        this._reset.classList.remove('warn');
        if (noBlock) {
            this._legC.v.textContent = '—';
            const t = d.today || {};
            if (d.hasData) _roll(this._sub, [t.tokens?.total, t.cost], ([tok, c]) => `Local activity today: ${_fmtTok(tok)} ${tr('widget.claude.tok')} · ≈${_fmtUsd(c)}`);
            else { _unroll(this._sub); this._sub.textContent = tr('widget.claude.no_data'); }
            _roll(this._burn.v, [_burnAvg(this._burnHistory('claude')) ?? 0], ([x]) => `${_fmtTok(x)} ${tr('widget.claude.tokmin')}`);
        } else if (b.active) {
            this._legC.v.textContent = `Ends in ${_fmtDur(b.remainingMs)}`;
            _roll(this._sub, [b.tokens?.total, b.requests || 0, b.cost], ([tok, rq, c]) => `Local 5h activity: ${_fmtTok(tok)} ${tr('widget.claude.tok')} · ${Math.round(rq)} ${tr('widget.claude.req')} · ≈${_fmtUsd(c)}`);
            const recent = Date.now() - (b.lastTs || 0) < 10 * 60000;
            _roll(this._burn.v, [_burnAvg(this._burnHistory('claude')) ?? (recent ? b.burnRatePerMin : 0)], ([x]) => `${_fmtTok(x)} ${tr('widget.claude.tokmin')}`);
        } else {
            this._legC.v.textContent = '—';
            _unroll(this._sub); this._sub.textContent = d.hasData ? tr('widget.claude.window_reset') : tr('widget.claude.no_data');
            _roll(this._burn.v, [0], () => '0 ' + tr('widget.claude.tokmin'));
        }
        const wk = d.week || {};
        const wkCost = wk.cost || 0;
        const wkTok = wk.tokens?.total;
        if (Number.isFinite(wkTok)) _roll(this._weekPct, [wkTok], ([x]) => Math.round(x).toLocaleString('en-US'));
        else { _unroll(this._weekPct); this._weekPct.textContent = 'Not reported'; }
        this._weekPct.classList.remove('warn');
        _roll(this._weekSub, [wkCost], ([c]) => `7-day API estimate: ≈${_fmtUsd(c)}`);
        this._weekSub.style.display = '';
        const today = d.today || { tokens: { total: 0 }, cost: 0 };
        _roll(this._today.v, [today.tokens?.total, today.cost], ([tok, c]) => `${_fmtTok(tok)} · ≈${_fmtUsd(c)}`);
        const top = (d.models || [])[0];
        if (top && top.tokens > 0) {
            const totAll = (d.models || []).reduce((s, m) => s + m.tokens, 0) || 1;
            const share = Math.round((top.tokens / totAll) * 100);
            this._model.v.textContent = `${top.tier} ${share}%`;
        } else {
            this._model.v.textContent = '—';
        }
        this._renderSessions(d);
        this._series = (d.series || []).slice(-30);
        this._paintSpark();
    }

    // Top sessions by estimated cost — in the live 5h window while one is
    // active, else today. Subagent usage is already folded into its parent
    // session server-side, so an agent-heavy session shows its whole bill.
    _renderSessions(d) {
        // Weekly-only accounts rank by TODAY: a 5h block is not a limit there.
        const scope = d.sessionScope === 'block' && this._cardLayout('claude') === 'dual' ? 'block' : 'today';
        const rows = (d.sessions || [])
            .map(s => ({ s, sc: (scope === 'block' ? s.block : s.today) || {} }))
            .filter(x => x.sc.tok > 0)
            .slice(0, 6);
        if (!rows.length) {
            this._sessHead.style.display = 'none';
            this._sessList.style.display = 'none';
            this._sessList.replaceChildren();
            return;
        }
        this._sessHead.style.display = '';
        this._sessList.style.display = '';
        this._sessHead.textContent = 'TOP SESSIONS · ' + (scope === 'block' ? '5H' : 'TODAY');
        this._sessList.replaceChildren(...rows.map(({ s, sc }) => {
            // "project · first-slug-word" tells same-project sessions apart
            // without eating the row ("soa-web · keen" vs "soa-web · noble").
            const slugBit = s.slug ? s.slug.split('-')[0] : (s.shortId || '').slice(0, 4);
            const label = (s.project || '?') + (slugBit ? ' · ' + slugBit : '');
            const b = s.block || {}, t = s.today || {};
            // Flag a session leaning hard on the model — same per-session
            // thresholds as the soa-usage-alert push watchdog (block $20 / today
            // $60), so the dashboard and the phone alert agree on "too much".
            const hot = (sc.cost || 0) >= (scope === 'block' ? HOT_COST.block : HOT_COST.today);
            const tip = [
                (s.project || '?') + ' — ' + (s.slug || s.shortId || ''),
                this._cardLayout('claude') === 'single' ? '' : `5h window: ${_fmtTok(b.tok)} tok · ≈${_fmtUsd(b.cost)} · ${b.req || 0} req`,
                `today: ${_fmtTok(t.tok)} tok · ≈${_fmtUsd(t.cost)} · ${t.req || 0} req`,
            ];
            if (t.subCost > 0.01) tip.push(`of which subagents today: ≈${_fmtUsd(t.subCost)}`);
            if (hot) tip.push(`⚠ heavy this ${scope === 'block' ? '5h block' : 'day'} — the token-usage alerter has flagged this session`);
            return $el('div', { class: 'claude-sess-row' + (hot ? ' hot' : ''), title: tip.filter(Boolean).join('\n') }, [
                $el('span', { class: 'claude-sess-name', text: (hot ? '⚠ ' : '') + label }),
                $el('span', { class: 'claude-sess-val', text: `${_fmtTok(sc.tok)} · ≈${_fmtUsd(sc.cost)}` }),
            ]);
        }));
    }

    // ── CODEX ───────────────────────────────────────────────────────────
    //
    // The limit windows are those reported by Codex. A plan with one window
    // only shows that window; an absent limit is never drawn as zero. The transcripts
    // carry a running per-thread total, so a day is one subtraction rather
    // than a sum over records nobody read. What is missing is money,
    // deliberately: there is no published rate for the model this runs, and a
    // made-up one in a column labelled "≈" would be worse than an empty column.
    _renderCodex(d) {
        if (!d || !d.available) {
            this._legA.l.textContent = 'CODEX'; this._reset.textContent = tr('widget.usage.codex_none');
            this._legB.row.style.display = 'none';
            this._legC.row.style.display = 'none';
            this._legC.v.textContent = '—';
            _unroll(this._sub); this._sub.textContent = '—'; this._weekSub.style.display = 'none';
            _unroll(this._burn.v); _unroll(this._today.v); this._burn.v.textContent = '—'; this._today.v.textContent = '—'; this._model.v.textContent = '—';
            this._renderCodexSessions({ sessions: [] });
            this._series = new Array(30).fill(0); this._paintSpark();
            return;
        }
        this._legA.l.textContent = 'QUOTA SOURCE';
        this._reset.textContent = 'Codex · official';
        this._reset.classList.remove('warn');
        this._legB.row.style.display = 'none';
        this._legC.row.style.display = 'none';
        const cq = this._quota.codex;
        _unroll(this._sub);
        this._sub.textContent = this._cardLayout('codex') === 'single'
            ? 'Codex reports a weekly quota only. It refreshes every 15 seconds; token activity below comes from local logs.'
            : (this._quotaFresh && cq?.available && !cq.windows?.session && cq.windows?.weekly)
            ? 'Codex has supplied only weekly usage. Its five-hour quota is not currently available. This does not mean zero usage or unlimited capacity.'
            : 'Account quotas refresh every 15 seconds through Codex. Token activity below comes from local logs.';
        this._weekSub.style.display = 'none';
        _roll(this._burn.v, [_burnAvg(this._burnHistory('codex')) ?? d.burnRatePerMin], ([x]) => `${_fmtTok(x)} ${tr('widget.claude.tokmin')}`);
        // Tokens in, tokens out — both exact, both from the cumulative
        // counters. Not a request count: see requestsSeen in codexUsage.js for
        // why there isn't an honest one to put here.
        const today = (d.today && d.today.tokens) || { total: 0, output: 0 };
        _roll(this._today.v, [today.total, today.output], ([tot, out]) => `${_fmtTok(tot)} · ${_fmtTok(out)} out`);
        const top = (d.models || [])[0];
        this._model.v.textContent = top ? top.name : '—';
        this._renderCodexSessions(d);
        this._series = (d.series || []).slice(-30);
        this._paintSpark();
    }

    _renderCodexSessions(d) {
        // A day with nothing on it still has sessions worth naming, so the
        // column follows whichever scope actually has numbers in it — and once
        // it is TODAY, a row with nothing today is not a top session.
        const all = (d.sessions || []).filter(s => s.today.tok > 0 || s.total.tok > 0);
        const anyToday = all.some(s => s.today.tok > 0);
        const rows = (anyToday ? all.filter(s => s.today.tok > 0) : all).slice(0, 6);
        if (!rows.length) {
            this._sessHead.style.display = 'none';
            this._sessList.style.display = 'none';
            this._sessList.replaceChildren();
            return;
        }
        this._sessHead.style.display = '';
        this._sessList.style.display = '';
        this._sessHead.textContent = 'TOP SESSIONS · ' + (anyToday ? 'TODAY' : tr('widget.usage.total'));
        this._sessList.replaceChildren(...rows.map(s => {
            const label = (s.project || '?') + ' · ' + (s.shortId || '?');
            const tok = anyToday ? s.today.tok : s.total.tok;
            const tip = [
                (s.project || '?') + ' — ' + (s.model || '?'),
                `today: ${_fmtTok(s.today.tok)} tok · ${_fmtTok(s.today.out)} out · ${_fmtTok(s.today.cached)} cached`,
                `thread total: ${_fmtTok(s.total.tok)} tok · ${_fmtTok(s.total.out)} out`,
            ];
            if (s.ctxPct != null) tip.push(`context: ${_fmtTok(s.ctxTokens)} (${s.ctxPct}% of the window)`);
            if (d.partialHistory) tip.push(tr('widget.usage.codex_partial'));
            return $el('div', { class: 'claude-sess-row' + (s.ctxPct >= 85 ? ' hot' : ''), title: tip.join('\n') }, [
                $el('span', { class: 'claude-sess-name', text: label }),
                $el('span', {
                    class: 'claude-sess-val',
                    text: _fmtTok(tok) + (s.ctxPct != null ? ` · ${s.ctxPct}% ${tr('widget.usage.ctx')}` : ''),
                }),
            ]);
        }));
    }

    onLangChange() {
        for (const [k, c] of Object.entries(this._cards)) c.name.textContent = tr('widget.usage.src_' + k);
        if (this._claudeFresh) this._paintClaudeCard(this._claude);
        if (this._codexFresh && this._codexSeen) this._paintCodexCard(this._codex);
        this._paintDetail();
    }

    _paintSpark() {
        const c = this._spark, ctx = c.getContext('2d');
        const w = c.width, h = c.height;
        ctx.clearRect(0, 0, w, h);
        const n = this._series.length;
        if (n < 2) return;
        const max = Math.max(1, ...this._series);
        // Filled area + line, Tron accent.
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
            const x = (i / (n - 1)) * w;
            const y = h - (this._series[i] / max) * (h - 3) - 1.5;
            i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        const acc = accentRGB();
        ctx.strokeStyle = `rgba(${acc}, 0.9)`;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath();
        ctx.fillStyle = `rgba(${acc}, 0.12)`;
        ctx.fill();
    }
}

// ── SYSINFO ──────────────────────────────────────────────────────────────
class SysInfoWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.system', parent, intervalMs: 5000 });
        this._bootAt = Date.now();
    }
    async tick() {
        if (isSandbox()) { this._renderSandbox(); return; }
        try {
            const { data } = await jget('/api/sys');
            this.setRows([
                ['HOST', data.hostname],
                ['USER', data.userInfo],
                ['OS', `${data.platform} ${data.arch}`],
                ['UPTIME', fmtUptime(data.uptime)],
            ]);
        } catch (e) { this.setRows([['ERR', e.message]]); }
    }
    _renderSandbox() {
        const nav = navigator || {};
        const ua = nav.userAgent || '';
        const browser = /(Firefox|Edg|Chrome|Safari)\/[\d.]+/.exec(ua.replace(/Chrome\S+ Safari/, 'Chrome'));
        const platform = nav.platform || tr('widget.sandbox.unknown');
        const sessS = Math.floor((Date.now() - this._bootAt) / 1000);
        this.setRows([
            ['HOST', location.host || '—'],
            ['ENGINE', 'browser'],
            ['PLATFORM', platform],
            ['AGENT', browser ? browser[0] : '—'],
            ['SESSION', fmtUptime(sessS)],
        ]);
    }
}

// ── CPU ──────────────────────────────────────────────────────────────────
class CpuInfoWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.cpu', parent, intervalMs: 4000 });
    }
    async tick() {
        if (isSandbox()) { this._renderSandbox(); return; }
        try {
            const { data } = await jget('/api/cpu');
            this.setRows([
                ['MODEL', (data.model || '').replace(/\s+\(R\)|\(TM\)/g, '').slice(0, 24)],
                ['CORES', data.cores],
                ['LOAD-1m', data.loadavg[0].toFixed(2)],
                ['LOAD-5m', data.loadavg[1].toFixed(2)],
            ]);
        } catch (e) { this.setRows([['ERR', e.message]]); }
    }
    _renderSandbox() {
        const cores = (navigator && navigator.hardwareConcurrency) || null;
        this.setRows([
            ['CORES', cores == null ? '—' : cores],
            ['MODEL', tr('widget.sandbox.locked')],
            ['LOAD', tr('widget.sandbox.locked')],
        ]);
    }
}

// ── RAM ──────────────────────────────────────────────────────────────────
class RamWatcherWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.memory', parent, intervalMs: 2500 });
        // Two segments: real memory in use, then reclaimable file cache behind it.
        // One bar at 98% told the old story; this one shows why that was wrong.
        this._bar = $el('div', { class: 'bar bar-split' }, [
            $el('span', { class: 'bar-fill' }),
            $el('span', { class: 'bar-cache' }),
        ]);
        this.body.appendChild(this._bar);
    }
    async tick() {
        if (isSandbox()) { this._renderSandbox(); return; }
        try {
            const { data } = await jget('/api/ram');
            const cachePct = data.total > 0 ? (data.cached / data.total) * 100 : 0;
            this._bar.querySelector('.bar-fill').style.width = `${data.usedPct}%`;
            this._bar.querySelector('.bar-cache').style.width = `${cachePct}%`;
            // Pressure is the kernel's own verdict and the only row worth
            // alarming on — a full-looking bar with normal pressure is healthy.
            const pressure = data.pressure || 'unknown';
            const rows = [
                ['USED', fmtBytes(data.used)],
                ['CACHED', fmtBytes(data.cached)],
                ['TOTAL', fmtBytes(data.total)],
                ['LOAD', `${data.usedPct.toFixed(1)}%`, data.usedPct > 90 ? 'warn' : ''],
            ];
            if (data.swapUsed > 0) rows.push(['SWAP', fmtBytes(data.swapUsed), 'warn']);
            if (pressure !== 'unknown') rows.push(['PRESSURE', pressure.toUpperCase(), pressure === 'normal' ? '' : 'warn']);
            this.setRows(rows);
            this.body.appendChild(this._bar);
        } catch (e) { this.setRows([['ERR', e.message]]); }
    }
    _renderSandbox() {
        // performance.memory is Chromium-only but gives a real JS-heap size;
        // navigator.deviceMemory is a coarse GB-bucket, also Chromium/Edge.
        // When neither exists (Safari/Firefox) we just show the device tier.
        const dm = (navigator && navigator.deviceMemory) ? navigator.deviceMemory * 1024 * 1024 * 1024 : null;
        const pm = performance && performance.memory ? performance.memory : null;
        const used = pm ? pm.usedJSHeapSize : null;
        const total = pm ? pm.jsHeapSizeLimit : (dm || null);
        const pct = (used && total) ? (used / total) * 100 : null;
        if (pct != null) this._bar.querySelector('.bar-fill').style.width = `${Math.min(100, pct)}%`;
        else this._bar.querySelector('.bar-fill').style.width = '0%';
        this.setRows([
            ['HEAP', used == null ? '—' : fmtBytes(used)],
            ['LIMIT', total == null ? '—' : fmtBytes(total)],
            ['DEVICE', dm == null ? '—' : fmtBytes(dm)],
            ['LOAD', pct == null ? '—' : `${pct.toFixed(1)}%`, pct > 85 ? 'warn' : ''],
        ]);
        this.body.appendChild(this._bar);
    }
}

// ── NETSTAT ──────────────────────────────────────────────────────────────
// Runtimes a person runs a dev server in. The discriminator is deliberately a
// POSITIVE list rather than a blocklist of noise: what you want from this panel
// is "the thing I am building, so I can look at it", and that set is small and
// stable, while the set of background daemons that happen to hold a socket is
// neither. Everything else is still reachable — it is just behind a count
// instead of in front of it.
const DEV_RUNTIMES = new Set([
    'node', 'bun', 'deno', 'python', 'python3', 'ruby', 'php', 'java', 'dotnet',
    'go', 'rails', 'puma', 'gunicorn', 'uvicorn', 'vite', 'next-server', 'caddy', 'nginx',
]);
// Above this, macOS is handing out ephemeral source ports. A process holding
// one is almost never something you would browse to, whatever runtime it is.
const EPHEMERAL_MIN = 32768;
const isDevPort = (p) => DEV_RUNTIMES.has(String(p.process || '').toLowerCase())
    && Number(p.port) < EPHEMERAL_MIN;

/**
 * Collapse a worker pool into one row.
 *
 * A dev tool that forks twelve workers takes twelve consecutive ports, and
 * listing them individually is twelve rows saying the same thing — on this
 * machine that was :4491 through :4502, all bun, half the list. A run of three
 * or more consecutive ports from one process is one fact: that tool is running.
 * Two adjacent ports are not a pool, they are two servers, so they stay apart.
 */
function groupPorts(ports) {
    const sorted = ports.slice().sort((a, b) => a.port - b.port);
    const out = [];
    for (let i = 0; i < sorted.length;) {
        let j = i;
        // A gap of one is still the same pool: a worker that started when the
        // port it wanted was already taken leaves a hole, and :4491–:4499 plus
        // :4501–:4502 is one tool, not three.
        while (j + 1 < sorted.length
            && sorted[j + 1].process === sorted[i].process
            && sorted[j + 1].port - sorted[j].port <= 2) j++;
        const run = j - i + 1;
        if (run >= 3) out.push({ ...sorted[i], through: sorted[j].port, count: run });
        else for (let k = i; k <= j; k++) out.push(sorted[k]);
        i = j + 1;
    }
    return out;
}

class NetStatWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.network', parent, intervalMs: 8000 });
        // Was its own widget: a flat cloud of every listening socket on the
        // machine, 37 chips deep, with the dev server you actually wanted to
        // open sitting between Spotify and rapportd. Addresses and the things
        // listening on them are one subject, so they are one panel now — and
        // the list is ranked rather than exhaustive.
        this._showAll = false;
        this._conflict = null;
    }

    async tick() {
        if (isSandbox()) { this._renderSandbox(); return; }
        let addrs = [], ports = null;
        try {
            const { data } = await jget('/api/net');
            addrs = (data || []).filter(a => a.family === 'IPv4' || a.family === 4).slice(0, 4);
        } catch (e) { this.setRows([['ERR', e.message]]); return; }
        // Ports are a bonus on top of the addresses: if the scan fails the panel
        // still does the job it did before.
        try { const r = await jget('/api/ports'); ports = r.data; } catch (_) { ports = null; }
        this._render(addrs, ports);
    }

    _render(addrs, data) {
        this.body.replaceChildren();
        // Same row markup setRows() builds, appended rather than replacing, so
        // the addresses and the listeners share one body.
        const kv = (k, v) => $el('div', { class: 'kv' }, [
            $el('span', { class: 'k', text: k }),
            $el('span', { class: 'v', text: v }),
        ]);
        if (!addrs.length) this.body.appendChild(kv('NET', tr('widget.net.empty')));
        for (const a of addrs) this.body.appendChild(kv(a.name.toUpperCase().slice(0, 6), a.address));
        if (!data || !Array.isArray(data.ports)) return;

        this._conflict = data.conflict || null;
        const dev = groupPorts(data.ports.filter(isDevPort));
        const other = data.ports.filter(p => !isDevPort(p));
        const shown = this._showAll ? groupPorts(data.ports) : dev;

        // One header line that says what is here, so the count is information
        // rather than the headline a wall of chips used to make it.
        this.body.appendChild($el('div', { class: 'net-sub' }, [
            $el('span', { class: 'net-sub-k', text: 'LISTENING' }),
            $el('span', { class: 'net-sub-v', text: `${dev.length} dev · ${other.length} other` }),
            // dev.length counts ROWS, not sockets — a collapsed pool is one
            // thing running, which is what the number is there to say.
        ]));

        const list = $el('div', { class: 'port-scan-list' });
        if (!shown.length) {
            list.appendChild($el('div', { class: 'kv', text: 'no dev servers listening' }));
        }
        for (const p of shown) {
            const conflict = data.conflict && p.pid === data.conflict.pid && p.port === data.conflict.port;
            // The port this dashboard is served from is the one entry that is
            // never worth opening, and the most confusing to click by mistake.
            const mine = String(p.port) === String(location.port || '');
            list.appendChild($el('button', {
                class: 'port-scan-row' + (conflict ? ' warn' : '') + (mine ? ' self' : ''),
                type: 'button',
                title: mine ? 'This dashboard' : `Open localhost:${p.port} (${p.process}) in the preview`,
                text: p.through
                    ? `:${p.port}–:${p.through} — ${p.process} · ${p.count} workers`
                    : `:${p.port} — ${p.process}` + (mine ? ' · this dashboard' : ''),
                onclick: async () => {
                    if (mine) return;
                    try {
                        const wp = await import('/assets/previewPanel.js?v=google-signin-20261225');
                        wp.openPreviewModal(window.__SOA_WEB__._shell, String(p.port));
                    } catch (_) {}
                },
            }));
        }
        this.body.appendChild(list);

        // The rest is one line, not thirty. Expanding is one click and it stays
        // expanded across ticks, so nobody has to fight the 8s refresh.
        if (other.length) {
            this.body.appendChild($el('button', {
                class: 'net-more', type: 'button',
                text: this._showAll
                    ? `hide ${other.length} system listeners`
                    : `show ${other.length} system listeners`,
                onclick: () => { this._showAll = !this._showAll; this._render(addrs, data); },
            }));
        }

        if (data.conflict) {
            this.body.appendChild($el('div', { class: 'port-actions' }, [
                $el('button', {
                    class: 'port-btn port-btn-kill',
                    text: `KILL :${data.conflict.port} (${data.conflict.process})`,
                    onclick: () => this._kill(data.conflict.pid),
                }),
            ]));
        }
    }

    async _kill(pid) {
        try { await jpost('/api/ports/kill', { pid }); this.tick(); }
        catch (e) { this.body.appendChild($el('div', { class: 'port-err', text: e.message })); }
    }

    _renderSandbox() {
        const conn = (navigator && (navigator.connection || navigator.mozConnection || navigator.webkitConnection)) || null;
        const online = typeof navigator.onLine === 'boolean' ? navigator.onLine : null;
        const rows = [
            ['STATE', online == null ? '—' : (online ? 'online' : 'offline'), online === false ? 'warn' : ''],
        ];
        if (conn) {
            if (conn.effectiveType) rows.push(['TYPE', conn.effectiveType.toUpperCase()]);
            if (typeof conn.downlink === 'number') rows.push(['DOWN', `${conn.downlink.toFixed(1)} Mbps`]);
            if (typeof conn.rtt === 'number') rows.push(['RTT', `${conn.rtt} ms`]);
            if (typeof conn.saveData === 'boolean') rows.push(['SAVER', conn.saveData ? 'on' : 'off']);
        } else {
            rows.push(['INFO', tr('widget.sandbox.locked')]);
        }
        this.setRows(rows);
    }
}

class NetChartWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.net_chart', parent, intervalMs: 2000 });
        this._samples = new Array(60).fill(0);
        this._canvas = $el('canvas', { class: 'netchart-canvas', width: 240, height: 60 });
        this._legend = $el('div', { class: 'netchart-legend' });
        this.body.append(this._canvas, this._legend);
        this._lastPingMs = null;
    }
    onLangChange() { this._repaint(this._samples[this._samples.length - 1] || 0); }
    async tick() {
        const started = performance.now();
        let ok = false;
        const probeUrl = isSandbox()
            ? ('/assets/favicon.svg?probe=' + Math.floor(Date.now() / 1000))
            : api('/api/ping');
        try {
            const r = await fetch(probeUrl, { credentials: 'include', cache: 'no-store' });
            ok = r.ok;
        } catch (_) { ok = false; }
        const rtt = performance.now() - started;
        const v = ok ? Math.max(1, 200 - Math.min(200, rtt)) : 0;
        this._samples.push(v);
        if (this._samples.length > 60) this._samples.shift();
        this._repaint(rtt);
    }
    _repaint(rtt) {
        const c = this._canvas;
        const ctx = c.getContext('2d');
        const w = c.width, h = c.height;
        ctx.clearRect(0, 0, w, h);
        const acc = accentRGB();
        ctx.strokeStyle = `rgba(${acc}, 0.9)`;
        ctx.fillStyle = `rgba(${acc}, 0.15)`;
        ctx.lineWidth = 1.5;
        const n = this._samples.length;
        const max = Math.max(1, ...this._samples);
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
            const x = (i / (n - 1)) * w;
            const y = h - (this._samples[i] / max) * (h - 4) - 2;
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath(); ctx.fill();
        const rttLabel = rtt ? `${rtt.toFixed(0)} ms` : '—';
        this._legend.textContent = `RTT ${rttLabel}`;
    }
}

class AutoPilotWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.autopilot', parent, intervalMs: 5000 });
    }
    async tick() {
        if (isSandbox()) { this.setRows([['STATUS', 'N/A']]); return; }
        try {
            const data = await jget('/api/autopilot');
            const rows = [];
            const paused = data.paused;
            rows.push(['STATUS', paused ? 'PAUSED' : 'ACTIVE']);
            const active = (data.schedules || []).filter(s => s.enabled);
            rows.push(['SCHEDULES', `${active.length} active`]);
            for (const s of active.slice(0, 3)) {
                const sec = Math.max(0, Math.round((s.intervalMs - (Date.now() - s.lastFired)) / 1000));
                rows.push([`  TAB ${s.tabId}`, `${sec}s`]);
            }
            if (data.orchestrator && data.orchestrator.enabled) {
                rows.push(['ORCHESTRATOR', 'ON']);
            }
            this.setRows(rows);
            this._renderActions(paused);
        } catch (_) {
            this.setRows([['STATUS', 'offline']]);
        }
    }
    _renderActions(paused) {
        let actions = this.body.querySelector('.autopilot-actions');
        if (!actions) {
            actions = $el('div', { class: 'autopilot-actions' });
            this.body.appendChild(actions);
        }
        actions.replaceChildren(
            $el('button', {
                class: 'port-btn',
                text: paused ? 'RESUME' : 'PAUSE',
                onclick: () => this._toggle(paused),
            })
        );
    }
    async _toggle(currentlyPaused) {
        try {
            await jpost(currentlyPaused ? '/api/autopilot/resume' : '/api/autopilot/pause', {});
            this.tick();
        } catch (_) {}
    }
}

// ── DEVICE STATUS ────────────────────────────────────────────────────────
class DeviceStatusWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.section.power', parent, intervalMs: 10_000 });
    }
    async tick() {
        if (isSandbox()) { this._renderSandbox(); return; }
        try {
            const { data } = await jget('/api/device');
            const rows = [
                ['ONLINE', data.online ? 'yes' : 'no', data.online ? '' : 'warn'],
            ];
            if (data.battery != null) {
                const pct = `${data.battery}%`;
                rows.push(['BATTERY', data.charging ? `${pct} ↑` : pct, data.battery < 20 ? 'warn' : '']);
            }
            if (data.batteryHealth != null) rows.push(['BAT HEALTH', `${data.batteryHealth}%`, data.batteryHealth < 80 ? 'warn' : '']);
            if (data.batteryCycles != null) rows.push(['CYCLES', data.batteryCycles]);
            // Thermals live in SYSTEM HEALTH, with their trend and history.
            this.setRows(rows);
        } catch (e) { this.setRows([['ERR', e.message]]); }
    }
    _renderSandbox() {
        const conn = navigator && (navigator.connection || navigator.mozConnection || navigator.webkitConnection);
        const rows = [
            ['ONLINE', navigator.onLine ? 'yes' : 'no', navigator.onLine ? '' : 'warn'],
        ];
        if (conn && conn.effectiveType) rows.push(['TYPE', conn.effectiveType.toUpperCase()]);
        const bat = navigator.getBattery ? null : undefined;
        if (bat === null) {
            navigator.getBattery().then(b => {
                this.setRows([
                    ...rows,
                    ['BATTERY', `${Math.round(b.level * 100)}%${b.charging ? ' ↑' : ''}`, b.level < 0.2 ? 'warn' : ''],
                ]);
            }).catch(() => this.setRows(rows));
            return;
        }
        this.setRows(rows);
    }
}

// ── GIT COMMITS ──────────────────────────────────────────────────────────
class GitCommitsWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.commits', parent, intervalMs: 30_000 });
    }
    async tick() {
        if (isSandbox()) { this.setRows([['GIT', tr('widget.sandbox.backend_needed')]]); return; }
        try {
            const { data } = await jget('/api/git?limit=6');
            if (!data.ok) { this.setRows([['GIT', data.error || tr('widget.git.unavailable')]]); return; }
            const rows = data.commits.map(c => [c.hash, c.subject.slice(0, 36)]);
            if (!rows.length) rows.push(['GIT', tr('widget.git.empty')]);
            this.setRows(rows);
        } catch (e) { this.setRows([['ERR', e.message]]); }
    }
}

// ── MOBILE QR ────────────────────────────────────────────────────────────
class MobileQRWidget extends Widget {
    constructor({ parent, audio }) {
        // Poll every 6s so when the server brings up the Cloudflare tunnel
        // automatically (SOA_WEB_AUTOPAIR), the QR fills in without any click.
        super({ titleKey: 'widget.mobile_link', parent, intervalMs: 6000 });
        this.audio = audio;
        this._lastState = 'idle';
        this._lastSnap = null;
        this._render('idle', null);
    }

    onLangChange() { this._render(this._lastState, this._lastSnap); }

    _render(state, snap) {
        this._lastState = state;
        this._lastSnap = snap;
        const lanList = (snap && snap.lan) || [];
        const pubUrl  = snap && snap.publicUrl;
        // QR + URLs only appear while pairing is online. When off (idle/error/
        // starting), render the empty placeholder so the user knows the
        // tunnel isn't live.
        const target  = state === 'online' ? (pubUrl || lanList[0] || null) : null;

        function pairUrl(backendUrl) {
            const token = (snap && snap.pairToken) || currentToken();
            const u = new URL('/m/', backendUrl);
            u.searchParams.set('backend', backendUrl);
            if (token) u.searchParams.set('t', token);
            return u.toString();
        }

        // "Simulate device" — opens the REAL mobile client (/m/) in a phone-sized
        // popup window: a genuine browser context (WS, fetch, service worker, the
        // lot) pointed at the same backend a phone would use, so the desktop↔mobile
        // bridge can be tested live without a real phone or an Xcode simulator.
        // Always available (the local bridge works even with the tunnel off); it
        // only connects when the user clicks, so it never interferes on its own.
        const simUrl = () => {
            const backend = currentBackend();
            const token = (snap && snap.pairToken) || currentToken();
            const u = new URL('/m/', backend);
            u.searchParams.set('backend', backend);
            if (token) u.searchParams.set('t', token);
            return u.toString();
        };
        const SIM_TAB = 'mobile-sim';
        const SIM_VW = 1024, SIM_VH = 768; // the managed browser's CDP viewport
        const callBrowser = (body) => fetch(api('/api/agent-browser'), {
            method: 'POST', credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }).then(r => r.json());

        const openSim = () => {
            const url = simUrl();
            // Self-contained, always-visible modal. Clicking SIM ALWAYS shows
            // this — it doesn't depend on the shell, the active view, the WS
            // bridge, popups, or framing rules (the reasons earlier versions did
            // "nothing"). It renders the AGENT's managed browser (a separate,
            // independent Chromium the agent drives via soa-browser) by polling
            // its screenshots over the SAME /api the dashboard already uses, and
            // forwards taps as clicks — so it never touches the shared PTYs and
            // it's the exact instance the agent controls.
            document.getElementById('soa-mobile-sim-modal')?.remove();
            let alive = true;
            const shot = $el('img', { class: 'msim-shot', alt: 'mobile device' });
            const statusEl = $el('span', { class: 'msim-status', text: 'launching…' });
            const closeBtn = $el('button', { class: 'msim-x', text: '×', title: 'Close' });
            const frame = $el('div', { class: 'msim-frame' }, [
                $el('div', { class: 'msim-bar' }, [
                    $el('span', { class: 'msim-title', text: '📱 MOBILE · agent-controlled' }),
                    statusEl, closeBtn,
                ]),
                shot,
            ]);
            const backdrop = $el('div', { class: 'msim-backdrop', id: 'soa-mobile-sim-modal' }, [frame]);
            const onEsc = (e) => { if (e.key === 'Escape') close(); };
            function close() { alive = false; backdrop.remove(); document.removeEventListener('keydown', onEsc); }
            closeBtn.onclick = close;
            backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
            document.addEventListener('keydown', onEsc);
            document.body.appendChild(backdrop);

            // Tap → click in the managed browser, scaled from the rendered frame.
            shot.addEventListener('click', (e) => {
                const r = shot.getBoundingClientRect();
                if (!r.width || !r.height) return;
                const x = Math.round((e.clientX - r.left) / r.width * SIM_VW);
                const y = Math.round((e.clientY - r.top) / r.height * SIM_VH);
                callBrowser({ action: 'click', tab: SIM_TAB, x, y }).catch(() => {});
            });

            const poll = async () => {
                if (!alive) return;
                try {
                    const j = await callBrowser({ action: 'screenshot', tab: SIM_TAB });
                    if (alive && j && j.data) { shot.src = 'data:image/jpeg;base64,' + j.data; statusEl.textContent = 'live · tap to interact'; }
                } catch (_) {}
                if (alive) setTimeout(poll, 1200);
            };
            callBrowser({ action: 'navigate', tab: SIM_TAB, url })
                .then(() => { statusEl.textContent = 'connecting…'; poll(); })
                .catch((e) => { statusEl.textContent = 'launch failed — ' + (e && e.message || e); });
        };
        const simBtn = $el('button', {
            class: 'mqr-toggle mqr-sim',
            text: '📱 SIM',
            title: 'Open the mobile client in a phone-sized window to test the bridge live',
            onclick: openSim,
        });

        const actions = state === 'online'
            ? [
                simBtn,
                $el('button', {
                    class: 'mqr-toggle mqr-restart',
                    text: tr('mqr.restart'),
                    onclick: () => this._restart(),
                }),
                $el('button', {
                    class: 'mqr-toggle mqr-off',
                    text: tr('mqr.off'),
                    onclick: () => this._stop(),
                }),
            ]
            : [
                simBtn,
                $el('button', {
                    class: 'mqr-toggle mqr-start',
                    text: state === 'starting' ? '…' : tr('mqr.start'),
                    onclick: () => this._start(),
                    disabled: state === 'starting' ? true : null,
                }),
            ];

        // First-time setup on a fresh machine: the server auto-downloads
        // cloudflared during START and narrates progress via /api/pair/status
        // — surface it so a ~20 MB one-time fetch doesn't look like a hang.
        const prog = state === 'starting' && snap && snap.progress;
        const progText = prog
            ? `${tr('mqr.provisioning')} ${prog.pct}% (${prog.receivedMB}/${prog.totalMB} MB)`
            : null;

        this.body.replaceChildren(
            $el('div', { class: `mqr-status mqr-${state}` }, [
                $el('span', { class: 'mqr-dot' }),
                $el('span', { text: tr(`mqr.state.${state}`) }),
            ]),
            progText ? $el('div', { class: 'mqr-note', text: progText }) : '',
            $el('div', { class: 'mqr-qr' }, target
                ? [$el('img', { class: 'mqr-img', src: api(`/api/pair/qr?text=${encodeURIComponent(pairUrl(target))}`), alt: 'pairing QR' })]
                : [$el('div', { class: 'mqr-empty', text: state === 'starting' ? tr('mqr.empty_starting') : tr('mqr.empty') })]),
            $el('div', { class: 'mqr-urls' },
                state === 'online'
                    ? lanList.slice(0, 1).concat(pubUrl ? [pubUrl] : []).map((u, i) =>
                        $el('div', { class: 'mqr-url' }, [
                            $el('span', { class: 'mqr-tag', text: i === 0 && lanList.length ? 'LAN' : 'PUB' }),
                            $el('span', { class: 'mqr-u',   text: u }),
                            $el('button', {
                                class: 'mqr-copy', text: tr('mqr.copy'),
                                onclick: (e) => {
                                    const btn = e.currentTarget;
                                    const url = pairUrl(u);
                                    const done = () => { btn.textContent = '✓'; setTimeout(() => { btn.textContent = tr('mqr.copy'); }, 1400); };
                                    if (navigator.clipboard && navigator.clipboard.writeText) {
                                        navigator.clipboard.writeText(url).then(done, () => { btn.textContent = tr('mqr.copy'); });
                                    } else {
                                        const ta = document.createElement('textarea');
                                        ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
                                        document.body.appendChild(ta); ta.select();
                                        try { document.execCommand('copy'); done(); } catch (_) {}
                                        document.body.removeChild(ta);
                                    }
                                },
                            }),
                        ]),
                    )
                    : [],
            ),
            $el('div', { class: 'mqr-actions' }, actions),
            this._passwordRow(),
            snap && snap.error ? $el('div', { class: 'mqr-err', text: snap.error }) : '',
        );
    }

    _setPw(data) {
        const prev = this._pw;
        this._pw = {
            enabled: !!data.enabled, updatedAt: data.updatedAt || null, login: !!data.login,
            local: typeof data.local === 'boolean' ? data.local : (prev ? prev.local : undefined),
        };
    }

    // Only the Mac itself may set, change or remove the password (the daemon
    // refuses the rest). The daemon says which we are; an older daemon does
    // not, so fall back to "is the backend this machine's loopback".
    _pwLocal() {
        if (this._pw && typeof this._pw.local === 'boolean') return this._pw.local;
        try {
            const b = (window.__SOA_WEB__ || {})._resolvedBackend || location.origin;
            return /^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(b).hostname);
        } catch (_) { return false; }
    }

    /**
     * The pairing password, right under the QR that hands out the token.
     *
     * The QR encodes a bearer URL: whoever ends up holding it holds the shell.
     * A password is the one thing that URL cannot carry, so a screenshot, a
     * stale bookmark or a phone that changed hands stops being enough on its
     * own. Off by default; the desktop on this machine is never asked for it.
     */
    _passwordRow() {
        const pw = this._pw;
        // Absent until the first poll — and on a backend too old to have the
        // endpoint, absent for good. Render nothing rather than a dead control.
        if (!pw) return '';

        const err = (msg) => {
            this._pwError = msg;
            const box = this.body.querySelector('.mqr-pw-err');
            if (box) { box.textContent = msg || ''; box.hidden = !msg; }
        };

        if (this._pwEditing) {
            const input = $el('input', {
                class: 'mqr-pw-input', type: 'password', placeholder: 'new password (4+ characters)',
                autocomplete: 'new-password', spellcheck: 'false',
                onkeydown: (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); save(); }
                    if (e.key === 'Escape') { this._pwEditing = false; this._pwError = null; this._render(this._lastState, this._lastSnap); }
                },
            });
            const save = async () => {
                const value = input.value;
                try {
                    const data = pwBody(await jpost('/api/pair/password', { password: value }));
                    this._setPw(data);
                    this._pwEditing = false;
                    this._pwError = null;
                    this._render(this._lastState, this._lastSnap);
                } catch (e) {
                    // 400 = the server's own rule (too short). Anything else is
                    // a transport problem, and saying "wrong" would be a lie.
                    err(/^400/.test(e.message) ? 'Too short — use at least 4 characters.' : /^403/.test(e.message) ? 'Only the Mac itself can change the password.' : 'Could not reach the daemon.');
                }
            };
            // The widget re-renders every 6s; that would wipe what is being
            // typed, so tick() holds off while _pwEditing is set.
            setTimeout(() => { try { input.focus(); } catch (_) {} }, 0);
            return $el('div', { class: 'mqr-pw mqr-pw-editing' }, [
                $el('div', { class: 'mqr-pw-label', text: 'PAIRING PASSWORD' }),
                input,
                $el('div', { class: 'mqr-pw-actions' }, [
                    $el('button', { class: 'mqr-toggle', text: 'SAVE', onclick: save }),
                    $el('button', {
                        class: 'mqr-toggle', text: 'CANCEL',
                        onclick: () => { this._pwEditing = false; this._pwError = null; this._render(this._lastState, this._lastSnap); },
                    }),
                ]),
                $el('div', { class: 'mqr-pw-err', text: this._pwError || '', hidden: this._pwError ? null : '' }),
                $el('div', { class: 'mqr-note', text: 'Asked once per device on any remote (tunnel) connection. This desktop is never asked. Changing it signs every other device out.' }),
            ]);
        }

        const remove = async () => {
            try {
                const data = pwBody(await jpost('/api/pair/password', { clear: true }));
                this._setPw(data);
                this._render(this._lastState, this._lastSnap);
            } catch (_) { err('Could not reach the daemon.'); }
        };

        const stateText = pw.enabled ? 'PASSWORD ON' : 'PASSWORD OFF';
        // A remote session sees the state, never the controls.
        if (!this._pwLocal()) {
            return $el('div', { class: `mqr-pw ${pw.enabled ? 'mqr-pw-on' : 'mqr-pw-off'}` }, [
                $el('span', { class: 'mqr-pw-state', text: stateText }),
                $el('div', { class: 'mqr-note mqr-pw-remote', text: 'Set or change it on the Mac itself.' }),
            ]);
        }
        // On the Mac: one quiet line under the QR; the controls open on click.
        const reveal = $el('button', {
            class: 'mqr-pw-reveal', type: 'button',
            'aria-expanded': this._pwOpen ? 'true' : 'false',
            title: this._pwOpen ? 'Hide password settings' : 'Show password settings',
            onclick: () => { this._pwOpen = !this._pwOpen; this._render(this._lastState, this._lastSnap); },
        }, [
            $el('span', { class: 'mqr-pw-state', text: stateText }),
            $el('span', { class: 'mqr-pw-chev', 'aria-hidden': 'true', text: this._pwOpen ? '\u25BE' : '\u25B8' }),
        ]);
        if (!this._pwOpen) return $el('div', { class: `mqr-pw ${pw.enabled ? 'mqr-pw-on' : 'mqr-pw-off'}` }, [reveal]);

        return $el('div', { class: `mqr-pw mqr-pw-open ${pw.enabled ? 'mqr-pw-on' : 'mqr-pw-off'}` }, [
            reveal,
            // Carried here too, not just in the editor: a REMOVE that fails to
            // reach the daemon must say so rather than look like it worked.
            $el('div', { class: 'mqr-pw-err', text: '', hidden: '' }),
            $el('button', {
                class: 'mqr-toggle',
                text: pw.enabled ? 'CHANGE' : 'SET',
                onclick: () => { this._pwEditing = true; this._pwError = null; this._render(this._lastState, this._lastSnap); },
            }),
            pw.enabled ? $el('button', { class: 'mqr-toggle mqr-off', text: 'REMOVE', onclick: remove }) : '',
            // Login mode: the way back in after a dropped link with no QR at
            // hand — the desktop's link + this password fetch the pairing token.
            // Off by default; it trades the second factor for that convenience.
            pw.enabled ? $el('div', { class: 'mqr-pw mqr-pw-login' }, [
                $el('span', { class: 'mqr-pw-state', text: pw.login ? 'PASSWORD CAN REPLACE THE QR' : 'QR + PASSWORD REQUIRED' }),
                $el('button', {
                    class: `mqr-toggle${pw.login ? ' mqr-off' : ''}`,
                    text: pw.login ? 'REQUIRE QR' : 'ALLOW PASSWORD LOGIN',
                    title: pw.login
                        ? 'Devices will again need a QR scan (or its link) to get a pairing token.'
                        : 'Let a phone or tablet reconnect with this desktop\'s link + the password alone — no QR re-scan after a dropped link.',
                    onclick: async () => {
                        try {
                            const data = pwBody(await jpost('/api/pair/password', { login: !pw.login }));
                            this._setPw(data);
                            this._render(this._lastState, this._lastSnap);
                        } catch (_) { err('Could not reach the daemon.'); }
                    },
                }),
            ]) : '',
        ]);
    }

    async tick() {
        if (isSandbox()) { this._renderBackendNeeded(); return; }
        // Never repaint over a half-typed password (the poll is every 6s).
        if (this._pwEditing) return;
        try {
            const [status, pw] = await Promise.all([
                jget('/api/pair/status'),
                jget('/api/pair/password').catch(() => null),   // older backend: just hide the row
            ]);
            if (pw) this._setPw(pwBody(pw));
            this._render(status.data.state, status.data);
        } catch (e) { /* ignore polling failures */ }
    }

    _renderBackendNeeded() {
        // No backend to show a QR FOR — but this browser can still scan one.
        const scan = $el('button', {
            class: 'widget-btn',
            text: MQR_SCAN_LABEL[_mqrLang()] || MQR_SCAN_LABEL.en,
            onclick: () => import('/assets/pairScan.js?v=web-20261102').then(m => m.openPairSheet()).catch(() => {}),
        });
        this.body.replaceChildren(
            $el('div', { class: 'widget-note', text: tr('mqr.sandbox_hint') }),
            scan,
        );
        import('/assets/pairScan.js?v=web-20261102')
            .then((m) => { if (!m.cameraLikely()) scan.remove(); })
            .catch(() => scan.remove());
    }

    async _start() {
        this._render('starting', null);
        if (this.audio) this.audio.play('scan');
        try {
            const { data } = await jpost('/api/pair/start', {});
            this._render(data.state, data);
            if (data.state === 'online' && this.audio) this.audio.play('granted');
            if (data.state === 'error' && this.audio) this.audio.play('denied');
        } catch (e) {
            this._render('error', { error: e.message });
        }
    }

    async _stop() {
        try {
            const { data } = await jpost('/api/pair/stop', {});
            this._render(data.state, data);
            if (this.audio) this.audio.play('panels');
        } catch (e) { /* ignore */ }
    }

    async _restart() {
        // Stop, then start. Render the transient 'starting' state so the
        // button doesn't flash a misleading 'OFF' between calls.
        this._render('starting', this._lastSnap);
        if (this.audio) this.audio.play('scan');
        try { await jpost('/api/pair/stop', {}); } catch (_) {}
        try {
            const { data } = await jpost('/api/pair/start', {});
            this._render(data.state, data);
            if (data.state === 'online' && this.audio) this.audio.play('granted');
            if (data.state === 'error' && this.audio) this.audio.play('denied');
        } catch (e) {
            this._render('error', { error: e.message });
        }
    }
}

// ── WORLD VIEW (globe) ───────────────────────────────────────────────────
// Original ENCOM animation with owned WebGL resources and a static fallback.

// ── ACCOUNT: the optional cloud account ("find my desktop") ───────────────
// Off until a Supabase project is configured; then a sign-in; then the daemon
// keeps ONE row per install current with its doors (tunnel URL, LAN URLs,
// pairing token) so a phone signed in to the same account can find this
// desktop when the QR and the tunnel are both gone. The pairing PASSWORD is
// never published. Server: server/src/cloudAccount.js · schema:
// deploy/supabase/soa_instances.sql · design: docs/cloud-account.md.
async function postJson(url, body) {
    const r = await fetch(api(url), {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
    });
    const j = await r.json().catch(() => null);
    return j || { ok: false, error: `HTTP ${r.status}` };
}

class CloudAccountWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.account', helpKey: 'acct.help', parent, intervalMs: 15000 });
        this._st = null;
        this._mode = null;
        this._authMode = 'signin';
        this._draft = {};
        this._err = null;
        this._busy = false;
        this._render();
    }

    onLangChange() { this._render(); }

    async tick() {
        if (this._destroyed || this._busy || this._mode) return;
        if (isSandbox()) { this.body.replaceChildren($el('div', { class: 'widget-note', text: tr('mqr.sandbox_hint') })); return; }
        try {
            const st = await jget('/api/cloud/status');
            if (this._destroyed || this._busy || this._mode) return;
            const formUnchanged = this.body.querySelector('form') && st.configured === this._st?.configured
                && st.signedIn === this._st?.signedIn && st.url === this._st?.url;
            this._st = st;
            if (!formUnchanged) this._render();
        } catch (e) {
            if (this._destroyed || this._st) return;
            this._err = String(e.message).startsWith('404')
                ? 'Update or restart your desktop backend to enable accounts.'
                : 'Cannot reach your desktop. Retry when it is online.';
            this._render();
        }
    }

    async _do(url, body) {
        if (this._busy || this._destroyed) return;
        this._busy = true; this._err = null;
        this.body.setAttribute('aria-busy', 'true');
        this.body.querySelectorAll('button').forEach(b => { b.disabled = true; });
        try {
            const j = await postJson(url, body);
            if (!j.ok) this._err = j.error || 'Please try again.';
            else {
                this._st = j; this._mode = null;
                if (url === '/api/cloud/config') this._draft = {};
                if (j.signedIn || j.pending) this._draft.password = '';
                if (j.pending) this._authMode = 'signin';
                if (j.message) this._err = 'Check your email to confirm your account, then sign in.';
            }
        } catch (_) { this._err = 'Could not reach your desktop. Try again.'; }
        this._busy = false;
        this.body.removeAttribute('aria-busy');
        if (this._destroyed) return;
        this._render();
        clearTimeout(this._afterAction);
        this._afterAction = setTimeout(() => this.tick(), 1500);
    }

    destroy() {
        clearTimeout(this._afterAction);
        this._draft = {};
        super.destroy();
    }

    _input(name, attrs) {
        return $el('input', { class: 'mqr-pw-input acct-input', name, value: this._draft[name] || '',
            spellcheck: 'false', autocapitalize: 'off', 'aria-label': attrs.placeholder,
            oninput: e => { this._draft[name] = e.target.value; }, ...attrs });
    }

    _render() {
        const st = this._st;
        const focused = this.body.contains(document.activeElement) ? document.activeElement.name : null;
        const err = this._err ? $el('div', { class: 'mqr-pw-err acct-err', role: 'status', 'aria-live': 'polite', text: this._err }) : '';
        const btn = (text, onclick, extra = '', attrs = {}) => $el('button', {
            type: 'button', class: `mqr-toggle ${extra}`, text, onclick, disabled: this._busy ? true : null, ...attrs });
        const status = (cls, text) => $el('div', { class: `mqr-status acct-status ${cls}` }, [$el('span', { class: 'mqr-dot' }), $el('span', { text })]);
        const paint = (...children) => {
            this.body.replaceChildren(...children.filter(Boolean));
            if (focused) this.body.querySelector(`[name="${focused}"]`)?.focus({ preventScroll: true });
        };
        if (!st) {
            paint($el('div', { class: 'widget-note', text: this._err ? 'ACCOUNT UNAVAILABLE' : 'Connecting…' }), err,
                this._err && btn('RETRY', () => this.tick()));
            return;
        }

        if (!st.configured || this._mode === 'project') {
            if (this._mode !== 'project') {
                paint(status('mqr-idle', 'SET UP ACCOUNT LOGIN'),
                    $el('div', { class: 'mqr-note acct-note', text: 'Find this desktop from your other devices.' }),
                    $el('div', { class: 'mqr-pw-actions' }, [btn('SET UP', () => {
                        this._mode = 'project'; this._err = null; this._draft.url = st.url || ''; this._render();
                    })]), err);
                return;
            }
            const url = this._input('url', { type: 'url', placeholder: 'Project URL', required: true });
            const key = this._input('anonKey', { type: 'text', placeholder: 'Publishable or anon key', autocomplete: 'off', required: true });
            const save = e => { e.preventDefault(); this._do('/api/cloud/config', { url: url.value.trim(), anonKey: key.value.trim() }); };
            paint($el('form', { class: 'mqr-pw mqr-pw-editing acct-form', onsubmit: save }, [
                url, key,
                $el('div', { class: 'mqr-pw-actions' }, [btn('SAVE', null, '', { type: 'submit' }), btn('CANCEL', () => {
                    this._mode = null; this._err = null; this._draft.anonKey = ''; this._render();
                })]), err,
                $el('details', { class: 'mqr-note acct-note' }, [
                    $el('summary', { text: 'Setup help' }),
                    $el('p', { text: 'Create a Supabase project, run deploy/supabase/soa_instances.sql, then enter the project URL and public key. Keep email confirmation enabled.' }),
                ]),
            ]));
            return;
        }

        if (!st.signedIn) {
            const signup = this._authMode === 'signup';
            const email = this._input('email', { type: 'email', placeholder: 'Email', autocomplete: 'username', inputmode: 'email', required: true });
            const pw = this._input('password', { type: 'password', placeholder: 'Password', autocomplete: signup ? 'new-password' : 'current-password', minlength: signup ? 6 : 1, required: true });
            const go = e => { e.preventDefault(); this._do('/api/cloud/signin', { email: email.value.trim(), password: pw.value, signup }); };
            paint(status('mqr-idle', signup ? 'CREATE ACCOUNT' : 'SIGN IN'),
                $el('form', { class: 'mqr-pw mqr-pw-editing acct-form', onsubmit: go }, [
                    email, pw,
                    $el('div', { class: 'mqr-pw-actions' }, [btn(signup ? 'CREATE ACCOUNT' : 'SIGN IN', null, '', { type: 'submit' }),
                        btn(signup ? 'BACK TO SIGN IN' : 'CREATE ACCOUNT', () => { this._authMode = signup ? 'signin' : 'signup'; this._err = null; this._render(); })]),
                    err,
                    st.source === 'file' ? $el('details', { class: 'mqr-note acct-note' }, [
                        $el('summary', { text: 'Account settings' }),
                        btn('CHANGE PROJECT', () => { this._mode = 'project'; this._draft.url = st.url; this._draft.anonKey = ''; this._render(); }),
                    ]) : '',
                ]));
            return;
        }

        this._draft.password = ''; this._draft.anonKey = '';
        const lp = st.lastPublish;
        const ago = lp ? Math.max(0, Math.round((Date.now() - lp.at) / 60000)) : null;
        const pubText = !lp ? 'Connecting your desktop…'
            : lp.ok ? `Synced ${ago === 0 ? 'just now' : ago + 'm ago'}` : `Sync failed: ${lp.error}`;
        paint(status(lp && !lp.ok ? 'mqr-error' : 'mqr-online', 'SIGNED IN'),
            $el('div', { class: 'acct-row', text: st.email || '' }),
            $el('div', { class: `acct-row ${lp && !lp.ok ? 'acct-bad' : ''}`, text: pubText }),
            $el('div', { class: 'mqr-pw acct-toggle' }, [
                $el('span', { class: 'mqr-pw-state', text: 'QUICK CONNECT' }),
                btn(st.publishToken ? 'ON' : 'OFF', () => this._do('/api/cloud/settings', { publishToken: !st.publishToken }), '',
                    { role: 'switch', 'aria-checked': String(st.publishToken), 'aria-label': 'Connect from other devices' }),
            ]),
            $el('div', { class: 'mqr-pw-actions' }, [btn('SYNC', () => this._do('/api/cloud/publish', {})),
                btn('SIGN OUT', () => this._do('/api/cloud/signout', {}), 'mqr-off')]), err);
    }
}

class LocationGlobeWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.globe', parent, intervalMs: 30_000 });
        this._canvasHost = $el('div', { class: 'globe-canvas' });
        this._meta = $el('div', { class: 'globe-meta', text: '—' });
        this.body.append(this._canvasHost, this._meta);
        this._pin = null;
        this._userPin = null;
        this._lastLoc = null;
        this._lastUserLoc = null;
        this._geoFails = 0;       // consecutive /api/geo failures (backoff)
        this._geoNextAt = 0;      // epoch ms before which tick() skips the fetch
        this._peerPins = new Map(); // "lat,lon" -> globe pin for each connected client
        this._peerCount = null;   // total connected clients (null until first poll)
        this._onUserLocation = e => this.setUserLocation(e.detail.lat, e.detail.lon, e.detail.name || 'You');
        window.addEventListener('soa:user-location', this._onUserLocation);
        if (LocationGlobeWidget.disabled()) {
            this._canvasHost.appendChild($el('div', { class: 'globe-meta', text: 'World View is turned off.' }));
        } else {
            this.globe = new AnimatedWorldView(tr('widget.globe'));
            this._canvasHost.appendChild(this.globe.domElement);
            this.globe.setActive(_widgetsActive());
        }
    }

    onLangChange() { this._refreshMeta(this._lastGeo || null); }

    static disabled() {
        try { return localStorage.getItem('soa.globe') === 'off'; } catch (_) { return false; }
    }

    _suspend() { super._suspend(); this.globe?.setActive(false); }
    _resume() { super._resume(); this.globe?.setActive(true); }

    async tick() {
        if (this._destroyed) return;
        if (isSandbox()) { this._renderSandbox(); return; }
        // Multiuser peer pins refresh every tick (~30s), independent of the geo
        // throttle below — clients connect/disconnect far more often than the
        // server's own egress location changes.
        this._refreshPeers();
        // /api/geo reports the server's public IP/location — effectively static.
        // Once we have a fix, recheck only every ~10 min; on failure (e.g. the
        // upstream 502s) back off exponentially instead of retrying every cycle.
        const now = Date.now();
        if (this._geoNextAt && now < this._geoNextAt) return;
        try {
            const { data } = await jget('/api/geo');
            if (this._destroyed) return;
            this._lastGeo = data;
            this._placePin(data);
            this._refreshMeta(data);
            this._geoFails = 0;
            this._geoNextAt = now + 10 * 60_000;
        } catch (e) {
            this._geoFails++;
            // Keep the last good location on screen; only show "unavailable" if
            // we never managed to get one.
            if (!this._lastGeo) this._meta.textContent = tr('widget.globe.unavailable');
            this._geoNextAt = now + Math.min(10 * 60_000, 30_000 * 2 ** this._geoFails);
        }
    }

    _renderSandbox() {
        // Browser geolocation is user-gated. Don't prompt silently — render
        // a "show my location" button once, and on click request a single
        // position, then pin it. The map also works without a location grant.
        if (this._geoAttempted) return;
        if (!navigator.geolocation) { this._meta.textContent = tr('widget.globe.geo_unsupported'); return; }
        if (this._lastGeo) { this._refreshMeta(this._lastGeo); return; }
        this._meta.replaceChildren(
            $el('span', { class: 'globe-meta-note', text: tr('widget.globe.geo_hint') + ' ' }),
            $el('button', {
                class: 'globe-meta-btn', text: tr('widget.globe.geo_btn'),
                onclick: () => this._requestBrowserGeo(),
            }),
        );
    }

    _requestBrowserGeo() {
        if (this._geoAttempted) return;
        this._geoAttempted = true;
        this._meta.textContent = tr('widget.globe.geo_pending');
        navigator.geolocation.getCurrentPosition(pos => {
            if (this._destroyed) return;
            const geo = {
                ip: null, city: null, region: null, country: null, org: null,
                lat: pos.coords.latitude, lon: pos.coords.longitude,
            };
            this._lastGeo = geo;
            this._placePin(geo);
            this._refreshMeta(geo);
        }, err => {
            if (this._destroyed) return;
            this._meta.textContent = tr('widget.globe.geo_denied');
        }, { timeout: 10_000, maximumAge: 10 * 60_000 });
    }

    _placePin(geo) {
        if (!this.globe || !geo || geo.lat == null || geo.lon == null) return;
        const key = `${geo.lat.toFixed(3)},${geo.lon.toFixed(3)}`;
        if (this._lastLoc === key) return;
        try {
            if (this._pin && typeof this._pin.remove === 'function') this._pin.remove();
            if (!this._lastUserLoc) this.globe.setFocus(geo.lat, geo.lon);
            this._pin = this.globe.addPin(geo.lat, geo.lon, geo.city || '', 1.2);
            this._lastLoc = key;
        } catch (_) { /* globe not fully ready yet */ }
    }

    setUserLocation(lat, lon, name) {
        if (lat == null || lon == null || this._destroyed) return;
        lat = Number(lat); lon = Number(lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90) return;
        const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
        if (this._lastUserLoc === key) return;
        this._lastUserLoc = key;
        this._placeUserPin(lat, lon, name);
    }

    _placeUserPin(lat, lon, name) {
        if (!this.globe) return;
        try {
            if (this._userPin && typeof this._userPin.remove === 'function') this._userPin.remove();
            // Slightly larger pin than server location so it's visually distinct
            this.globe.setFocus(lat, lon);
            this._userPin = this.globe.addPin(lat, lon, `▲ ${name || 'You'}`, 1.8);
        } catch (_) {}
    }

    // Pin every connected client on the globe (multiuser). /api/geo/peers returns
    // one city-level entry per distinct public IP (LAN/localhost clients arrive
    // as a single "self" cluster at the server location, which the server pin
    // already marks, so we skip drawing it here). Pins are diffed by rounded
    // coord so unchanged peers aren't churned each poll.
    async _refreshPeers() {
        if (this._destroyed) return;
        let data;
        try { ({ data } = await jget('/api/geo/peers')); }
        catch (_) { return; }
        if (this._destroyed) return;
        const peers = (data && data.peers) || [];
        const want = new Map();
        for (const p of peers) {
            if (p.self || p.lat == null || p.lon == null) continue;
            want.set(`${p.lat.toFixed(2)},${p.lon.toFixed(2)}`, p);
        }
        for (const [k, pin] of this._peerPins) {
            if (want.has(k)) continue;
            try { if (pin && pin.remove) pin.remove(); } catch (_) {}
            this._peerPins.delete(k);
        }
        for (const [k, p] of want) {
            if (!this.globe || this._peerPins.has(k)) continue;
            try {
                const label = (p.city || p.country || 'peer') + (p.count > 1 ? ` ×${p.count}` : '');
                this._peerPins.set(k, this.globe.addPin(p.lat, p.lon, label, 1.0));
            } catch (_) { /* globe not ready yet — retried next poll */ }
        }
        this._peerCount = (data && typeof data.total === 'number')
            ? data.total
            : peers.reduce((n, p) => n + (p.count || 1), 0);
        this._refreshMeta(this._lastGeo || null);
    }

    _refreshMeta(geo) {
        let base = '—';
        if (geo) {
            const place = [geo.city, geo.region, geo.country].filter(Boolean).join(', ') || '—';
            const coord = (geo.lat != null && geo.lon != null)
                ? `${geo.lat.toFixed(2)}, ${geo.lon.toFixed(2)}`
                : '—';
            base = `${place}  ·  ${coord}`;
        }
        const online = (this._peerCount != null)
            ? `  ·  ${this._peerCount} ${tr('widget.globe.online')}`
            : '';
        this._meta.textContent = base + online;
        this.globe?.setLabel(`${tr('widget.globe')}: ${base}${online}`);
    }

    destroy() {
        if (this._onUserLocation) window.removeEventListener('soa:user-location', this._onUserLocation);
        this._peerPins.clear();
        this.globe?.destroy();
        this.globe = null;
        super.destroy();
    }
}

// ── MANAGER (automation control panel) ───────────────────────────────────
// One switchboard for everything that can type into a tab on its own: the
// rehydrate auto-resume, boot-resume, the attribution dividers, autopilot,
// plus read-only rows for the manager CLI license and any launchd
// supervisors installed outside the daemon. Backed by /api/automations.
class ManagerPanelWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.manager', helpKey: 'widget.manager.help', parent, intervalMs: 6000 });
    }
    async tick() {
        if (isSandbox()) { this.setRows([['STATUS', 'N/A']]); return; }
        let d;
        try { d = await jget('/api/automations'); } catch (_) { this.setRows([['STATUS', 'offline']]); return; }
        if (!d.ok) { this.setRows([['STATUS', d.error || 'error']]); return; }
        const t = d.toggles || {};
        const toggleBtn = (name, labelKey) => $el('button', {
            class: 'widget-btn' + (t[name] ? '' : ' widget-btn-ghost'),
            text: (t[name] ? '⏻ ' : '○ ') + tr(labelKey) + ' · ' + (t[name] ? 'ON' : 'OFF'),
            onclick: async () => { try { await jpost('/api/automations', { name, enabled: !t[name] }); } catch (_) {} this.tick(); },
        });
        const kv = (k, v) => {
            const r = $el('div', { class: 'kv' });
            r.appendChild($el('span', { class: 'k', text: k }));
            r.appendChild($el('span', { class: 'v', text: v }));
            return r;
        };
        const ap = d.autopilot || {};
        const rows = [
            $el('div', { class: 'widget-note', text: tr('widget.manager.tag') }),
            toggleBtn('autoResume', 'widget.manager.auto_resume'),
            toggleBtn('bootResume', 'widget.manager.boot_resume'),
            toggleBtn('attribution', 'widget.manager.attribution'),
            $el('button', {
                class: 'widget-btn' + (ap.paused ? ' widget-btn-ghost' : ''),
                text: (ap.paused ? '○ ' : '⏻ ') + 'AUTOPILOT · ' + (ap.paused ? 'PAUSED' : 'ACTIVE')
                    + ' · ' + (ap.schedules || 0) + ' SCHED' + (ap.orchestrator ? ' · ORCH' : ''),
                onclick: async () => { try { await jpost(ap.paused ? '/api/autopilot/resume' : '/api/autopilot/pause', {}); } catch (_) {} this.tick(); },
            }),
            kv('MANAGER CLI', d.manager && d.manager.entitled ? 'LICENSED' : 'OFF'),
        ];
        const sup = d.supervisors || [];
        rows.push(kv('SUPERVISORS', sup.length ? String(sup.length) : 'NONE'));
        for (const label of sup.slice(0, 4)) rows.push(kv('  ' + label.replace('com.soa-web.', ''), 'installed'));
        this.body.replaceChildren(...rows);
    }
}

// ── CONSOLE LOG STREAM ──────────────────────────────────────────────────
class ConsoleLogWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.console', parent, intervalMs: 0 });
        this._log = $el('div', { class: 'clog-scroll' });
        this._maxLines = 80;
        this.body.appendChild(this._log);
        this._es = null;
        this._lastSeq = 0;        // high-watermark for de-duping across SSE↔poll
        this._polling = false;
        this._pollTimer = null;
        this._streamWatchdog = null;
    }

    start() {
        super.start();  // registers in _liveWidgets (intervalMs:0 → no poll timer)
        if (isSandbox()) {
            this.body.replaceChildren($el('div', { class: 'widget-note', text: tr('widget.sandbox.backend_needed') }));
            return;
        }
        this._connect();
    }

    // Close the EventSource while the tab is backgrounded to avoid a
    // persistent idle connection (and the 502 spam if the backend is down).
    _suspend() {
        this._clearWatchdog();
        if (this._es) { this._es.close(); this._es = null; }
        this._stopPolling();
    }

    _resume() {
        if (!this._destroyed && !isSandbox() && !this._es && !this._polling) this._connect();
    }

    _connect() {
        if (this._es || this._polling) return;
        this._es = new EventSource(api('/api/logs'));
        // Buffering transports (Cloudflare quick tunnels don't flush
        // event-stream bodies) deliver no events AND never fire onerror — the
        // widget would just hang. The server's `ready` handshake lands on any
        // working stream within a beat; if it doesn't, switch to polling.
        this._streamWatchdog = setTimeout(() => this._fallbackToPolling(), 4000);
        this._es.addEventListener('ready', () => this._clearWatchdog());
        this._es.onmessage = (ev) => {
            this._clearWatchdog();
            try { this._ingest(JSON.parse(ev.data)); } catch (_) {}
        };
        this._es.onerror = () => {
            if (this._es) { this._es.close(); this._es = null; }
            if (this._polling) return;   // already tailing over JSON
            setTimeout(() => { if (!this._destroyed) this._connect(); }, 5000);
        };
    }

    _clearWatchdog() {
        if (this._streamWatchdog) { clearTimeout(this._streamWatchdog); this._streamWatchdog = null; }
    }

    // Tail the server's ring buffer over plain JSON when the SSE handshake
    // never lands (buffering proxy). Deduped by monotonic `seq`.
    _fallbackToPolling() {
        this._streamWatchdog = null;
        if (this._es) { this._es.close(); this._es = null; }
        if (this._polling || this._destroyed) return;
        this._polling = true;
        const pump = async () => {
            if (this._destroyed || !this._polling) { this._stopPolling(); return; }
            try {
                const r = await jget('/api/logs?poll=1');
                for (const entry of (r.data || [])) this._ingest(entry);
            } catch (_) {}
        };
        pump();
        this._pollTimer = setInterval(pump, 4000);
    }

    _stopPolling() {
        this._polling = false;
        if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    }

    _ingest(entry) {
        if (!entry) return;
        // seq is monotonic; skip anything we've already rendered (handles the
        // SSE ring-replay, poll overlap, and same-ms collisions cleanly).
        if (entry.seq != null) {
            if (entry.seq <= this._lastSeq) return;
            this._lastSeq = entry.seq;
        }
        this._append(entry);
    }

    _append(entry) {
        const time = new Date(entry.ts).toTimeString().slice(0, 8);
        const lvl = entry.level === 'error' ? 'err' : entry.level === 'warn' ? 'wrn' : 'log';
        const line = $el('div', { class: `clog-line clog-${lvl}` }, [
            $el('span', { class: 'clog-ts', text: time }),
            $el('span', { class: 'clog-lvl', text: lvl.toUpperCase() }),
            $el('span', { class: 'clog-msg', text: entry.msg }),
        ]);
        this._log.appendChild(line);
        while (this._log.children.length > this._maxLines) {
            this._log.removeChild(this._log.firstChild);
        }
        this._log.scrollTop = this._log.scrollHeight;
    }

    destroy() {
        this._clearWatchdog();
        if (this._es) { this._es.close(); this._es = null; }
        this._stopPolling();
        super.destroy();
    }
}

// ── INSTALLER ────────────────────────────────────────────────────────────
// One-button install/update for the local backend. Sends the install command
// to the active tab's PTY via SHELL_COMMAND, so the user sees the installer
// run in a real terminal rather than blind-execing in the background.
class InstallerWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.installer', helpKey: 'widget.installer.body', parent, intervalMs: 0 });
        this._cmd = 'curl -fsSL https://www.s0a.app/install.sh | sh';
        this._lastSentAt = 0;
    }
    onLangChange() { this.tick(); }
    _runInActiveTab() {
        const cfg = window.__SOA_WEB__ || {};
        const bridge = cfg._bridge;
        const shell = cfg._shell;
        if (!bridge || !shell || shell.activeId == null) {
            this._setStatus(tr('widget.installer.no_tab'), true);
            return;
        }
        const now = Date.now();
        if (now - this._lastSentAt < 1500) return;
        this._lastSentAt = now;
        bridge.input('shell-command', { id: shell.activeId, line: this._cmd });
        this._setStatus(tr('widget.installer.sent'), false);
    }
    _setStatus(text, isWarn) {
        if (!this._statusEl) return;
        this._statusEl.textContent = text;
        this._statusEl.classList.toggle('widget-note-warn', !!isWarn);
    }
    tick() {
        // Instructions moved to the ⓘ help panel — body stays lean.
        this._statusEl = $el('div', { class: 'widget-note', text: '' });
        this.body.replaceChildren(
            $el('button', {
                class: 'widget-btn',
                text: tr('widget.installer.run'),
                onclick: () => this._runInActiveTab(),
            }),
            this._statusEl,
        );
    }
}

// ── CONTRIBUTE ───────────────────────────────────────────────────────────
// The public repo, surfaced where the likeliest contributors already are —
// people running the app. Star/fork/issue counts come from GitHub's
// unauthenticated API, cached in localStorage for an hour so reload-happy
// sessions never dent the 60-req/hr anonymous quota; the links are static and
// always render, so the widget also works (and matters most) in the s0a.app
// sandbox — no isSandbox() gate.
const CONTRIB_REPO = 'SimonSaysGiveMeSmile/SoA-Web';
const CONTRIB_URL = `https://github.com/${CONTRIB_REPO}`;
const CONTRIB_CACHE_KEY = 'soa-web:contrib-stats';
const CONTRIB_CACHE_MS = 60 * 60 * 1000;

class ContributeWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.contribute', helpKey: 'widget.contribute.help', parent, intervalMs: 0 });
    }

    onLangChange() { this.tick(); }

    tick() {
        this._statsEl = $el('div', { class: 'contrib-stats' });
        this.body.replaceChildren(
            $el('div', { class: 'widget-note', text: tr('widget.contribute.tag') }),
            $el('a', {
                class: 'widget-btn contrib-link', href: CONTRIB_URL,
                target: '_blank', rel: 'noopener noreferrer',
                text: '⧉ ' + CONTRIB_REPO,
            }),
            $el('a', {
                class: 'widget-btn widget-btn-ghost contrib-link', href: `${CONTRIB_URL}/issues/new`,
                target: '_blank', rel: 'noopener noreferrer',
                text: '◉ ' + tr('widget.contribute.issue'),
            }),
            this._statsEl,
        );
        this._fillStats();
    }

    async _fillStats() {
        const stats = await this._stats();
        if (this._destroyed || !stats || !this._statsEl) return;
        this._statsEl.textContent = `★ ${stats.stars}   ⑂ ${stats.forks}   ◉ ${stats.issues}`;
    }

    // Cached repo stats, or null (offline / rate-limited) — links still work.
    async _stats() {
        try {
            const hit = JSON.parse(localStorage.getItem(CONTRIB_CACHE_KEY) || 'null');
            if (hit && Date.now() - hit.at < CONTRIB_CACHE_MS) return hit;
        } catch (_) {}
        try {
            const r = await fetch(`https://api.github.com/repos/${CONTRIB_REPO}`, { headers: { Accept: 'application/vnd.github+json' } });
            if (!r.ok) return null;
            const d = await r.json();
            const stats = { stars: d.stargazers_count, forks: d.forks_count, issues: d.open_issues_count, at: Date.now() };
            try { localStorage.setItem(CONTRIB_CACHE_KEY, JSON.stringify(stats)); } catch (_) {}
            return stats;
        } catch (_) { return null; }
    }
}

// ── Sidebar composition: registry + persisted layout ─────────────────────
// Stable ids → constructors, in default order. Users hide/show and reorder
// these via the CUSTOMIZE panel; the chosen layout persists in localStorage.

// ── PERF ─────────────────────────────────────────────────────────────────
// "Which part is making this slow?" — measured, not guessed.
//
// Frame rate alone cannot answer it: script blocking the main thread and the
// GPU failing to paint look identical from outside, and they need opposite
// fixes. BLOCKED is the discriminator — main-thread time past the 50ms mark
// that the page could not have painted in. High blocked time means JavaScript,
// and the breakdown below names which subsystem spent it; low blocked time
// with low fps means paint, and no amount of script tuning will help.
//
// The probes are inert until this widget is on screen, so the tool cannot be
// the thing it is measuring.
const _ms = n => (n >= 100 ? Math.round(n) : n >= 10 ? n.toFixed(0) : n.toFixed(1)) + 'ms';

class PerfWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.perf', parent, intervalMs: 1000 });
        this._fpsHist = [];
        perfStart();
    }

    destroy() { perfStop(); super.destroy(); }
    _suspend() { perfStop(); super._suspend(); }
    _resume() { perfStart(); super._resume(); }

    tick() {
        const s = perfSnapshot();
        const v = perfVerdict(s);
        const fps = Math.round(s.fps);
        this._fpsHist.push(fps);
        if (this._fpsHist.length > 24) this._fpsHist.shift();

        // Frame rate is the headline, and it is judged against the display, not
        // against 60: a 120Hz panel that manages 60 is dropping every other
        // frame and should not read as green.
        const target = (window.__soaHz && window.__soaHz > 70) ? 120 : 60;
        const fpsCls = fps >= target * 0.85 ? 'ok' : fps >= target * 0.5 ? 'warn' : 'err';

        const rows = [
            ['VERDICT', v.text, v.level === 'bad' ? 'err' : v.level === 'warn' ? 'warn' : 'ok'],
            // Labelled RAF, not FPS, because that is what it counts. The old
            // label promised "frames the page delivered" and a browser will
            // happily hand a page 120 callbacks a second while presenting two —
            // which is how this widget came to read "120 / 120 · smooth" next
            // to a screen that was moving once every ten seconds.
            ['RAF', `${fps} / ${target}`, fpsCls],
            ['BLOCKED', _ms(s.blockedMsPerSec) + '/s',
                s.blockedMsPerSec >= 80 ? 'err' : s.blockedMsPerSec >= 30 ? 'warn' : 'ok'],
            ['STREAM', `${s.kbPerSec.toFixed(0)} KB/s · ${Math.round(s.chunksPerSec)}/s`],
        ];
        // The two rows that separate "the page is slow" from "the terminal is
        // stuck", which every other number here is blind to.
        if (s.termFps != null) {
            const stalled = s.kbPerSec > 0.5 && s.termFps < 1;
            rows.push(['TERM', `${s.termFps.toFixed(1)} draws/s`, stalled ? 'err' : null]);
        }
        // Which renderer the visible terminal ended up with. WebGL can fail
        // quietly — blocklisted driver, a machine under GPU pressure, too many
        // live contexts — and the DOM fallback is the documented slow path, so
        // a terminal that feels like treacle for no visible reason is usually
        // answered right here.
        const diag = typeof window.__soaDiag === 'function' ? window.__soaDiag() : null;
        if (diag) {
            const bad = diag.renderer && diag.renderer !== 'webgl';
            rows.push(['RENDERER', diag.renderer, bad ? 'warn' : 'ok']);
            if (!diag.webglAvailable) rows.push(['WEBGL', 'unavailable', 'err']);
        }
        if (s.heapMb) rows.push(['HEAP', Math.round(s.heapMb) + ' MB']);
        // The terminal's own measurement of itself. A GAP much larger than one
        // cell means the grid is not filling its container — the dead strip on
        // the right — and cellW says whether the fit believed a sane cell size.
        const g = window.__soaGrid;
        if (g) {
            rows.push(['GRID', `${g.cols}x${g.rows} · cell ${g.cellW}px`]);
            rows.push(['GAP', g.gap + 'px', g.gap > g.cellW * 2 ? 'err' : null]);
        }
        if (!s.parts.length) {
            rows.push(['—', 'no measurable js cost']);
        } else {
            // Only the spenders, biggest first. A subsystem costing under a
            // tenth of a millisecond a second is not the reason for anything.
            for (const p of s.parts.slice(0, 6)) {
                rows.push([p.name, _ms(p.msPerSec) + '/s', p.msPerSec >= 50 ? 'warn' : null]);
            }
        }
        this.setRows(rows);
    }
}

// ── VOICE CONTROL ───────────────────────────────────────────────────────
// Hands-free terminal control. The widget is presentational: VoiceControl
// (assets/voice-control.js) owns recognition + wake word, VoiceCommands owns
// what an intent DOES, VoiceAudio owns device routing, VoiceVision owns the
// camera. This file wires the four together and draws the panel.
class VoiceControlWidget extends Widget {
    // intervalMs is 0 (event-driven), but the audio sub-panel owns a poll of
    // its own — route the shared visibility hooks to it so a collapsed sidebar
    // or a backgrounded tab stops the system_profiler spawns like every other
    // polling widget.
    _suspend() { if (this.audioPanel) this.audioPanel.pause(); }
    _resume() { if (this.audioPanel && this._audioSec && this._audioSec.open) this.audioPanel.resume(); }

    constructor({ parent, ctx }) {
        super({ titleKey: 'widget.voice', helpKey: 'widget.voice.body', parent, intervalMs: 0 });
        this.ctx = ctx || {};
        this.voice = null;
        this.cmd = null;
        this.audioPanel = null;
        this.vision = null;
        this._init();
    }

    _init() {
        if (typeof VoiceControl === 'undefined') {
            this.body.innerHTML = '<div class="voice-hint voice-hint--warn">voice-control.js did not load.</div>';
            return;
        }
        this.voice = new VoiceControl();

        if (!this.voice.supported) {
            this.body.innerHTML =
                '<div class="voice-hint voice-hint--warn">This browser has no speech recognition. ' +
                'Try a browser with speech recognition, or use keyboard dictation in the terminal.</div>';
            return;
        }

        if (typeof VoiceCommands !== 'undefined') {
            this.cmd = new VoiceCommands({ voice: this.voice, api });
            this.cmd.onLog = (line) => this._log(line);
            this.cmd.onShowHelp = () => {
                if (!this._phrasesReady) this._renderPhrases();
                if (this._phrasesSection) this._phrasesSection.open = true;
            };
        }

        // Route anything the local parser can't place through the daemon's
        // headless model, with the open tabs as context so "the iPlan repo"
        // resolves to a real tab id.
        this.voice.interpretRemote = async (transcript) => {
            const tabs = this.cmd ? await this.cmd.tabs() : [];
            // The control registry rides along so the model picks a real
            // actionId instead of inventing one — the client owns that list,
            // so shipping it beats keeping a second copy on the server.
            const controls = typeof voiceActionMenu === 'function' ? voiceActionMenu() : [];
            const r = await fetch(api('/api/voice/interpret'), {
                method: 'POST',
                credentials: 'include',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ transcript, tabs, controls }),
            });
            if (!r.ok) throw new Error('Voice interpretation unavailable: ' + r.status);
            return r.json();
        };

        this._render();
        this._wire();
        this._syncFromServer();
    }

    // Wake word + model toggle live on the daemon too, so the phone and the
    // desktop agree and a restart keeps them.
    async _syncFromServer() {
        try {
            const j = await jget('/api/voice/config');
            if (!j || !j.config) return;
            const c = j.config;
            if (c.wakeWord) this.voice.set('wakeWord', c.wakeWord);
            if (c.wakeMode) this.voice.set('wakeMode', c.wakeMode);
            if (typeof c.interpret === 'boolean') this.voice.set('useModel', c.interpret);
            this._reflectSettings();
        } catch (_) { /* daemon predates the endpoint — local settings stand */ }
    }

    async _pushConfig(patch) {
        try {
            await fetch(api('/api/voice/config'), {
                method: 'POST', credentials: 'include',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(patch),
            });
        } catch (_) {}
    }

    _render() {
        const s = this.voice.settings;
        this.body.innerHTML = '';

        this._indicator = $el('div', { class: 'voice-indicator voice-indicator--off' });
        this._statusText = $el('span', { class: 'voice-status-text', text: 'Off' });
        const status = $el('div', { class: 'voice-status', role: 'status', 'aria-live': 'polite' }, [this._indicator, this._statusText]);

        this._startBtn = $el('button', { class: 'voice-btn voice-btn--start', type: 'button', text: '🎤 Listen' });
        this._stopBtn = $el('button', { class: 'voice-btn voice-btn--stop', type: 'button', text: '⏹ Stop' });
        this._stopBtn.style.display = 'none';
        const controls = $el('div', { class: 'voice-controls' }, [this._startBtn, this._stopBtn]);

        this._transcript = $el('div', { class: 'voice-transcript' }, [
            $el('small', { text: 'Say "' + s.wakeWord + '", then a command.' }),
        ]);

        // ── settings ──
        this._wakeInput = $el('input', { type: 'text', class: 'voice-input', value: s.wakeWord, spellcheck: 'false' });
        this._modeSel = $el('select', { class: 'voice-select' }, [
            $el('option', { value: 'wake', text: 'Wake word' }),
            $el('option', { value: 'always', text: 'Always on' }),
        ]);
        this._modeSel.value = s.wakeMode;
        this._verbSel = $el('select', { class: 'voice-select' }, [
            $el('option', { value: 'brief', text: 'Brief' }),
            $el('option', { value: 'detailed', text: 'Detailed' }),
        ]);
        this._verbSel.value = this.voice.verbosity;
        this._rateInput = $el('input', { type: 'range', class: 'voice-range', min: '0.6', max: '2', step: '0.1', value: String(s.rate) });
        this._rateVal = $el('span', { class: 'voice-rate-value', text: Number(s.rate).toFixed(1) + '×' });
        this._modelChk = $el('input', { type: 'checkbox', class: 'voice-check' });
        this._modelChk.checked = !!s.useModel;
        this._confirmChk = $el('input', { type: 'checkbox', class: 'voice-check' });
        this._confirmChk.checked = s.speakConfirmations !== false;

        const settings = $el('details', { class: 'voice-settings' }, [
            $el('summary', { text: 'Voice settings' }),
            $el('div', { class: 'voice-settings-body' }, [
                row('Wake phrase', this._wakeInput),
                row('Mode', this._modeSel),
                row('Read back', this._verbSel),
                row('Speed', $el('div', { class: 'voice-row' }, [this._rateInput, this._rateVal])),
                row('Confirm out loud', this._confirmChk),
                row('Understand free speech', this._modelChk),
                $el('div', { class: 'voice-hint' },
                    'Free speech that matches no built-in phrase is sent to Claude (Haiku) through your Claude Code login, with your open tab names and project names, to be turned into a command. Turn it off to stay on the built-in phrase list and send nothing.'),
            ]),
        ]);

        // ── audio devices ──
        this._audioBody = $el('div', { class: 'voice-audio-body' });
        const audioSec = $el('details', { class: 'voice-settings' }, [
            $el('summary', { text: 'Headset & audio' }),
            this._audioBody,
        ]);
        audioSec.addEventListener('toggle', () => {
            if (typeof VoiceAudio === 'undefined') return;
            if (!audioSec.open) { if (this.audioPanel) this.audioPanel.pause(); return; }
            if (this.audioPanel) { this.audioPanel.resume(); return; }
            // No mic prompt here: opening a disclosure is not a reason to ask
            // for the microphone. Listen asks when the user actually starts.
            this.audioPanel = new VoiceAudio({ api, onStatus: (m) => this._log(m) });
            this.audioPanel.mount(this._audioBody);
        });
        this._audioSec = audioSec;

        // ── what can I say ──
        // Voice is undiscoverable without this: nothing on screen tells you
        // the phrases exist. Rendered from the same registry that executes
        // them, so the list can never advertise a command that doesn't work.
        this._phrasesBody = $el('div', { class: 'voice-phrases-body' });
        const phrasesSec = $el('details', { class: 'voice-settings' }, [
            $el('summary', { text: 'What can I say' }),
            this._phrasesBody,
        ]);
        this._phrasesSection = phrasesSec;
        phrasesSec.addEventListener('toggle', () => {
            if (phrasesSec.open && !this._phrasesReady) this._renderPhrases();
        });

        // ── vision ──
        this._visionBody = $el('div', { class: 'voice-vision-body' });
        const visionSec = $el('details', { class: 'voice-settings' }, [
            $el('summary', { text: 'Camera & glasses' }),
            this._visionBody,
        ]);
        visionSec.addEventListener('toggle', () => {
            if (visionSec.open && !this._visionReady) this._renderVision();
        });

        this.body.appendChild(status);
        this.body.appendChild(controls);
        this.body.appendChild(this._transcript);
        this.body.appendChild(settings);
        this.body.appendChild(phrasesSec);
        this.body.appendChild(audioSec);
        this.body.appendChild(visionSec);

        function row(label, control) {
            return $el('label', { class: 'voice-setting' }, [$el('span', { text: label }), control]);
        }
    }

    _wire() {
        this._startBtn.addEventListener('click', () => {
            // Commands and dictation share one microphone: a dictated "stop"
            // must never reach the command parser as a Ctrl-C.
            if (this.ctx.onVoiceStart) this.ctx.onVoiceStart();
            if (this.voice.start()) {
                this._log(this.voice.settings.wakeMode === 'wake'
                    ? 'Say “' + this.voice.settings.wakeWord + ', next tab” or open “What can I say”.'
                    : 'Listening for commands. Open “What can I say” for examples.');
            }
        });
        this._stopBtn.addEventListener('click', () => {
            this.voice.stop();
            this._stopBtn.style.display = 'none';
            this._startBtn.style.display = '';
        });

        this._wakeInput.addEventListener('change', () => {
            const w = this._wakeInput.value.trim().toLowerCase() || 'hey anton';
            this._wakeInput.value = w;
            this.voice.setWakeWord(w);
            this._pushConfig({ wakeWord: w });
            this._log('Wake phrase: "' + w + '"');
        });
        this._modeSel.addEventListener('change', () => {
            this.voice.set('wakeMode', this._modeSel.value);
            this._pushConfig({ wakeMode: this._modeSel.value });
        });
        this._verbSel.addEventListener('change', () => this.voice.setVerbosity(this._verbSel.value));
        this._rateInput.addEventListener('input', () => {
            const r = Number(this._rateInput.value);
            this.voice.setRate(r);
            this._rateVal.textContent = r.toFixed(1) + '×';
        });
        // Off → a control still runs and still logs, it just stops announcing
        // itself. Answers you asked for ("read the output") keep speaking.
        this._confirmChk.addEventListener('change', () => {
            this.voice.setSpeakConfirmations(this._confirmChk.checked);
        });
        this._modelChk.addEventListener('change', () => {
            this.voice.set('useModel', this._modelChk.checked);
            this._pushConfig({ interpret: this._modelChk.checked });
        });

        this.voice.onStatusChange = (st) => this._paintStatus(st);
        this.voice.onFeedback = (line) => this._log(line);
        this.voice.onTranscript = (text, m) => {
            if (m.final) this._log('“' + text + '”');
            else this._log('… ' + text, true);
        };
        this.voice.onCommand = (intent, params, meta) => {
            this._log('▸ ' + intent + (meta && meta.source === 'model' ? ' (model)' : ''));
            if (this.cmd) this.cmd.handle(intent, params, meta);
            else this.voice.speak('Terminal control is not loaded.');
        };
        this.voice.onError = (err) => this._log('⚠ ' + (err.message || err.error), false, true);
    }

    _reflectSettings() {
        if (!this._wakeInput) return;
        const s = this.voice.settings;
        this._wakeInput.value = s.wakeWord;
        this._modeSel.value = s.wakeMode;
        this._modelChk.checked = !!s.useModel;
        if (this._confirmChk) this._confirmChk.checked = s.speakConfirmations !== false;
    }

    _paintStatus(st) {
        if (!this._indicator) return;
        // Voice can switch itself off (mic denied, or eight failures in a
        // row). The buttons are toggled in the click handlers, so mirror the
        // real state here or "Tap Listen to retry" points at a hidden button.
        if (this._startBtn && this._stopBtn) {
            this._startBtn.style.display = st.enabled ? 'none' : '';
            this._stopBtn.style.display = st.enabled ? '' : 'none';
        }
        let cls = 'off', text = 'Off';
        if (st.speaking) { cls = 'speaking'; text = 'Speaking'; }
        else if (st.thinking) { cls = 'thinking'; text = 'Thinking…'; }
        else if (st.enabled && st.awake) { cls = 'awake'; text = 'Listening — go ahead'; }
        else if (st.enabled && st.listening) { cls = 'listening'; text = 'Waiting for "' + st.wakeWord + '"'; }
        else if (st.enabled) { cls = 'ready'; text = 'Starting…'; }
        this._indicator.className = 'voice-indicator voice-indicator--' + cls;
        this._statusText.textContent = text;
        if (this.ctx.onVoiceStatus) this.ctx.onVoiceStatus(st, text);
    }

    _log(line, interim, warn) {
        if (!this._transcript) return;
        const small = $el('small', { text: line });
        if (warn) small.style.color = 'var(--soa-red, #ff6b6b)';
        if (interim) small.style.opacity = '0.55';
        this._transcript.innerHTML = '';
        this._transcript.appendChild(small);
    }

    // ── "what can I say" panel ────────────────────────────────────────────
    _renderPhrases() {
        this._phrasesReady = true;
        const el = this._phrasesBody;
        el.innerHTML = '';

        // Terminal commands are hand-written because they take arguments the
        // registry's fixed phrases can't express.
        const terminal = [
            ['Read output', 'read the output · what is happening · any errors'],
            ['Work', 'run npm test · type <text> · press enter · continue · stop'],
            ['Agent', 'change model to opus · how is my usage · how are the agents'],
            ['Navigate', 'go to the <name> project · go to tab 3 · next tab'],
            ['Free speech', 'help me finish the migration · take a look at the failing tests'],
            ['Voice', 'be brief · be detailed · go to sleep'],
        ];
        el.appendChild($el('div', { class: 'voice-sec-title', text: 'Terminal' }));
        for (const [name, phrases] of terminal) {
            el.appendChild($el('div', { class: 'voice-phrase' }, [
                $el('b', { text: name }), $el('span', { text: phrases }),
            ]));
        }

        if (typeof voiceActionGroups !== 'function') return;
        for (const [group, actions] of voiceActionGroups()) {
            el.appendChild($el('div', { class: 'voice-sec-title', text: group }));
            for (const a of actions) {
                // Clicking a row runs it — the list doubles as a button panel,
                // which is what you want when the room is too loud to talk.
                const row = $el('div', { class: 'voice-phrase voice-phrase--run' }, [
                    $el('b', { text: a.label }),
                    $el('span', { text: a.phrases.slice(0, 3).join(' · ') }),
                ]);
                row.addEventListener('click', () => {
                    if (this.cmd) this.cmd.handle('app_action', { actionId: a.id }, { source: 'click' });
                });
                el.appendChild(row);
            }
        }
    }

    // ── vision panel ──────────────────────────────────────────────────────
    async _renderVision() {
        this._visionReady = true;
        const el = this._visionBody;
        if (typeof VoiceVision === 'undefined') {
            el.innerHTML = '<div class="voice-hint voice-hint--warn">voice-vision.js did not load.</div>';
            return;
        }
        this.vision = new VoiceVision({ api });

        let status = {};
        try { status = await this.vision.watchStatus(); } catch (_) {}
        const cams = await this.vision.cameras().catch(() => []);

        el.innerHTML = '';

        // 1. Live camera / UVC glasses.
        const camSel = $el('select', { class: 'voice-select' },
            (cams.length ? cams : [{ deviceId: '', label: 'No camera detected' }]).map(c =>
                $el('option', { value: c.deviceId, text: (c.glasses ? '👓 ' : '') + c.label })));
        const shoot = $el('button', { class: 'voice-mini', type: 'button', text: '📷 Capture → agent' });
        shoot.addEventListener('click', async () => {
            this.vision.deviceId = camSel.value || null;
            this._log('Capturing…');
            try {
                const shot = (await this.vision.capture({})) || (await this.vision.captureViaFilePicker());
                if (!shot) return this._log('No image captured.', false, true);
                const tabId = this.cmd ? this.cmd.activeId : null;
                const j = await this.vision.sendToTab(shot.blob, tabId, 'Look at this image.');
                this._log('Sent ' + (j.name || 'image') + ' to the agent.');
            } catch (e) { this._log('Capture failed: ' + e.message, false, true); }
        });
        el.appendChild($el('div', { class: 'voice-sec-title', text: 'Camera' }));
        el.appendChild(camSel);
        el.appendChild($el('div', { class: 'voice-row' }, [shoot]));

        // 2. Watch folder — the Meta Ray-Ban route.
        el.appendChild($el('div', { class: 'voice-sec-title', text: 'Glasses photo sync' }));
        const dirInput = $el('input', {
            type: 'text', class: 'voice-input', spellcheck: 'false',
            placeholder: '~/Pictures/Meta View',
            value: status.watching || '',
        });
        const enable = $el('input', { type: 'checkbox', class: 'voice-check' });
        enable.checked = !!status.enabled;
        const apply = async () => {
            const r = await this.vision.setWatch({
                enabled: enable.checked,
                watchDir: dirInput.value.trim(),
                targetTab: null,
                prompt: 'Look at this image and tell me what you see.',
            }).catch(e => ({ ok: false, error: e.message }));
            if (r && r.watch && r.watch.ok === false) this._log('Watch failed: ' + r.watch.error, false, true);
            else this._log(enable.checked ? 'Watching ' + dirInput.value : 'Watch off.');
        };
        enable.addEventListener('change', apply);
        dirInput.addEventListener('change', apply);
        el.appendChild($el('label', { class: 'voice-setting' }, [$el('span', { text: 'Auto-ingest new photos' }), enable]));
        el.appendChild(dirInput);
        for (const s of (status.suggestions || [])) {
            const b = $el('button', { class: 'voice-mini', type: 'button', text: s.replace(/^.*\//, '') });
            b.title = s;
            b.addEventListener('click', () => { dirInput.value = s; apply(); });
            el.appendChild(b);
        }
        el.appendChild($el('div', { class: 'voice-hint' },
            'Meta Ray-Bans have no camera API. Point this at the folder their photos sync into ' +
            '(Meta AI app → iCloud Photos → a synced folder) and every new picture is handed to the ' +
            'agent by path. Glasses that expose a plain USB camera appear in the Camera list above.'));
    }

    destroy() {
        if (this.voice) this.voice.stop();
        if (this.audioPanel) this.audioPanel.destroy();
        super.destroy();
    }
}

// One voice session for the page, independent of sidebar layout/rebuilds.
// Opening the panel only reveals controls; Listen requests the microphone.
let _voiceToolbar = null;
export function mountVoiceToolbar(ctx = {}) {
    const button = document.getElementById('toggle-voice');
    if (!button) return null;
    if (_voiceToolbar) return _voiceToolbar;

    const more = document.getElementById('toggle-more');
    const syncMic = () => {
        if (!more) return;
        const state = button.dataset.state === 'on' ? 'Voice on'
            : button.querySelector('.dictate-light:not([hidden])') ? 'Dictation on' : '';
        more.toggleAttribute('data-mic', !!state);
        more.title = state ? `More actions · ${state}` : 'More actions';
        more.setAttribute('aria-label', more.title);
    };
    let widget = null;
    const panel = $el('section', {
        id: 'voice-panel', class: 'voice-panel', role: 'dialog',
        'aria-label': 'Voice controls', tabindex: '-1',
    });
    panel.hidden = true;
    const closeBtn = $el('button', {
        type: 'button', class: 'voice-panel-close', text: '×',
        'aria-label': 'Close voice controls', title: 'Close voice controls (Escape)',
    });
    panel.appendChild(closeBtn);
    const host = $el('div', { class: 'voice-panel-body' });
    // Dictation sits above the command widget and apart from it: it needs no
    // SpeechRecognition when the Mac's Whisper answers, so it stays usable in
    // browsers where the command widget cannot run.
    let returnFocus = null;
    const dictate = isSandbox() ? null : _mountDictation(button, () => widget, syncMic, () => {
        // Turning dictation on hands focus back to the field it was opened
        // from, so the next words land there without another click.
        const back = returnFocus;
        if (back && back.isConnected && (isEditable(back) || back.closest('.xterm'))) { close(); back.focus(); }
    });
    if (dictate) panel.appendChild(dictate.row);
    panel.appendChild(host);
    panel.appendChild($el('p', { class: 'voice-hint voice-panel-hint',
        text: 'Closing this panel keeps the mic on. Choose Stop to end listening.' }));
    (document.getElementById('shell') || document.body).appendChild(panel);

    const activity = () => {
        if (!widget) return;
        if (panel.hidden || document.hidden) widget._suspend();
        else widget._resume();
    };
    const close = (restoreFocus = false) => {
        panel.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        activity();
        if (restoreFocus) (more || button).focus();
    };
    // Remember the field before the menu takes focus, so dictation can return to it.
    let preFocus = null;
    const notePreFocus = event => { preFocus = event.relatedTarget || document.activeElement; };
    const open = () => {
        const active = preFocus || document.activeElement;
        preFocus = null;
        returnFocus = active && active !== document.body && !panel.contains(active) && !button.contains(active) ? active : null;
        if (!widget && !isSandbox()) {
            widget = new VoiceControlWidget({ parent: host, ctx: { ...ctx,
                onVoiceStart: () => dictate?.dictation.stop(),
                onVoiceStatus: (st, status) => {
                    button.dataset.state = st.enabled ? 'on' : 'off';
                    syncMic();
                    const label = 'Voice controls — ' + (st.enabled ? status : 'microphone off');
                    button.title = label;
                    button.setAttribute('aria-label', label);
                    button.querySelector('.voice-toggle-label').textContent = st.enabled ? 'VOICE ON' : 'VOICE';
                },
            } });
        } else if (isSandbox()) {
            host.textContent = 'Connect to your terminal server to use voice controls.';
        }
        panel.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        activity();
        const primary = widget?.voice?.isEnabled ? widget._stopBtn : widget?._startBtn;
        (primary || closeBtn).focus();
    };
    const toggle = () => panel.hidden ? open() : close(true);
    const outside = e => {
        if (!panel.hidden && !panel.contains(e.target) && !button.contains(e.target)) close();
    };
    const keydown = e => {
        if (!panel.hidden && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close(true);
        }
    };
    const focusout = e => {
        if (e.relatedTarget && !panel.contains(e.relatedTarget) && !button.contains(e.relatedTarget)) close();
    };
    const trigger = more || button;
    trigger.addEventListener('pointerdown', notePreFocus);
    trigger.addEventListener('focus', notePreFocus);
    button.addEventListener('click', toggle);
    closeBtn.addEventListener('click', () => close(true));
    panel.addEventListener('focusout', focusout);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('visibilitychange', activity);
    _voiceToolbar = { open, close, destroy() {
        close();
        dictate?.destroy();
        widget?.destroy();
        panel.remove();
        button.removeEventListener('click', toggle);
        trigger.removeEventListener('pointerdown', notePreFocus);
        trigger.removeEventListener('focus', notePreFocus);
        document.removeEventListener('pointerdown', outside, true);
        document.removeEventListener('keydown', keydown, true);
        document.removeEventListener('visibilitychange', activity);
        _voiceToolbar = null;
    } };
    return _voiceToolbar;
}

// Dictation: the panel row (toggle + status) and the light on the mic button.
// The engine (m/dictation.js) owns the mic and the typing; this only paints it
// and says how to reach Whisper and the terminal.
const DICTATE_STATE_TEXT = { idle: 'Off', listening: 'Listening', transcribing: 'Transcribing…', error: 'Problem' };
function _mountDictation(button, getWidget, syncMic, afterStart) {
    const light = $el('span', { class: 'dictate-light', 'data-state': 'idle', 'aria-hidden': 'true' });
    light.hidden = true;
    button.appendChild(light);
    const rowLight = $el('span', { class: 'dictate-light', 'data-state': 'idle', 'aria-hidden': 'true' });
    const status = $el('span', { class: 'dictate-status', text: 'Off' });
    const toggle = $el('button', { type: 'button', class: 'voice-btn dictate-toggle', 'aria-pressed': 'false', text: 'Start dictation' });
    const DEFAULT_NOTE = 'Speech is typed into the focused text field or terminal. Enter is never pressed.';
    const note = $el('div', { class: 'voice-hint dictate-note', text: DEFAULT_NOTE });
    const row = $el('div', { class: 'dictate', role: 'group', 'aria-label': 'Dictation' }, [
        $el('div', { class: 'dictate-head', role: 'status', 'aria-live': 'polite' }, [rowLight, $el('b', { text: 'Dictation' }), status]),
        toggle, note,
    ]);

    const dictation = new Dictation({
        // Mac Whisper lives behind the paired daemon's /preview/6082. This page
        // may be served by another origin (the public site): the daemon answers
        // its allowlisted origins with CORS, so the same URL works from there.
        // With no daemon behind the page (its own origin, which has no
        // /preview), there is nothing to ask: the browser engines start at once.
        whisperUrl: p => {
            const u = api('/preview/6082' + p);
            try { if (new URL(u).origin === location.origin && !_daemonServesPage()) return null; } catch (_) { return null; }
            return u;
        },
        // The terminal: xterm's own helper textarea has focus, so route through
        // the tab's onData — the exact path a keystroke takes to the PTY.
        terminalSink: el => {
            const sh = (window.__SOA_WEB__ || {})._shell;
            if (!sh || !el.closest || !el.closest('.xterm')) return null;
            for (const [id, rt] of sh.tabs) {
                if (rt.container && rt.container.contains(el) && rt._onData) return { key: id, write: t => rt._onData(t) };
            }
            return null;
        },
        onState: st => {
            for (const l of [light, rowLight]) l.dataset.state = st.on ? st.state : 'idle';
            light.hidden = !st.on;
            syncMic();
            const text = st.on ? st.label + ' · ' + (st.detail || DICTATE_STATE_TEXT[st.state]) : 'Off';
            status.textContent = text;
            light.title = 'Dictation: ' + text;
            toggle.textContent = st.on ? 'Stop dictation' : 'Start dictation';
            toggle.setAttribute('aria-pressed', String(st.on));
            if (!st.on && st.state === 'idle') note.textContent = DEFAULT_NOTE;
        },
        onNotice: text => { note.textContent = text; },
    });

    toggle.addEventListener('click', () => {
        if (dictation.on) { dictation.stop(); return; }
        const w = getWidget();
        if (w && w.voice && w.voice.isEnabled) w.voice.stop();
        dictation.start();
        afterStart();
    });

    return { row, dictation, destroy() { dictation.destroy(); light.remove(); } };
}

// True when the page itself was served by a SoA daemon (the install), false
// on a static host such as the public site, where the paired daemon is on
// another origin. A same-origin backend configured explicitly also counts.
function _daemonServesPage() {
    const c = window.__SOA_WEB__ || {};
    const b = (c._resolvedBackend || c.backend || '').replace(/\/+$/, '');
    return !!b && b === location.origin;
}

// ── SYSTEM HEALTH ─────────────────────────────────────────────────────
// Temperature, CPU/memory and runaway processes from the Mac's soa-health
// service, a loopback service reached through the daemon's /preview/6084/
// proxy. The panel itself (m/health.js) is shared with the phone's ⋯ → Health
// sheet; this only gives it a widget frame and a polling cadence. Its switch
// carries .minimal-switch so the desktop packs paint it as their own.
//
// The service refuses cross-site requests and its replies carry no CORS, so a
// page on another origin than the daemon (the public site, paired over the
// tunnel) cannot use it: the widget then says so briefly and links to the
// daemon's own dashboard (the ?backend=&t= deep link). In sandbox mode it
// says a desktop backend is needed; on a same-origin page with no daemon
// behind it, it stays hidden.
class HealthWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.health', parent, intervalMs: 15000 });
        this.root.classList.add('health-widget');
        this._panel = null;
        if (isSandbox()) {
            this.body.appendChild($el('div', { class: 'widget-note', text: 'Install the desktop backend to watch this Mac’s health.' }));
            return;
        }
        let away = null;
        const statusUrl = api(HEALTH_PREFIX + '/status');
        if (!sameOrigin(statusUrl)) away = { href: _daemonDashboardUrl() };
        else if (!_daemonServesPage()) { this.root.hidden = true; return; }
        if (away && !away.href) { this.root.hidden = true; return; }
        this._panel = new HealthPanel({
            client: new HealthClient(p => api(HEALTH_PREFIX + p)),
            root: $el('div', { class: 'health-panel' }),
            switchClass: 'minimal-switch',
            variant: 'desk',
            away,
        });
        this.body.appendChild(this._panel.root);
    }
    tick() { if (this._panel) return this._panel.refresh(); }
    destroy() { if (this._panel) this._panel.destroy(); super.destroy(); }
}

// ── VMs ──────────────────────────────────────────────────────────────────
// Connect to, monitor and control cloud VMs. The panel lives in its own module
// (assets/vmPanel.js) and talks only to scripts/soa-vms behind the daemon's
// authenticated /preview/6087/ proxy; it is loaded lazily so a missing or
// broken panel never takes the rest of the sidebar down with it.
class VmWidget extends Widget {
    constructor({ parent }) {
        super({ title: 'VMs', parent, intervalMs: 10000 });
        this.root.classList.add('vm-widget');
        this._panel = null;
        if (isSandbox()) { this.root.hidden = true; return; }
        import('/assets/vmPanel.js?v=vms-20261220b').then(({ mountVmPanel, VMS_PREFIX }) => {
            if (this._destroyed) return;
            this._panel = mountVmPanel(this.body, {
                urlFor: p => api(VMS_PREFIX + p),
                openShell: async (title, line) => {
                    // Mark the tabs we have now, so the snapshot that names the
                    // new one is adopted and the view switches to it (the same
                    // intent the NEW_TAB button sets; app.js _onSnapshot).
                    const shell = (window.__SOA_WEB__ || {})._shell;
                    if (shell && shell.tabs) shell._adoptNewTabIds = new Set(shell.tabs.keys());
                    const r = await jpost('/api/tabs', { title });
                    const id = r && r.tab && r.tab.id;
                    if (id == null) throw new Error('could not open a tab');
                    await jpost(`/api/tabs/${id}/exec`, { line });
                    // Fallback if the snapshot raced ahead of the marker.
                    setTimeout(() => {
                        try { if (shell && shell.tabs.has(id) && shell.activeId !== id) shell._activate(id); } catch (_) {}
                    }, 600);
                },
            });
            // start() ticked before the module arrived; fetch now.
            this._panel.refresh();
        }).catch(e => {
            this.body.replaceChildren($el('div', { class: 'widget-note', text: 'VM panel failed to load: ' + e.message }));
        });
    }
    tick() { if (this._panel) return this._panel.refresh(); }
    destroy() { if (this._panel) this._panel.destroy(); super.destroy(); }
}

// The paired daemon's own dashboard, as the desktop deep link (?backend=&t=)
// that boots it straight into server mode. Null without a remote backend.
function _daemonDashboardUrl() {
    const b = currentBackend();
    if (!b || b === location.origin) return null;
    try {
        const u = new URL(b + '/');
        u.searchParams.set('backend', b);
        const t = currentToken();
        if (t) u.searchParams.set('t', t);
        return u.toString();
    } catch (_) { return null; }
}

// ── MERGED CARDS ─────────────────────────────────────────────────────
// One card, several sections. Every section is an ordinary widget built into
// a slot (so it keeps its own body, polling cadence and background pause) and
// fails alone: a section that throws says so instead of taking the card down.
class CompositeWidget extends Widget {
    constructor({ id, titleKey, helpKey, parent, parts }) {
        super({ titleKey, helpKey, parent, intervalMs: 0 });
        this.root.classList.add('widget-composite');
        this.parts = [];
        for (const part of parts) {
            if (!part) continue;
            const slot = $el('div', {
                class: 'widget-sec-slot', 'data-sec': part.key, 'data-sec-id': `${id}/${part.key}`, 'data-title-key': part.titleKey,
            });
            this.body.appendChild(slot);
            try { this.parts.push(part.make(slot)); }
            catch (err) {
                console.warn('[soa-web] section failed to mount:', `${id}/${part.key}`, err);
                slot.replaceChildren($el('div', { class: 'widget-note widget-note-warn', text: `${tr(part.titleKey)} · ${tr('widget.section_failed')}` }));
            }
        }
    }
    start() {
        super.start();
        for (const w of this.parts) {
            try { w.start(); } catch (err) { console.warn('[soa-web] section failed to start:', err); }
        }
    }
    destroy() {
        for (const w of this.parts) { try { w.destroy(); } catch (_) {} }
        this.parts = [];
        super.destroy();
    }
}

// ── PERMISSIONS ──────────────────────────────────────────────────────────
// What can reach this Mac, what runs without asking, what this browser allows
// and what data leaves the machine (m/permissions.js, shared with the phone's
// ⋯ → Permissions sheet). Its own switches carry .minimal-switch so the packs
// paint them; a control another widget owns is a "Go to" that lands on it.
const _JUMPS = {
    'connect.pair': { widget: 'mobile', section: 'pair', sel: '.mqr-actions' },
    'connect.password': { widget: 'mobile', section: 'pair', sel: '.mqr-pw' },
    'connect.account': { widget: 'mobile', section: 'account' },
    manager: { widget: 'manager' },
    autopilot: { widget: 'autopilot' },
    health: { widget: 'health' },
};
function _sidebarJump(target, ctx) {
    if (target === 'voice') {
        if (ctx && ctx.voiceToolbar && typeof ctx.voiceToolbar.open === 'function') { ctx.voiceToolbar.open(); return true; }
        return false;
    }
    const j = _JUMPS[target];
    if (!j) return false;
    const card = document.querySelector(`.sidebar-widgets > [data-widget="${j.widget}"]`);
    if (!card) return false;
    let el = card;
    if (j.section) {
        const sec = card.querySelector(`.widget-sec[data-section="${j.section}"]`);
        if (!sec) return false;
        if (sec._soaWidget) sec._soaWidget._setCollapsed(false);
        el = sec;
    }
    if (j.sel) el = el.querySelector(j.sel) || el;
    let smooth = true;
    try { smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) {}
    el.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    permFlash(el);
    const first = el.querySelector('button, [href], input');
    if (first) { try { first.focus({ preventScroll: true }); } catch (_) {} }
    return true;
}
const _loopbackHost = h => /^(localhost|127(?:\.\d+){3}|\[::1\]|::1)$/i.test(h || '');

// v2 (2026-11-24): every device starts folded once more, whatever it saved before.
const PERM_OPEN_KEY = 'card:permissions:open:v2';
class PermissionsWidget extends Widget {
    constructor({ parent, ctx }) {
        super({ titleKey: 'widget.permissions', helpKey: 'widget.permissions.help', parent, intervalMs: 20000 });
        this.root.classList.add('perm-widget');
        // The card folds to its header (the attention chip stays live), and
        // the full list also lives in Settings → PERMISSIONS. Folded by
        // default; the choice is remembered on this device.
        this._fold = $el('button', {
            type: 'button', class: 'widget-fold', 'aria-controls': 'perm-widget-body',
            onclick: () => this._setFolded(!this._folded),
        });
        this._titleEl.replaceWith(this._fold);
        this._fold.appendChild(this._titleEl);
        this.body.id = 'perm-widget-body';
        this._setFolded(!_readSections()[PERM_OPEN_KEY], false);
        // The header's summary: how many rows want a look, when any do.
        this._chip = $el('span', { class: 'perm-chip perm-head-chip', 'data-state': 'attention' });
        this._chip.hidden = true;
        this._headCtl.insertBefore(this._chip, this._headCtl.firstChild);
        const sandbox = isSandbox();
        let host = '';
        try { host = new URL(currentBackend()).hostname === location.hostname ? location.hostname : 'remote'; } catch (_) {}
        this._panel = new PermissionsPanel({
            client: new PermissionsClient({
                svc: p => api(PERMS_PREFIX + p), api: p => api(p), post: jpost, sandbox,
                // Until the service says how this page arrived, a dashboard
                // that is not on this Mac's loopback is treated as remote.
                modelOpts: { assumeProxied: !_loopbackHost(host) },
            }),
            root: $el('div', { class: 'perm-panel' }),
            switchClass: 'minimal-switch', variant: 'desk', t: tr,
            onJump: target => _sidebarJump(target, ctx),
            onSummary: m => {
                const n = m && m.attention;
                this._chip.hidden = !n;
                this._chip.textContent = n ? String(n) : '';
                this._chip.setAttribute('aria-label', n ? tr('perm.attention_n', { n }) : '');
                this._chip.title = n ? tr('perm.attention_n', { n }) : '';
            },
        });
        this.body.appendChild(this._panel.root);
    }
    _setFolded(folded, save = true) {
        this._folded = !!folded;
        this.body.hidden = this._folded;
        if (this._infoEl && this._folded) this._infoEl.hidden = true;
        this.root.classList.toggle('folded', this._folded);
        this._fold.setAttribute('aria-expanded', String(!this._folded));
        if (save) _writeSection(PERM_OPEN_KEY, !this._folded);
    }
    onLangChange() { this._panel.render(); }
    tick() { return this._panel.refresh(); }
    destroy() { this._panel.destroy(); super.destroy(); }
}

// Settings → PERMISSIONS: the same panel as the sidebar card, mounted into a
// settings pane. A "Go to" closes Settings first so the target is visible.
let _sidebarCtx = null;
export function mountPermissionsPane(root, { close } = {}) {
    let host = '';
    try { host = new URL(currentBackend()).hostname === location.hostname ? location.hostname : 'remote'; } catch (_) {}
    const panel = new PermissionsPanel({
        client: new PermissionsClient({
            svc: p => api(PERMS_PREFIX + p), api: p => api(p), post: jpost, sandbox: isSandbox(),
            modelOpts: { assumeProxied: !_loopbackHost(host) },
        }),
        root: $el('div', { class: 'perm-panel' }),
        switchClass: 'minimal-switch', variant: 'desk', t: tr,
        onJump: target => {
            if (typeof close === 'function') close();
            return _sidebarJump(target, _sidebarCtx);
        },
    });
    root.appendChild(panel.root);
    panel.refresh();
    const timer = setInterval(() => { if (!document.hidden) panel.refresh(); }, 20000);
    const onLang = () => panel.render();
    window.addEventListener('soa:lang', onLang);
    return () => { clearInterval(timer); window.removeEventListener('soa:lang', onLang); panel.destroy(); };
}

function _widgetRegistry() {
    return [
        { id: 'clock',     titleKey: 'widget.clock',       make: p => new ClockWidget({ parent: p }) },
        { id: 'claude',    titleKey: 'widget.claude',      make: p => new ClaudeUsageWidget({ parent: p }) },
        { id: 'health',    titleKey: 'widget.health',      make: p => new HealthWidget({ parent: p }) },
        { id: 'vms',       title: 'VMs',                   make: p => new VmWidget({ parent: p }) },
        { id: 'mobile',    titleKey: 'widget.connect',     make: (p, c) => new CompositeWidget({ id: 'mobile', titleKey: 'widget.connect', parent: p, parts: [
            { key: 'pair',    titleKey: 'widget.mobile_link', make: s => new MobileQRWidget({ parent: s, audio: c.audio }) },
            { key: 'account', titleKey: 'widget.account',     make: s => new CloudAccountWidget({ parent: s }) },
        ] }) },
        { id: 'globe',     titleKey: 'widget.globe',       make: p => new LocationGlobeWidget({ parent: p }) },
        { id: 'sysinfo',   titleKey: 'widget.system',      make: p => _systemCard(p) },
        { id: 'network',   titleKey: 'widget.network',     make: p => _networkCard(p) },
        { id: 'autopilot', titleKey: 'widget.autopilot',   make: p => new AutoPilotWidget({ parent: p }) },
        { id: 'manager',   titleKey: 'widget.manager',     make: p => new ManagerPanelWidget({ parent: p }) },
        { id: 'console',   titleKey: 'widget.console',     make: p => new ConsoleLogWidget({ parent: p }) },
        { id: 'commits',   titleKey: 'widget.commits',     make: p => new GitCommitsWidget({ parent: p }) },
        { id: 'perf',      titleKey: 'widget.perf',        make: p => new PerfWidget({ parent: p }) },
        // Low in the list: looked at now and then, not watched.
        { id: 'permissions', titleKey: 'widget.permissions', make: (p, c) => new PermissionsWidget({ parent: p, ctx: c }) },
        // Last by default: setup and the project, not something watched.
        { id: 'about',     titleKey: 'widget.about',       make: p => new CompositeWidget({ id: 'about', titleKey: 'widget.about', parent: p, parts: [
            { key: 'update',     titleKey: 'widget.installer',  make: s => new InstallerWidget({ parent: s }) },
            { key: 'contribute', titleKey: 'widget.contribute', make: s => new ContributeWidget({ parent: s }) },
        ] }) },
    ];
}

// SYSTEM and NETWORK are the same cards in both sidebars; each section takes
// its browser-only path in sandbox mode.
function _systemCard(p) {
    return new CompositeWidget({ id: 'sysinfo', titleKey: 'widget.system', parent: p, parts: [
        { key: 'machine', titleKey: 'widget.section.machine', make: s => new SysInfoWidget({ parent: s }) },
        { key: 'cpu',     titleKey: 'widget.cpu',             make: s => new CpuInfoWidget({ parent: s }) },
        { key: 'memory',  titleKey: 'widget.memory',          make: s => new RamWatcherWidget({ parent: s }) },
        { key: 'power',   titleKey: 'widget.section.power',   make: s => new DeviceStatusWidget({ parent: s }) },
    ] });
}
function _networkCard(p) {
    return new CompositeWidget({ id: 'network', titleKey: 'widget.network', parent: p, parts: [
        { key: 'pulse',     titleKey: 'widget.net_chart',         make: s => new NetChartWidget({ parent: s }) },
        { key: 'addresses', titleKey: 'widget.section.addresses', make: s => new NetStatWidget({ parent: s }) },
    ] });
}

const SIDEBAR_LAYOUT_KEY = 'soa-web:sidebar-layout';
const SANDBOX_LAYOUT_KEY = 'soa-web:sidebar-layout-sandbox';   // sandbox keeps its own arrangement
// The saved order + on/off, migrated and reconciled with the registry
// (assets/sidebarLayout.js — pure, so the merges are unit-tested).
const _storage = (() => { try { return window.localStorage; } catch (_) { return null; } })();
// Order migrations for widgets added on this side after sidebarLayout.js's
// list was cut. They share its `<key>:migrations` record and run once each.
const LOCAL_LAYOUT_MIGRATIONS = [
    // VMs (2026-12-08) sits right under SYSTEM HEALTH.
    { id: 'vms-after-health-20261208', apply: (l) => {
        const i = l.findIndex(e => e.id === 'vms'); if (i === -1) return;
        const [v] = l.splice(i, 1); const h = l.findIndex(e => e.id === 'health');
        l.splice(h === -1 ? l.length : h + 1, 0, v);
    } },
];
function _loadLayout(key, ids) {
    const layout = loadLayout(_storage, key, ids);
    let done = [];
    try { done = JSON.parse(_storage && _storage.getItem(key + ':migrations')) || []; } catch (_) {}
    if (!Array.isArray(done)) done = [];
    let changed = false;
    for (const m of LOCAL_LAYOUT_MIGRATIONS) {
        if (done.includes(m.id)) continue;
        try { m.apply(layout); } catch (_) {}
        done.push(m.id); changed = true;
    }
    if (changed) {
        try { _storage && _storage.setItem(key + ':migrations', JSON.stringify(done)); } catch (_) {}
        _saveLayout(key, layout);
    }
    return layout;
}
function _saveLayout(key, layout) { saveLayout(_storage, key, layout); }

// Shared composition for both sidebars: a persistent tools row (CUSTOMIZE
// button) + a host the widgets rebuild into whenever the layout changes.
function _composeSidebar(parent, reg, layoutKey, ctx) {
    const byId = Object.fromEntries(reg.map(w => [w.id, w]));
    const ids = reg.map(w => w.id);
    let layout = _loadLayout(layoutKey, ids);
    let widgets = [];

    const host = $el('div', { class: 'sidebar-widgets' });
    const editBtn = $el('button', {
        class: 'sidebar-edit-btn', text: '⚙ ' + tr('sidebar.customize'),
        onclick: () => _openSidebarManager(reg, layout, next => { layout = next; _saveLayout(layoutKey, layout); build(); }),
    });
    parent.replaceChildren($el('div', { class: 'sidebar-tools' }, [editBtn]), host);

    // One widget must not be able to take out the sidebar.
    //
    // This was a bare map: a widget whose constructor threw ended the whole
    // pass, so every widget BELOW it in the layout silently never mounted. The
    // globe is the realistic trigger — it builds a WebGL scene, and a browser
    // with no GPU context to give (a starved machine, a blocklisted driver)
    // fails right there, taking NETWORK, MANAGER, PERF and everything else down
    // with it. Nothing on screen says so; the sidebar just stops, and it stops
    // exactly when the machine is already in trouble and you most want to look
    // at it. Each widget now fails alone, and says which one did.
    const build = () => {
        widgets.forEach(w => { try { w.destroy(); } catch (_) {} });
        host.replaceChildren();
        widgets = [];
        for (const e of layout.filter(x => x.on)) {
            const def = byId[e.id];
            if (!def) continue;              // a widget that no longer exists
            try {
                const w = def.make(host, ctx);
                // The card's id, for "Go to" jumps (Permissions) and tests.
                if (w && w.root) w.root.dataset.widget = e.id;
                widgets.push(w);
            }
            catch (err) { console.warn('[soa-web] widget failed to mount:', e.id, err); }
        }
        for (const w of widgets) {
            try { w.start(); } catch (err) { console.warn('[soa-web] widget failed to start:', err); }
        }
    };
    build();

    const relabel = () => { editBtn.textContent = '⚙ ' + tr('sidebar.customize'); };
    window.addEventListener('soa:lang', relabel);
    return {
        destroy: () => { window.removeEventListener('soa:lang', relabel); widgets.forEach(w => w.destroy()); },
        widgets, rebuild: build,
    };
}

export function mountSidebar(parent, ctx = {}) {
    _sidebarCtx = ctx;
    const voiceToolbar = mountVoiceToolbar(ctx);
    const sidebar = _composeSidebar(parent, _widgetRegistry(), SIDEBAR_LAYOUT_KEY, { ...ctx, voiceToolbar });
    return { ...sidebar, destroy() { sidebar.destroy(); voiceToolbar?.destroy(); } };
}

// CUSTOMIZE panel — reorder (↑/↓) + show/hide each widget, applied live so the
// sidebar behind the modal updates as you go. apply(newLayout) persists +
// rebuilds; we keep editing the same working array we hand back.
function _openSidebarManager(reg, layout, apply) {
    const byId = Object.fromEntries(reg.map(w => [w.id, w]));
    let work = layout.map(e => ({ ...e }));

    const backdrop = $el('div', { class: 'soa-modal-backdrop sidebar-mgr-drop' });
    const close = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });

    const listEl = $el('div', { class: 'smgr-list' });
    const commit = () => { apply(work.map(e => ({ ...e }))); render(); };
    const move = (i, d) => { const j = i + d; if (j < 0 || j >= work.length) return; [work[i], work[j]] = [work[j], work[i]]; commit(); };
    // Drag-to-reorder (desktop). Touch devices fall back to the ↑/↓ buttons,
    // which stay for precision + accessibility.
    let dragId = null;
    const clearDropHints = () => listEl.querySelectorAll('.smgr-row').forEach(r => r.classList.remove('drop-above', 'drop-below'));
    const render = () => {
        listEl.replaceChildren(...work.map((e, i) => {
            const w = byId[e.id]; if (!w) return null;
            const row = $el('div', { class: 'smgr-row' + (e.on ? '' : ' off'), draggable: 'true' }, [
                $el('span', { class: 'smgr-grip', title: tr('sidebar.drag'), text: '⠿' }),
                $el('span', { class: 'smgr-name', text: w.titleKey ? tr(w.titleKey) : w.title }),
                $el('span', { class: 'smgr-btns' }, [
                    $el('button', { class: 'smgr-mv', text: '↑', title: tr('sidebar.up'), disabled: i === 0 ? '' : null, onclick: () => move(i, -1) }),
                    $el('button', { class: 'smgr-mv', text: '↓', title: tr('sidebar.down'), disabled: i === work.length - 1 ? '' : null, onclick: () => move(i, 1) }),
                    $el('button', { class: 'smgr-eye' + (e.on ? ' on' : ''), text: e.on ? tr('sidebar.shown') : tr('sidebar.hidden'), onclick: () => { e.on = !e.on; commit(); } }),
                ]),
            ]);
            row.addEventListener('dragstart', ev => { dragId = e.id; row.classList.add('dragging'); try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', e.id); } catch (_) {} });
            row.addEventListener('dragend', () => { dragId = null; row.classList.remove('dragging'); clearDropHints(); });
            row.addEventListener('dragover', ev => {
                if (dragId == null || dragId === e.id) return;
                ev.preventDefault();
                const r = row.getBoundingClientRect();
                const below = (ev.clientY - r.top) > r.height / 2;
                clearDropHints();
                row.classList.add(below ? 'drop-below' : 'drop-above');
            });
            row.addEventListener('drop', ev => {
                ev.preventDefault();
                if (dragId == null || dragId === e.id) return;
                const r = row.getBoundingClientRect();
                const below = (ev.clientY - r.top) > r.height / 2;
                const from = work.findIndex(x => x.id === dragId);
                if (from < 0) return;
                const [moved] = work.splice(from, 1);
                let to = work.findIndex(x => x.id === e.id);
                if (to < 0) to = work.length;
                if (below) to += 1;
                work.splice(to, 0, moved);
                commit();
            });
            return row;
        }).filter(Boolean));
    };
    render();

    const panel = $el('div', { class: 'soa-modal sidebar-mgr' }, [
        $el('div', { class: 'soa-modal-title', text: tr('sidebar.customize_title') }),
        $el('div', { class: 'smgr-hint', text: tr('sidebar.customize_hint') }),
        listEl,
        $el('div', { class: 'smgr-foot' }, [
            $el('button', { class: 'widget-btn widget-btn-ghost', text: tr('sidebar.reset'), onclick: () => { work = reg.map(w => ({ id: w.id, on: true })); commit(); } }),
            $el('button', { class: 'widget-btn', text: tr('sidebar.done'), onclick: close }),
        ]),
    ]);
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
}

// ── SANDBOX (WC mode) ────────────────────────────────────────────────────
// Static info about the in-browser sandbox. No polling — the values don't
// change during a session. Shown in place of SYSTEM/CPU/etc. when the app
// is running without a backend.
class SandboxInfoWidget extends Widget {
    constructor({ parent }) {
        super({ titleKey: 'widget.sandbox', parent, intervalMs: 0 });
    }
    onLangChange() { this.tick(); }
    tick() {
        this.setRows([
            ['ENGINE', 'WebContainer'],
            ['SHELL', 'jsh'],
            ['FS', tr('widget.sandbox.fs')],
            ['HOST', location.host || '—'],
        ]);
    }
}

// ── LOCAL SETUP (WC mode) ───────────────────────────────────────────────
// Card that explains how to get a real shell and exposes the install
// command + a "connect remote" affordance. ctx.onInstall / ctx.onConnect
// are wired by the WC shell to its modal flows.
class LocalSetupWidget extends Widget {
    constructor({ parent, onInstall, onConnect }) {
        super({ titleKey: 'widget.local', helpKey: 'widget.local.body', parent, intervalMs: 0 });
        this.onInstall = onInstall;
        this.onConnect = onConnect;
    }
    onLangChange() { this.tick(); }
    tick() {
        // Explanation moved to the ⓘ help panel.
        this.body.replaceChildren(
            $el('button', {
                class: 'widget-btn',
                text: tr('widget.local.install'),
                onclick: () => this.onInstall && this.onInstall(),
            }),
            $el('button', {
                class: 'widget-btn widget-btn-ghost',
                text: tr('widget.local.connect'),
                onclick: () => this.onConnect && this.onConnect(),
            }),
        );
    }
}

// Sandbox roster (no backend): LOCAL SETUP + SANDBOX in place of the
// install-only widgets. Each widget detects isSandbox() and renders either
// browser-native data or a "install the backend to see X" empty state.
function _sandboxRegistry() {
    return [
        { id: 'clock',    titleKey: 'widget.clock',       make: p => new ClockWidget({ parent: p }) },
        { id: 'local',    titleKey: 'widget.local',       make: (p, c) => new CompositeWidget({ id: 'local', titleKey: 'widget.local', parent: p, parts: [
            { key: 'setup',   titleKey: 'widget.section.setup', make: s => new LocalSetupWidget({ parent: s, onInstall: c.onInstall, onConnect: c.onConnect }) },
            { key: 'sandbox', titleKey: 'widget.sandbox', make: s => new SandboxInfoWidget({ parent: s }) },
        ] }) },
        { id: 'mobile',   titleKey: 'widget.connect',     make: (p, c) => new CompositeWidget({ id: 'mobile', titleKey: 'widget.connect', parent: p, parts: [
            { key: 'pair',    titleKey: 'widget.mobile_link', make: s => new MobileQRWidget({ parent: s, audio: c.audio }) },
            { key: 'account', titleKey: 'widget.account',     make: s => new CloudAccountWidget({ parent: s }) },
        ] }) },
        { id: 'globe',    titleKey: 'widget.globe',       make: p => new LocationGlobeWidget({ parent: p }) },
        { id: 'sysinfo',  titleKey: 'widget.system',      make: p => _systemCard(p) },
        { id: 'network',  titleKey: 'widget.network',     make: p => _networkCard(p) },
        { id: 'permissions', titleKey: 'widget.permissions', make: (p, c) => new PermissionsWidget({ parent: p, ctx: c }) },
        // No installer here: LOCAL SETUP already offers the install.
        { id: 'about',    titleKey: 'widget.about',       make: p => new CompositeWidget({ id: 'about', titleKey: 'widget.about', parent: p, parts: [
            { key: 'contribute', titleKey: 'widget.contribute', make: s => new ContributeWidget({ parent: s }) },
        ] }) },
    ];
}

export function mountSandboxSidebar(parent, ctx = {}) {
    _sidebarCtx = ctx;
    // Flag the page as sandbox so every widget's tick() takes its browser-only
    // path and never pokes /api/*. Same customize/reorder/hide + ⓘ machinery as
    // server mode, under its own layout key.
    (window.__SOA_WEB__ = window.__SOA_WEB__ || {})._sandbox = true;
    const voiceToolbar = mountVoiceToolbar(ctx);
    const sidebar = _composeSidebar(parent, _sandboxRegistry(), SANDBOX_LAYOUT_KEY, { ...ctx, voiceToolbar });
    return { ...sidebar, destroy() { sidebar.destroy(); voiceToolbar?.destroy(); } };
}
