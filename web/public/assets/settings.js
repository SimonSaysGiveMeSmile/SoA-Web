/**
 * Web-app subset of the desktop Settings panel.
 *
 * The Electron build exposes knobs for shell, monitor placement, ad overlay,
 * etc. — none of which apply in the browser. Here we keep only the subset
 * that maps onto things a web runtime actually controls:
 *
 *   Appearance: terminal font size, cursor blink, hide OS cursor, skip intro
 *   Audio:      enable, master volume, mute recurring feedback cues
 *   Clock:      12h / 24h sidebar widget
 *   Language:   delegates to i18n.js (its own storage)
 *   Connection: shows the resolved backend and clears the saved one
 *
 * Consumers subscribe via `onSettings` or read `getSettings()`. Mutations
 * broadcast a `soa:settings` window event so widgets/tabs can re-render.
 */

import { t as tr, LANGS, getLang, setLang } from '/assets/i18n.js?v=35';

import { DESIGN_PACKS, designPackPicker } from '/assets/design-packs.js?v=web-20261102';
import { getAutoFocusPref, setAutoFocusPref, AUTOFOCUS_PREFS } from '/m/focusPolicy.js?v=web-20261102';

const STORAGE_KEY = 'soa-web:settings';
const LS_BACKEND_KEY = 'soa_web_backend';

export const DEFAULTS = Object.freeze({
    theme: 'dark',   // default to dark regardless of system preference
    uiLang: 'windows11',  // Design pack ID (default: Windows 11); choices are defined in DESIGN_PACKS.
    termFontSize: 13,
    cursorBlink: true,
    nocursor: false,
    nointro: false,
    // Sound FX default to MUTED: a terminal that chirps on every panel toggle is
    // a surprise on first run, and someone who wants it turns it on once.
    audio: false,
    audioVolume: 1.0,
    disableFeedbackAudio: false,
    agentDoneSound: true,
    clockHours: 24,
    clockFace: 'digital',      // 'digital' | 'analog'
    // Cities the CLOCK widget tracks alongside local time. IANA zone names.
    clockZones: ['America/New_York', 'Europe/London', 'Asia/Tokyo', 'UTC'],
    // Which cells the unified view switcher shows. Terminal (tabs) is the
    // always-available escape hatch; the rest are user-customizable.
    viewButtons: { tabs: true, tiles: true, manager: true, chat: true, meeting: true, monitor: true },
});

// Every switchable view's key. This list is what asViewButtons iterates, so a
// key missing HERE is silently dropped on every normalize() — the checkbox
// flips, saves, and comes back on with no error anywhere. Add a new view to
// DEFAULTS.viewButtons, to this array, AND to viewButtonsControl's defs.
const VIEW_KEYS = ['tabs', 'tiles', 'manager', 'chat', 'meeting', 'monitor'];
function asViewButtons(v) {
    const src = (v && typeof v === 'object') ? v : {};
    const out = {};
    for (const k of VIEW_KEYS) out[k] = src[k] !== false;   // default: shown
    out.tabs = true;                                        // terminal always on
    return out;
}

// A zone is kept only if the platform can actually format with it, so a typo
// degrades to "that city disappears" rather than throwing inside a 1s tick.
const MAX_ZONES = 6;
function asZones(v) {
    const src = Array.isArray(v) ? v : DEFAULTS.clockZones;
    const out = [];
    for (const raw of src) {
        const z = String(raw || '').trim();
        if (!z || out.includes(z)) continue;
        try { new Intl.DateTimeFormat('en-US', { timeZone: z }); } catch (_) { continue; }
        out.push(z);
        if (out.length >= MAX_ZONES) break;
    }
    return out;
}

const THEMES = ['auto', 'dark', 'light', 'dim'];
function asTheme(v) { return THEMES.includes(v) ? v : DEFAULTS.theme; }

const UILANGS = DESIGN_PACKS.map(pack => pack.id);
function asUiLang(v) { return UILANGS.includes(v) ? v : DEFAULTS.uiLang; }

// Reflect the UI language onto <html data-ui> so minimal.css activates.
// index.html sets it pre-paint from localStorage; this keeps it in sync on
// every change (app.js _applyTheme then re-themes open xterm instances).
function applyUiAttr() {
    const want = current ? current.uiLang : DEFAULTS.uiLang;
    if (document.documentElement.dataset.ui !== want) {
        document.documentElement.dataset.ui = want;
    }
}

function clampFont(n)   { n = Number(n); return Number.isFinite(n) ? Math.max(8, Math.min(28, Math.round(n))) : DEFAULTS.termFontSize; }
function clampVol(n)    { n = Number(n); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : DEFAULTS.audioVolume; }
function asBool(v, dflt){ return typeof v === 'boolean' ? v : dflt; }
function asHours(n)     { n = Number(n); return n === 12 ? 12 : 24; }

function normalize(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    return {
        theme: asTheme(s.theme ?? DEFAULTS.theme),
        uiLang: asUiLang(s.uiLang ?? DEFAULTS.uiLang),
        termFontSize: clampFont(s.termFontSize ?? DEFAULTS.termFontSize),
        cursorBlink: asBool(s.cursorBlink, DEFAULTS.cursorBlink),
        nocursor: asBool(s.nocursor, DEFAULTS.nocursor),
        nointro: asBool(s.nointro, DEFAULTS.nointro),
        audio: asBool(s.audio, DEFAULTS.audio),
        audioVolume: clampVol(s.audioVolume ?? DEFAULTS.audioVolume),
        disableFeedbackAudio: asBool(s.disableFeedbackAudio, DEFAULTS.disableFeedbackAudio),
        agentDoneSound: asBool(s.agentDoneSound, DEFAULTS.agentDoneSound),
        clockHours: asHours(s.clockHours ?? DEFAULTS.clockHours),
        clockFace: s.clockFace === 'analog' ? 'analog' : DEFAULTS.clockFace,
        clockZones: asZones(s.clockZones),
        viewButtons: asViewButtons(s.viewButtons),
    };
}

function load() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        return normalize(raw ? JSON.parse(raw) : null);
    } catch (_) { return normalize(null); }
}

// Sound FX start muted on EVERY load, not just the first one. Audio is the one
// setting whose "on" is nearly always meant for the moment rather than for
// good — you turn it on to hear something and then a reload, a reconnect, or a
// second device brings it back unasked, usually somewhere you did not want a
// terminal chirping. So the stored value is cleared at startup: turning it on
// lasts for the session, and the next load is quiet again. Volume and the
// individual cue toggles persist normally; only the master switch resets.
let current = load();
if (current.audio) {
    current = normalize({ ...current, audio: false });
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch (_) {}
}

export function getSettings() { return { ...current }; }

export function saveSettings(patch) {
    current = normalize({ ...current, ...(patch || {}) });
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch (_) {}
    applyCursorClass();
    applyUiAttr();
    window.dispatchEvent(new CustomEvent('soa:settings', { detail: { ...current } }));
    return { ...current };
}

export function resetSettings() {
    current = normalize(null);
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    applyCursorClass();
    applyUiAttr();
    window.dispatchEvent(new CustomEvent('soa:settings', { detail: { ...current } }));
    return { ...current };
}

export function onSettings(fn) {
    const h = e => fn(e.detail);
    window.addEventListener('soa:settings', h);
    return () => window.removeEventListener('soa:settings', h);
}

export function applyCursorClass() {
    if (document && document.body) {
        document.body.classList.toggle('nocursor', !!current.nocursor);
    }
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', applyCursorClass, { once: true });
    } else {
        applyCursorClass();
    }
}

// ── Modal ─────────────────────────────────────────────────────────────────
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

function resolvedBackendLabel() {
    const cfg = window.__SOA_WEB__ || {};
    if (cfg._resolvedBackend) {
        try { return new URL(cfg._resolvedBackend).host; } catch (_) { return cfg._resolvedBackend; }
    }
    return tr('settings.conn.none');
}

function resolvedModeLabel() {
    const cfg = window.__SOA_WEB__ || {};
    if (cfg._resolvedBackend) return tr('settings.conn.mode_server');
    return tr('settings.conn.mode_sandbox');
}

// A settings row is a thing you are choosing, not a field in a config file.
// The human name leads, the key that used to lead is demoted to a monogram
// under it (this product's users do want it — it is what the docs and the JSON
// call the setting — it just should not be the first thing read), the
// explanation sits underneath in the quiet tone, and the control is pinned
// right where the eye can run down a column of them.
const SET_LABELS = {
    uiLang: 'Design pack',
    theme: 'Colour theme',
    termFontSize: 'Terminal text size',
    cursorBlink: 'Blinking cursor',
    nocursor: 'Hide the mouse pointer',
    nointro: 'Skip the intro',
    viewButtons: 'View switcher',
    version: 'Build',
    audio: 'Sound effects',
    audioVolume: 'Volume',
    disableFeedbackAudio: 'Mute interface clicks',
    agentDoneSound: 'Chime when an agent finishes',
    clockHours: 'Clock format',
    clockZones: 'Clock cities',
    clockFace: 'Clock face',
    kbdFocus: 'Open keyboard automatically',
};

// A few controls are lists, not single inputs — a row of view checkboxes, a
// bag of city chips — and squeezing those into the control column collides them
// with their own label. They get the full width, under the description.
const WIDE_CONTROLS = new Set(['uiLang', 'viewButtons', 'clockZones']);

// Most rows don't get a description, and that is the point: a label labels, a
// control demonstrates, and a sentence underneath that only restates the label
// ("Blinking cursor" / "Blink the terminal cursor.") is a second name for the
// same thing. A description now earns its place only when it says something
// neither the label nor the control can — what a choice does NOT cover, or a
// format the field cannot show. Empty means no element at all, so the rows that
// do carry one stand out instead of drowning in a column of filler.
function setRow(key, desc, control) {
    const meta = [
        el('div', { class: 'set-name' }, [
            el('span', { class: 'set-label', text: SET_LABELS[key] || key }),
            el('code', { class: 'set-key', text: key }),
        ]),
    ];
    if (desc) meta.push(el('p', { class: 'set-desc', text: desc }));
    return el('div', {
        class: 'set-row'
            + (WIDE_CONTROLS.has(key) ? ' set-row--wide' : '')
            // A row that is one line long should have its control on that line,
            // not pinned to the top of a box the description used to fill.
            + (desc ? ' set-row--noted' : ''),
    }, [
        el('div', { class: 'set-meta' }, meta),
        el('div', { class: 'set-ctl' }, [control]),
    ]);
}

function kvRow(labelKey, descKey, control) {
    return setRow(labelKey, descKey ? tr(descKey) : '', control);
}

// ON/OFF as a segmented switch rather than a <select> of the words "true" and
// "false". Both states are visible, it is one click instead of three, and it
// matches the control the clock widget uses. The hidden input keeps the value
// where the save handler already looks for it.
function boolSelect(id, value) {
    const inp = el('input', { id, type: 'hidden', value: String(!!value) });
    const seg = el('div', { class: 'seg' });
    const opts = [[true, 'ON'], [false, 'OFF']];
    const btns = opts.map(([v, label]) => el('button', {
        class: 'seg-o' + (v === !!value ? ' on' : ''), type: 'button', text: label,
        onclick: () => {
            inp.value = String(v);
            btns.forEach((b, i) => b.classList.toggle('on', opts[i][0] === v));
        },
    }));
    btns.forEach(b => seg.appendChild(b));
    return el('div', { class: 'ctl-wrap' }, [inp, seg]);
}

function numInput(id, value, min, max, step) {
    const inp = el('input', { id, type: 'number', value: String(value) });
    if (min != null) inp.min = String(min);
    if (max != null) inp.max = String(max);
    if (step != null) inp.step = String(step);
    return inp;
}

function hoursSelect(id, value) {
    const s = el('select', { id });
    for (const v of [24, 12]) {
        const o = el('option', { value: String(v), text: `${v}h` });
        if (v === value) o.selected = true;
        s.appendChild(o);
    }
    return s;
}

function langSelect(id) {
    const s = el('select', { id });
    const cur = getLang();
    for (const l of LANGS) {
        const o = el('option', { value: l.code, text: `${l.label} · ${l.name}` });
        if (l.code === cur) o.selected = true;
        s.appendChild(o);
    }
    return s;
}

function uiLangSelect(id, value) {
    return designPackPicker(id, value, next => saveSettings({ uiLang: asUiLang(next) }));
}

function themeSelect(id, value) {
    const sel = el('select', { id });
    for (const [v, label] of [['auto', 'Auto (system)'], ['dark', 'Dark'], ['light', 'Light'], ['dim', 'Dim']]) {
        const o = el('option', { value: v, text: label });
        if (v === value) o.selected = true;
        sel.appendChild(o);
    }
    // Instant apply: changing the dropdown re-themes the whole UI immediately
    // (saveSettings → 'soa:settings' → app.js _applySettings → _applyTheme).
    sel.addEventListener('change', () => saveSettings({ theme: asTheme(sel.value) }));
    return sel;
}

// View-switcher customization — a checkbox per toggleable view. Instant-apply
// (same pipeline as the theme/uiLang selects): each change writes viewButtons
// back and app.js re-applies cell visibility via the 'soa:settings' event.
function viewButtonsControl(s) {
    const wrap = el('div', { class: 'set-viewbtns' });
    const defs = [['tiles', 'Tiles'], ['manager', 'Manager'], ['chat', 'Chat'], ['meeting', 'Meeting'], ['monitor', 'Monitor']];
    const cur = (s && s.viewButtons) || {};
    // Terminal is always available — show it disabled+checked for clarity.
    const term = el('input', { type: 'checkbox', class: 'set-viewbtn', checked: 'checked', disabled: 'disabled' });
    wrap.appendChild(el('label', { class: 'set-viewbtn-lbl set-viewbtn-lbl--fixed', title: 'Always shown' }, [term, ' Terminal']));
    for (const [key, label] of defs) {
        const cb = el('input', { type: 'checkbox', class: 'set-viewbtn', id: 'set-viewbtn-' + key });
        cb.checked = cur[key] !== false;
        cb.addEventListener('change', () => {
            const next = { ...getSettings().viewButtons, [key]: cb.checked };
            saveSettings({ viewButtons: next });
        });
        wrap.appendChild(el('label', { class: 'set-viewbtn-lbl', for: 'set-viewbtn-' + key }, [cb, ' ' + label]));
    }
    return wrap;
}

// A read-only settings row (label / description / static value).
function staticRow(label, desc, valueText) {
    return setRow(label, desc, el('span', { class: 'set-static', text: valueText }));
}

function buildAppearancePane(s) {
    return el('div', { class: 'settings-list' }, [
            // The skin names carry their own one-word character in the select.
            // The one thing they cannot say is what the NEXT row does, so that
            // fact lives on the theme row, where it is about to matter.
            setRow('uiLang', '', uiLangSelect('set-uiLang', s.uiLang)),
            setRow('theme', 'Choose a light, dark, or system appearance.', themeSelect('set-theme', s.theme)),
            kvRow('termFontSize', '', numInput('set-termFontSize', s.termFontSize, 8, 28, 1)),
            kvRow('cursorBlink',  '', boolSelect('set-cursorBlink', s.cursorBlink)),
            kvRow('nocursor',     '', boolSelect('set-nocursor', s.nocursor)),
            kvRow('nointro',      '', boolSelect('set-nointro', s.nointro)),
            setRow('viewButtons', 'Terminal is always shown.', viewButtonsControl(s)),
            staticRow('version', '', 'v' + ((window.__SOA_WEB__ || {}).version || 'dev')),
    ]);
}

function buildAudioPane(s) {
    return el('div', { class: 'settings-list' }, [
            kvRow('audio',               '', boolSelect('set-audio', s.audio)),
            kvRow('audioVolume',         '', numInput('set-audioVolume', s.audioVolume, 0, 1, 0.05)),
            // "Mute interface clicks" doesn't say which sounds survive, and that
            // is the only question anyone has about this switch.
            kvRow('disableFeedbackAudio','settings.desc.disableFeedbackAudio', boolSelect('set-disableFeedbackAudio', s.disableFeedbackAudio)),
            setRow('agentDoneSound', '', boolSelect('set-agentDoneSound', s.agentDoneSound)),
    ]);
}

// "Open keyboard automatically": when the app may put the caret in a field by
// itself (after a tab switch, opening chat, ...). Stored by focusPolicy.js
// under its own key, shared with the phone companion, and applied at once —
// it is a property of this device, not of the settings blob the Save button
// writes. Strings follow CONN_PAIR_LABEL's per-language shape.
const KBD_FOCUS_TEXT = {
    en: { auto: 'Auto', always: 'Always', tap: 'Only when I tap',
          desc: 'Auto opens it on its own on a computer, or on a touch screen once a hardware keyboard is in use.' },
    zh: { auto: '自动', always: '始终', tap: '仅在我点按时',
          desc: '自动：在电脑上，或在已使用实体键盘的触屏设备上自行打开。' },
    fr: { auto: 'Auto', always: 'Toujours', tap: 'Seulement quand je touche',
          desc: 'Auto l’ouvre seul sur un ordinateur, ou sur un écran tactile dès qu’un clavier physique est utilisé.' },
    de: { auto: 'Automatisch', always: 'Immer', tap: 'Nur wenn ich tippe',
          desc: 'Automatisch öffnet sie selbst am Computer oder am Touchscreen, sobald eine Hardware-Tastatur genutzt wird.' },
    es: { auto: 'Automático', always: 'Siempre', tap: 'Solo cuando toco',
          desc: 'Automático lo abre solo en un ordenador, o en una pantalla táctil cuando se usa un teclado físico.' },
};
function kbdFocusText() { return KBD_FOCUS_TEXT[_connLang()] || KBD_FOCUS_TEXT.en; }

function kbdFocusSelect(id) {
    const txt = kbdFocusText();
    const sel = el('select', { id });
    const cur = getAutoFocusPref();
    for (const v of AUTOFOCUS_PREFS) {
        const o = el('option', { value: v, text: txt[v] });
        if (v === cur) o.selected = true;
        sel.appendChild(o);
    }
    sel.addEventListener('change', () => setAutoFocusPref(sel.value));
    return sel;
}

function buildMiscPane(s) {
    return el('div', { class: 'settings-list' }, [
            kvRow('clockHours', '', hoursSelect('set-clockHours', s.clockHours)),
            // The placeholder already demonstrates the format, so the
            // description only has to carry the limit.
            kvRow('clockZones', 'settings.desc.clockZones',
                el('input', { id: 'set-clockZones', type: 'text', value: s.clockZones.join(', '),
                              placeholder: 'America/New_York, Europe/London' })),
            kvRow('lang',       '', langSelect('set-lang')),
            setRow('kbdFocus', kbdFocusText().desc, kbdFocusSelect('set-kbdFocus')),
    ]);
}

const CONN_PAIR_LABEL = {
    en: 'Scan a desktop QR', zh: '扫描桌面二维码', fr: 'Scanner un QR de bureau',
    de: 'Desktop-QR scannen', es: 'Escanear QR de escritorio',
};
function _connLang() { try { return getLang(); } catch (_) { return 'en'; } }

function buildConnPane() {
    const cfg = window.__SOA_WEB__ || {};
    const saved = (() => {
        try { const raw = localStorage.getItem(LS_BACKEND_KEY); return raw ? JSON.parse(raw) : null; }
        catch (_) { return null; }
    })();
    // Pair with another desktop without leaving the app. The welcome wizard
    // can scan, but it is shown once — and a tablet that has since dropped its
    // link has a camera and nowhere to use it.
    const pair = el('button', { class: 'soa-modal-copy', text: CONN_PAIR_LABEL[_connLang()] || CONN_PAIR_LABEL.en });
    pair.addEventListener('click', () => {
        import('/assets/pairScan.js?v=web-20261102')
            .then(m => m.openPairSheet())
            .catch(() => {});
    });
    const disconnect = el('button', { class: 'soa-modal-copy', text: tr('settings.conn.disconnect') });
    disconnect.addEventListener('click', () => {
        try { localStorage.removeItem(LS_BACKEND_KEY); } catch (_) {}
        disconnect.textContent = tr('settings.conn.disconnected');
        disconnect.disabled = true;
    });
    if (!saved) { disconnect.disabled = true; }

    return el('div', { class: 'settings-pane-body' }, [
        el('div', { class: 'kv' }, [
            el('span', { class: 'k', text: tr('settings.conn.mode') }),
            el('span', { class: 'v', text: resolvedModeLabel() }),
        ]),
        el('div', { class: 'kv' }, [
            el('span', { class: 'k', text: tr('settings.conn.backend') }),
            el('span', { class: 'v', text: resolvedBackendLabel() }),
        ]),
        el('div', { class: 'kv' }, [
            el('span', { class: 'k', text: tr('settings.conn.saved') }),
            el('span', { class: 'v', text: saved ? (saved.backend || '—') : tr('settings.conn.none') }),
        ]),
        el('div', { class: 'settings-row-actions' }, [pair, disconnect]),
        el('p', { class: 'settings-hint', text: tr('settings.conn.hint') }),
    ]);
}

function _apiBase() {
    const cfg = window.__SOA_WEB__ || {};
    return cfg._resolvedBackend || '';
}

// Resolve against the page when no backend has been resolved yet. `new URL(path)`
// on its own throws "Failed to construct 'URL': Invalid URL" the moment the base
// is empty — which is every sandbox visitor, and it surfaced verbatim in the
// Profile tab's save status, a browser internal shown to someone who had just
// pressed Save. A relative resolve is also the right answer when the daemon is
// serving this page itself: same origin, same cookies.
// Read a JSON reply, or say the server did not give us one.
//
// Every save handler did `await res.json()` inside a try and printed
// `e.message` — so when the daemon was unreachable, or a proxy answered with an
// HTML error page, the status line under the Save button read "Unexpected token
// '<', \"<!DOCTYPE \"... is not valid JSON". That is a parser talking to a
// person who just pressed Save. This says what happened instead.
async function _apiJson(res) {
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!data) return { ok: false, error: res && res.ok ? 'the server sent no answer' : 'could not reach the server' };
    return data;
}

function _apiFetch(path, opts = {}) {
    const cfg = window.__SOA_WEB__ || {};
    const base = cfg._resolvedBackend || '';
    const token = cfg._resolvedToken || '';
    const url = new URL(base + path, location.href);
    if (token) url.searchParams.set('t', token);
    return fetch(url.toString(), { credentials: 'include', ...opts });
}

function buildEnvPane() {
    const pane = el('div', { class: 'settings-pane-body settings-env-pane' });
    const baseUrlInput = el('input', { id: 'set-env-baseurl', type: 'text', placeholder: 'https://api.anthropic.com' });
    const apiKeyInput = el('input', { id: 'set-env-apikey', type: 'password', placeholder: 'sk-ant-...' });
    const customList = el('div', { class: 'env-custom-list' });
    const addBtn = el('button', { class: 'soa-modal-copy', text: '+ ' + tr('settings.env.add_var') });
    const saveEnvBtn = el('button', { class: 'soa-modal-copy', text: tr('settings.btn.save') });
    const envStatus = el('p', { class: 'settings-status' });

    function addCustomRow(key = '', value = '') {
        const row = el('div', { class: 'env-custom-row' });
        const kInput = el('input', { type: 'text', placeholder: 'KEY', value: key, class: 'env-key-input' });
        const vInput = el('input', { type: 'text', placeholder: 'value', value: value, class: 'env-val-input' });
        const rm = el('button', { class: 'env-rm-btn', text: '×' });
        rm.addEventListener('click', () => row.remove());
        row.append(kInput, vInput, rm);
        customList.appendChild(row);
    }

    addBtn.addEventListener('click', () => addCustomRow());

    saveEnvBtn.addEventListener('click', async () => {
        const custom = [];
        for (const row of customList.querySelectorAll('.env-custom-row')) {
            const k = row.querySelector('.env-key-input').value.trim();
            const v = row.querySelector('.env-val-input').value;
            if (k) custom.push({ key: k, value: v });
        }
        const body = {
            baseUrl: baseUrlInput.value.trim(),
            apiKey: apiKeyInput.value || undefined,
            custom,
        };
        if (body.apiKey === undefined) delete body.apiKey;
        try {
            const res = await _apiFetch('/api/env', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await _apiJson(res);
            if (data.ok) envStatus.textContent = tr('settings.status.saved', { t: new Date().toTimeString().slice(0, 8) });
            else envStatus.textContent = 'Error: ' + (data.error || 'unknown');
        } catch (e) { envStatus.textContent = 'Error: ' + e.message; }
    });

    (async () => {
        try {
            const res = await _apiFetch('/api/env');
            const data = await _apiJson(res);
            if (data.ok) {
                baseUrlInput.value = data.claude.baseUrl || '';
                apiKeyInput.placeholder = data.claude.hasKey ? '****' + data.claude.apiKey.slice(-4) : 'sk-ant-...';
                for (const { key, value } of (data.custom || [])) addCustomRow(key, value);
            }
        } catch (_) {}
    })();

    pane.append(
        el('h4', { class: 'settings-section-title', text: tr('settings.env.claude_title') }),
        el('div', { class: 'env-field' }, [
            el('label', { text: 'ANTHROPIC_BASE_URL', class: 'env-label' }),
            baseUrlInput,
        ]),
        el('div', { class: 'env-field' }, [
            el('label', { text: 'ANTHROPIC_API_KEY', class: 'env-label' }),
            apiKeyInput,
        ]),
        el('h4', { class: 'settings-section-title', text: tr('settings.env.custom_title') }),
        customList,
        addBtn,
        el('div', { class: 'settings-row-actions' }, [saveEnvBtn]),
        envStatus,
        el('p', { class: 'settings-hint', text: tr('settings.env.hint') }),
    );
    return pane;
}

const AVATAR_COLORS = [
    { color: '#4a6566', name: 'Slate' },
    { color: '#aacfd1', name: 'Teal' },
    { color: '#ffb86c', name: 'Orange' },
    { color: '#50fa7b', name: 'Green' },
    { color: '#ff5555', name: 'Red' },
    { color: '#6272a4', name: 'Blue' },
    { color: '#bd93f9', name: 'Purple' },
];

function buildProfilePane() {
    const pane = el('div', { class: 'settings-pane-body' });

    const nameInput = el('input', { class: 'profile-input', type: 'text', maxlength: '50', placeholder: 'Your display name' });
    let selectedColor = '#4a6566';

    const swatches = el('div', { class: 'profile-avatar-swatches' });
    for (const { color, name: cname } of AVATAR_COLORS) {
        const s = el('button', { class: 'profile-avatar-swatch', title: cname, style: `background:${color}` });
        s.addEventListener('click', () => {
            swatches.querySelectorAll('.profile-avatar-swatch').forEach(x => x.classList.remove('selected'));
            s.classList.add('selected');
            selectedColor = color;
        });
        swatches.appendChild(s);
    }

    const locToggle = el('input', { class: 'profile-loc-toggle', type: 'checkbox', id: 'set-loc-toggle' });
    const locLabel  = el('label', { class: 'profile-loc-label', for: 'set-loc-toggle', text: 'Show my location on the globe' });
    const locStatus = el('div', { class: 'profile-loc-status' });

    locToggle.addEventListener('change', () => {
        if (!locToggle.checked) { locStatus.textContent = ''; return; }
        if (!navigator.geolocation) {
            locToggle.checked = false;
            locStatus.textContent = 'GPS not available in this browser.';
            return;
        }
        locStatus.textContent = 'Requesting location permission…';
        navigator.geolocation.getCurrentPosition(
            pos => {
                locStatus.textContent = `Permission granted ✓  (${pos.coords.latitude.toFixed(2)}, ${pos.coords.longitude.toFixed(2)})`;
                window.dispatchEvent(new CustomEvent('soa:user-location', {
                    detail: { lat: pos.coords.latitude, lon: pos.coords.longitude, name: nameInput.value.trim() || 'You' },
                }));
            },
            err => {
                locToggle.checked = false;
                locStatus.textContent = err.code === 1 ? 'Location permission denied.' : 'Could not get location.';
            },
            { timeout: 10_000, maximumAge: 10 * 60_000 },
        );
    });

    const saveBtn   = el('button', { class: 'soa-modal-copy', text: 'Save profile' });
    const saveStatus = el('p', { class: 'settings-status' });

    saveBtn.addEventListener('click', async () => {
        try {
            const body = {
                displayName: nameInput.value.trim() || 'User',
                avatarColor: selectedColor,
                locationPermission: locToggle.checked,
            };
            const res = await _apiFetch('/api/user/profile', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await _apiJson(res);
            if (data.ok) {
                saveStatus.textContent = 'Saved at ' + new Date().toTimeString().slice(0, 8);
                window.dispatchEvent(new CustomEvent('soa:profile-updated', { detail: data.profile }));
            } else {
                saveStatus.textContent = 'Error: ' + (data.error || 'unknown');
            }
        } catch (e) { saveStatus.textContent = 'Error: ' + e.message; }
    });

    // Press Enter in the name field to save (name is freely editable/modifiable).
    nameInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); }
    });

    // ── Live account stats (polled only while this pane is on screen) ───────────
    const statClients = el('span', { class: 'profile-stat-val', text: '—' });
    const statTokens  = el('span', { class: 'profile-stat-val', text: '—' });
    const statFlag    = el('span', { class: 'profile-stat-flag', text: '🌍' });
    const statPlace   = el('span', { class: 'profile-stat-val', text: '—' });

    async function refreshStats() {
        try {
            const res = await _apiFetch('/api/user/stats');
            const d = await _apiJson(res);
            if (!d.ok) return;
            statClients.textContent = String(d.connectedClients ?? 0)
                + (d.connectedClients === 1 ? ' client' : ' clients');
            statTokens.textContent = formatTokens(d.estTokens) + ' ctx'
                + (d.activeTabs ? `  ·  ${d.activeTabs} tab${d.activeTabs === 1 ? '' : 's'}` : '');
            const flag = iso2ToFlagEmoji(d.country);
            statFlag.textContent = flag;
            statPlace.textContent = [d.city, d.country].filter(Boolean).join(', ') || 'Unknown';
            // Mirror the flag onto the always-visible topbar chip.
            window.dispatchEvent(new CustomEvent('soa:user-geo', { detail: { country: d.country, flag } }));
        } catch (_) { /* transient — keep last values */ }
    }
    refreshStats();
    const statsTimer = setInterval(() => {
        if (!pane.isConnected) { clearInterval(statsTimer); return; }
        refreshStats();
    }, 3000);

    // Load existing profile
    (async () => {
        try {
            const res = await _apiFetch('/api/user/profile');
            const { ok, profile } = await _apiJson(res);
            if (!ok || !profile) return;
            nameInput.value = profile.displayName || '';
            selectedColor = profile.avatarColor || '#4a6566';
            swatches.querySelectorAll('.profile-avatar-swatch').forEach(s => {
                if (s.style.backgroundColor === selectedColor ||
                    s.style.background === selectedColor ||
                    s.title === AVATAR_COLORS.find(c => c.color === selectedColor)?.name) {
                    s.classList.add('selected');
                }
            });
            // Match by background style
            swatches.querySelectorAll('.profile-avatar-swatch').forEach(s => {
                const hex = rgbToHex(s.style.background || s.style.backgroundColor);
                if (hex && hex.toLowerCase() === selectedColor.toLowerCase()) s.classList.add('selected');
            });
            locToggle.checked = !!profile.locationPermission;
        } catch (_) {}
    })();

    pane.append(
        el('div', { class: 'profile-field' }, [
            el('div', { class: 'profile-label', text: 'Live account' }),
            el('div', { class: 'profile-stats' }, [
                el('div', { class: 'profile-stat-row' }, [
                    el('span', { class: 'profile-stat-key', text: 'Connected' }), statClients,
                ]),
                el('div', { class: 'profile-stat-row' }, [
                    el('span', { class: 'profile-stat-key', text: 'Tokens (fleet)' }), statTokens,
                ]),
                el('div', { class: 'profile-stat-row' }, [
                    el('span', { class: 'profile-stat-key', text: 'Location (IP)' }),
                    el('span', { class: 'profile-stat-loc' }, [statFlag, statPlace]),
                ]),
            ]),
        ]),
        el('div', { class: 'profile-field' }, [
            el('div', { class: 'profile-label', text: 'Display name' }),
            nameInput,
        ]),
        el('div', { class: 'profile-field' }, [
            el('div', { class: 'profile-label', text: 'Avatar colour' }),
            swatches,
        ]),
        el('div', { class: 'profile-field' }, [
            el('div', { class: 'profile-label', text: 'Location' }),
            el('div', { class: 'profile-loc-row' }, [locToggle, locLabel]),
            locStatus,
        ]),
        el('div', { class: 'settings-row-actions' }, [saveBtn]),
        saveStatus,
        // Two facts, and only the first is a promise worth making plainly:
        // where the GPS goes, and where the flag came from.
        el('p', { class: 'settings-hint', text: 'GPS stays on this device. The flag above comes from your IP.' }),
    );
    return pane;
}

// Convert CSS rgb(...) string to hex for comparison
function rgbToHex(rgb) {
    const m = String(rgb).match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    if (!m) return rgb; // already hex or empty
    return '#' + [m[1], m[2], m[3]].map(n => parseInt(n, 10).toString(16).padStart(2, '0')).join('');
}

// ISO-3166-1 alpha-2 (e.g. 'US') → flag emoji via regional-indicator symbols.
// Returns a globe for missing/invalid codes so the UI never shows a broken glyph.
export function iso2ToFlagEmoji(iso2) {
    if (!iso2 || typeof iso2 !== 'string' || iso2.length !== 2 || !/^[a-z]{2}$/i.test(iso2)) return '🌍';
    const cps = iso2.toUpperCase().split('').map(c => 127397 + c.charCodeAt(0));
    return String.fromCodePoint(...cps);
}

// Compact token formatting: 850 → "850", 12300 → "12k", 1_250_000 → "1.3M".
function formatTokens(n) {
    n = Number(n) || 0;
    if (n < 1000) return String(n);
    if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 1 : 0) + 'k';
    return (n / 1_000_000).toFixed(1) + 'M';
}

function buildAutomationPane() {
    const pane = el('div', { class: 'settings-pane-body settings-auto-pane' });
    const enableCompact = el('select', { id: 'set-auto-compact-enabled' });
    enableCompact.append(el('option', { value: 'true', text: 'true' }), el('option', { value: 'false', text: 'false' }));
    const thresholdInput = el('input', { id: 'set-auto-compact-threshold', type: 'number', value: '10', min: '5', max: '95' });
    const cooldownInput = el('input', { id: 'set-auto-compact-cooldown', type: 'number', value: '60', min: '30', max: '300' });

    const schedList = el('div', { class: 'auto-sched-list' });
    const addSchedBtn = el('button', { class: 'soa-modal-copy', text: '+ ' + tr('settings.auto.add_schedule') });
    const orchEnabled = el('select', { id: 'set-orch-enabled' });
    orchEnabled.append(el('option', { value: 'false', text: 'false' }), el('option', { value: 'true', text: 'true' }));
    const orchPrompt = el('textarea', { id: 'set-orch-prompt', rows: '4', placeholder: tr('settings.auto.orch_prompt_hint') });
    const orchInterval = el('input', { id: 'set-orch-interval', type: 'number', value: '30', min: '15', max: '600' });

    // Inactive-tab reaper (manager-gated on the server; the section hides
    // itself when /api/manager answers 403 on a free install).
    const inactiveEnabled = el('select', { id: 'set-inactive-enabled' });
    inactiveEnabled.append(el('option', { value: 'false', text: 'false' }), el('option', { value: 'true', text: 'true' }));
    const inactiveDays = el('input', { id: 'set-inactive-days', type: 'number', value: '30', min: '1', max: '365' });
    const inactiveSection = el('div', { class: 'settings-inactive', hidden: '' }, [
        el('h4', { class: 'settings-section-title', text: tr('settings.auto.inactive_title') }),
        el('p', { class: 'settings-hint', text: tr('settings.auto.inactive_hint') }),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.inactive_enabled'), class: 'env-label' }), inactiveEnabled,
        ]),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.inactive_days'), class: 'env-label' }), inactiveDays,
        ]),
    ]);

    const saveAutoBtn = el('button', { class: 'soa-modal-copy', text: tr('settings.btn.save') });
    const autoStatus = el('p', { class: 'settings-status' });

    function addSchedRow(tabId = '', message = '', intervalSec = 300, id = '') {
        const row = el('div', { class: 'auto-sched-row', 'data-sched-id': id });
        const tInput = el('input', { type: 'number', placeholder: 'Tab ID', value: String(tabId), class: 'sched-tab-input' });
        const mInput = el('input', { type: 'text', placeholder: 'Message to send', value: message, class: 'sched-msg-input' });
        const iInput = el('input', { type: 'number', placeholder: 'Interval (s)', value: String(intervalSec), class: 'sched-int-input', min: '10' });
        const rm = el('button', { class: 'env-rm-btn', text: '×' });
        rm.addEventListener('click', () => row.remove());
        row.append(tInput, mInput, iInput, rm);
        schedList.appendChild(row);
    }

    addSchedBtn.addEventListener('click', () => addSchedRow());

    // A POST that came back non-ok must not be reported as "Saved".
    async function postJson(url, body) {
        const r = await _apiFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const j = await _apiJson(r);
        if (!r.ok || !j || j.ok === false) throw new Error((j && j.error) || (url + ': HTTP ' + r.status));
        return j;
    }

    saveAutoBtn.addEventListener('click', async () => {
        try {
            // Validate the reaper threshold BEFORE anything is written, so an
            // error here means nothing was saved — not "three sections saved,
            // one silently dropped".
            const wantOn = inactiveEnabled.value === 'true';
            const daysRaw = String(inactiveDays.value).trim();
            const days = Math.round(Number(daysRaw));
            const validDays = daysRaw !== '' && Number.isFinite(days) && days >= 1 && days <= 365;
            const daysTouched = daysRaw !== String(inactiveLoaded.days);
            const inactiveDirty = !inactiveSection.hidden && (wantOn !== inactiveLoaded.on || daysTouched);
            if (inactiveDirty && daysTouched && !validDays) {
                throw new Error(tr('settings.auto.inactive_days') + ': 1–365');
            }

            await _apiFetch('/api/automation', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    autoCompact: {
                        enabled: enableCompact.value === 'true',
                        threshold: Number(thresholdInput.value),
                        cooldownSec: Number(cooldownInput.value),
                    },
                }),
            });

            const schedRows = schedList.querySelectorAll('.auto-sched-row');
            for (const row of schedRows) {
                const sched = {
                    id: row.dataset.schedId || undefined,
                    tabId: Number(row.querySelector('.sched-tab-input').value),
                    message: row.querySelector('.sched-msg-input').value,
                    intervalMs: Number(row.querySelector('.sched-int-input').value) * 1000,
                    enabled: true,
                };
                await _apiFetch('/api/autopilot/schedules', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(sched),
                });
            }

            await _apiFetch('/api/autopilot/orchestrator', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    enabled: orchEnabled.value === 'true',
                    systemPrompt: orchPrompt.value,
                    checkIntervalMs: Number(orchInterval.value) * 1000,
                }),
            });

            // Post the reaper section only when the user changed it (the same
            // knobs are writable over the loopback CLI — an untouched Save
            // must not revert that), and write the daemon's authoritative
            // values back.
            if (inactiveDirty) {
                const j = await postJson('/api/manager/config', {
                    autoCloseInactive: wantOn,
                    ...(validDays ? { closeInactiveDays: days } : {}),
                });
                inactiveLoaded.on = j.autoCloseInactive === true;
                inactiveLoaded.days = Number(j.closeInactiveDays) || inactiveLoaded.days;
                inactiveEnabled.value = String(inactiveLoaded.on);
                inactiveDays.value = String(inactiveLoaded.days);
            }

            autoStatus.textContent = tr('settings.status.saved', { t: new Date().toTimeString().slice(0, 8) });
        } catch (e) { autoStatus.textContent = 'Error: ' + e.message; }
    });

    // Manager config is a separate, entitlement-gated surface: a 403 means
    // "no reaper on this install" — keep the section hidden. Probed on its
    // own so a bad reply from the two automation endpoints cannot hide it,
    // and revealed only when the reply really carries the config (the
    // no-session fallback answers ok:true with no fields at all).
    const inactiveLoaded = { on: false, days: 30 };
    (async () => {
        try {
            const mres = await _apiFetch('/api/manager');
            const m = mres.ok ? await _apiJson(mres) : null;
            if (m && m.ok && typeof m.autoCloseInactive === 'boolean') {
                inactiveLoaded.on = m.autoCloseInactive === true;
                inactiveLoaded.days = Number(m.closeInactiveDays) || 30;
                inactiveEnabled.value = String(inactiveLoaded.on);
                inactiveDays.value = String(inactiveLoaded.days);
                inactiveSection.hidden = false;
            }
        } catch (_) {}
    })();

    (async () => {
        try {
            const [autoRes, pilotRes] = await Promise.all([
                _apiFetch('/api/automation'),
                _apiFetch('/api/autopilot'),
            ]);
            const autoData = await autoRes.json();
            const pilotData = await pilotRes.json();
            if (autoData.ok) {
                enableCompact.value = String(autoData.autoCompact.enabled);
                thresholdInput.value = String(autoData.autoCompact.threshold);
                cooldownInput.value = String(autoData.autoCompact.cooldownSec);
            }
            if (pilotData.ok) {
                for (const s of (pilotData.schedules || [])) {
                    addSchedRow(s.tabId, s.message, Math.round(s.intervalMs / 1000), s.id);
                }
                orchEnabled.value = String(pilotData.orchestrator.enabled);
                orchPrompt.value = pilotData.orchestrator.systemPrompt || '';
                orchInterval.value = String(Math.round(pilotData.orchestrator.checkIntervalMs / 1000));
            }
        } catch (_) {}
    })();

    pane.append(
        el('h4', { class: 'settings-section-title', text: tr('settings.auto.compact_title') }),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.enabled'), class: 'env-label' }), enableCompact,
        ]),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.threshold'), class: 'env-label' }), thresholdInput,
        ]),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.cooldown'), class: 'env-label' }), cooldownInput,
        ]),
        el('h4', { class: 'settings-section-title', text: tr('settings.auto.schedules_title') }),
        el('p', { class: 'settings-hint', text: tr('settings.auto.schedules_hint') }),
        schedList,
        addSchedBtn,
        el('h4', { class: 'settings-section-title', text: tr('settings.auto.orch_title') }),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.enabled'), class: 'env-label' }), orchEnabled,
        ]),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.orch_prompt'), class: 'env-label' }), orchPrompt,
        ]),
        el('div', { class: 'env-field' }, [
            el('label', { text: tr('settings.auto.orch_interval'), class: 'env-label' }), orchInterval,
        ]),
        inactiveSection,
        el('div', { class: 'settings-row-actions' }, [saveAutoBtn]),
        autoStatus,
    );
    return pane;
}

function collectFromDOM(prev) {
    const get = id => document.getElementById(id);
    const themeEl = get('set-theme');
    const uiLangEl = get('set-uiLang');
    return {
        theme:                themeEl ? asTheme(themeEl.value) : (prev && prev.theme) || DEFAULTS.theme,
        uiLang:               uiLangEl ? asUiLang(uiLangEl.value) : (prev && prev.uiLang) || DEFAULTS.uiLang,
        termFontSize:         Number(get('set-termFontSize').value),
        cursorBlink:          get('set-cursorBlink').value === 'true',
        nocursor:             get('set-nocursor').value === 'true',
        nointro:              get('set-nointro').value === 'true',
        audio:                get('set-audio').value === 'true',
        audioVolume:          Number(get('set-audioVolume').value),
        disableFeedbackAudio: get('set-disableFeedbackAudio').value === 'true',
        agentDoneSound:       get('set-agentDoneSound') ? get('set-agentDoneSound').value === 'true' : (prev && prev.agentDoneSound),
        clockHours:           Number(get('set-clockHours').value),
        clockZones:           get('set-clockZones').value.split(',').map(z => z.trim()).filter(Boolean),
        _lang:                get('set-lang').value,
    };
}

// PERMISSIONS: the sidebar's permissions panel, mounted on first open of the
// tab. Same module URL as app.js imports, so it shares the live instance.
const WIDGETS_URL = '/assets/widgets.js?v=feedback-status-20261230';
function buildPermissionsPane(close, onDispose) {
    const pane = el('div', { class: 'settings-perms' });
    const hint = el('p', { class: 'settings-hint', text: tr('widget.permissions.help') });
    const host = el('div', { class: 'settings-perms-host' });
    pane.append(hint, host);
    pane._mount = () => {
        if (pane._mounted) return;
        pane._mounted = true;
        import(WIDGETS_URL).then(m => onDispose(m.mountPermissionsPane(host, { close })))
            .catch(() => { host.textContent = 'Permissions could not load. Reload and try again.'; });
    };
    return pane;
}

// Feedback belongs to the hosted app. The paired backend's _apiFetch attaches
// a session token and can point at a user's own computer.
function buildFeedbackPane() {
    const endpoint = 'https://www.s0a.app/api/feedback';
    const options = { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' };
    const field = el('textarea', {
        class: 'profile-input', id: 'feedback-message', maxlength: 2000, rows: 6,
        autocomplete: 'off', placeholder: 'What worked well? What could be better?',
        'aria-describedby': 'feedback-privacy',
    });
    const count = el('span', { class: 'feedback-count' });
    const status = el('div', { class: 'feedback-status', role: 'status', 'aria-live': 'polite' });
    const send = el('button', { class: 'soa-modal-copy', type: 'button', text: 'Send anonymously' });
    const copy = el('button', { class: 'soa-modal-copy', type: 'button', text: 'Copy message' });
    let busy = false, ready = false, checking = false, sendKey;
    function refresh() {
        const empty = !field.value.trim();
        count.textContent = field.value.length + ' / ' + field.maxLength;
        send.disabled = busy || !ready || empty;
        send.textContent = busy ? 'Sending…' : 'Send anonymously';
        field.readOnly = busy;
        copy.hidden = checking || (ready && !status.dataset.error);
        copy.disabled = busy || empty;
    }
    function report(text, error = false) {
        status.textContent = text;
        if (error) status.dataset.error = 'true';
        else delete status.dataset.error;
        refresh();
    }
    const unavailable = 'Sending is unavailable. You can copy your message.';
    field.addEventListener('input', () => {
        sendKey = null;
        if (ready && !status.dataset.error) report('');
        else refresh();
    });
    copy.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(field.value);
            report('Message copied.', !ready);
        } catch (_) {
            field.focus();
            field.select();
            report('Message selected. Use Copy on your device.', true);
        }
    });
    send.addEventListener('click', async () => {
        if (send.disabled) return;
        busy = true;
        report('');
        let failure = 'Couldn’t confirm the send. Try again or copy your message.';
        try {
            sendKey ||= crypto.randomUUID();
            const result = await fetch(endpoint, {
                ...options, method: 'POST', signal: AbortSignal.timeout(12000),
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': sendKey },
                body: JSON.stringify({ message: field.value.trim() }),
            });
            if (result.status === 202 && (await result.json()).ok === true) {
                field.value = '';
                sendKey = null;
                failure = '';
            } else if (result.status === 429) {
                failure = 'Too many messages. Try again in 10 minutes.';
            } else if (result.status === 503) {
                ready = false;
                failure = unavailable;
            }
        } catch (_) { /* Keep the message and the same retry key. */ }
        busy = false;
        report(failure || 'Thanks. Your feedback was accepted for delivery.', !!failure);
    });
    const pane = el('div', { class: 'settings-pane-body feedback-pane' }, [
        el('div', { class: 'feedback-heading' }, [
            el('label', { for: field.id, text: 'Anonymous feedback' }), count,
        ]),
        field,
        el('div', { class: 'feedback-privacy', id: 'feedback-privacy' }, [
            'Only your message goes to ', el('strong', { text: 'info@s0a.app' }),
            '. Leave out personal details and secrets.',
        ]),
        el('div', { class: 'feedback-actions' }, [send, copy]),
        status,
    ]);
    refresh();
    pane._mount = async () => {
        if (checking || ready || busy) return;
        checking = true;
        report('Checking availability…');
        try {
            const res = await fetch(endpoint, { ...options, signal: AbortSignal.timeout(5000) });
            ready = res.ok && (await res.json()).ready === true;
        } catch (_) { ready = false; }
        checking = false;
        report(ready ? '' : unavailable, !ready);
    };
    return pane;
}

export function openSettingsModal({ tab: openTab } = {}) {
    if (document.getElementById('settings-modal')) return;

    // Anchored dropdown (not a full-screen dimmed modal) so opening settings is
    // low-interruption — see .soa-settings-drop in styles.css. The backdrop is a
    // transparent click-catcher that still closes on an outside click / Escape.
    const backdrop = el('div', { class: 'soa-modal-backdrop soa-settings-drop', id: 'settings-modal' });
    const card = el('div', { class: 'soa-modal soa-settings' });
    let disposePerms = null;
    const close = () => {
        backdrop.remove(); document.removeEventListener('keydown', escHandler);
        if (disposePerms) { try { disposePerms(); } catch (_) {} disposePerms = null; }
    };
    const escHandler = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', escHandler);
    backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });

    const s = getSettings();
    const defaultTab = openTab || 'appearance';
    const panes = {
        profile:    buildProfilePane(),
        appearance: buildAppearancePane(s),
        audio:      buildAudioPane(s),
        misc:       buildMiscPane(s),
        connection: buildConnPane(),
        env:        buildEnvPane(),
        automation: buildAutomationPane(),
        permissions: buildPermissionsPane(() => close(), d => { if (backdrop.isConnected) disposePerms = d; else d(); }),
        feedback:   buildFeedbackPane(),
    };
    Object.values(panes).forEach(p => p.classList.add('settings-pane'));
    (panes[defaultTab] || panes.appearance).classList.add('settings-pane--active');
    card.dataset.settingsTab = defaultTab;
    panes[defaultTab]?._mount?.();

    const tabDefs = [
        ['profile',    'Profile'],
        ['appearance', tr('settings.tab.appearance')],
        ['audio',      tr('settings.tab.audio')],
        ['misc',       tr('settings.tab.misc')],
        ['connection', tr('settings.tab.connection')],
        ['env',        tr('settings.tab.env')],
        ['automation', tr('settings.tab.automation')],
        ['permissions', tr('widget.permissions')],
        ['feedback', 'Feedback'],
    ];
    const tabs = tabDefs.map(([k, label]) => {
        const isActive = k === defaultTab;
        const t = el('div', { class: 'settings-tab' + (isActive ? ' settings-tab--active' : ''), text: label,
            role: 'button', tabindex: '0', 'aria-pressed': String(isActive) });
        t.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); t.click(); }
        });
        t.addEventListener('click', () => {
            card.dataset.settingsTab = k;
            card.querySelectorAll('.settings-tab').forEach(x => {
                x.classList.remove('settings-tab--active');
                x.setAttribute('aria-pressed', String(x === t));
            });
            card.querySelectorAll('.settings-pane').forEach(x => x.classList.remove('settings-pane--active'));
            t.classList.add('settings-tab--active');
            panes[k].classList.add('settings-pane--active');
            if (panes[k]._mount) panes[k]._mount();
        });
        return t;
    });

    const status = el('p', { class: 'settings-status', text: tr('settings.status.loaded') });

    const saveBtn = el('button', { class: 'soa-modal-copy', text: tr('settings.btn.save') });
    const resetBtn = el('button', { class: 'soa-modal-copy', text: tr('settings.btn.reset') });
    const closeBtn = el('button', { class: 'soa-modal-close', text: tr('settings.btn.close') });

    saveBtn.addEventListener('click', () => {
        const picked = collectFromDOM();
        const langCode = picked._lang;
        delete picked._lang;
        saveSettings(picked);
        if (langCode && langCode !== getLang()) setLang(langCode);
        status.textContent = tr('settings.status.saved', { t: new Date().toTimeString().slice(0, 8) });
    });
    resetBtn.addEventListener('click', () => {
        resetSettings();
        status.textContent = tr('settings.status.reset');
        setTimeout(() => { close(); openSettingsModal(); }, 80);
    });
    closeBtn.addEventListener('click', close);

    card.append(
        el('div', { class: 'soa-modal-title', text: tr('settings.title') }),
        el('div', { class: 'settings-tabbed' }, [
            el('div', { class: 'settings-sidebar' }, tabs),
            el('div', { class: 'settings-content' }, Object.values(panes)),
        ]),
        status,
        el('div', { class: 'settings-actions' }, [saveBtn, resetBtn, closeBtn]),
    );
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
}
