/**
 * Son of Anton — Mobile Companion App entry point.
 *
 * Lifecycle:
 *   1. Read the session token from the URL (?t=…) or localStorage.
 *   2. Open a BridgeSocket to the same host that served us. Once paired we
 *      remember the token so accidental tab closes can resume seamlessly.
 *   3. Render snapshots into the tab strip + active terminal view.
 *   4. Stream incremental terminal output into the <pre>.
 *   5. Forward every user input back to the desktop.
 *
 * Reconnection is handled inside BridgeSocket — we just react to its state
 * events to show / hide the reconnect overlay.
 */

import { BridgeSocket, SocketState, Diagnosis, getLogBuffer, pushLog } from './socket.js';
import { DoorFailover, preferredDoor } from './doors.js';
import { TermBuffer } from './terminal.js';
import { pdfAction } from './pdfPreview.js?v=pdf-1';
import { TermHistory, pullDistance } from './termHistory.js';
import { classifyAgent, cssStatus, screenText, displayFleet } from './agentDetect.js';
import { modelBadge, sessionMetadata } from './sessionMetadata.js';
import { VirtualKeyboard } from './keyboard.js';
import { maybeFocus, getAutoFocusPref, setAutoFocusPref } from './focusPolicy.js';
import { PhoneSizeClaim, colsThatFit } from './sizeClaim.js';
import { sounds, PROFILES as SOUND_PROFILES } from './sounds.js';
import { QrScanner, parsePairingPayload } from './qrscan.js';
import { VoiceChat } from './voice-chat.js';
import { Dictation } from './dictation.js';
import { openHealthSheet, sameOrigin, parseHealthLink, healthLinkHash } from './health.js';
import { openArtifactsSheet } from './artifacts.js';
import { ChatAttachments } from './chat-attachments.js';
import { shrinkPhoto, photoBlocker, shortTitle } from './camera.js';
import { MobileFullscreen } from './fullscreen.js';
import { isIOS, mountCompanionLayout } from './layoutPrefs.js';
import { SessionHistory, openHistory } from './session-history.js';
import { SavedLinks, describeLink } from './saved-links.js';
import { loadRecord, saveRecord, reconcile, isArchived, archivedIds, setArchived, archivedAt, markUsed, lastUsed, sortIds, matches, ago as agoText, SORT_MODES, SORT_LABELS, SORT_HINTS } from './tabOrganizer.js';
import { CloudClient, readCloudConfig, saveCloudConfig, readCloudSession, saveCloudSession, CLOUD_KEY } from './cloud-account.js';
import { openComputersSheet, readComputers, writeComputers, recordCurrent, forgetLinked, learnVms, rememberBack, fallbackCandidates, pingComputer, switchPlan, LEARN_EVERY_MS } from './computers.js';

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

// Build marker — bump on every mobile-client change. Shown in the on-screen
// diagnostics panel so a phone (no console) can confirm whether it loaded the
// latest code or a stale cached bundle. If the panel shows an old marker, the
// service worker / HTTP cache is stale → use FORCE RELOAD in Settings.
const MOBILE_BUILD = 'web · 2027-01-01 glass';

const STORAGE_KEY = 'son-of-anton.session';
const THEME_KEY = 'son-of-anton.theme';
const MIC_SETTINGS_KEY = 'son-of-anton.mic-settings';
const FONT_SCALE_KEY = 'son-of-anton.font-scale';
// Grace period before the full-screen RECONNECTING overlay is raised. Tunnel
// blips reconnect in well under a second; flashing the overlay on every micro
// drop is the single jankiest thing on mobile. We keep the small status dot
// live immediately but only raise the big overlay if we're STILL down after
// this delay (and cancel it the instant we reconnect).
const RECONNECT_OVERLAY_DELAY_MS = 1400;
// Activity / Last used: re-sort the strip at most this often for background
// changes, so tabs do not shuffle while you aim at one.
const TAB_RESORT_MS = 10000;

/* ── MEET (group meetings) ──────────────────────────────
   Client-side mirrors of server rules. The API stays the authority — every one
   of these is refused server-side too — they only keep the phone's UI honest
   before a round trip. */
// Roster cap the picker offers, mirroring SOA_MEET_MAX_MEMBERS (default 6):
// every extra member is another full Claude turn per round.
const MEET_MAX_MEMBERS = 6;
// Visible window of the transcript. Capped like the chat threads are — and safe
// to cap, because the ledger is server-side and re-fetchable via `?since=`.
const MEET_THREAD_MAX = 200;
// One colour per seat so a group thread is scannable. Six entries = the roster
// cap, and a member's chip in the strip draws the same index as its bubbles, so
// the roster and the transcript always agree on who is who.
const MEET_INKS = ['#5fa8ff', '#00e676', '#ffb347', '#ff6b9d', '#b39ddb', '#26e0c8'];
// Why a rostered member has no live tab. The server reports the reason (ids are
// reassigned across restarts, and two sibling tabs can share a cwd), so the
// strip says it out loud instead of quietly dropping someone.
const MEET_UNRESOLVED = { gone: 'no tab', ambiguous: 'ambiguous' };
// A 409 from the meeting API is a POLICY refusal, not a failure — render each
// code as a sentence a human can act on, never "request failed".
const MEET_REFUSALS = {
    ROOM_CLOSED: 'This meeting has adjourned — convene a new one.',
    NOT_MEMBER:  'That agent is not in this meeting.',
    BUDGET:      'This meeting spent its message budget — convene a new one.',
    MEMBER_BUSY: 'That agent is already in another meeting.',
    ROSTER_CAP:  `A room holds ${MEET_MAX_MEMBERS} agents — each one costs a Claude turn per round.`,
    ROOM_OPEN:   'A meeting with that name is already open.',
    NO_ROOM:     'That meeting no longer exists.',
};

/* ── Theme definitions ──────────────────────────────── */

const THEMES = {
    mono: {
        name: 'Mono',
        preview: ['#000000', '#ffffff'],
        vars: {
            '--bg':             '#000000',
            '--bg-alt':         '#111111',
            '--fg':             '#e0e0e0',
            '--fg-dim':         'rgba(224,224,224,0.55)',
            '--fg-faint':       'rgba(224,224,224,0.2)',
            '--accent':         '#ffffff',
            '--accent-glow':    'rgba(255,255,255,0.5)',
            '--accent-bg':      'rgba(255,255,255,0.08)',
            '--accent-bg-hover':'rgba(255,255,255,0.15)',
            '--warn':           '#ffb84d',
            '--err':            '#ff5d6f',
            '--line':           'rgba(224,224,224,0.22)',
            '--radius':         '2px',
            '--panel-bg':       'rgba(0,0,0,0.75)',
            '--font':           'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        colorScheme: 'dark',
    },
    matrix: {
        name: 'Matrix',
        preview: ['#000000', '#5fff5f'],
        vars: {
            '--bg':             '#000000',
            '--bg-alt':         '#03130a',
            '--fg':             '#aaffaa',
            '--fg-dim':         'rgba(170,255,170,0.55)',
            '--fg-faint':       'rgba(170,255,170,0.2)',
            '--accent':         '#5fff5f',
            '--accent-glow':    'rgba(95,255,95,0.6)',
            '--accent-bg':      'rgba(95,255,95,0.08)',
            '--accent-bg-hover':'rgba(95,255,95,0.15)',
            '--warn':           '#ffb84d',
            '--err':            '#ff5d6f',
            '--line':           'rgba(170,255,170,0.22)',
            '--radius':         '2px',
            '--panel-bg':       'rgba(3,19,10,0.85)',
            '--font':           'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        colorScheme: 'dark',
    },
    amber: {
        name: 'Amber',
        preview: ['#0a0800', '#ffb347'],
        vars: {
            '--bg':             '#0a0800',
            '--bg-alt':         '#141000',
            '--fg':             '#ffd9a0',
            '--fg-dim':         'rgba(255,217,160,0.55)',
            '--fg-faint':       'rgba(255,217,160,0.2)',
            '--accent':         '#ffb347',
            '--accent-glow':    'rgba(255,179,71,0.6)',
            '--accent-bg':      'rgba(255,179,71,0.08)',
            '--accent-bg-hover':'rgba(255,179,71,0.15)',
            '--warn':           '#ffe066',
            '--err':            '#ff5d6f',
            '--line':           'rgba(255,217,160,0.22)',
            '--radius':         '2px',
            '--panel-bg':       'rgba(10,8,0,0.85)',
            '--font':           'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        colorScheme: 'dark',
    },
    ocean: {
        name: 'Ocean',
        preview: ['#020c18', '#5fa8ff'],
        vars: {
            '--bg':             '#020c18',
            '--bg-alt':         '#081828',
            '--fg':             '#b0d4ff',
            '--fg-dim':         'rgba(176,212,255,0.55)',
            '--fg-faint':       'rgba(176,212,255,0.2)',
            '--accent':         '#5fa8ff',
            '--accent-glow':    'rgba(95,168,255,0.6)',
            '--accent-bg':      'rgba(95,168,255,0.08)',
            '--accent-bg-hover':'rgba(95,168,255,0.15)',
            '--warn':           '#ffb84d',
            '--err':            '#ff5d6f',
            '--line':           'rgba(176,212,255,0.22)',
            '--radius':         '2px',
            '--panel-bg':       'rgba(2,12,24,0.85)',
            '--font':           'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        colorScheme: 'dark',
    },
    rose: {
        name: 'Rose',
        preview: ['#0e0408', '#ff6b8a'],
        vars: {
            '--bg':             '#0e0408',
            '--bg-alt':         '#180812',
            '--fg':             '#ffc0d0',
            '--fg-dim':         'rgba(255,192,208,0.55)',
            '--fg-faint':       'rgba(255,192,208,0.2)',
            '--accent':         '#ff6b8a',
            '--accent-glow':    'rgba(255,107,138,0.6)',
            '--accent-bg':      'rgba(255,107,138,0.08)',
            '--accent-bg-hover':'rgba(255,107,138,0.15)',
            '--warn':           '#ffb84d',
            '--err':            '#ff5d6f',
            '--line':           'rgba(255,192,208,0.22)',
            '--radius':         '2px',
            '--panel-bg':       'rgba(14,4,8,0.85)',
            '--font':           'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        colorScheme: 'dark',
    },
    'liquid-glass': {
        name: 'Liquid Glass',
        preview: ['#f0f2f5', '#0071e3'],
        vars: {
            '--bg':             '#eef1f5',
            '--bg-alt':         '#ffffff',
            '--fg':             '#1c1c1e',
            '--fg-dim':         'rgba(28,28,30,0.58)',
            '--fg-faint':       'rgba(28,28,30,0.34)',
            '--accent':         '#0a84ff',
            '--accent-glow':    'rgba(10,132,255,0.3)',
            '--accent-bg':      'rgba(10,132,255,0.1)',
            '--accent-bg-hover':'rgba(10,132,255,0.16)',
            '--warn':           '#d97706',
            '--err':            '#e0352b',
            '--line':           'rgba(17,24,39,0.1)',
            '--radius':         '14px',
            '--panel-bg':       'rgba(255,255,255,0.68)',
            '--font':           "-apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, sans-serif",
        },
        colorScheme: 'light',
    },

    // ── Tron neon family — dark, mono, glow ───────────────────────────────
    tron: {
        name: 'Tron',
        preview: ['#04080f', '#00e5ff'],
        vars: {
            '--bg':             '#04080f',
            '--bg-alt':         '#081420',
            '--fg':             '#c7f0ff',
            '--fg-dim':         'rgba(199,240,255,0.55)',
            '--fg-faint':       'rgba(199,240,255,0.2)',
            '--accent':         '#00e5ff',
            '--accent-glow':    'rgba(0,229,255,0.6)',
            '--accent-bg':      'rgba(0,229,255,0.08)',
            '--accent-bg-hover':'rgba(0,229,255,0.16)',
            '--warn':           '#ffb84d',
            '--err':            '#ff5d6f',
            '--line':           'rgba(0,229,255,0.22)',
            '--radius':         '4px',
            '--panel-bg':       'rgba(4,8,15,0.82)',
            '--font':           'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        colorScheme: 'dark',
    },
    synthwave: {
        name: 'Synthwave',
        preview: ['#0d0418', '#ff2bd6'],
        vars: {
            '--bg':             '#0d0418',
            '--bg-alt':         '#160a28',
            '--fg':             '#f3d6ff',
            '--fg-dim':         'rgba(243,214,255,0.55)',
            '--fg-faint':       'rgba(243,214,255,0.2)',
            '--accent':         '#ff2bd6',
            '--accent-glow':    'rgba(255,43,214,0.6)',
            '--accent-bg':      'rgba(255,43,214,0.08)',
            '--accent-bg-hover':'rgba(255,43,214,0.16)',
            '--warn':           '#ffd166',
            '--err':            '#ff5d6f',
            '--line':           'rgba(243,214,255,0.2)',
            '--radius':         '4px',
            '--panel-bg':       'rgba(13,4,24,0.82)',
            '--font':           'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        colorScheme: 'dark',
    },

    // ── Liquid Glass family — translucent panels, SF font, rounded ────────
    // LIQUID — the mobile face of the desktop LIQUID UI language: black & white,
    // a near-pure OLED-black ground, systemBlue reserved for what you touch. The
    // full glass treatment (ground blooms, frosted panels, edge-lensing rims and
    // specular) lives in the [data-theme="liquid"] block in styles.css.
    liquid: {
        name: 'Liquid · iOS',
        preview: ['#050506', '#0a84ff'],
        vars: {
            '--bg':             '#050506',
            '--bg-alt':         '#0d0d12',
            '--fg':             '#f5f5f7',
            '--fg-dim':         'rgba(245,245,247,0.62)',
            '--fg-faint':       'rgba(245,245,247,0.34)',
            '--accent':         '#ffffff',
            '--accent-glow':    'rgba(255,255,255,0.5)',
            '--accent-bg':      'rgba(255,255,255,0.1)',
            '--accent-bg-hover':'rgba(255,255,255,0.16)',
            '--warn':           '#ff9f0a',
            '--err':            '#ff453a',
            '--line':           'rgba(255,255,255,0.12)',
            '--radius':         '18px',
            '--panel-bg':       'rgba(255,255,255,0.06)',
            '--font':           "-apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, sans-serif",
        },
        colorScheme: 'dark',
    },
    'liquid-dark': {
        name: 'Liquid Dark',
        preview: ['#0a0c10', '#0a84ff'],
        vars: {
            '--bg':             '#0a0c10',
            '--bg-alt':         '#14171d',
            '--fg':             '#e8eaed',
            '--fg-dim':         'rgba(232,234,237,0.55)',
            '--fg-faint':       'rgba(232,234,237,0.18)',
            '--accent':         '#0a84ff',
            '--accent-glow':    'rgba(10,132,255,0.45)',
            '--accent-bg':      'rgba(10,132,255,0.12)',
            '--accent-bg-hover':'rgba(10,132,255,0.2)',
            '--warn':           '#ff9f0a',
            '--err':            '#ff453a',
            '--line':           'rgba(255,255,255,0.12)',
            '--radius':         '14px',
            '--panel-bg':       'rgba(30,32,38,0.55)',
            '--font':           "-apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, sans-serif",
        },
        colorScheme: 'dark',
    },
    'liquid-mint': {
        name: 'Liquid Mint',
        preview: ['#eef5f2', '#00a884'],
        vars: {
            '--bg':             '#eef4f1',
            '--bg-alt':         '#ffffff',
            '--fg':             '#12352b',
            '--fg-dim':         'rgba(18,53,43,0.58)',
            '--fg-faint':       'rgba(18,53,43,0.32)',
            '--accent':         '#00a884',
            '--accent-glow':    'rgba(0,168,132,0.3)',
            '--accent-bg':      'rgba(0,168,132,0.1)',
            '--accent-bg-hover':'rgba(0,168,132,0.16)',
            '--warn':           '#d97706',
            '--err':            '#e0352b',
            '--line':           'rgba(6,45,34,0.11)',
            '--radius':         '14px',
            '--panel-bg':       'rgba(255,255,255,0.68)',
            '--font':           "-apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, sans-serif",
        },
        colorScheme: 'light',
    },
    'liquid-gold': {
        name: 'Liquid Gold',
        preview: ['#f6f2ea', '#bf9b30'],
        vars: {
            '--bg':             '#f5f1e8',
            '--bg-alt':         '#fffdf8',
            '--fg':             '#2a2214',
            '--fg-dim':         'rgba(42,34,20,0.58)',
            '--fg-faint':       'rgba(42,34,20,0.32)',
            '--accent':         '#a9822a',
            '--accent-glow':    'rgba(169,130,42,0.35)',
            '--accent-bg':      'rgba(169,130,42,0.12)',
            '--accent-bg-hover':'rgba(169,130,42,0.2)',
            '--warn':           '#c2410c',
            '--err':            '#c02826',
            '--line':           'rgba(60,45,15,0.14)',
            '--radius':         '14px',
            '--panel-bg':       'rgba(255,253,248,0.7)',
            '--font':           "-apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, sans-serif",
        },
        colorScheme: 'light',
    },

    // ── MINIMAL — mobile face of the desktop MINIMAL UI language ──────────
    // Porcelain chrome, ink text, ONE teal accent; the terminal stays dark
    // (slate card) via the [data-theme="minimal"] block in styles.css.
    minimal: {
        name: 'Minimal',
        preview: ['#f2f0ea', '#0c7d72'],
        vars: {
            '--bg':             '#f2f0ea',
            '--bg-alt':         '#faf9f5',
            '--fg':             '#22252b',
            '--fg-dim':         'rgba(34,37,43,0.58)',
            '--fg-faint':       'rgba(34,37,43,0.32)',
            '--accent':         '#0c7d72',
            '--accent-glow':    'rgba(12,125,114,0.28)',
            '--accent-bg':      'rgba(12,125,114,0.09)',
            '--accent-bg-hover':'rgba(12,125,114,0.16)',
            '--warn':           '#a16207',
            '--err':            '#c02626',
            '--line':           'rgba(34,37,43,0.13)',
            '--radius':         '10px',
            '--panel-bg':       'rgba(250,249,245,0.86)',
            '--font':           "'Familjen Grotesk', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
        },
        colorScheme: 'light',
    },
};

// Keep the existing Liquid palettes available. The two clear variants use
// the same fonts and metrics, with solid text over the changing background.
THEMES['glass-day'] = {
    name: 'Glass Day',
    preview: ['#e8f1fa', '#075ebc'],
    colorScheme: 'light',
    vars: {
        ...THEMES['liquid-glass'].vars,
        '--bg': '#eef5fb', '--bg-alt': '#fcfdff',
        '--fg': '#10243c', '--fg-dim': '#314862', '--fg-faint': '#50667a',
        '--accent': '#064f9d', '--panel-bg': '#f3f8fc',
        '--warn': '#864600', '--err': '#b32032',
    },
};
THEMES['glass-night'] = {
    name: 'Glass Night',
    preview: ['#102035', '#9edaff'],
    colorScheme: 'dark',
    vars: {
        ...THEMES['liquid-dark'].vars,
        '--bg': '#081222', '--bg-alt': '#132439',
        '--fg': '#f5faff', '--fg-dim': '#c4d6eb', '--fg-faint': '#a2bbd1',
        '--accent': '#a7dbff', '--panel-bg': '#101f33',
    },
};

const DEFAULT_THEME = 'mono';

function applyTheme(name) {
    const theme = THEMES[name] || THEMES[DEFAULT_THEME];
    const root = document.documentElement;
    for (const [prop, val] of Object.entries(theme.vars)) {
        root.style.setProperty(prop, val);
    }
    root.setAttribute('data-theme', name);
    root.setAttribute('data-scheme', theme.colorScheme);   // 'light' | 'dark' — powers scheme-wide styling
    root.style.colorScheme = theme.colorScheme;
    root.style.fontFamily = theme.vars['--font'];
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme.vars['--bg']);
    try { localStorage.setItem(THEME_KEY, name); } catch (_) {}
}

function loadSavedTheme() {
    try {
        const saved = localStorage.getItem(THEME_KEY);
        if (saved && THEMES[saved]) return saved;
    } catch (_) {}
    return DEFAULT_THEME;
}

/* ── Boot theme immediately to avoid FOUC ────────── */
applyTheme(loadSavedTheme());

/* ── App ─────────────────────────────────────────── */

// In a native shell (the Capacitor iOS/Android app) the page is served from the
// app bundle — location.origin is `capacitor://localhost`, which is NOT a usable
// backend. The backend URL is supplied by the bundled native config
// (window.__SOA_BACKEND__, injected before this script) or by a user-set override
// persisted on-device. On the plain web `/m/` build both are absent and the app
// falls back to location.origin exactly as before, so this is a no-op there.
// Deep-link the initial view via `?view=` (search) or `#view=` (hash), so the
// app can open straight onto CHAT / DASH / BROWSER / SYSTEM instead of always
// the terminal — handy for bookmarking a view, and for capturing per-view
// screenshots on a device without any tapping. Accepts the friendly aliases the
// bottom-bar uses. Captured at module load because readToken() rewrites the
// hash away once a session token is present.
const VIEW_ALIASES = {
    terminal: 'terminal-view', term: 'terminal-view',
    chat: 'chat-view',
    meet: 'meet-view', meeting: 'meet-view', room: 'meet-view',
    dash: 'tiles-view', fleet: 'tiles-view', tiles: 'tiles-view',
    browser: 'web-view', web: 'web-view',
    code: 'code-view', editor: 'code-view', files: 'code-view',
    system: 'widgets-view', widgets: 'widgets-view',
};
const INITIAL_VIEW = (() => {
    try {
        const search = new URLSearchParams(location.search);
        const hash = new URLSearchParams((location.hash || '').replace(/^#/, ''));
        const raw = (search.get('view') || hash.get('view') || '').toLowerCase();
        return VIEW_ALIASES[raw] || null;
    } catch (_) { return null; }
})();

// A health notification opens  …/m/#health=<alert id>&pid=&name=&why=  (see
// scripts/soa-health healthDeepLink). Captured at load, like INITIAL_VIEW,
// because readToken() rewrites the hash away; opened once the backend is known.
let PENDING_HEALTH = (() => { try { return parseHealthLink(location.hash); } catch (_) { return null; } })();

const NATIVE_BACKEND_KEY = 'soa.native.backend';
function nativeBackend() {
    try {
        const saved = localStorage.getItem(NATIVE_BACKEND_KEY);
        if (saved) return saved.replace(/\/+$/, '');
    } catch (_) {}
    if (typeof window !== 'undefined' && window.__SOA_BACKEND__) {
        return String(window.__SOA_BACKEND__).replace(/\/+$/, '');
    }
    return null;
}

// The tab a saved-connection tap asked to land on; read once, at the first
// snapshot of the new connection.
const RESUME_KEY = 'soa.m.resume';

function readToken() {
    const params = new URLSearchParams(location.search);
    let t = params.get('t');
    let backend = params.get('backend');
    // The QR-encoded URL embeds an alternate transport as `#alt=<origin>` so
    // the mobile client can fail over LAN↔tunnel without a re-scan.
    let altOrigin = null;
    if (location.hash) {
        const hashParams = new URLSearchParams(location.hash.slice(1));
        if (!t) t = hashParams.get('t');
        altOrigin = hashParams.get('alt');
        if (!backend) backend = hashParams.get('backend');
        // Arrived from another computer's ⋯ → Computers (computers.js): keep
        // a token-less way back to it; its own origin still holds its token.
        const from = hashParams.get('from');
        if (from) { try { rememberBack(localStorage, from, location.origin); } catch (_) {} }
    }
    if (!t) {
        const pathMatch = location.pathname.match(/^\/s\/([A-Za-z0-9_-]+)/);
        if (pathMatch) t = pathMatch[1];
    }
    // When served same-origin as the backend (the common case via the local
    // server's /m/), there's no `backend` param — fall back to location.origin.
    // In the native shell, fall back to the configured native backend instead.
    const effectiveBackend = backend || nativeBackend() || null;
    if (t) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
                token: t,
                origin: location.origin,
                backend: effectiveBackend,
                altOrigin: altOrigin || null,
                ts: Date.now(),
            }));
        } catch (_) {}
        if (history.replaceState) {
            const clean = location.origin + location.pathname;
            history.replaceState(null, '', clean);
        }
        return { token: t, backend: effectiveBackend, altOrigin };
    }
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
        if (saved && saved.token && saved.origin === location.origin) {
            return {
                token: saved.token,
                backend: saved.backend || null,
                altOrigin: saved.altOrigin || null,
            };
        }
    } catch (_) {}
    return { token: null, backend: nativeBackend(), altOrigin: null };
}

// The pairing-password unlock for this device. The server also sets a cookie;
// this copy is the one that survives a browser deciding a third-party cookie on
// a tunnel origin has outstayed its welcome, and it is what rides on the WS URL
// (a WebSocket handshake cannot carry a custom header).
const UNLOCK_KEY = 'soa.m.unlock';
// The desktop that issued the stored unlock. An unlock is only ever sent back
// to that desktop: one device can know several, and a password for one is
// none of another's business.
const UNLOCK_OWNER_KEY = 'soa.m.unlock.owner';
function originOf(url) {
    try { return new URL(url).origin; } catch (_) { return ''; }
}
function unlockOwner() {
    try { return localStorage.getItem(UNLOCK_OWNER_KEY) || ''; } catch (_) { return ''; }
}
// For `origin`: the stored unlock only if that desktop issued it.
function readUnlock(origin) {
    let token = '';
    try { token = localStorage.getItem(UNLOCK_KEY) || ''; } catch (_) { return ''; }
    return token && unlockOwner() && unlockOwner() === originOf(origin) ? token : '';
}
const readOwnedUnlock = readUnlock;
// An unlock saved before owners were recorded belongs to the desktop this
// device was paired with at the time — the one the saved session points at.
// Adopt it for that desktop once; with no such desktop it is dropped.
function adoptLegacyUnlock(backend) {
    try {
        if (!localStorage.getItem(UNLOCK_KEY) || unlockOwner()) return;
        const token = localStorage.getItem(UNLOCK_KEY);
        if (backend && originOf(backend)) saveUnlock(token, backend);
        else saveUnlock('');
    } catch (_) {}
}
function saveUnlock(token, owner) {
    try {
        if (token) {
            localStorage.setItem(UNLOCK_KEY, token);
            if (owner && originOf(owner)) localStorage.setItem(UNLOCK_OWNER_KEY, originOf(owner));
            else localStorage.removeItem(UNLOCK_OWNER_KEY);
        } else {
            localStorage.removeItem(UNLOCK_KEY);
            localStorage.removeItem(UNLOCK_OWNER_KEY);
        }
    } catch (_) { /* private mode — the cookie still carries it for this run */ }
}


function wsBaseFromHttp(origin) {
    if (origin.startsWith('https://')) return 'wss://' + origin.slice('https://'.length);
    if (origin.startsWith('http://'))  return 'ws://'  + origin.slice('http://'.length);
    return origin;
}

class App {
    constructor() {
        this.statusDot   = document.querySelector('#status .status-dot');
        this.statusText  = document.querySelector('#status .status-text');
        this.tabsEl      = document.getElementById('tabs');
        this.termEl      = document.getElementById('term');
        this._pdfAction = pdfAction(this.termEl.parentElement,
            () => !this._userScrolledUp && !this._termHistory?.node && this._tabStates.get(this._activeTabId)?.term.term,
            () => this._apiUrl('/preview/6083/api/pdf'), true);
        this.termEl.addEventListener('scroll', this._pdfAction.refresh, { passive: true });
        this.widgetsEl   = document.getElementById('widgets');
        this.tilesEl     = document.getElementById('tiles');
        this.kbdEl       = document.getElementById('kbd');
        this.viewEls     = Array.from(document.querySelectorAll('.view'));
        this.viewBtns    = Array.from(document.querySelectorAll('.bb-btn[data-view]'));
        this.btnNewTab   = document.getElementById('btn-newtab');
        this.btnMic      = document.getElementById('btn-mic');
        this.btnSpeak    = document.getElementById('btn-speak');
        this.btnCamera   = document.getElementById('btn-camera');
        this.btnFocus = document.getElementById('btn-focus');
        this.cameraInput = document.getElementById('camera-input');
        this.photoInput  = document.getElementById('photo-input');
        this.btnTopCam   = document.getElementById('btn-topcam');
        this.cameraMenu  = document.getElementById('camera-menu');
        this.btnSettings = document.getElementById('btn-settings');
        // Tab jump: a persistent chip in the top bar shows the CURRENT tab (which
        // otherwise scrolls off among 20+ pills) and opens a searchable sheet of
        // every tab so you can jump straight to one instead of scrubbing the strip.
        this.btnTabchip   = document.getElementById('btn-tabchip');
        this.tabchipName  = document.getElementById('tabchip-name');
        this.tabchipCount = document.getElementById('tabchip-count');
        this.tabsheetOverlay = document.getElementById('tabsheet-overlay');
        this.tabsheetList    = document.getElementById('tabsheet-list');
        this.tabsheetSearch  = document.getElementById('tabsheet-search');
        // Overflow sheet: the secondary action buttons (mic/speak/camera/…) were
        // moved out of the top strip into this sheet so the view-switchers fit a
        // phone; the buttons keep their IDs so their handlers wire unchanged.
        this.btnOverflow     = document.getElementById('btn-overflow');
        this.overflowOverlay = document.getElementById('overflow-overlay');
        this.reconnectOverlay = document.getElementById('reconnect-overlay');
        this.reconnectPassword = document.getElementById('reconnect-password');
        this.reconnectPassword?.addEventListener('click', () => this._promptPasswordLogin());
        this.reconnectSub     = document.getElementById('reconnect-sub');
        this.reconnectDiag    = document.getElementById('reconnect-diag');
        this.reconnectRetry   = document.getElementById('reconnect-retry');
        this.reconnectCloud   = document.getElementById('reconnect-cloud');
        if (this.reconnectCloud) this.reconnectCloud.addEventListener('click', () => this._showCloudFinder());
        this.reconnectOpenBrowser = document.getElementById('reconnect-open-browser');

        this.settingsOverlay = document.getElementById('settings-overlay');
        this.themeGrid = document.getElementById('theme-grid');
        this.soundGrid = document.getElementById('sound-grid');
        this.settingsClose = document.getElementById('settings-close');
        this.btnReload = document.getElementById('btn-reload');
        this.btnForceReload = document.getElementById('btn-force-reload');

        this.fontScaleSlider = document.getElementById('font-scale-slider');
        this.fontScaleValue  = document.getElementById('font-scale-value');
        this.btnFontReset    = document.getElementById('btn-font-reset');
        this.micDeviceSelect = document.getElementById('mic-device-select');
        this.micGainSlider = document.getElementById('mic-gain-slider');
        this.micGainValue = document.getElementById('mic-gain-value');
        this.micMeterBar = document.getElementById('mic-meter-bar');
        this.btnTestMic = document.getElementById('btn-test-mic');
        this.btnRefreshDevices = document.getElementById('btn-refresh-devices');

        this.chatLog      = document.getElementById('chat-log');
        this.chatInput    = document.getElementById('chat-input');
        this.chatComposer = document.getElementById('chat-composer');
        this.chatBadge    = document.getElementById('chat-badge');
        this.chatStatus   = document.getElementById('chat-status');
        this._chatThreads = new Map();   // tabId → [{ from:'agent'|'you', text, full, t }]
        this._chatUnread  = 0;

        // MEET — the group meeting. Deliberately its OWN thread, cursor and
        // unread counter: the chat counter is one global number, so reusing it
        // would double-count the very lines the user is reading in the other view.
        this.meetBar      = document.getElementById('meet-bar');
        this.meetLog      = document.getElementById('meet-log');
        this.meetInput    = document.getElementById('meet-input');
        this.meetComposer = document.getElementById('meet-composer');
        this.meetBadge    = document.getElementById('meet-badge');
        this._meetRoom    = null;        // room name this phone is reading
        this._roomView    = null;        // its last <meetView> (roster + budgets)
        this._meetMsgs    = [];          // visible window of the ledger, seq-ordered
        this._meetSeen    = new Set();   // seqs already in _meetMsgs (dedupe)
        this._meetCursor  = 0;           // max seq seen — the `?since=` currency
        this._meetRooms   = [];          // every room, open first (server order)
        this._meetCands   = [];          // picker candidates from /api/meetings
        this._meetPick    = new Set();   // tab ids ticked in the convene sheet
        this._meetUnread  = 0;

        this._snapshot = null;
        this._activeTab = 0;
        this._activeTabId = 0;
        // Tab organizer (search · sort · archive): per-device view state in
        // localStorage, shared with the full dashboard. Archive only hides a
        // tab from this device's strip — nothing is sent to the daemon.
        try { this._tabOrgStore = window.localStorage; } catch (_) { this._tabOrgStore = null; }
        this._tabOrg = loadRecord(this._tabOrgStore);
        this._tabOutputAt = new Map();   // tab id → ms of its last terminal output
        this._tabOrder = null;           // last sorted display order (Activity / Last used)
        this._tabOrderAt = 0;
        this._tabOrderStale = true;
        this._tabsTouching = false;      // pointer over the strip: defer re-sorts
        // Per-device active tab. The server keeps ONE session-global active tab
        // and stamps it into every snapshot's activeId (3s cwd poll, device
        // connect/disconnect, and any device's switch). We must NOT blindly
        // follow that — otherwise this phone's view gets yanked whenever another
        // device switches tabs. A user TAP is handled optimistically-local
        // (_switchTabLocal), so it never depends on the server echo. The only
        // thing we follow from the server is a tab THIS device just CREATED,
        // whose id the server assigns: when we send new-tab we capture the set
        // of ids that exist right then, and _applySnapshot adopts the activeId
        // of the first snapshot naming an id NOT in that set (the genuinely new
        // tab), then clears it. Matching the NEW id — not "any valid activeId" —
        // stops a racing poll/device-count snapshot from stealing the focus.
        this._adoptNewTabIds = null;
        this._connectedDevices = 0;
        this._tabStates = new Map();
        this._tabStatuses = new Map();
        this._ctxPct = new Map();      // tabId → 0-100 context usage %
        this._toastTimer = null;
        this._tilesTimer = null;
        this._flushScheduled = false;
        this._ttsEnabled = false;
        try { this._ttsEnabled = localStorage.getItem('soa_web_tts') === '1'; } catch (_) {}
        this._currentTheme = loadSavedTheme();
        this._idleTimer = null;
        this._chromeHidden = false;

        // Readability floor: on a phone, fitting the desktop's ~80 cols would
        // push the auto-fit down to ~8px, which is painful to read. Hold a
        // legible minimum instead — content wider than the screen pans
        // horizontally (#term is overflow-x:auto / white-space:pre), which is a
        // better trade than unreadable text. Users can still fine-tune via the
        // font-scale control (_fontScale).
        this._minFontSize = 12;
        this._maxFontSize = 20;
        // User font preference: a multiplier over the auto-fit size. 1.0 = the
        // default auto-fit; >1 enlarges (terminal scrolls horizontally), <1 shrinks.
        this._fontScale = 1;
        try {
            const v = parseFloat(localStorage.getItem(FONT_SCALE_KEY));
            if (!Number.isNaN(v) && v >= 0.5 && v <= 3) this._fontScale = v;
        } catch (_) {}
        this._termCols = 80;
        this._userScrolledUp = false;
        this._currentView = 'terminal-view';   // HTML default; kept in sync by _showView
        this.termJump = document.getElementById('term-jump');
        this.termHistoryButton = document.getElementById('term-history-button');

        this._micStream = null;
        this._micAnalyser = null;
        this._micGainNode = null;
        this._micMonitorInterval = null;
        this._micDevices = [];
        this._micSettings = this._loadMicSettings();

        this._pullHint = document.createElement('div');
        this._pullHint.className = 'pull-hint';
        document.body.appendChild(this._pullHint);

        if (this.themeGrid) this._renderThemeGrid();
        if (this.soundGrid) this._renderSoundGrid();
        if (this.btnSettings) this._wireSettings();
        this._wireFontSetting();
        this._wireModelAccess();
        this._wireMicSettings();
        this._wireFleet();
        this._wireMeet();
        this._wireTabSheet();
        this._wireOverflow();
        this._ios = isIOS();
        document.documentElement.classList.toggle('soa-ios', this._ios);
        document.documentElement.classList.toggle('soa-ios-standalone', this._ios && navigator.standalone === true);
        this._wireIdleHide();
        this.fullscreen = new MobileFullscreen();
        // Layout (phone / full dashboard) and, on iOS Safari, hiding its bars
        // by letting the page scroll behind the shell (layoutPrefs.js).
        mountCompanionLayout({
            fullscreen: this.fullscreen,
            link: () => ({
                backend: this._doorPrimary || this._historySource || location.origin,
                token: (this.socket && this.socket.token) || '',
            }),
        });

        // The desktop an ownerless (pre-upgrade) unlock came from is the one
        // the session saved BEFORE this load — read it before readToken() can
        // replace it with a link for some other desktop.
        let pairedBefore = '';
        try {
            const prev = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
            if (prev && prev.token && prev.origin === location.origin) pairedBefore = prev.backend || location.origin;
        } catch (_) {}
        adoptLegacyUnlock(pairedBefore);
        const { token, backend, altOrigin } = readToken();
        const primaryOrigin = backend || location.origin;
        this._historySource = primaryOrigin;
        let historyStorage;
        try { historyStorage = localStorage; } catch (_) {}
        this._history = new SessionHistory(historyStorage);
        this._links = new SavedLinks(historyStorage || { getItem: () => null, setItem() {} });
        this._linkId = null;
        // Ask the browser not to evict this origin's storage under pressure —
        // the archive is the one thing worth keeping when the link is gone.
        try { navigator.storage?.persist?.().catch(() => {}); } catch (_) {}
        this._historyKeys = new Map();
        this._chatDrafts = new Map();
        document.getElementById('reconnect-history')?.addEventListener('click', () => this._openHistory());
        const readCodex = () => {
            if (!this._termHistory || this.socket?.state !== SocketState.CONNECTED || this._terminalAgent() !== 'codex') return false;
            if (this._currentView !== 'terminal-view') this._showView('terminal-view');
            this.termEl.scrollTop = 0;
            this._readTerminalHistory('codex', this.termEl.clientHeight);
            return true;
        };
        this.termHistoryButton?.addEventListener('click', readCodex);
        document.getElementById('chat-history')?.addEventListener('click', () => {
            if (!readCodex()) this._openHistory();
        });
        // Saving serialises the whole on-device archive (up to ~1.4M chars) into
        // localStorage; doing it on every typed character stalled typing on
        // slower phones. Save shortly after typing pauses; pagehide, hidden and
        // send still save at once.
        this.chatInput?.addEventListener('input', () => {
            clearTimeout(this._draftSaveT);
            this._draftSaveT = setTimeout(() => this._saveHistory(), 600);
        });
        window.addEventListener('pagehide', () => this._saveHistory());
        window.addEventListener('beforeunload', () => this._saveHistory());
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this._saveHistory();
            else { this._renderActive(); this._pollReplies(); }
        });
        this._replyTimer = setInterval(() => this._pollReplies(), 3000);

        this._startSession(primaryOrigin, altOrigin, token);
    }

    /**
     * One /api/ping decides how this phone gets in, before any socket is
     * opened: whether the backend wants a pairing token at all, and whether
     * this device still has to clear the instance's pairing password.
     *
     * Asking first (rather than opening a WS and reading the 401) matters
     * because a WS rejection carries no body — the socket would just retry
     * forever with no way to tell "server down" from "you need the password".
     */
    async _startSession(primaryOrigin, altOrigin, token) {
        const ping = await this._ping(primaryOrigin);
        const entry = new URL(location.href);
        if (entry.searchParams.get('account') === '1') {
            entry.searchParams.delete('account');
            history.replaceState(null, '', entry.pathname + entry.search + entry.hash);
            this._accountEntry = true;
            this._showWelcome();
            this._showCloudFinder();
            this._accountEntry = false;
            return;
        }

        if (ping && ping.passwordRequired) {
            const unlocked = await this._promptUnlock(primaryOrigin);
            // Back from the prompt returns to the welcome screen (saved rows,
            // scan, password login) instead of a terminal that cannot connect.
            if (!unlocked) { this._showWelcome(); return; }
        }

        if (token) { this._boot(primaryOrigin, altOrigin, token); return; }
        // No token. Fine only if this backend isn't gating /ws on one.
        if (ping && ping.tokenRequired === false) { this._boot(primaryOrigin, altOrigin, ''); return; }
        // Not a dead end: the phone can re-pair from here without leaving the
        // app. _showFatal stays for genuinely unrecoverable states; a missing
        // token is recoverable with the camera.
        this._showWelcome();
    }

    /**
     * A reconnect loop that never lands can mean the desktop is off — or that
     * its password was just set or rotated, which revokes this device mid-
     * session and turns every WS upgrade into a bodiless 401. The socket alone
     * cannot tell those apart, so on a retry we ask /api/ping (which answers
     * without auth) and, if it says the password is wanted, prompt for it and
     * hand the fresh unlock to the socket. Throttled: one probe per 20s, and
     * never a second prompt on top of the one already on screen.
     */
    async _maybePasswordLocked() {
        if (this._unlockPrompting || this._unlockDeclined) return;
        const now = Date.now();
        if (this._lastLockProbe && now - this._lastLockProbe < 20000) return;
        this._lastLockProbe = now;

        const origin = (this.socket && this.socket.baseUrl || '').replace(/^ws(s?):\/\//, 'http$1://');
        if (!origin) return;
        const ping = await this._ping(origin);
        if (!ping || !ping.passwordRequired) return;

        this._unlockPrompting = true;
        try {
            const ok = await this._promptUnlock(origin);
            // Back means "not now": stop re-prompting on every retry. RETRY
            // NOW (or a reload) asks again.
            if (!ok) this._unlockDeclined = true;
            if (ok && this.socket) {
                this.socket.unlock = readUnlock(this._unlockOwnerFor(origin));
                this.socket.retryNow();
                this._rememberLink();
            }
        } finally { this._unlockPrompting = false; }
    }

    /**
     * /api/ping (unauthenticated) → its JSON body, or null if unreachable.
     *
     * Hard-capped: boot waits on this, and an unreachable desktop must NOT
     * mean a phone staring at a blank screen. On a timeout we return null and
     * boot anyway — the socket's own reconnect overlay is the right UI for
     * "the desktop is not answering".
     */
    async _ping(origin, timeoutMs = 2500) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        try {
            const u = new URL(origin + '/api/ping');
            const unlock = readUnlock(this._unlockOwnerFor(origin));
            if (unlock) u.searchParams.set('u', unlock);
            const res = await fetch(u.toString(), { cache: 'no-store', credentials: 'include', signal: ctl.signal });
            if (!res.ok) return null;
            const data = await res.json().catch(() => null);
            // Remember the account project while the desktop is reachable, so
            // it can be used precisely when the desktop no longer is.
            if (data && data.cloud) saveCloudConfig(data.cloud);
            return data;
        } catch (_) { return null; }
        finally { clearTimeout(timer); }
    }

    /**
     * The pairing-password prompt. Resolves true once this device is unlocked.
     *
     * The unlock is kept BOTH as a cookie (set by the server, covers ordinary
     * fetches) and as a token in localStorage (appended as `u=`), because the
     * one context this app lives in most — a home-screen PWA pointed at a
     * tunnel origin — is also the one where iOS is most willing to throw the
     * cookie away.
     */
    /**
     * Connect with the desktop's link + its pairing password — no QR, no old
     * token. Works only when the desktop has turned on "password can replace
     * the QR" (login mode): /api/pair/unlock then hands back the pairing token
     * and this device stores it exactly as a scan would have.
     */
    _promptPasswordLogin(prefill) {
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (_) {}
        const guess = prefill || (saved && (saved.backend || saved.origin)) || this._historySource
            || (location.origin.startsWith('http') ? location.origin : '');
        if (this._welcomeEl) { this._welcomeEl.remove(); this._welcomeEl = null; }
        const el = document.createElement('div');
        el.className = 'welcome-overlay';
        el.innerHTML = `
            <div class="welcome-card" role="dialog" aria-labelledby="login-title">
                <button class="welcome-back login-back" type="button">Back</button>
                <h1 class="welcome-title" id="login-title">Connect with the pairing password</h1>
                <p class="welcome-sub">Use your computer's address and its pairing password. This works when the computer allows password login (in Mobile link).</p>
                <label class="welcome-label">Computer's address
                    <input class="welcome-url login-link" type="url" inputmode="url" autocapitalize="off" autocorrect="off"
                           spellcheck="false" placeholder="https://your-computer.example" />
                </label>
                <label class="welcome-label">Pairing password
                    <input class="welcome-url login-pw" type="password" autocapitalize="off" autocorrect="off"
                           spellcheck="false" autocomplete="current-password" />
                </label>
                <button class="welcome-scan login-go" type="button">Connect</button>
                <div class="welcome-err" role="alert" hidden></div>
            </div>`;
        document.body.appendChild(el);
        this._welcomeEl = el;
        const link = el.querySelector('.login-link');
        const pw = el.querySelector('.login-pw');
        const btn = el.querySelector('.login-go');
        const errEl = el.querySelector('.welcome-err');
        link.value = guess || '';
        const fail = (m) => { errEl.textContent = m; errEl.hidden = false; btn.disabled = false; };
        el.querySelector('.login-back').addEventListener('click', () => {
            el.remove(); this._welcomeEl = null;
            if (!this._booted) this._showWelcome();
        });
        const go = async () => {
            const p = parsePairingPayload(link.value);
            if (!p) return fail('Enter the computer\'s address (the link its code opens, or its host).');
            const password = pw.value;
            if (!password) return fail('Enter the pairing password.');
            btn.disabled = true; errEl.hidden = true;
            const backend = (p.backend || p.origin).replace(/\/+$/, '');
            const ping = await this._ping(backend);
            if (!ping) return fail('Could not reach that computer. Check the address and that the computer is online.');
            if (!ping.passwordLogin) return fail('That computer has not allowed password login. On it, open Mobile link and allow password login, or scan its code.');
            let body = null;
            try {
                const res = await fetch(backend + '/api/pair/unlock', {
                    method: 'POST', credentials: 'include',
                    headers: { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': 'true' },
                    body: JSON.stringify({ password }),
                });
                body = await res.json().catch(() => null);
                if (!res.ok || !body || !body.ok) return fail((body && body.error) || 'Wrong password.');
            } catch (_) { return fail('Could not reach that computer.'); }
            if (!body.pairToken) return fail('The password is right, but password login is off. On the computer, open Mobile link and allow password login, then try again.');
            saveUnlock(body.unlockToken || '', backend);
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify({
                    token: body.pairToken,
                    origin: location.origin,
                    backend: backend === location.origin.replace(/\/+$/, '') ? null : backend,
                    altOrigin: null,
                    ts: Date.now(),
                }));
            } catch (_) { /* private mode — this session still works */ }
            el.remove(); this._welcomeEl = null;
            if (this.socket) { try { this.socket.close(); } catch (_) {} this.socket = null; }
            if (this._booted) { location.reload(); return; }
            this._boot(backend, null, body.pairToken);
        };
        btn.addEventListener('click', go);
        pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        setTimeout(() => { try { (link.value ? pw : link).focus(); } catch (_) {} }, 80);
    }

    _promptUnlock(origin) {
        return new Promise((resolve) => {
            if (this._welcomeEl) { this._welcomeEl.remove(); this._welcomeEl = null; }
            const el = document.createElement('div');
            el.className = 'welcome-overlay';
            el.innerHTML = `
                <div class="welcome-card" role="dialog" aria-labelledby="unlock-title">
                    <button class="welcome-back unlock-back" type="button">Back</button>
                    <h1 class="welcome-title" id="unlock-title">Enter the pairing password</h1>
                    <p class="welcome-sub">This computer is protected by a password. Enter its pairing password to connect this device.</p>
                    <label class="welcome-label">Pairing password
                        <input class="welcome-url unlock-pw" type="password" autocapitalize="off" autocorrect="off"
                               spellcheck="false" autocomplete="current-password" />
                    </label>
                    <button class="welcome-scan unlock-go" type="button">Unlock</button>
                    <div class="welcome-err" role="alert" hidden></div>
                </div>`;
            document.body.appendChild(el);
            this._welcomeEl = el;
            el.querySelector('.unlock-back').addEventListener('click', () => {
                el.remove(); this._welcomeEl = null; resolve(false);
            });

            const input = el.querySelector('.unlock-pw');
            const errEl = el.querySelector('.welcome-err');
            const btn = el.querySelector('.unlock-go');
            const fail = (m) => { errEl.textContent = m; errEl.hidden = false; btn.disabled = false; input.select(); };

            const go = async () => {
                const password = input.value;
                if (!password) return fail('Enter the password.');
                btn.disabled = true;
                errEl.hidden = true;
                try {
                    const res = await fetch(origin + '/api/pair/unlock', {
                        method: 'POST', credentials: 'include',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ password }),
                    });
                    const body = await res.json().catch(() => null);
                    if (!res.ok || !body || !body.ok) {
                        return fail((body && body.error) || 'Wrong password.');
                    }
                    saveUnlock(body.unlockToken || '', this._unlockOwnerFor(origin));
                    el.remove();
                    this._welcomeEl = null;
                    resolve(true);
                } catch (_) {
                    fail('Could not reach the computer.');
                }
            };

            btn.addEventListener('click', go);
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
            // Shown at boot, not from a tap: let the user tap the field.
            setTimeout(() => maybeFocus(input), 80);
        });
    }


    // ── Pairing by camera ─────────────────────────────────────────────────
    // The phone loses its session more often than anything else here: the
    // tunnel rotates, the token expires, or the PWA cold-starts with storage
    // the browser has since evicted. The old answer was "re-scan the QR on the
    // desktop", which meant leaving the app for the system camera — and on iOS
    // that hands the URL to Safari, a DIFFERENT storage context from the
    // home-screen PWA, so the token landed where this app could never read it.
    // Scanning in-app fixes both halves: same storage, and no trip outside.

    /** Welcome / re-pair screen. An overlay, not an innerHTML replacement, so
     *  the app shell underneath survives and we can connect in place. */
    _showWelcome(message, { noAuto = false } = {}) {
        if (this._welcomeEl) this._welcomeEl.remove();
        const auto = this._autoScanPref();
        const el = document.createElement('div');
        el.className = 'welcome-overlay';
        // The top of the card IS a viewfinder: the aiming corners around a
        // schematic of the computer's sidebar QR (Mobile link), so the user
        // sees what to point at before the camera is on. Tapping it opens the
        // scanner, whose frame grows from these corners.
        el.innerHTML = `
            <div class="welcome-card welcome-pair">
                <div class="welcome-brand">Son of Anton</div>
                <div class="welcome-saved" hidden></div>
                <h1 class="welcome-title">Pair with your computer</h1>
                <p class="welcome-sub">${escapeHtml(message || 'Scan the code your computer shows.')}</p>
                <button class="welcome-qr welcome-vf" type="button">
                    <span class="welcome-vf-frame" aria-hidden="true">${WELCOME_VF_ART}<i></i><i></i><i></i><i></i></span>
                    <span class="welcome-vf-pill">Scan the code</span>
                </button>
                <p class="welcome-how">On your computer, open Son of Anton and click Mobile link in the sidebar.</p>
                <label class="welcome-auto">
                    <span>Open the camera automatically</span>
                    <input type="checkbox" role="switch" ${auto ? 'checked' : ''}>
                </label>
                <h2 class="welcome-h2" id="welcome-ways-h">Other ways to connect</h2>
                <div class="welcome-ways" role="group" aria-labelledby="welcome-ways-h">
                    <details class="welcome-manual">
                        <summary class="welcome-way">Paste the link</summary>
                        <div class="welcome-way-body">
                            <label class="welcome-label">Pairing link
                                <input class="welcome-url" type="url" inputmode="url" autocapitalize="off"
                                       autocorrect="off" spellcheck="false" placeholder="https://…/m/?t=…">
                            </label>
                            <button class="welcome-go" type="button">Connect</button>
                        </div>
                    </details>
                    <button class="welcome-password welcome-way" type="button">Use the pairing password</button>
                    <button class="welcome-cloud welcome-way" type="button">Find it with my account</button>
                </div>
                <div class="welcome-err" role="alert" hidden></div>
                <button class="welcome-history welcome-link" type="button">Read history saved on this phone</button>
            </div>`;
        document.body.appendChild(el);
        this._welcomeEl = el;
        this._mountSavedLinks(el.querySelector('.welcome-saved'));

        const err = el.querySelector('.welcome-err');
        this._welcomeError = (m) => {
            err.textContent = m;
            err.hidden = !m;
        };

        el.querySelector('.welcome-qr').addEventListener('click', () => this._openScanner());
        el.querySelector('.welcome-history').addEventListener('click', () => this._openHistory());
        el.querySelector('.welcome-password').addEventListener('click', () => this._promptPasswordLogin());
        el.querySelector('.welcome-cloud').addEventListener('click', () => this._showCloudFinder());
        el.querySelector('.welcome-auto input').addEventListener('change', (e) => {
            this._autoScanPref(e.target.checked);
        });
        const go = () => {
            const v = el.querySelector('.welcome-url').value.trim();
            if (v) this._connectFromScan(v);
        };
        el.querySelector('.welcome-go').addEventListener('click', go);
        el.querySelector('.welcome-url').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); go(); }
        });

        // The opt-in the user sets once: land here, camera already open. Only
        // on a genuine cold start — never when we got here from an error, or
        // the camera would reopen in a loop the user can't escape.
        if (auto && !message && !noAuto && !this._accountEntry && !this._cloudEl && QrScanner.supported) {
            setTimeout(() => this._openScanner(), 150);
        }
        return el;
    }

    // ── Find my desktop (the account fallback) ───────────────────────────
    // Reads the desktop's row from the account and hands the result to the
    // ordinary pairing flow (_connectFromScan), so nothing downstream changes.
    _showCloudFinder({ setup = false } = {}) {
        this._dismissCloudFinder();
        const el = document.createElement('div');
        el.className = 'welcome-overlay cloud-overlay';
        document.body.appendChild(el);
        this._cloudEl = el;

        const cfg = readCloudConfig();
        const sess = readCloudSession();
        const client = cfg ? new CloudClient(cfg) : null;
        // Every screen opens with the same Back control, top-left.
        const render = (html) => { if (this._cloudEl === el) el.innerHTML = `<div class="welcome-card"><button class="welcome-back cloud-close" type="button">Back</button>${html}</div>`; };
        const setErr = (m) => { const e = el.querySelector('.welcome-err'); if (e) { e.textContent = m || ''; e.hidden = !m; } };
        const bind = (sel, fn) => { const n = el.querySelector(sel); if (n) n.addEventListener('click', fn); };
        const closeBtn = '';
        const bindClose = () => bind('.cloud-close', () => this._dismissCloudFinder());

        const showProject = () => {
            render(`<h1 class="welcome-title">Connect your account</h1>
                <p class="welcome-sub">Use the same project as your computer’s Account settings.</p>
                <input class="welcome-url cloud-url" type="url" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Project URL" aria-label="Project URL">
                <input class="welcome-url cloud-key" type="text" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Publishable or anon key" aria-label="Publishable or anon key">
                <button class="welcome-scan cloud-save" type="button">Save</button>
                ${closeBtn}<div class="welcome-err" hidden></div>`);
            bind('.cloud-save', () => {
                const url = el.querySelector('.cloud-url').value.trim().replace(/\/+$/, '');
                const key = el.querySelector('.cloud-key').value.trim();
                try { saveCloudConfig({ url, anonKey: key }); } catch (e) { setErr(e.message); return; }
                this._showCloudFinder();
            });
            bindClose();
        };

        let emailDraft = sess?.email || '';
        const showSignIn = (msg, signup = false) => {
            if (this._cloudEl !== el) return;
            render(`<h1 class="welcome-title">${signup ? 'Create an account' : 'Find my computer'}</h1>
                <p class="welcome-sub">${escapeHtml(msg || 'Sign in with the account your computer uses.')}</p>
                <form class="cloud-form">
                    <input class="welcome-url cloud-email" name="email" type="email" inputmode="email" autocomplete="username" autocapitalize="off" placeholder="Email" aria-label="Email" required value="${escapeHtml(emailDraft)}">
                    <input class="welcome-url cloud-pass" name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" placeholder="Password" aria-label="Password" required minlength="${signup ? 6 : 1}">
                    <button class="welcome-scan cloud-signin" type="submit">${signup ? 'Create account' : 'Sign in'}</button>
                    <button class="welcome-go cloud-signup" type="button">${signup ? 'Back to sign in' : 'Create account'}</button>
                    <div class="welcome-err" role="status" aria-live="polite" hidden></div>
                </form>
                ${closeBtn}
                <details class="welcome-manual"><summary>Account settings</summary>
                    <button class="welcome-go cloud-reset" type="button">Change project</button>
                </details>`);
            const form = el.querySelector('.cloud-form');
            let busy = false;
            form.addEventListener('submit', async e => {
                e.preventDefault();
                if (busy) return;
                emailDraft = el.querySelector('.cloud-email').value.trim();
                const pass = el.querySelector('.cloud-pass').value;
                busy = true;
                form.setAttribute('aria-busy', 'true');
                form.querySelectorAll('button').forEach(b => { b.disabled = true; });
                setErr('');
                try {
                    const r = await client.signIn(emailDraft, pass, signup);
                    if (this._cloudEl !== el) return;
                    if (r.pending) { showSignIn('Check your email to confirm your account, then sign in.'); return; }
                    await showList();
                } catch (e) { setErr(e.message); }
                finally {
                    busy = false;
                    form.removeAttribute('aria-busy');
                    form.querySelectorAll('button').forEach(b => { b.disabled = false; });
                }
            });
            bind('.cloud-signup', () => {
                emailDraft = el.querySelector('.cloud-email').value.trim();
                showSignIn('', !signup);
            });
            bind('.cloud-reset', () => {
                try { localStorage.removeItem(CLOUD_KEY); } catch (_) {}
                saveCloudSession(null);
                this._showCloudFinder({ setup: true });
            });
            bindClose();
        };

        const showList = async () => {
            render(`<h1 class="welcome-title">Your computers</h1><p class="welcome-sub">Looking up your computers…</p>${closeBtn}<div class="welcome-err" hidden></div>`);
            bindClose();
            let list;
            try { list = await client.instances(); }
            catch (e) {
                if (this._cloudEl !== el) return;
                if (e.signedOut) { showSignIn(e.message); return; }
                render(`<h1 class="welcome-title">Your computers</h1><div class="welcome-err" role="alert">${escapeHtml(e.message)}</div><button class="welcome-scan cloud-refresh" type="button">Retry</button>${closeBtn}`);
                bind('.cloud-refresh', showList); bindClose(); return;
            }
            if (this._cloudEl !== el) return;
            const who = readCloudSession();
            const rows = list.map((inst, i) => {
                const lan = Array.isArray(inst.lan_urls) ? inst.lan_urls : [];
                const door = inst.public_url || lan[0] || '';
                const ageMin = Math.max(0, Math.round((Date.now() - Date.parse(inst.updated_at || 0)) / 60000));
                const seen = ageMin < 1 ? 'just now' : ageMin < 60 ? ageMin + ' min ago'
                    : ageMin < 1440 ? Math.round(ageMin / 60) + ' h ago' : Math.round(ageMin / 1440) + ' d ago';
                // The row is a heartbeat too: the desktop republishes every 10 min.
                const flags = [ageMin > 15 ? 'May be offline' : '', inst.public_url ? '' : 'Same network only',
                               inst.password_required ? 'Asks for its password' : '',
                               inst.pair_token ? '' : 'Not sharing its pairing token'].filter(Boolean).join(' · ');
                return `<button class="welcome-way cloud-inst" type="button" data-i="${i}"${door ? '' : ' disabled'}>
                    <span class="cloud-inst-host">${escapeHtml(inst.host || 'computer')}</span>
                    <span class="cloud-inst-sub">${escapeHtml(door.replace(/^https?:\/\//, '') || 'no address')} · seen ${seen}</span>
                    ${flags ? `<span class="cloud-inst-note">${escapeHtml(flags)}</span>` : ''}
                </button>`;
            }).join('');
            render(`<h1 class="welcome-title">Your computers</h1>
                <p class="welcome-sub">${list.length ? 'Tap a computer to connect.' : 'No computers yet. On your computer, sign in under Account.'}</p>
                ${rows ? `<div class="welcome-ways">${rows}</div>` : ''}
                <button class="welcome-go cloud-refresh" type="button">Refresh</button>
                ${closeBtn}
                <div class="welcome-err" hidden></div>
                <p class="welcome-note cloud-who">${escapeHtml((who && who.email) || '')} · <a href="#" class="cloud-signout">Sign out</a></p>`);
            el.querySelectorAll('.cloud-inst').forEach(b => b.addEventListener('click', () => this._connectFromCloud(list[Number(b.dataset.i)], setErr)));
            bind('.cloud-refresh', showList);
            bind('.cloud-signout', async (e) => { e.preventDefault(); try { await client.signOut(); showSignIn('Signed out.'); } catch (err) { setErr(err.message); } });
            bindClose();
        };

        if (!cfg || setup) showProject();
        else if (sess) showList();
        else showSignIn();
        return el;
    }

    _dismissCloudFinder() {
        if (this._cloudEl) { this._cloudEl.remove(); this._cloudEl = null; }
    }

    /** Hand a row from the account to the ordinary pairing flow. */
    _connectFromCloud(inst, setErr = () => {}) {
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (_) {}
        // A desktop that keeps its token off the row still works for a phone
        // that paired once: the session token survives daemon restarts.
        const lan = Array.isArray(inst.lan_urls) ? inst.lan_urls : [];
        const knownDoor = saved && [inst.public_url, ...lan].filter(Boolean).some(door => {
            try { return new URL(door).origin === new URL(saved.backend || saved.origin).origin; } catch (_) { return false; }
        });
        const token = inst.pair_token || (knownDoor && saved.token) || '';
        const primary = String(inst.public_url || lan[0] || '').replace(/\/+$/, '');
        if (!primary) { setErr('That desktop has no reachable address right now.'); return false; }
        if (!token) { setErr('That desktop is not sharing its pairing token. Scan its QR once; after that the account alone is enough.'); return false; }
        let u, sameOrigin;
        try {
            u = new URL('/m/', primary);
            if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('Invalid desktop address');
            // After '#', not in the query: a fragment is never sent to a
            // server or a tunnel's logs, and readToken() erases it on arrival.
            const frag = new URLSearchParams({ backend: primary, t: token });
            const alt = inst.public_url ? lan[0] : lan[1];
            if (alt) frag.set('alt', alt);
            u.hash = frag.toString();
            sameOrigin = new URL(primary).origin === location.origin;
        } catch (_) { setErr('That desktop published an address this phone cannot use.'); return false; }

        this._dismissCloudFinder();
        // Same origin, or the native shell (whose page is never the backend's
        // origin): connect in place, exactly like a scan. A page served from a
        // DEAD tunnel origin cannot connect cross-origin to the new one — the
        // daemon trusts only its own origins on /ws and CORS — so there the
        // honest move is to walk through the new door itself.
        // The public site is one of the daemon's trusted origins, so it can
        // connect in place too, and a Home Screen app keeps its own address.
        const inPlace = !/^https?:$/.test(location.protocol) || sameOrigin
            || (/^(www\.)?s0a\.app$/.test(location.hostname)
                && !(location.protocol === 'https:' && /^http:/.test(primary)));
        if (inPlace) return this._connectFromScan(u.toString());
        location.replace(u.toString());
        return true;
    }

    _dismissWelcome() {
        if (this._welcomeEl) { this._welcomeEl.remove(); this._welcomeEl = null; }
        this._welcomeError = null;
    }

    /** Preference accessor: read with no argument, write with a boolean. */
    _autoScanPref(next) {
        const KEY = 'soa.m.autoscan';
        if (next === undefined) {
            try { return localStorage.getItem(KEY) === '1'; } catch (_) { return false; }
        }
        try { localStorage.setItem(KEY, next ? '1' : '0'); } catch (_) {}
        return next;
    }

    _openScanner() {
        if (this._scanner) this._scanner.stop();
        const frame = this._welcomeEl && this._welcomeEl.querySelector('.welcome-vf-frame');
        let fromRect = null;
        try { if (frame && frame.offsetParent !== null) fromRect = frame.getBoundingClientRect(); } catch (_) {}
        const scanner = new QrScanner({
            onResult: (value) => {
                // A code this app cannot use closes the camera, so the reason
                // (on the welcome card) can be read.
                if (!this._connectFromScan(value) && this._scanner === scanner) { scanner.stop(); this._scanner = null; }
            },
            // A refused or missing camera keeps the overlay open on its own
            // panel (Try again · Paste the link · Use the pairing password), so
            // it is never a dead end; the welcome line records why for later.
            onError: (e) => { if (this._welcomeError) this._welcomeError(e.message); },
            actions: {
                paste: () => this._openWelcomeManual(),
                password: () => this._promptPasswordLogin(),
            },
            fromRect,
        });
        this._scanner = scanner;
        scanner.start();
    }

    /** The scanner's "Paste the link": the welcome's paste row, open and focused. */
    _openWelcomeManual() {
        if (!this._welcomeEl || !this._welcomeEl.isConnected || !this._welcomeEl.querySelector('.welcome-manual')) {
            this._showWelcome('', { noAuto: true });
        }
        const d = this._welcomeEl && this._welcomeEl.querySelector('.welcome-manual');
        if (!d) return;
        d.open = true;
        const input = d.querySelector('.welcome-url');
        try { input.focus(); d.scrollIntoView({ block: 'nearest' }); } catch (_) {}
    }

    /**
     * Connect to a scanned (or pasted) pairing payload WITHOUT navigating.
     *
     * Navigating would work, but it reloads the document — and from a
     * home-screen PWA a cross-origin URL opens the system browser instead,
     * which is the exact jump-out this feature exists to avoid. BridgeSocket
     * already takes an arbitrary origin, so the honest fix is to persist the
     * token the way readToken() would and boot the socket in place.
     */
    _connectFromScan(raw) {
        const p = parsePairingPayload(raw);
        if (!p) {
            if (this._welcomeError) this._welcomeError('That is not a Son of Anton pairing code.');
            return false;
        }
        if (!p.token) {
            if (this._welcomeError) this._welcomeError('That code has no pairing token. On your computer, open Mobile link and scan the code it shows.');
            return false;
        }

        const backend = (p.backend || p.origin || location.origin).replace(/\/+$/, '');
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
                token: p.token,
                origin: location.origin,
                // Same-origin pairing stores no backend, matching what
                // readToken() writes — otherwise a later reload would pin the
                // app to an absolute origin it doesn't need.
                backend: backend === location.origin.replace(/\/+$/, '') ? null : backend,
                altOrigin: p.altOrigin || null,
                ts: Date.now(),
            }));
        } catch (_) { /* private mode — the session still works, just not across reloads */ }

        if (this._scanner) { this._scanner.stop(); this._scanner = null; }
        this._dismissWelcome();

        // Re-pairing mid-session: drop the old socket before opening the new one.
        if (this.socket) { try { this.socket.close(); } catch (_) {} this.socket = null; }
        if (this._booted) {
            // Everything downstream (keyboard, views, widget polls) is wired to
            // the socket instance, so a full re-boot is the safe path here.
            location.reload();
            return true;
        }

        this._boot(backend, p.altOrigin || null, p.token);
        return true;
    }

    // The browser bars need native fullscreen or a Home Screen launch.
    _installHint(force) {
        this.fullscreen.showHint(force);
    }

    // A desktop answers on its primary door and, often, a LAN alt. Its unlock
    // is owned by the primary, whichever door was used to enter it.
    _unlockOwnerFor(origin) {
        const o = originOf(origin);
        if (!this._historySource) return o;
        // Every door this connection knows: the QR's alt plus any the desktop
        // reported since (socket.js adds them from /api/ping).
        const doors = [this._altOrigin, ...((this.socket && this.socket._endpoints) || [])]
            .filter(Boolean).map(d => originOf(String(d).replace(/^ws(s?):\/\//, 'http$1://')));
        return doors.includes(o) ? originOf(this._historySource) : o;
    }

    // ── Saved connections ────────────────────────────────────────────────
    // Every connection that authenticates is kept on this device (saved-links.js)
    // so a dropped one is a tap away, landing on the tab that was open.
    _rememberLink() {
        const token = this.socket && this.socket.token;
        if (!token) return;
        if (this._forgottenToken === token) return;
        const link = this._links.remember({ backend: this._historySource, token,
            altOrigin: this._altOrigin || null, unlock: readOwnedUnlock(this._historySource) });
        this._linkId = link && link.id;
    }

    // The tab a saved-connection tap asked for, if it was for THIS backend.
    // Kept until a snapshot with tabs arrives (a rehydrating desktop can send
    // an empty one first); a record for another backend is dropped.
    _takeResume(rawTabs) {
        try {
            const r = JSON.parse(sessionStorage.getItem(RESUME_KEY) || 'null');
            if (!r) return null;
            if (r.backend !== this._historySource || !(Date.now() - (r.ts || 0) < 120000)) { sessionStorage.removeItem(RESUME_KEY); return null; }
            if (!rawTabs.length) return null;
            sessionStorage.removeItem(RESUME_KEY);
            return r.tabId != null ? r : null;
        } catch (_) { return null; }
    }

    _savedLinksHtml() {
        if (!this._links.links.length) return '';
        const rows = this._links.links.map(l => {
            const d = describeLink(l);
            const here = l.id === this._linkId && this.socket && this.socket.state === SocketState.CONNECTED;
            return `<li class="saved-link-row">
                <button class="saved-link" type="button" data-link="${escapeHtml(l.id)}">
                    <span class="saved-link-host">${escapeHtml(d.host)}${here ? ' <em>connected</em>' : ''}</span>
                    <span class="saved-link-meta">${escapeHtml([d.tab, d.ago].filter(Boolean).join(' · '))}</span>
                </button>
                <button class="saved-link-forget" type="button" data-forget="${escapeHtml(l.id)}" aria-label="Forget ${escapeHtml(d.host)}">✕</button>
            </li>`;
        }).join('');
        return `<section class="saved-links" aria-label="Saved connections">
            <div class="saved-links-head">Reconnect</div>
            <ul>${rows}</ul>
            <button class="saved-links-clear" type="button">Forget all on this device</button>
        </section>`;
    }

    // Render into `host`, re-rendering after a forget so the list stays true.
    _mountSavedLinks(host) {
        if (!host) return;
        host.innerHTML = this._savedLinksHtml();
        host.hidden = !host.innerHTML;
        host.onclick = (e) => {
            const go = e.target.closest('[data-link]');
            const forget = e.target.closest('[data-forget]');
            if (go) this._connectSaved(go.dataset.link);
            else if (forget) { this._forgetLinks([this._links.get(forget.dataset.forget)]); this._mountSavedLinks(host); }
            else if (e.target.closest('.saved-links-clear')) { this._forgetLinks(this._links.links.slice()); this._mountSavedLinks(host); }
        };
    }

    // Forgetting a row removes its token from this device, including the
    // copy the next reload would reconnect with; a connection already open
    // stays up until the page closes, and is not saved again meanwhile.
    _forgetLinks(links) {
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (_) {}
        for (const link of links.filter(Boolean)) {
            this._links.forget(link.id);
            if (saved && saved.token === link.token) {
                try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
            }
            // This desktop's unlock goes with it.
            if (unlockOwner() === originOf(link.backend)) saveUnlock('');
            if (this.socket && this.socket.token === link.token) this._forgottenToken = link.token;
            if (link.id === this._linkId) this._linkId = null;
            // computers.js keeps its own copy of the token for Switch.
            try { writeComputers(localStorage,
                forgetLinked(readComputers(localStorage, location.origin), { token: link.token, backend: link.backend })); } catch (_) {}
        }
    }

    // Reconnect in place, the same way a scan does. A saved row only exists
    // because THIS page connected to that backend from here, so its origin is
    // already one the daemon accepts — and the token never goes into a URL,
    // where browser history (and history sync) would keep it.
    _connectSaved(id) {
        const link = this._links.get(id);
        if (!link) return;
        const sameOrigin = link.backend === location.origin;
        try { sessionStorage.setItem(RESUME_KEY, JSON.stringify({ backend: link.backend, tabId: link.tabId ?? null, tabTitle: link.tabTitle || '', ts: Date.now() })); } catch (_) {}
        // Another desktop's unlock can stay: readUnlock() never offers it here.
        if (link.unlock) saveUnlock(link.unlock, link.backend);
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
                token: link.token, origin: location.origin,
                backend: sameOrigin ? null : link.backend,
                altOrigin: link.altOrigin || null, ts: Date.now(),
            }));
        } catch (_) {}
        this._forgottenToken = null;
        if (this.socket) { try { this.socket.close(); } catch (_) {} this.socket = null; }
        if (this._booted) { location.reload(); return; }
        this._dismissWelcome();
        this._startSession(link.backend, link.altOrigin, link.token);
    }

    _boot(primaryOrigin, altOrigin, token) {
        this._historySource = primaryOrigin;
        this._altOrigin = altOrigin || null;
        this._booted = true;
        // Fullscreen setup is always available from the top-right control.
        try {
            if (localStorage.getItem('soa.m.installHint') === 'auto')
                setTimeout(() => this._installHint(), 1500);
        } catch (_) {}
        // After a failover, a reload starts on the backup door that worked
        // (doors.js) instead of waiting out the dead primary again; the
        // primary stays in the rotation behind it.
        this._doorPrimary = primaryOrigin;
        const startDoor = token ? preferredDoor(primaryOrigin) : null;
        this.socket = new BridgeSocket({
            url: wsBaseFromHttp(startDoor || primaryOrigin),
            altUrls: [startDoor && primaryOrigin, altOrigin].filter(Boolean).map(wsBaseFromHttp),
            token,
            unlock: readUnlock(primaryOrigin),
        });
        // A health notification's deep link: health is plain HTTP through the
        // proxy, so it need not wait for the terminal socket.
        if (PENDING_HEALTH) setTimeout(() => this._openPendingHealth(), 600);

        // Typing or dictating here makes this phone the device that sizes the
        // terminal, so the agent wraps what you write at phone width instead
        // of running it off the right edge. See sizeClaim.js.
        this._sizeClaim = new PhoneSizeClaim({
            send: d => this.socket.sendInput('term-resize', d),
        });
        setInterval(() => this._sizeClaim.tick(), 15000);
        document.addEventListener('visibilitychange', () => { if (document.hidden) this._sizeClaim.release(); });

        this.kbd = new VirtualKeyboard(this.kbdEl, {
            ios: this._ios,
            onInput: (kind, payload) => {
                if ((this._ios && this._userScrolledUp) || this._termHistory?.tab != null) this._returnToLive();
                sounds.play('key');
                if (kind === 'term-keys' || kind === 'hotkey') {
                    payload.id = this._activeTabId;
                    this._markTabUsed(this._activeTabId);
                    this._claimSize();
                }
                this.socket.sendInput(kind, payload);
            },
        });

        // Premium-feature gate — default the DASH/FLEET manager tab to HIDDEN
        // (fail safe) until /api/capabilities proves this install is entitled.
        this._caps = { manager: false };
        this._applyManagerGate();
        this._pullCapabilities();

        this._wireSocket();
        this._wireDoors(token);
        this._wireComputers();
        this._wireUi();
        this._buildDiagPanel();
        this._wireWebPreview();

        // Honour a `?view=`/`#view=` deep link (see INITIAL_VIEW) once the views
        // and bottom-bar are wired; otherwise the HTML default (terminal) stands.
        // A manager-gated target (DASH, MEET) cannot open yet — `_caps` fails safe
        // to false until /api/capabilities answers — so remember the request and
        // let _applyManagerGate replay it, or `?view=meet` would always land on
        // the terminal instead.
        if (INITIAL_VIEW) {
            this._pendingView = INITIAL_VIEW;
            this._showView(INITIAL_VIEW);
        }

        // Drop the cached metrics FIRST: this listener runs before the cache's
        // own invalidators (and before any ResizeObserver delivery), so a
        // refit here would otherwise size the font for the old width.
        window.addEventListener('resize', () => { this._metricCache = null; this._fitTerminalFont(); });

        // A repaint replaces the terminal's HTML and would drop a selection
        // the moment the agent's spinner ticks; hold paints while text is
        // selected so it can be copied, then catch up once it is released.
        document.addEventListener('selectionchange', () => {
            if (this._paintHeld && !this._termSelected()) {
                this._paintHeld = false;
                this._renderActive();
            }
        });

        this._termHistory = new TermHistory({
            host: this.termEl,
            getGrid: () => this._tabStates.get(this._activeTabId)?.term.term.buffer.active,
            // A short grid may already be at scrollTop 0. In that case
            // prepending history doesn't fire a native scroll event.
            onRead: () => { this._userScrolledUp = true; this._updateTermJump(); },
            request: (path, signal) => this._api(path, null, { signal }),
            notify: text => this._toast(text),
        });
        this.termEl.addEventListener('scroll', () => {
            this._userScrolledUp = !this._isAtBottom();
            if (!this._userScrolledUp && !this._termTouch &&
                ((this._ios && this._paintHeld) || this._termHistory.node)) this._returnToLive();
            this._updateTermJump();
        }, { passive: true });
        // Paints are held while a finger is down on a scrolled-up terminal (see
        // _renderActive); release always clears the hold — touchcancel too, or
        // the terminal would freeze until the next touch.
        // touchend goes to the element the touch STARTED on; when that row is
        // rewritten or removed mid-gesture it no longer bubbles to termEl, so
        // the release is also listened for on the touch's own target, which
        // still receives it while detached.
        const touchDown = (e) => {
            this._termTouch = true;
            this._ignoreTouchClick = false;
            const p = e.touches[0];
            this._pullStart = this._termHistory && e.touches.length === 1 ? {
                x: p.clientX, y: p.clientY, top: Math.max(0, this.termEl.scrollTop), tab: this._activeTabId,
            } : null;
            const t = e.target;
            if (t && t !== this.termEl) {
                t.addEventListener('touchend', touchUp, { once: true, passive: true });
                t.addEventListener('touchcancel', touchUp, { once: true, passive: true });
            }
        };
        const touchUp = (e) => {
            if (e && e.touches && e.touches.length) return;   // another finger still down
            if (!this._termTouch) return;                       // already released
            this._termTouch = false;
            const start = this._pullStart;
            this._pullStart = null;
            const agent = this._terminalAgent();
            if (this._ios || this._termHistory.tab != null || agent === 'codex') {
                this._userScrolledUp = !this._isAtBottom();
                const end = e.changedTouches?.[0];
                // With a short grid WebKit can synthesize a click even
                // after a drag. A new tap resets this on touchstart.
                this._ignoreTouchClick = !start || !end || e.type === 'touchcancel' ||
                    Math.hypot(end.clientX - start.x, end.clientY - start.y) > 10;
                // Pulls can page through an open transcript. Only a confirmed
                // Claude tab retains the original iOS pull-to-open shortcut.
                if ((this._termHistory.node || (this._ios && agent === 'claude')) &&
                    e.type === 'touchend' && start?.tab === this._activeTabId && !this._termSelected()) {
                    const distance = pullDistance(start, end, this.termEl.scrollTop);
                    if (distance) this._readTerminalHistory(this._termHistory.agent || agent, distance);
                }
                if (this._termHistory.node && !this._userScrolledUp) this._returnToLive();
            }
            if (this._paintHeld && !this._termSelected()) {
                this._paintHeld = false;
                this._renderActive();
            }
        };
        this.termEl.addEventListener('touchstart', touchDown, { passive: true });
        this.termEl.addEventListener('touchend', touchUp, { passive: true });
        this.termEl.addEventListener('touchcancel', touchUp, { passive: true });

        // "Jump to latest" pill: when the user has scrolled up in the terminal
        // and new output is streaming below, tap to snap back to the live tail.
        if (this.termJump) {
            this.termJump.addEventListener('click', () => this._returnToLive());
        }

        this.socket.connect();
    }

    /* ── Settings / Themes ── */

    _renderThemeGrid() {
        this.themeGrid.innerHTML = '';
        for (const [id, theme] of Object.entries(THEMES)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'theme-swatch' + (id === this._currentTheme ? ' active' : '');
            btn.dataset.theme = id;
            btn.setAttribute('aria-pressed', String(id === this._currentTheme));

            const [bgColor, accentColor] = theme.preview;
            btn.innerHTML = `
                <div class="swatch-preview" style="background:${bgColor};">
                    <div style="position:absolute;inset:25%;border-radius:50%;background:${accentColor};"></div>
                </div>
                <span class="swatch-name">${escapeHtml(theme.name)}</span>
            `;
            btn.addEventListener('click', () => this._selectTheme(id));
            this.themeGrid.appendChild(btn);
        }
    }

    _selectTheme(id) {
        this._metricCache = null;   // a theme can change #term's padding or font
        if (!THEMES[id]) return;
        this._currentTheme = id;
        applyTheme(id);
        this.themeGrid.querySelectorAll('.theme-swatch').forEach(el => {
            el.classList.toggle('active', el.dataset.theme === id);
            el.setAttribute('aria-pressed', String(el.dataset.theme === id));
        });
    }

    _renderSoundGrid() {
        this.soundGrid.innerHTML = '';
        const current = sounds.getProfile();
        for (const { key, name } of sounds.listProfiles()) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sound-option' + (key === current ? ' active' : '');
            btn.dataset.profile = key;
            btn.textContent = name;
            btn.addEventListener('click', () => this._selectSoundProfile(key));
            this.soundGrid.appendChild(btn);
        }
    }

    _selectSoundProfile(key) {
        sounds.setProfile(key);
        this.soundGrid.querySelectorAll('.sound-option').forEach(el => {
            el.classList.toggle('active', el.dataset.profile === key);
        });
        sounds.play('tabSwitch');
    }

    _wireSettings() {
        if (!this.settingsOverlay || !this.settingsClose) return;
        this.btnSettings.addEventListener('click', () => this._openSettings());
        this.settingsClose.addEventListener('click', () => this._closeSettings());
        this.settingsOverlay.addEventListener('click', (e) => {
            if (e.target === this.settingsOverlay) this._closeSettings();
        });
        this._wireWindowControls();
        this._wireReloadControls();
        this._wireKbdFocus();
    }

    // "Open keyboard automatically" — the same setting the dashboard shows,
    // stored once for this origin by focusPolicy.js.
    _wireKbdFocus() {
        const grid = document.getElementById('kbd-focus-grid');
        if (!grid) return;
        const opts = [['auto', 'Auto'], ['always', 'Always'], ['tap', 'On tap']];
        const paint = () => {
            const cur = getAutoFocusPref();
            grid.querySelectorAll('.sound-option').forEach(b => {
                const on = b.dataset.pref === cur;
                b.classList.toggle('active', on);
                b.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
        };
        grid.innerHTML = '';
        for (const [key, label] of opts) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sound-option';
            btn.dataset.pref = key;
            btn.textContent = label;
            btn.addEventListener('click', () => { setAutoFocusPref(key); paint(); });
            grid.appendChild(btn);
        }
        paint();
    }

    // Desktop-window presets: ask the server to resize/move the desktop SoA
    // window (Chrome) via AppleScript. Result/errors come back as a notice.
    _wireWindowControls() {
        const btns = this.settingsOverlay.querySelectorAll('[data-win]');
        btns.forEach(btn => {
            btn.addEventListener('click', () => {
                const preset = btn.getAttribute('data-win');
                this.socket.sendInput('window-control', { preset });
                if ('vibrate' in navigator) { try { navigator.vibrate(8); } catch (_) {} }
                sounds.play('tabSwitch');
            });
        });
    }

    // Reload controls. Deliberately client-local so they work even when the
    // desktop is wedged: soft reload just bounces the websocket + re-renders
    // from the latest snapshot; force reload wipes caches + SW and pulls
    // everything fresh. Neither touches the desktop session state.
    _wireReloadControls() {
        if (this.btnReload) {
            this.btnReload.addEventListener('click', () => this._softReload());
        }
        if (this.btnForceReload) {
            this.btnForceReload.addEventListener('click', () => this._forceReload());
        }
    }

    _softReload() {
        this._termHistory?.clear();
        this._closeSettings();
        try { this.socket && this.socket.close(); } catch (_) {}
        // Reset local render state so the next snapshot rebuilds from scratch
        // rather than diffing against stale data from before the hang.
        this._snapshot = null;
        for (const ts of this._tabStates.values()) ts.term.dispose();
        this._tabStates.clear();
        this._hasReceivedSnapshot = false;
        if (this.termEl) this.termEl.innerHTML = '';
        try { this.socket && this.socket.connect(); } catch (_) {}
    }

    async _forceReload() {
        if (!confirm('Force reload will clear cached assets and reload the app. Continue?')) return;
        this._closeSettings();
        try { this.socket && this.socket.close(); } catch (_) {}
        // Nuke the service-worker cache so the reload pulls fresh JS/CSS/HTML
        // instead of whatever the SW had pinned. Keep localStorage intact so
        // the session token + theme survive.
        try {
            if ('caches' in window) {
                const keys = await caches.keys();
                await Promise.all(keys.map(k => caches.delete(k)));
            }
        } catch (_) {}
        try {
            if (navigator.serviceWorker) {
                const regs = await navigator.serviceWorker.getRegistrations();
                await Promise.all(regs.map(r => r.unregister()));
            }
        } catch (_) {}
        // Cache-busted URL to bypass any disk cache the browser still has.
        const url = new URL(location.href);
        url.searchParams.set('_r', Date.now().toString(36));
        location.replace(url.toString());
    }

    _openSettings() {
        if (this.settingsOverlay) this.settingsOverlay.classList.add('open');
        this._refreshModelAccess();
    }

    // A localhost URL printed on the Mac, as this device can reach it: the
    // daemon itself directly, any other port via /preview/<port>/. null when
    // the address is not the Mac's loopback.
    _macUrl(href) {
        let u;
        try { u = new URL(href); } catch (_) { return null; }
        if (!/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i.test(u.hostname)) return null;
        const port = u.port || (u.protocol === 'https:' ? '443' : '80');
        const daemon = this.socket?.baseUrl ? new URL(this.socket.baseUrl.replace(/^ws/, 'http')).port : location.port;
        const path = port === '4010' || port === daemon ? u.pathname : `/preview/${port}${u.pathname}`;
        const url = new URL(this._proxyUrl(path));
        for (const [k, v] of u.searchParams) if (k !== 't' && k !== 'u') url.searchParams.append(k, v);
        url.hash = u.hash;
        return url.toString();
    }

    // Use the same credentials as the socket, even when third-party cookies are blocked.
    _apiUrl(path) {
        const base = (this.socket && this.socket.baseUrl)
            ? this.socket.baseUrl.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '') : '';
        const tok = this.socket && this.socket.token;
        const url = new URL(base + path, location.origin);
        if (tok) url.searchParams.set('t', tok);
        let unlock = this.socket?.unlock || '';
        unlock = unlock || readUnlock(this._unlockOwnerFor(url.origin));
        if (unlock) url.searchParams.set('u', unlock);
        return url.toString();
    }

    async _api(path, body, { signal } = {}) {
        const res = await fetch(this._apiUrl(path), {
            method: body ? 'POST' : 'GET',
            credentials: 'include',
            cache: 'no-store',
            signal,
            headers: body ? { 'content-type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data) throw new Error(data?.passwordRequired ? 'Unlock this desktop again to send messages.' : data?.error || 'Desktop request failed (' + res.status + '). Your draft is kept.');
        return data;
    }

    /* ── Model Access (provider profiles) + Auto-Resume settings ── */

    async _refreshModelAccess() {
        const listEl = document.getElementById('provider-list');
        if (!listEl) return;
        try {
            const env = await this._api('/api/env');
            this._envConfig = env;
            this._renderProviderList(env);
        } catch (_) {
            listEl.innerHTML = '<div class="settings-hint">Could not load providers.</div>';
        }
        // Manager-gated: skip the fetch on a free install (403 anyway).
        if (this._caps && this._caps.manager) {
            try {
                const mgr = await this._api('/api/manager');
                this._setAutoResumeBtn(!!mgr.autoResume);
                this._setCloseInactiveBtn(!!mgr.closeInactive);
            } catch (_) {}
        }
    }

    _setAutoResumeBtn(on) {
        const btn = document.getElementById('btn-auto-resume');
        if (!btn) return;
        this._autoResume = on;
        btn.textContent = 'AUTO-RESUME: ' + (on ? 'ON' : 'OFF');
        btn.classList.toggle('active', on);
    }

    _setCloseInactiveBtn(on) {
        const btn = document.getElementById('btn-close-inactive');
        if (!btn) return;
        this._closeInactive = on;
        btn.textContent = 'CLOSE INACTIVE: ' + (on ? 'ON' : 'OFF');
        btn.classList.toggle('active', on);
    }

    _renderProviderList(env) {
        const listEl = document.getElementById('provider-list');
        if (!listEl) return;
        const rows = [];
        const mkRow = (id, name, detail, isActive, deletable) =>
            `<div class="provider-row${isActive ? ' active' : ''}" data-pid="${escapeHtml(id)}">` +
            `<span class="provider-dot"></span>` +
            `<span class="provider-name">${escapeHtml(name)}</span>` +
            `<span class="provider-detail">${escapeHtml(detail)}</span>` +
            (deletable ? `<button type="button" class="provider-edit" data-edit="${escapeHtml(id)}">✎</button>` +
                         `<button type="button" class="provider-del" data-del="${escapeHtml(id)}">×</button>` : '') +
            `</div>`;
        rows.push(mkRow('', 'Subscription', 'claude.ai login (default)', !env.active, false));
        for (const p of env.providers || []) {
            const host = (p.baseUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
            rows.push(mkRow(p.id, p.name, `${host || 'api.anthropic.com'} · ${p.token || 'no key'}`, env.active === p.id, true));
        }
        listEl.innerHTML = rows.join('');
    }

    _wireModelAccess() {
        const listEl = document.getElementById('provider-list');
        const form = document.getElementById('provider-form');
        const addBtn = document.getElementById('btn-provider-add');
        const arBtn = document.getElementById('btn-auto-resume');
        const ciBtn = document.getElementById('btn-close-inactive');
        if (!listEl || !form) return;
        const f = (id) => document.getElementById(id);
        const showForm = (p) => {
            form.hidden = false;
            f('pf-id').value = p ? p.id : '';
            f('pf-name').value = p ? p.name : '';
            f('pf-baseurl').value = p ? p.baseUrl : '';
            f('pf-token').value = p ? (p.token || '') : '';   // masked = keep stored
            f('pf-tokenvar').value = p ? p.tokenVar : 'ANTHROPIC_AUTH_TOKEN';
            f('pf-model').value = p ? p.model : '';
        };
        listEl.addEventListener('click', async (e) => {
            const del = e.target.closest('[data-del]');
            const edit = e.target.closest('[data-edit]');
            const row = e.target.closest('.provider-row');
            try {
                if (del) {
                    const r = await this._api('/api/env', { providerAction: 'delete', providerId: del.dataset.del });
                    this._envConfig = r; this._renderProviderList(r);
                } else if (edit) {
                    const p = (this._envConfig.providers || []).find(x => x.id === edit.dataset.edit);
                    if (p) showForm(p);
                } else if (row) {
                    const r = await this._api('/api/env', { active: row.dataset.pid });
                    this._envConfig = r; this._renderProviderList(r);
                    this._toast(row.dataset.pid ? 'Provider set for new shells' : 'Back to subscription');
                }
            } catch (_) { this._toast('Update failed'); }
        });
        if (addBtn) addBtn.addEventListener('click', () => showForm(null));
        const cancel = f('pf-cancel');
        if (cancel) cancel.addEventListener('click', () => { form.hidden = true; });
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const provider = {
                id: f('pf-id').value || undefined,
                name: f('pf-name').value,
                baseUrl: f('pf-baseurl').value,
                token: f('pf-token').value,
                tokenVar: f('pf-tokenvar').value,
                model: f('pf-model').value,
            };
            if (!provider.name.trim()) return this._toast('Name required');
            try {
                const r = await this._api('/api/env', { providerAction: 'upsert', provider });
                this._envConfig = r; this._renderProviderList(r);
                form.hidden = true;
            } catch (_) { this._toast('Save failed'); }
        });
        if (arBtn) arBtn.addEventListener('click', async () => {
            try {
                const r = await this._api('/api/manager/config', { autoResume: !this._autoResume });
                this._setAutoResumeBtn(!!r.autoResume);
            } catch (_) { this._toast('Update failed'); }
        });
        if (ciBtn) ciBtn.addEventListener('click', async () => {
            try {
                const r = await this._api('/api/manager/config', { closeInactive: !this._closeInactive });
                this._setCloseInactiveBtn(!!r.closeInactive);
            } catch (_) { this._toast('Update failed'); }
        });
    }

    _closeSettings() {
        if (this.settingsOverlay) this.settingsOverlay.classList.remove('open');
        this._stopMicMonitor();
    }

    /* ── Microphone Settings ── */

    _loadMicSettings() {
        try {
            const saved = localStorage.getItem(MIC_SETTINGS_KEY);
            if (saved) {
                return JSON.parse(saved);
            }
        } catch (_) {}
        return { deviceId: 'default', gain: 100 };
    }

    _saveMicSettings() {
        try {
            localStorage.setItem(MIC_SETTINGS_KEY, JSON.stringify(this._micSettings));
        } catch (_) {}
    }

    // Terminal font preference. The slider is a percentage over the auto-fit
    // default (100% = auto). Applied live and persisted per device.
    _wireFontSetting() {
        if (!this.fontScaleSlider) return;
        const sync = () => {
            const pct = Math.round((this._fontScale || 1) * 100);
            this.fontScaleSlider.value = String(pct);
            if (this.fontScaleValue) {
                this.fontScaleValue.textContent = pct === 100 ? '100% · auto' : `${pct}%`;
            }
        };
        sync();
        this.fontScaleSlider.addEventListener('input', (e) => {
            const pct = parseInt(e.target.value, 10) || 100;
            this._fontScale = pct / 100;
            if (this.fontScaleValue) this.fontScaleValue.textContent = pct === 100 ? '100% · auto' : `${pct}%`;
            try { localStorage.setItem(FONT_SCALE_KEY, String(this._fontScale)); } catch (_) {}
            this._fitTerminalFont();
            this._scrollTermBottom();
        });
        if (this.btnFontReset) {
            this.btnFontReset.addEventListener('click', () => {
                this._fontScale = 1;
                try { localStorage.removeItem(FONT_SCALE_KEY); } catch (_) {}
                sync();
                this._fitTerminalFont();
                this._scrollTermBottom();
                sounds.play('tabSwitch');
            });
        }
    }

    _wireMicSettings() {
        if (!this.micDeviceSelect || !this.micGainSlider) return;

        // Load saved settings
        if (this.micGainSlider) {
            this.micGainSlider.value = this._micSettings.gain;
            if (this.micGainValue) this.micGainValue.textContent = `${this._micSettings.gain}%`;
        }

        // Enumerate devices on load
        this._enumerateMicDevices();

        // Device selection
        this.micDeviceSelect.addEventListener('change', (e) => {
            this._micSettings.deviceId = e.target.value;
            this._saveMicSettings();
            // If mic is active, restart with new device
            if (this._micStream) {
                this._stopMicMonitor();
                this._startMicMonitor();
            }
        });

        // Gain control
        this.micGainSlider.addEventListener('input', (e) => {
            const gain = parseInt(e.target.value, 10);
            this._micSettings.gain = gain;
            if (this.micGainValue) this.micGainValue.textContent = `${gain}%`;
            this._saveMicSettings();
            // Apply gain in real-time if monitoring
            if (this._micGainNode) {
                this._micGainNode.gain.value = gain / 100;
            }
        });

        // Test mic button
        if (this.btnTestMic) {
            this.btnTestMic.addEventListener('click', () => this._toggleMicMonitor());
        }

        // Refresh devices button
        if (this.btnRefreshDevices) {
            this.btnRefreshDevices.addEventListener('click', () => this._enumerateMicDevices(true));
        }
    }

    async _enumerateMicDevices(requestPermission = false) {
        if (!this.micDeviceSelect) return;

        try {
            // Only prompt for the microphone when the user explicitly opts in
            // (taps REFRESH DEVICES / TEST MIC). On load we just list devices —
            // labels stay generic until permission is granted. Requesting mic on
            // boot is intrusive and an App Store review risk (sensitive perm with
            // no user intent), so it is gated behind an explicit action.
            if (requestPermission) {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                stream.getTracks().forEach(t => t.stop());
            }

            const devices = await navigator.mediaDevices.enumerateDevices();
            this._micDevices = devices.filter(d => d.kind === 'audioinput');

            this.micDeviceSelect.innerHTML = '';

            if (this._micDevices.length === 0) {
                const opt = document.createElement('option');
                opt.value = '';
                opt.textContent = 'No microphones found';
                this.micDeviceSelect.appendChild(opt);
                return;
            }

            // Add default option
            const defaultOpt = document.createElement('option');
            defaultOpt.value = 'default';
            defaultOpt.textContent = 'Default Microphone';
            this.micDeviceSelect.appendChild(defaultOpt);

            // Add each device
            for (const device of this._micDevices) {
                const opt = document.createElement('option');
                opt.value = device.deviceId;
                opt.textContent = device.label || `Microphone ${this._micDevices.indexOf(device) + 1}`;
                this.micDeviceSelect.appendChild(opt);
            }

            // Restore saved selection
            if (this._micSettings.deviceId) {
                this.micDeviceSelect.value = this._micSettings.deviceId;
            }

        } catch (err) {
            console.error('Failed to enumerate mic devices:', err);
            this.micDeviceSelect.innerHTML = '<option value="">Permission denied</option>';
        }
    }

    async _toggleMicMonitor() {
        if (this._micStream) {
            this._stopMicMonitor();
            if (this.btnTestMic) this.btnTestMic.textContent = 'TEST MIC';
        } else {
            const success = await this._startMicMonitor();
            if (success && this.btnTestMic) {
                this.btnTestMic.textContent = 'STOP TEST';
            }
        }
    }

    async _startMicMonitor() {
        try {
            const constraints = {
                audio: {
                    deviceId: this._micSettings.deviceId === 'default'
                        ? undefined
                        : { exact: this._micSettings.deviceId },
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: false,
                }
            };

            this._micStream = await navigator.mediaDevices.getUserMedia(constraints);

            // Create audio context for analysis
            const AudioContext = window.AudioContext || window.webkitAudioContext;
            const audioContext = new AudioContext();
            const source = audioContext.createMediaStreamSource(this._micStream);

            // Gain node for volume control
            this._micGainNode = audioContext.createGain();
            this._micGainNode.gain.value = this._micSettings.gain / 100;

            // Analyser for level metering
            this._micAnalyser = audioContext.createAnalyser();
            this._micAnalyser.fftSize = 256;
            this._micAnalyser.smoothingTimeConstant = 0.8;

            source.connect(this._micGainNode).connect(this._micAnalyser);

            // Start monitoring
            this._updateMicMeter();

            return true;
        } catch (err) {
            console.error('Failed to start mic monitor:', err);
            alert('Failed to access microphone: ' + err.message);
            return false;
        }
    }

    _stopMicMonitor() {
        if (this._micMonitorInterval) {
            clearInterval(this._micMonitorInterval);
            this._micMonitorInterval = null;
        }

        if (this._micStream) {
            this._micStream.getTracks().forEach(track => track.stop());
            this._micStream = null;
        }

        if (this._micAnalyser) {
            try {
                this._micAnalyser.disconnect();
            } catch (_) {}
            this._micAnalyser = null;
        }

        if (this._micGainNode) {
            try {
                this._micGainNode.disconnect();
            } catch (_) {}
            this._micGainNode = null;
        }

        if (this.micMeterBar) {
            this.micMeterBar.style.width = '0%';
        }

        if (this.btnTestMic) {
            this.btnTestMic.textContent = 'TEST MIC';
        }
    }

    _updateMicMeter() {
        if (!this._micAnalyser || !this.micMeterBar) return;

        const update = () => {
            if (!this._micAnalyser) return;

            const dataArray = new Uint8Array(this._micAnalyser.frequencyBinCount);
            this._micAnalyser.getByteTimeDomainData(dataArray);

            // Calculate RMS level
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) {
                const normalized = (dataArray[i] - 128) / 128;
                sum += normalized * normalized;
            }
            const rms = Math.sqrt(sum / dataArray.length);
            const db = 20 * Math.log10(rms + 0.0001);
            const level = Math.max(0, Math.min(100, (db + 60) * (100 / 60)));

            if (this.micMeterBar) {
                this.micMeterBar.style.width = `${level}%`;
                // Color code: green -> yellow -> red
                if (level < 70) {
                    this.micMeterBar.style.background = 'var(--accent)';
                } else if (level < 90) {
                    this.micMeterBar.style.background = 'var(--warn)';
                } else {
                    this.micMeterBar.style.background = 'var(--err)';
                }
            }

            if (this._micStream) {
                requestAnimationFrame(update);
            }
        };

        update();
    }

    /* ── Auto-hide chrome ── */

    _wireIdleHide() {
        // Shrinking the grid on the first touch steals a drag in WebKit. The
        // timer also hid the focused compose field during dictation pauses.
        if (this._ios) return;
        const app = document.getElementById('app');
        const resetIdle = () => this._showChrome();
        for (const evt of ['pointerdown', 'pointermove', 'keydown', 'touchstart']) {
            app.addEventListener(evt, resetIdle, { passive: true });
        }
        this._resetIdleTimer();
    }

    _resetIdleTimer() {
        clearTimeout(this._idleTimer);
        this._idleTimer = setTimeout(() => {
            if (this.settingsOverlay && this.settingsOverlay.classList.contains('open')) return;
            if (this.reconnectOverlay && !this.reconnectOverlay.hidden) return;
            this._hideChrome();
        }, 5000);
    }

    _hideChrome() {
        if (this._chromeHidden) return;
        // Only auto-hide over the terminal (to maximise reading area). On the
        // DASH/FLEET, CHAT, BROWSER and SYSTEM views the top bar is the primary
        // navigation, so hiding it would strand the user.
        if (this._currentView && this._currentView !== 'terminal-view') return;
        this._chromeHidden = true;
        const top = document.getElementById('topbar');
        if (top) top.classList.add('chrome-hidden');
        if (this.kbdEl) this.kbdEl.classList.add('chrome-hidden');
        this._pullHint.classList.add('visible');
    }

    _showChrome() {
        if (this._chromeHidden) {
            this._chromeHidden = false;
            const top = document.getElementById('topbar');
            if (top) top.classList.remove('chrome-hidden');
            if (this.kbdEl) this.kbdEl.classList.remove('chrome-hidden');
            this._pullHint.classList.remove('visible');
        }
        this._resetIdleTimer();
    }

    /* ── Socket ── */

    _wireSocket() {
        this.socket.addEventListener('state', (ev) => {
            const { state, attempt, code } = ev.detail;
            switch (state) {
                case SocketState.CONNECTING:
                    this._setStatus('connecting', `connecting${attempt > 1 ? ` · try ${attempt}` : '…'}`);
                    if (attempt > 1) this._scheduleReconnect(`attempt ${attempt}`);
                    break;
                case SocketState.CONNECTED:
                    // One TERM_BATCH frame per server tick instead of one frame
                    // per tab per flush (server/src/termBatch.js). The server
                    // keeps caps per socket, so this is sent on every connect;
                    // a server that predates it ignores the unknown input kind
                    // and keeps sending term-data, which is still handled.
                    this.socket.sendInput('client-caps', { caps: { termBatch: true } });
                    if (this._desktopMode && this._currentView === 'web-view') this.socket.sendInput('desktop-subscribe');
                    this._setStatus('connected', 'paired');
                    this._hideReconnect();
                    this._acquireWakeLock();        // keep the screen on while streaming
                    if (this._prevSocketState !== SocketState.CONNECTED) sounds.play('connect');
                    break;
                case SocketState.DISCONNECTED:
                    this._saveHistory();
                    this._setStatus('disconnected', `link lost${code ? ` (${code})` : ''}`);
                    this._scheduleReconnect('link lost · retrying');
                    this._releaseWakeLock();
                    if (this._prevSocketState === SocketState.CONNECTED) sounds.play('disconnect');
                    break;
            }
            this._prevSocketState = state;
        });

        this.socket.addEventListener('reconnect-scheduled', (ev) => {
            const { delay } = ev.detail;
            const secs = Math.max(0, Math.round(delay / 100) / 10);
            this.reconnectSub.textContent = secs > 0
                ? `retrying in ${secs}s`
                : 'retrying now…';
            this._maybePasswordLocked();
        });

        this._msgCounts = { hello: 0, snapshot: 0, 'term-data': 0, notice: 0, other: 0 };
        this._lastMsgAt = 0;

        this.socket.addEventListener('message', (ev) => {
            const msg = ev.detail;
            this._lastMsgAt = Date.now();
            this._msgCounts[msg.t] = (this._msgCounts[msg.t] || 0) + 1;
            switch (msg.t) {
                case 'hello':    this._sizeClaim.reset(); this._applyHello(msg.d); break;
                case 'snapshot': this._applySnapshot(msg.d); break;
                // Background tabs' scrollback, streamed one frame per tab after
                // HELLO (active tab ships inline with HELLO). Same handling as a
                // live term-data chunk: write the off-screen buffer + classify.
                case 'replay':
                    if (msg.d && msg.d.id != null) this._getTabState(msg.d.id).term.reset();
                    this._applyTerminalChunk(msg.d); break;
                case 'term-data': this._applyTerminalChunk(msg.d); break;
                case 'term-batch': {
                    const items = msg.d?.items || [];
                    // Keep the diagnostics panel's term-data count truthful.
                    this._msgCounts['term-data'] += items.length;
                    for (const item of items) this._applyTerminalChunk(item);
                    break;
                }
                case 'term-exit': break;
                // The daemon now announces a tab's real PTY geometry the moment
                // it changes, instead of it only riding along on the next
                // snapshot. This client fits its own font to whatever `cols` the
                // PTY is drawing at (and only resizes it while you type here, see
                // sizeClaim.js), so acting on this promptly keeps wrapping identical.
                case 'term-size':
                    if (msg.d && msg.d.id != null) {
                        this._getTabState(msg.d.id).term.setSize(msg.d.cols, msg.d.rows);
                        this._sizeClaim.observe(msg.d.id, msg.d.cols, msg.d.rows);
                        if (msg.d.id === this._activeTabId) this._fitTerminalFont(msg.d.cols);
                    }
                    break;
                case 'notice':    this._showNotice(msg.d); break;
                case 'tts':       if (this._onAgentMessage(msg.d)) this._onTTS(msg.d); break;
                case 'browser-frame': this._onBrowserFrame(msg.d); break;
                case 'desktop-frame': this._onDesktopFrame(msg.d); break;
                case 'desktop-status': this._onDesktopStatus(msg.d); break;
                case 'manager':   this._onManager(msg.d); break;
                // MSG.MEETING — pushed the instant a line is said, ahead of the
                // 3s manager snapshot. This client switches on msg.t by hand, so
                // without this case the whole meeting feature is silently dropped.
                case 'meeting':   this._onMeeting(msg.d); break;
            }
        });

        this.socket.addEventListener('diagnosis', (ev) => {
            this._showDiagnosis(ev.detail.diagnosis);
        });

        this.socket.addEventListener('endpoint-switched', (ev) => {
            const host = (() => {
                try { return new URL(ev.detail.url.replace(/^ws/, 'http')).host; }
                catch (_) { return ev.detail.url; }
            })();
            this.reconnectSub.textContent = `trying alternate link · ${host}`;
        });
    }

    // Backup doors (doors.js). The desktop publishes its other public links,
    // encrypted under the pairing token. While connected the list is kept
    // fresh; once this link has been down ~10s the saved doors, then a fresh
    // list, are probed and the socket moves to the first that answers, with
    // the same token and unlock (the same thing a saved-connection tap does,
    // without reloading the page that may have come from the dead door).
    _wireDoors(token) {
        const toHttp = (u) => String(u || '').replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '');
        this._doors = new DoorFailover({
            token,
            current: () => toHttp(this.socket && this.socket.baseUrl),
            primary: this._doorPrimary,
            getUnlock: () => (this.socket && this.socket.unlock) || '',
            onSwitch: (origin) => (this.socket ? this.socket.switchEndpoint(wsBaseFromHttp(origin)) : false),
            onStatus: (s) => this._doorStatus(s),
        });
        if (!this._doors.enabled) return;
        this.socket.addEventListener('state', (ev) => {
            const st = ev.detail.state;
            if (st === SocketState.CONNECTED) this._doors.connected();
            else if (st === SocketState.DISCONNECTED || st === SocketState.CONNECTING) this._doors.disconnected();
        });
    }

    _doorStatus(s) {
        let line = document.getElementById('reconnect-doors');
        if (!line && this.reconnectSub) {
            line = document.createElement('p');
            line.id = 'reconnect-doors';
            line.className = 'reconnect-diag reconnect-doors';
            line.setAttribute('aria-live', 'polite');
            this.reconnectSub.insertAdjacentElement('afterend', line);
        }
        const set = (t) => { if (line) { line.textContent = t; line.hidden = !t; } };
        const secs = Math.round((s.nextInMs || 0) / 1000);
        switch (s.phase) {
            case 'trying': set('Trying backup links…'); break;
            case 'switching': set('Switching to a backup link…'); pushLog('doors: switching to ' + s.url); break;
            case 'waiting':
                set(s.listOk === false
                    ? `No backup link answered and the link list is unreachable. Still trying saved links (next in ${secs}s).`
                    : `No backup link answered yet. Still trying backup links (next in ${secs}s).`);
                break;
            case 'switched':
                set('');
                this._toast('Reconnected through a backup link');
                this._setStatus('connected', 'paired · backup link');
                pushLog('doors: reconnected through ' + s.url);
                break;
            case 'ok': set(''); break;
        }
    }

    // Computers (computers.js): the paired computer and the cloud VMs it can
    // reach, so a phone whose Mac is off can still open a VM's own SoA. VMs
    // are learned from this computer's soa-vms while connected; once this
    // link has been down ~15s (and no backup door took over) the reconnect
    // card offers the best VM that answers.
    _wireComputers() {
        const btn = document.getElementById('btn-computers');
        if (btn) btn.addEventListener('click', () => this._openComputers());
        document.getElementById('reconnect-computers')?.addEventListener('click', () => this._openComputers());
        const store = (() => { try { return localStorage; } catch (_) { return null; } })();
        if (!store) return;
        this._cmpStore = store;
        const learn = () => learnVms({ urlFor: p => this._proxyUrl('/preview/6087' + p), storage: store, pageOrigin: location.origin })
            .catch(() => {});
        let learnTimer = null;
        let downTimer = null;
        let offered = false;   // the VM is probed once per outage, not every retry
        this.socket.addEventListener('state', (ev) => {
            const st = ev.detail.state;
            if (st === SocketState.CONNECTED) {
                clearTimeout(downTimer); downTimer = null; offered = false;
                const vmBtn = document.getElementById('reconnect-vm');
                if (vmBtn) vmBtn.hidden = true;
                const token = this.socket.token;
                // A connection the user forgot stays up but is not saved again.
                if (token && this._forgottenToken !== token) writeComputers(store, recordCurrent(readComputers(store, location.origin),
                    { backend: this._historySource, token, pageOrigin: location.origin }));
                if (!learnTimer) { learn(); learnTimer = setInterval(learn, LEARN_EVERY_MS); }
            } else if ((st === SocketState.DISCONNECTED || st === SocketState.CONNECTING) && !downTimer && !offered) {
                downTimer = setTimeout(() => { downTimer = null; offered = true; this._offerVm(); }, 15000);
            }
        });
    }

    _openComputers() {
        if (!this._cmpStore) return;
        openComputersSheet({ storage: this._cmpStore, pageOrigin: location.origin,
            currentBackend: this._historySource, onSwitch: (c) => this._switchComputer(c) });
    }

    async _offerVm() {
        const btn = document.getElementById('reconnect-vm');
        if (!btn || !this._cmpStore || (this.socket && this.socket.state === SocketState.CONNECTED)) return;
        const comps = document.getElementById('reconnect-computers');
        const list = readComputers(this._cmpStore, location.origin);
        if (comps) comps.hidden = list.length < 2;
        // Only a computer that answered as SoA is offered (a dead tunnel's
        // edge still answers, with an error page).
        let up = null;
        for (const c of fallbackCandidates(list, this._historySource).slice(0, 3)) {
            const st = await pingComputer(c.backend, { pageOrigin: location.origin });
            if (this.socket && this.socket.state === SocketState.CONNECTED) return;
            if (st === 'ok') { up = c; break; }
        }
        if (!up) return;
        btn.textContent = 'OPEN ' + up.name.toUpperCase();
        btn.onclick = () => this._switchComputer(up, { verified: true });
        btn.hidden = false;
    }

    async _switchComputer(c, { verified = false } = {}) {
        const plan = switchPlan(c, { pageOrigin: location.origin, currentBackend: this._historySource });
        if (!plan) return;
        // A token rides in the URL fragment only to a computer that just
        // answered as SoA, never to whatever now holds a rotated tunnel host.
        if (plan.mode === 'navigate' && c.token && !verified
            && await pingComputer(c.backend, { pageOrigin: location.origin }) !== 'ok') {
            this._toast(`${c.name} is not reachable`);
            return;
        }
        try { this._saveHistory(); } catch (_) {}
        if (plan.mode === 'navigate') { location.assign(plan.url); return; }
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(plan.record)); } catch (_) { return; }
        if (this.socket) { try { this.socket.close(); } catch (_) {} this.socket = null; }
        location.reload();
    }

    _wireUi() {
        this.viewBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.getAttribute('data-view');
                this._showView(target);
            });
        });

        this.btnNewTab.addEventListener('click', () => this._showNewTabChooser());
        this._wireVoiceChat();
        this._wireDictation();
        this.btnMic.addEventListener('click', () => this._openVoiceManager());

        // Chat composer: send a message to the active tab's PTY (exactly like
        // typing it in the terminal) and echo it as an outgoing bubble.
        if (this.chatComposer && this.chatInput) {
            this._chatAttachments = new ChatAttachments({ currentTab: () => this._activeTabId,
                status: text => this._voiceStatus(text), composer: this.chatComposer, input: this.chatInput });
            const autosize = () => {
                this.chatInput.style.height = 'auto';
                this.chatInput.style.height = Math.min(120, this.chatInput.scrollHeight) + 'px';
            };
            this.chatInput.addEventListener('input', autosize);
            this.chatComposer.addEventListener('submit', (e) => { e.preventDefault(); this._sendChat(); });
            // Enter sends; Shift+Enter inserts a newline (desktop keyboards).
            this.chatInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this._sendChat(); }
            });
        }

        if (this.btnSpeak) {
            this.btnSpeak.setAttribute('aria-pressed', this._ttsEnabled ? 'true' : 'false');
            this.btnSpeak.addEventListener('click', () => {
                this._ttsEnabled = !this._ttsEnabled;
                this.btnSpeak.setAttribute('aria-pressed', this._ttsEnabled ? 'true' : 'false');
                try { localStorage.setItem('soa_web_tts', this._ttsEnabled ? '1' : '0'); } catch (_) {}
                if (this._ttsEnabled) this._speak('Speech on.');      // tap unlocks iOS speech
                else if (window.speechSynthesis) window.speechSynthesis.cancel();
            });
        }

        // Camera / photo → upload → drop the file path into the active terminal
        // (Claude reads the image, text-in-image included).
        // Top bar 📷: one tap = the device camera (capture="environment");
        // long-press / right-click = a two-item menu (camera or library). The
        // ⋯ sheet's tile is the library. Each input's .click() runs inside a
        // tap, which iOS requires for a file picker to open.
        for (const input of [this.cameraInput, this.photoInput]) {
            input?.addEventListener('change', () => {
                const file = input.files && input.files[0];
                input.value = '';                      // allow re-picking the same file
                if (file) this._sendPhoto(file);
            });
        }
        if (this.btnCamera) this.btnCamera.addEventListener('click', () => (this.photoInput || this.cameraInput)?.click());
        if (this.btnTopCam && this.cameraInput) this._wireTopCamera();

        // Focus hides only app controls; browser fullscreen has its own button.
        if (this.btnFocus) {
            this.btnFocus.addEventListener('click', () => this._toggleFocus());
        }
        const focusExit = document.getElementById('focus-exit');
        if (focusExit) focusExit.addEventListener('click', () => this._toggleFocus(false));

        // Re-acquire the wake lock when returning to the tab (locks drop on hide).
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.socket && this.socket.state === 'connected') {
                this._acquireWakeLock();
            }
        });

        // Keyboard-aware layout: pin #app to the *visible* viewport so the bottom
        // bar / keyboard toolbar sit above the on-screen keyboard, not under it.
        if (window.visualViewport) {
            const appEl = document.getElementById('app');
            const fit = () => {
                const vv = window.visualViewport;
                // A docked keyboard already protects the Home indicator.
                const keyboard = this._ios && document.documentElement.clientHeight - vv.height > 96;
                appEl.classList.toggle('soft-keyboard', keyboard);
                appEl.style.height = vv.height + 'px';
                // Matching the visual viewport's HEIGHT alone is not enough on
                // iOS: raising the keyboard also scrolls the layout viewport, so
                // without cancelling that offset the whole strip (and the code
                // editor) slides out from under the keyboard. Rounded because a
                // fractional translate blurs text on the bar, and iOS reports
                // sub-pixel offsets mid-animation.
                appEl.style.transform = vv.offsetTop
                    ? `translateY(${Math.round(vv.offsetTop)}px)`
                    : '';
                // Keep the prompt in view as the keyboard animates — but ONLY if
                // the user is already parked at the bottom. If they've scrolled up
                // to read, yanking them back to the bottom on every keyboard
                // open/close/scroll event is the classic mobile-terminal fight.
                if (!this._userScrolledUp) this._scrollTermBottom();
            };
            // Android resizes the layout viewport on every step of the keyboard
            // animation and fires resize + scroll + window resize for each, so
            // fit() (a layout write plus a scroll) ran several times a frame.
            // There, run it at most once per frame and only when the visual
            // viewport actually changed. iOS keeps the per-event path, which
            // its keyboard tracking (the offsetTop fix above) depends on.
            let onViewport = fit;
            if (document.documentElement.classList.contains('soa-android')) {
                let pending = false, lastH = -1, lastT = -1;
                onViewport = () => {
                    if (pending) return;
                    pending = true;
                    requestAnimationFrame(() => {
                        pending = false;
                        const vv = window.visualViewport;
                        if (vv.height === lastH && vv.offsetTop === lastT) return;
                        lastH = vv.height; lastT = vv.offsetTop;
                        fit();
                    });
                };
            }
            window.visualViewport.addEventListener('resize', onViewport);
            window.visualViewport.addEventListener('scroll', onViewport);
            window.addEventListener('resize', onViewport);
            fit();
        }

        // Tapping the terminal is the explicit "I want to type" gesture — this
        // is the ONLY place that raises the keyboard. Switching views (incl. from
        // the dashboard) never engages it on its own.
        this.termEl.addEventListener('click', (e) => {
            if (this._ignoreTouchClick && e.detail > 0) {
                this._ignoreTouchClick = false;
                e.preventDefault();
                return;
            }
            if (e.target.closest?.('#term-history')) return;
            // A link opens in the browser; the anchor's own default does it —
            // except a localhost address, which on this device means the
            // phone. Those go through the daemon's port proxy to the Mac.
            const link = e.target.closest?.('a.ansi-link');
            if (link) {
                const mac = this._macUrl(link.getAttribute('href'));
                if (mac) {
                    // In the app's own BROWSER view: the session token rides only
                    // inside its frame, never into a browser tab's history.
                    e.preventDefault();
                    this._showView('web-view');
                    if (this._webUrlInp) this._webUrlInp.value = link.getAttribute('href');
                    this._openWeb(mac);
                }
                return;
            }
            // Ending a long-press selection is not a request to type.
            const sel = document.getSelection();
            if (sel && !sel.isCollapsed && this.termEl.contains(sel.anchorNode)) return;
            this._showView('terminal-view');
            this.kbd.show();
            this.kbd.focus();
        });

        this.reconnectRetry.addEventListener('click', () => {
            this._unlockDeclined = false;
            this._lastLockProbe = 0;
            this.reconnectSub.textContent = 'retrying now…';
            this.socket.retryNow();
        });

        this.reconnectOpenBrowser.addEventListener('click', () => {
            window.open('http://captive.apple.com/hotspot-detect.html', '_blank');
        });
    }

    _showView(target) {
        if (target !== 'terminal-view' && this._termHistory?.tab != null) this._returnToLive();
        if (target !== 'chat-view') this._voiceChat?.cancel();
        // Premium-feature gate: the DASH/FLEET and MEET views are manager-only.
        // On a free/unlicensed install (`capabilities.manager` false) navigating
        // to one is a no-op that falls back to the terminal — /api/manager and
        // every /api/meetings route would only 403 anyway. Fails safe to hidden
        // (see _caps init).
        if ((target === 'tiles-view' || target === 'meet-view') && !(this._caps && this._caps.manager)) {
            target = 'terminal-view';
        }
        this._currentView = target;
        this.viewEls.forEach(v => v.classList.toggle('active', v.id === target));
        this.viewBtns.forEach(b => b.setAttribute('aria-pressed', b.getAttribute('data-view') === target ? 'true' : 'false'));
        // With MEET the strip holds six switchers, which is wider than a phone —
        // #controls scrolls internally (the page never does), so drag the ACTIVE
        // cell into view rather than leaving the user looking at a half-cut label.
        const pressed = this.viewBtns.find(b => b.getAttribute('data-view') === target && !b.hidden);
        if (pressed) {
            try { pressed.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch (_) {}
        }
        this._updateTermJump();
        if (target === 'terminal-view') {
            this._renderActiveTerminal();
            // Don't auto-raise the keyboard on entry (e.g. tapping a dashboard
            // tile). It appears only when the user taps the terminal to type.
        } else {
            this.kbd.hide();
            this.kbd.blur();
        }
        // Chat: render the active tab's thread and clear the unread badge.
        if (target === 'chat-view') {
            this._pollReplies();
            this._chatUnread = 0;
            this._updateChatBadge();
            this._renderChat();
            this._renderChatStatus();
            // Opening a view is not a tap on its composer: on a touch keyboard
            // the caret waits for the tap (focusPolicy.js).
            setTimeout(() => maybeFocus(this.chatInput), 60);
        }
        // Meet: same shape as chat, on the meeting's own counter. The transcript
        // lives server-side, so entry is a `?since=<cursor>` delta rather than a
        // replay — which is also what makes the SW-activation reload harmless.
        if (target === 'meet-view') {
            this._meetUnread = 0;
            this._updateMeetBadge();
            this._pullMeetings();
            this._renderMeet();
            setTimeout(() => maybeFocus(this.meetInput), 60);
        }
        // Notes: built on first entry (the markup is static, the logic lazy).
        if (target === 'notes-view') {
            if (!this._notes) { try { this._notes = new SoaNotes(this); } catch (e) { console.warn('[notes]', e); } }
            if (this._notes) this._notes.onShow();
        } else if (this._notes) {
            this._notes.onHide();
        }
        if (target === 'web-view') {
            this._refreshWebPorts();
            if (this._agentMode) this.socket.sendInput('browser-subscribe');
            if (this._desktopMode) this.socket.sendInput('desktop-subscribe');
        } else if (this._agentMode) {
            this.socket.sendInput('browser-unsubscribe');   // pause stream when away
        }
        if (target !== 'web-view' && this._desktopMode) this.socket.sendInput('desktop-unsubscribe');
        // Dashboard: render immediately, then keep the terminal-tail previews
        // live with a 1s tick while the view is open (cheap; stopped on leave).
        if (target === 'tiles-view') {
            this._pullManager();          // freshen the server fleet view on open
            this._renderFleet();
            if (!this._tilesTimer) this._tilesTimer = setInterval(() => { if (!document.hidden) this._renderFleet(); }, 1200);
        } else if (this._tilesTimer) {
            clearInterval(this._tilesTimer);
            this._tilesTimer = null;
        }
        // Code: mounted on first entry; hidden (not destroyed) on leave so
        // unsaved buffers survive switching to the terminal and back.
        if (target === 'code-view') this._showCode();
        else if (this._code) this._code.hide();
        // System: poll host/cpu/ram/device while the view is open.
        if (target === 'widgets-view') {
            this._refreshWidgets();
            if (!this._widgetsTimer) this._widgetsTimer = setInterval(() => this._refreshWidgets(), 2000);
        } else if (this._widgetsTimer) {
            clearInterval(this._widgetsTimer);
            this._widgetsTimer = null;
        }
    }

    /**
     * Repaint whichever CONVERSATION view is on screen after a status, context or
     * snapshot change.
     *
     * This exists because the same `_currentView === 'chat-view'` test used to be
     * written inline at four separate call sites (snapshot, replay re-detect,
     * per-tab status, context scan). Adding MEET as a fifth literal in each of
     * them is how a view goes silently stale: miss one and the meeting's roster
     * keeps showing an agent as "working" long after it finished, with nothing to
     * indicate the render never ran. One helper, four callers, no fifth literal.
     *
     * `tabId` narrows a change that concerns exactly one tab (CHAT only ever
     * shows the active one); the meeting roster shows EVERY member, so a change
     * to any tab can matter there and the filter deliberately does not apply.
     * `thread` marks the heavier changes that also re-render message bodies.
     */
    _refreshLiveViews({ tabId = null, thread = false } = {}) {
        if (this._currentView === 'chat-view') {
            if (tabId != null && tabId !== this._activeTabId) return;
            if (thread) this._renderChat();
            this._renderChatStatus();
            return;
        }
        if (this._currentView === 'meet-view') this._renderMeetRoster();
    }

    async _refreshWidgets() {
        if (!this.widgetsEl) return;
        const get = async (p) => {
            try {
                const base = (this.socket && this.socket.baseUrl)
                    ? this.socket.baseUrl.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '') : '';
                const tok = this.socket && this.socket.token;
                const res = await fetch(base + p + (tok ? (p.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(tok) : ''),
                    { credentials: 'include', cache: 'no-store' });
                if (!res.ok) return null;
                return (await res.json()).data;
            } catch (_) { return null; }
        };
        const [sysd, cpu, ram, dev] = await Promise.all([get('/api/sys'), get('/api/cpu'), get('/api/ram'), get('/api/device')]);
        const GB = 1073741824;
        const cards = [];
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        const ss = String(now.getSeconds()).padStart(2, '0');
        cards.push(card('CLOCK', `${hh}:${mm}:${ss}`, now.toDateString()));
        if (sysd) cards.push(card('HOST', sysd.hostname || '—', `${(sysd.platform || '').toUpperCase()} · ${sysd.arch || ''}`));
        if (cpu && Array.isArray(cpu.loadavg) && cpu.cores) {
            cards.push(meterCard('CPU LOAD', Math.min(100, Math.round((cpu.loadavg[0] / cpu.cores) * 100))));
            cards.push(card('CPU', cpu.model || '—', `${cpu.cores} cores`));
        }
        if (ram && ram.usedPct != null) {
            cards.push(meterCard('MEMORY', ram.usedPct));
            cards.push(card('MEMORY', `${(ram.used / GB).toFixed(1)} / ${(ram.total / GB).toFixed(0)} GB`, `${ram.usedPct}% used`));
        }
        if (dev) {
            const bat = dev.battery != null ? `${dev.battery}%${dev.charging ? ' ⚡' : ''}` : 'N/A';
            const meta = `${dev.online ? 'online' : 'offline'}${dev.cpuTemp != null ? ' · ' + dev.cpuTemp + '°C' : ''}${dev.batteryHealth != null ? ' · health ' + dev.batteryHealth + '%' : ''}`;
            cards.push(card('DEVICE', bat, meta));
        }
        this.widgetsEl.innerHTML = cards.join('')
            || `<div class="w-card"><h2>No data</h2><div class="w-meta">Desktop unreachable.</div></div>`;
    }

    // ── Dashboard (2-D tile view) ────────────────────────────────────────
    // Mirrors the desktop tiles: one card per tab with its status colour and a
    // live peek of the last few terminal lines, so you can tell at a glance
    // which project needs attention. Per the mobile design there is NO close
    // (×) button on a tile — tap a tile to jump into that tab's terminal.
    // Overarching supervisor summary (server-side, always-on). Shows fleet-wide
    // counts and flags which sessions need attention / are stuck / high-context.
    _onManager(d) {
        // Manager-gated: ignore fleet frames on a free/unlicensed install.
        if (!(this._caps && this._caps.manager)) return;
        this._manager = d;
        this._updateHistoryButton();
        this._updateTodoBadge();
        // The snapshot carries every room (open first), so the meeting's roster,
        // relay meter and budget stay live off the existing 3s frame — no poll.
        this._applyMeetings(d.meetings);
        if (this._currentView === 'tiles-view') this._renderFleet();
    }

    // Pull the authoritative server fleet view (also arrives live via the WS
    // `manager` frame, but a fetch on view-open avoids a cold first paint).
    async _pullManager() {
        // Manager-gated: skip the fetch entirely on a free install (403 anyway).
        if (!(this._caps && this._caps.manager)) return;
        try {
            const d = await this._api('/api/manager');
            if (d && d.ok !== false && d.counts) {
                this._manager = d;
                this._updateHistoryButton();
                this._updateTodoBadge();
            }
        } catch (_) { /* fall back to the last WS frame */ }
    }

    // Premium-feature gate — fetch the server's capability set and (re)apply the
    // manager gate. Fails safe: any error leaves `manager` DISABLED (hidden).
    async _pullCapabilities() {
        try {
            const d = await this._api('/api/capabilities');
            const mgr = !!(d && d.ok !== false && d.capabilities && d.capabilities.manager);
            this._caps = { manager: mgr };
        } catch (_) {
            this._caps = { manager: false };
        }
        this._applyManagerGate();
    }

    // Show/hide the manager-only top-bar tabs (DASH, MEET) per entitlement, and
    // bounce off either view if it was somehow open while unentitled.
    _applyManagerGate() {
        const on = !!(this._caps && this._caps.manager);
        const gated = ['tiles-view', 'meet-view'];
        this.viewBtns.forEach(btn => {
            if (gated.includes(btn.getAttribute('data-view'))) btn.hidden = !on;
        });
        if (!on && gated.includes(this._currentView)) this._showView('terminal-view');
        // Replay a deep link that this gate bounced before capabilities arrived.
        // Only from the terminal (where the bounce parks it), and only once, so it
        // can never yank a view the user picked in the meantime.
        const want = this._pendingView;
        this._pendingView = null;
        if (on && want && gated.includes(want) && this._currentView === 'terminal-view') this._showView(want);
    }

    // ── FLEET manager view (SESSIONS · MONITOR · TO-DO + BROADCAST) ──────────
    _wireFleet() {
        this._fleetSub = 'sessions';
        this._bcastCohort = 'attention';
        document.querySelectorAll('.fleet-seg-btn').forEach(btn => {
            btn.addEventListener('click', () => this._setFleetSub(btn.dataset.fleet));
        });
        const bcBtn = document.getElementById('btn-broadcast');
        if (bcBtn) bcBtn.addEventListener('click', () => this._openBroadcast());
        const bcClose = document.getElementById('bcast-close');
        if (bcClose) bcClose.addEventListener('click', () => this._closeBroadcast());
        const bcOverlay = document.getElementById('broadcast-overlay');
        if (bcOverlay) bcOverlay.addEventListener('click', (e) => { if (e.target === bcOverlay) this._closeBroadcast(); });
        const bcForm = document.getElementById('bcast-form');
        if (bcForm) bcForm.addEventListener('submit', (e) => { e.preventDefault(); this._sendBroadcast(); });
        const todoForm = document.getElementById('todo-form');
        if (todoForm) todoForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const inp = document.getElementById('todo-input');
            const text = inp && inp.value.trim();
            if (text) { this._todoOp({ op: 'add', text, source: 'user' }); inp.value = ''; }
        });
    }

    _setFleetSub(sub) {
        this._fleetSub = sub;
        document.querySelectorAll('.fleet-seg-btn').forEach(b => b.classList.toggle('active', b.dataset.fleet === sub));
        ['sessions', 'monitor', 'todos'].forEach(s => {
            const pane = document.getElementById('fleet-' + s);
            if (pane) pane.hidden = s !== sub;
        });
        this._renderFleet();
        if (sub === 'monitor') this._refreshMonitor();
    }

    // Master render for the DASH/FLEET view — dispatches to the active sub-pane.
    _renderFleet() {
        this._renderManagerBar();
        const sub = this._fleetSub || 'sessions';
        if (sub === 'sessions') this._renderTiles();
        else if (sub === 'todos') this._renderTodos();
        else if (sub === 'monitor') this._renderMonitor();
    }

    _updateTodoBadge() {
        const badge = document.getElementById('fleet-todo-badge');
        if (!badge) return;
        const open = ((this._manager && this._manager.todos) || []).filter(t => !t.done).length;
        badge.textContent = open ? String(open) : '';
        badge.hidden = !open;
    }

    _renderManagerBar() {
        const bar = document.getElementById('manager-bar');
        if (!bar) return;
        const d = displayFleet(this._manager, this._mobileStatus);
        if (!d || !d.counts || !d.counts.total) { bar.hidden = true; return; }
        const c = d.counts;
        const chip = (label, n, cls) => n > 0
            ? `<span class="mgr-chip ${cls}">${n} ${label}</span>` : '';
        const attentionTabs = (d.sessions || []).filter(s => s.attention).map(s => s.title);
        const stuckTabs = (d.sessions || []).filter(s => s.stuck).map(s => s.title);
        const callout = [];
        if (attentionTabs.length) callout.push(`⚠ awaiting you: ${attentionTabs.slice(0, 3).join(', ')}${attentionTabs.length > 3 ? '…' : ''}`);
        if (stuckTabs.length) callout.push(`◷ stuck: ${stuckTabs.slice(0, 3).join(', ')}`);
        // Manager-active badge: lit when a fleet-manager tab is running; flips to
        // a warning style if tab-closing was opted into (closeInactive).
        const mgrBadge = d.managerActive
            ? `<span class="mgr-chip mgr-active${d.closeInactive ? ' mgr-active-reaping' : ''}">${d.closeInactive ? '◉ MGR · closing ON' : '◉ MGR'}</span>`
            : '';
        const html =
            `<div class="mgr-row">` +
            `<span class="mgr-title">FLEET · ${c.total}</span>` +
            mgrBadge +
            chip('working', c.working, 'mgr-working') +
            chip('need input', c.attention, 'mgr-attention') +
            chip('API error', c.error, 'mgr-stuck') +
            chip('stuck', c.stuck, 'mgr-stuck') +
            chip('idle', c.idle, 'mgr-idle') +
            chip('high&nbsp;ctx', c.highContext, 'mgr-ctx') +
            chip('limited', c.limited, 'mgr-limited') +
            `</div>` +
            (callout.length ? `<div class="mgr-callout">${escapeHtml(callout.join('  ·  '))}</div>` : '');
        // Rebuilt every 1.2 s while FLEET is open; rewriting identical markup
        // restarted the chips' pulse and cost a style + layout pass each time.
        if (html !== this._mgrBarHtml || bar.hidden) { bar.innerHTML = html; this._mgrBarHtml = html; }
        bar.hidden = false;
    }

    // Per-session oversight list. Uses the server supervisor view
    // (this._manager.sessions — the whole fleet, with authoritative status +
    // flags) as the source of truth, merged with local tab data (preview,
    // exited). Falls back to the local tab list before the first manager frame.
    _renderTiles() {
        if (!this.tilesEl) return;
        const sup = displayFleet(this._manager, this._mobileStatus)?.sessions || [];
        const tabs = (this._snapshot && this._snapshot.tabs) || [];
        const byId = new Map(tabs.map(t => [t.id, t]));
        // Prefer the supervisor list (full fleet); else the local tabs.
        let rows = sup.length
            ? sup.map(s => ({ sup: s, tab: byId.get(s.id) }))
            : tabs.map(t => ({ sup: null, tab: t }));
        // Same view as the strip: archived tabs hidden, the rest in sort order.
        const rowOf = new Map(rows.map(r => [r.sup ? r.sup.id : r.tab.id, r]));
        rows = this._tabOrgOrder([...rowOf.keys()]).map(id => rowOf.get(id));
        if (!rows.length) {
            this._tilesHtml = null;   // so the next real rows always repaint over this
            this.tilesEl.innerHTML = rowOf.size
                ? '<div class="m-tile-empty">Every tab is archived — open the tab list to restore one.</div>'
                : '<div class="m-tile-empty">No sessions yet — tap + to open one.</div>';
            return;
        }
        const hhmm = (ms) => { const d = new Date(ms); return d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); };
        const ago = (ms) => {
            if (ms == null) return '';
            const s = Math.round(ms / 1000);
            if (s < 60) return s + 's';
            const m = Math.round(s / 60);
            return m < 60 ? m + 'm' : Math.round(m / 60) + 'h';
        };
        const frag = document.createDocumentFragment();
        rows.forEach(({ sup: s, tab: t }, i) => {
            const id = s ? s.id : t.id;
            const exited = t ? !!t.exited : false;
            // This device has a parsed terminal for every tab, including background tabs.
            const status = exited ? 'exited' : this._mobileStatus?.get(id) || s?.status || 'idle';
            const css = exited ? 'exited' : cssStatus(status);
            const name = (s && s.title) || (t && t.title) || `TAB ${i + 1}`;
            const ts = this._tabStates && this._tabStates.get(id);
            if (ts && ts.term) this._scanCtx(id);
            const pct = (s && s.ctxPct != null) ? s.ctxPct : this._ctxPct.get(id);

            // Flags — the reason a human should care about this row.
            const flags = [];
            if (s && s.stuck) flags.push('<span class="fl fl-stuck">STUCK</span>');
            if (status === 'error') flags.push('<span class="fl fl-stuck">API ERROR</span>');
            if (status === 'attention') flags.push('<span class="fl fl-attn">NEEDS YOU</span>');
            if (s && s.highContext) flags.push('<span class="fl fl-ctx">HIGH CTX</span>');
            if (s && s.limited) {
                const when = s.resumeAt ? `resume ${hhmm(s.resumeAt)}` : (s.limitResetAt ? `resets ${hhmm(s.limitResetAt)}` : 'limited');
                flags.push(`<span class="fl fl-limit">⏾ ${escapeHtml(when)}</span>`);
            }
            const idle = (s && s.idleMs != null && (status === 'idle' || status === 'done')) ? `idle ${ago(s.idleMs)}` : '';
            const meta = [this._tileStatusLabel(exited ? null : status, exited), idle].filter(Boolean).join(' · ');

            const ctxHtml = (pct != null)
                ? `<span class="fleet-ctx" title="Context ${pct}% used"><span class="fleet-ctx-bar"><span style="width:${pct}%;background:${ctxColor(pct)}"></span></span><span class="fleet-ctx-pct">${pct}%</span></span>`
                : '';

            const badge = modelBadge(s || t || {});
            const modelHtml = badge ? `<span class="fleet-model" data-tier="${badge.tier}" data-agent="${badge.agent}" title="${escapeHtml(badge.title)}" aria-label="${escapeHtml(badge.title)}">${escapeHtml(badge.label)}</span>` : '';
            const effortHtml = badge?.effort ? `<span class="fleet-effort" title="Effort: ${escapeHtml(badge.effort)}" aria-label="Effort: ${escapeHtml(badge.effort)}">${escapeHtml(badge.effort)}</span>` : '';

            const row = document.createElement('div');
            row.className = 'fleet-row' + (id === this._activeTabId ? ' active' : '');
            row.dataset.tabId = String(id);
            if (css) row.setAttribute('data-status', css);
            row.innerHTML =
                `<div class="fleet-main" data-open="${id}">` +
                    `<span class="fleet-dot"></span>` +
                    `<div class="fleet-body">` +
                        `<div class="fleet-line1"><span class="fleet-name">${escapeHtml(name)}</span>${flags.join('')}</div>` +
                        `<div class="fleet-line2"><span class="fleet-meta">${escapeHtml(meta)}</span>${modelHtml}${effortHtml}${ctxHtml}</div>` +
                    `</div>` +
                `</div>` +
                `<button class="fleet-act" data-act-toggle="${id}" aria-label="Session actions">⋯</button>` +
                `<div class="fleet-actions" hidden>` +
                    `<button class="fleet-a" data-a="open" data-id="${id}">OPEN</button>` +
                    `<button class="fleet-a" data-a="interrupt" data-id="${id}">INTERRUPT</button>` +
                    `<button class="fleet-a" data-a="compact" data-id="${id}">COMPACT</button>` +
                    `<button class="fleet-a" data-a="cast" data-id="${id}">CAST…</button>` +
                `</div>`;
            frag.appendChild(row);
        });
        // Same rows as last time (nothing changed in 1.2 s): keep the live DOM,
        // so an open row menu and the dots' animations are not reset. Compared
        // against what was last BUILT, not the live DOM, which menus mutate.
        const html = Array.from(frag.childNodes, n => n.outerHTML ?? n.textContent).join('');
        if (html === this._tilesHtml && this.tilesEl.childNodes.length === frag.childNodes.length) return;
        this._tilesHtml = html;
        this.tilesEl.replaceChildren(frag);
        if (!this._fleetDelegated) {
            this._fleetDelegated = true;
            this.tilesEl.addEventListener('click', (e) => this._onFleetClick(e));
        }
    }

    _onFleetClick(e) {
        const open = e.target.closest('[data-open]');
        if (open) { this._openSession(+open.dataset.open); return; }
        const toggle = e.target.closest('[data-act-toggle]');
        if (toggle) {
            const row = toggle.closest('.fleet-row');
            const menu = row && row.querySelector('.fleet-actions');
            if (menu) menu.hidden = !menu.hidden;
            return;
        }
        const a = e.target.closest('.fleet-a');
        if (a) { this._fleetAction(a.dataset.a, +a.dataset.id); }
    }

    _openSession(id) {
        this._switchTabLocal(id);
        this._showView('terminal-view');
    }

    // Per-session actions, driven over the WS input path (the same reliable path
    // the keyboard uses) so they work from the phone over the tunnel.
    _fleetAction(action, id) {
        if (action === 'open') { this._openSession(id); return; }
        if (action === 'interrupt') { this.socket.sendInput('hotkey', { id, combo: 'ctrl+c' }); this._toast('Ctrl-C → ' + this._tabName(id)); }
        else if (action === 'compact') { this.socket.sendInput('term-keys', { id, text: '/compact\r' }); this._toast('/compact → ' + this._tabName(id)); }
        else if (action === 'cast') { this._openBroadcast([id]); return; }
        // collapse the menu after acting
        const row = this.tilesEl.querySelector(`.fleet-row[data-tab-id="${id}"] .fleet-actions`);
        if (row) row.hidden = true;
    }

    _tileStatusLabel(status, exited) {
        if (exited) return 'exited';
        switch (status) {
            case 'working':   return 'Working…';
            case 'attention': return 'Needs input';
            case 'error':     return 'API error';
            case 'done':      return 'Awaiting next prompt';
            case 'idle':      return 'Idle';
            default:          return 'Shell ready';
        }
    }

    // ── TO-DO list (manager) ─────────────────────────────────────────────────
    _renderTodos() {
        const listEl = document.getElementById('todo-list');
        if (!listEl) return;
        const todos = (this._manager && this._manager.todos) || [];
        if (!todos.length) {
            listEl.innerHTML = '<div class="m-tile-empty">No to-dos. Add one above — the fleet manager sees it too.</div>';
            return;
        }
        const rows = todos.map(td => {
            const tab = td.tab != null ? ` <span class="todo-tab">#${td.tab}</span>` : '';
            const src = td.source === 'manager' ? ' <span class="todo-src">◉ mgr</span>' : '';
            return `<div class="todo-item${td.done ? ' done' : ''}">` +
                `<button class="todo-check" data-toggle="${td.id}" aria-label="Toggle">${td.done ? '☑' : '☐'}</button>` +
                `<span class="todo-text">${escapeHtml(td.text)}${tab}${src}</span>` +
                `<button class="todo-del" data-del="${td.id}" aria-label="Delete">×</button>` +
                `</div>`;
        }).join('');
        listEl.innerHTML = rows;
        if (!this._todoDelegated) {
            this._todoDelegated = true;
            listEl.addEventListener('click', (e) => {
                const tog = e.target.closest('[data-toggle]');
                if (tog) { this._todoOp({ op: 'toggle', id: tog.dataset.toggle }); return; }
                const del = e.target.closest('[data-del]');
                if (del) { this._todoOp({ op: 'del', id: del.dataset.del }); }
            });
        }
    }

    async _todoOp(body) {
        try {
            const r = await this._api('/api/manager/todo', body);
            if (r && r.todos) {
                if (!this._manager) this._manager = {};
                this._manager.todos = r.todos;
                this._updateTodoBadge();
                this._renderTodos();
            }
        } catch (_) { this._toast('Could not reach the fleet manager.'); }
    }

    // ── MONITOR — agent browsers + localhost ports ───────────────────────────
    async _refreshMonitor() {
        try {
            const [ab, ports] = await Promise.all([
                this._api('/api/agent-browser', { action: 'list' }).catch(() => null),
                this._api('/api/ports').catch(() => null),
            ]);
            this._monitorData = { ab, ports };
        } catch (_) { this._monitorData = null; }
        this._renderMonitor();
    }

    _renderMonitor() {
        const el = document.getElementById('fleet-monitor');
        if (!el) return;
        const d = this._monitorData || {};
        const instances = (d.ab && (d.ab.instances || d.ab.list || d.ab.sessions)) || [];
        const portList = (d.ports && d.ports.data && d.ports.data.ports) || [];
        const abHtml = instances.length
            ? instances.map(ins => {
                const title = ins.title || ins.tabTitle || ('tab ' + (ins.tabId ?? ins.id ?? '?'));
                const url = ins.url || ins.currentUrl || '';
                return `<div class="mon-cell"><div class="mon-cell-t">${escapeHtml(title)}</div>` +
                    `<div class="mon-cell-u">${escapeHtml(url || 'idle')}</div></div>`;
            }).join('')
            : '<div class="m-tile-empty">No agent browsers open.</div>';
        const portHtml = portList.length
            ? portList.map(p => {
                const port = p.port || p;
                const name = p.name || p.process || '';
                return `<button class="mon-port" data-port="${escapeHtml(String(port))}">:${escapeHtml(String(port))}${name ? ` <span>${escapeHtml(name)}</span>` : ''}</button>`;
            }).join('')
            : '<div class="m-tile-empty">No local ports detected.</div>';
        el.innerHTML =
            `<div class="mon-sec-title">◉ AGENT BROWSERS</div>` +
            `<div class="mon-grid">${abHtml}</div>` +
            `<div class="mon-sec-title">⊞ LOCALHOST PORTS</div>` +
            `<div class="mon-ports">${portHtml}</div>`;
        if (!this._monDelegated) {
            this._monDelegated = true;
            el.addEventListener('click', (e) => {
                const p = e.target.closest('[data-port]');
                if (p) { this._openPortInWebView(p.dataset.port); }
            });
        }
    }

    _openPortInWebView(port) {
        this._showView('web-view');
        const inp = document.getElementById('web-url');
        if (inp) { inp.value = 'localhost:' + port; }
        const go = document.getElementById('web-go');
        if (go) go.click();
    }

    // ── BROADCAST — fan a command to a cohort of sessions ────────────────────
    _openBroadcast(preIds) {
        const overlay = document.getElementById('broadcast-overlay');
        if (!overlay) return;
        this._bcastPreIds = Array.isArray(preIds) ? preIds : null;
        if (this._bcastPreIds) this._bcastCohort = 'selected';
        this._renderBroadcast();
        overlay.classList.add('visible');
        setTimeout(() => maybeFocus(document.getElementById('bcast-input')), 80);
    }

    _closeBroadcast() {
        const overlay = document.getElementById('broadcast-overlay');
        if (overlay) overlay.classList.remove('visible');
    }

    // The tab's agent, from the same fields as its model badge.
    _bcastKindOf(s) { return sessionMetadata(s || {}).agent || ''; }

    _renderBroadcast() {
        const all = (this._manager && this._manager.sessions) || [];
        // Agent filter (All / Claude / Codex): the cohort counts and the send
        // both work inside it, so a Claude command never lands in a Codex tab.
        const kinds = ['claude', 'codex'].filter(k => all.some(s => this._bcastKindOf(s) === k));
        if (this._bcastKind == null) { try { this._bcastKind = localStorage.getItem('soa.m.bcastKind') || 'all'; } catch (_) { this._bcastKind = 'all'; } }
        if (!kinds.includes(this._bcastKind)) this._bcastKind = 'all';
        const kEl = document.getElementById('bcast-kinds');
        const kLbl = document.getElementById('bcast-kinds-label');
        const showKinds = kinds.length > 1 || (kinds.length === 1 && all.some(s => !this._bcastKindOf(s)));
        if (kEl) {
            kEl.hidden = !showKinds;
            if (kLbl) kLbl.hidden = !showKinds;
            const KL = { all: 'All agents', claude: 'Claude', codex: 'Codex' };
            kEl.innerHTML = ['all', ...kinds].map(k =>
                `<button class="bcast-chip${k === this._bcastKind ? ' on' : ''}" data-kind="${k}" aria-pressed="${k === this._bcastKind}">${KL[k]}<span class="bcast-n">${k === 'all' ? all.length : all.filter(s => this._bcastKindOf(s) === k).length}</span></button>`
            ).join('');
        }
        const sessions = this._bcastKind === 'all' ? all : all.filter(s => this._bcastKindOf(s) === this._bcastKind);
        const count = (pred) => sessions.filter(pred).length;
        const cohorts = [
            { key: 'all', label: 'All', n: sessions.length },
            { key: 'attention', label: 'Needs you', n: count(s => s.attention) },
            { key: 'stuck', label: 'Stuck', n: count(s => s.stuck) },
            { key: 'idle', label: 'Idle', n: count(s => s.idle) },
            { key: 'working', label: 'Working', n: count(s => s.status === 'working') },
            { key: 'highContext', label: 'High ctx', n: count(s => s.highContext) },
        ];
        if (this._bcastPreIds) cohorts.unshift({ key: 'selected', label: `#${this._bcastPreIds.join(', #')}`, n: this._bcastPreIds.length });
        const cEl = document.getElementById('bcast-cohorts');
        if (cEl) cEl.innerHTML = cohorts.map(c =>
            `<button class="bcast-chip${c.key === this._bcastCohort ? ' on' : ''}${c.n ? '' : ' empty'}" data-cohort="${c.key}">${escapeHtml(c.label)}<span class="bcast-n">${c.n}</span></button>`
        ).join('');
        // Codex starts a fresh thread with /new, not /clear.
        const presets = [
            { label: 'continue', text: 'continue', enter: true },
            { label: '/compact', text: '/compact', enter: true },
            this._bcastKind === 'codex' ? { label: '/new', text: '/new', enter: true } : { label: '/clear', text: '/clear', enter: true },
            { label: 'Esc', hotkey: 'esc' },
            { label: 'Ctrl-C', hotkey: 'ctrl+c' },
        ];
        const pEl = document.getElementById('bcast-presets');
        if (pEl) pEl.innerHTML = presets.map((p, i) =>
            `<button class="bcast-preset" data-preset="${i}">${escapeHtml(p.label)}</button>`).join('');
        this._bcastPresets = presets;
        if (!this._bcastDelegated) {
            this._bcastDelegated = true;
            if (cEl) cEl.addEventListener('click', (e) => {
                const c = e.target.closest('[data-cohort]');
                if (c) { this._bcastCohort = c.dataset.cohort; this._renderBroadcast(); }
            });
            if (kEl) kEl.addEventListener('click', (e) => {
                const c = e.target.closest('[data-kind]');
                if (!c) return;
                this._bcastKind = c.dataset.kind;
                try { localStorage.setItem('soa.m.bcastKind', this._bcastKind); } catch (_) {}
                this._renderBroadcast();
            });
            if (pEl) pEl.addEventListener('click', (e) => {
                const b = e.target.closest('[data-preset]');
                if (!b) return;
                const p = this._bcastPresets[+b.dataset.preset];
                if (p.hotkey) this._sendBroadcast(p);
                else { const inp = document.getElementById('bcast-input'); if (inp) inp.value = p.text; this._sendBroadcast(p); }
            });
        }
    }

    _broadcastTargets() {
        const all = (this._manager && this._manager.sessions) || [];
        const k = this._bcastKind || 'all';
        const sessions = k === 'all' ? all : all.filter(s => this._bcastKindOf(s) === k);
        const c = this._bcastCohort;
        if (c === 'selected' && this._bcastPreIds) return this._bcastPreIds.slice();
        if (c === 'all') return sessions.map(s => s.id);
        if (c === 'attention') return sessions.filter(s => s.attention).map(s => s.id);
        if (c === 'stuck') return sessions.filter(s => s.stuck).map(s => s.id);
        if (c === 'idle') return sessions.filter(s => s.idle).map(s => s.id);
        if (c === 'working') return sessions.filter(s => s.status === 'working').map(s => s.id);
        if (c === 'highContext') return sessions.filter(s => s.highContext).map(s => s.id);
        return [];
    }

    _sendBroadcast(preset) {
        const ids = this._broadcastTargets();
        if (!ids.length) { this._toast(this._bcastKind && this._bcastKind !== 'all' ? 'No sessions in that cohort for this agent.' : 'No sessions in that cohort.'); return; }
        const enterEl = document.getElementById('bcast-enter');
        const wantEnter = enterEl ? enterEl.checked : true;
        if (preset && preset.hotkey) {
            ids.forEach(id => this.socket.sendInput('hotkey', { id, combo: preset.hotkey }));
        } else {
            const inp = document.getElementById('bcast-input');
            const text = preset ? preset.text : (inp ? inp.value : '');
            if (!text) { this._toast('Type a command first.'); return; }
            const line = text + ((preset ? preset.enter : wantEnter) ? '\r' : '');
            ids.forEach(id => this.socket.sendInput('term-keys', { id, text: line }));
            if (inp && !preset) inp.value = '';
        }
        sounds.play('tabSwitch');
        this._toast(`Sent to ${ids.length} session${ids.length > 1 ? 's' : ''}.`);
        this._closeBroadcast();
    }

    // ── Text-to-speech ───────────────────────────────────────────────────
    // A `tts` frame arrived (Claude finished a turn; its Stop hook sent text).
    // Speak the active tab's reply via the Web Speech API.
    _onTTS(d) {
        if (!this._ttsEnabled) return;
        const text = d && d.text;
        if (!text) return;
        const tab = d.tab;
        if (tab != null && this._activeTabId != null && tab !== this._activeTabId) return;
        // In a meeting the member's turn is already on screen as a labelled
        // bubble; speaking it as well turns a room of agents into an alarm clock.
        if (this._meetMuted(tab)) return;
        this._speak(text);
    }

    // ── Chat / IM mode ───────────────────────────────────────────────────
    // The agent's clean final message for a turn (same feed that drives TTS)
    // becomes an incoming bubble on that tab's thread. Raw terminal output never
    // enters here, so the conversation stays readable.
    _onAgentMessage(d, { replay = false } = {}) {
        const text = d && d.text;
        if (!text) return;
        const tab = (d.tab != null) ? d.tab : this._activeTabId;
        if (d.id && this._chatThreads.get(tab)?.some(m => m.id === d.id)) return false;
        this._pushChat(tab, { from: 'agent', full: String(text), t: d.at || Date.now(), ...(d.id ? { id: d.id } : {}) }, !replay);
        if (replay) return true;
        const onChat = this._currentView === 'chat-view';
        const onThisTab = tab === this._activeTabId;
        if (onChat && onThisTab) {
            this._renderChat();
        } else if (!this._meetMuted(tab)) {
            // The thread above is still kept — only the NOTICE is suppressed, so
            // a member's turn doesn't badge CHAT while its words are already
            // visible in the meeting the user is reading.
            this._chatUnread++;
            this._updateChatBadge();
        }
        return true;
    }

    async _pollReplies() {
        if (document.hidden || this._currentView !== 'chat-view' || this.socket?.state !== SocketState.CONNECTED || this._replyFetching) return;
        const id = this._activeTabId, key = this._historyKeys.get(id);
        if (id == null) return;
        this._replyFetching = true;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        try {
            const data = await this._api('/api/voice/chat/replies?id=' + encodeURIComponent(id), undefined, { signal: controller.signal });
            if (this._historyKeys.get(id) !== key) return;
            let changed = false;
            for (const reply of data.replies || []) if (reply.tab === id) changed = this._onAgentMessage(reply, { replay: true }) || changed;
            if (changed) { this._saveHistory(id); if (this._activeTabId === id) this._renderChat(); }
        } catch (_) { /* The socket owns connectivity feedback; retry on the next tick. */ }
        finally { clearTimeout(timeout); this._replyFetching = false; }
    }

    _pushChat(tabId, msg, persist = true) {
        if (tabId == null) return;
        if (!this._chatThreads.has(tabId)) this._chatThreads.set(tabId, []);
        const thread = this._chatThreads.get(tabId);
        thread.push(msg);
        if (thread.length > 200) thread.shift();   // cap memory per tab
        if (persist) this._saveHistory(tabId);
    }

    _saveHistory(id = this._activeTabId) {
        const tab = this._snapshot?.tabs?.find(t => t.id === id);
        if (!tab || !this._history) return;
        if (id !== this._activeTabId && !this._history.get(this._historySource, tab)) return;
        const terminal = this._tabStates.get(id)?.term.recentText(250);
        this._history.update(this._historySource, tab, {
            messages: this._chatThreads.get(id) || [],
            draft: id === this._activeTabId ? this.chatInput.value : this._chatDrafts.get(id) || '',
            ...(terminal?.trim() ? { terminal } : {}),
        });
        if (!this._history.available) this._voiceStatus('Browser storage is full or unavailable; new history may not survive closing this page.');
    }

    _terminalAgent(screen) {
        const id = this._activeTabId;
        if (id == null) return null;
        const agent = sessionMetadata(this._manager?.sessions?.find(s => s.id === id)).agent
            || sessionMetadata(this._snapshot?.tabs?.find(t => t.id === id)).agent;
        if (agent) return agent;
        const term = this._tabStates?.get(id)?.term.term;
        // Older snapshots omit the provider. Only use the visible CLI
        // signature, never a user-defined tab title or another tab's data.
        return term && /^[ \t]*(?:[│╭]?[ \t]*OpenAI Codex\b|›(?:\s|$)|gpt-[\w.-]+\s+(?:minimal|low|medium|high|xhigh|max)\s*·)/im.test(screen ?? screenText(term))
            ? 'codex' : null;
    }

    _updateHistoryButton(screen) {
        if (!this.termHistoryButton) return;
        const hidden = this.socket?.state !== SocketState.CONNECTED || this._terminalAgent(screen) !== 'codex';
        if (this.termHistoryButton.hidden !== hidden) this.termHistoryButton.hidden = hidden;
    }

    _readTerminalHistory(agent, distance) {
        const history = this._termHistory;
        if (history.pending || history.chooser) return;
        // A stale Claude status must never let an iOS pull open a Codex
        // transcript. Check the response before showing even a chooser.
        history.requiredAgent = agent;
        history.earlier(this._activeTabId, distance);
    }

    _openHistory() {
        this._saveHistory();
        this._voiceChat?.cancel();
        openHistory(this._history, { connected: this.socket?.state === SocketState.CONNECTED,
            onClear: () => { this._chatThreads.clear(); this._chatDrafts.clear(); this.chatInput.value = ''; this._renderChat(); },
        });
    }

    async _sendChat() {
        if (this._chatSending) return;
        const raw = (this.chatInput && this.chatInput.value || '').trim();
        const id = this._activeTabId;
        const attachments = this._chatAttachments.get(id).slice();
        const targetKey = this._historyKeys.get(id);
        if (!raw && !attachments.length) return;
        if (this.socket?.state !== SocketState.CONNECTED) {
            this._saveHistory();
            this._voiceStatus(attachments.length ? 'Offline. Keep this page open to retain your images. Reconnect, then Send.' : this._history.available ? 'Offline. Your draft is saved on this device. Reconnect, then Send.' : 'Offline. Browser storage is unavailable; keep this page open to retain your draft.');
            return;
        }
        if (id == null) return;
        // Chat-mode verbosity commands (/brief, /verbose, /details) rewrite to a
        // plain instruction so the agent adjusts how it replies — the terminal
        // stays clean and the bubble still shows what you typed.
        let text = this._chatCommand(raw) || raw;
        // Type it into the PTY (newline submits, like pressing Enter in terminal).
        this._markTabUsed(id);
        this._claimSize();
        this._voiceChat?.cancel();
        this._chatSending = true;
        this._chatAttachments.setBusy(true);
        const send = document.getElementById('chat-send');
        send.disabled = true;
        this._voiceStatus(attachments.length ? 'Uploading images…' : 'Sending…');
        try {
            const paths = [];
            for (const a of attachments) paths.push(await this._uploadImage(a.file));
            if (this.socket?.state !== SocketState.CONNECTED || this._historyKeys.get(id) !== targetKey || !this._snapshot?.tabs?.some(t => t.id === id && !t.exited))
                throw new Error('That terminal disconnected or changed. Check TERM before sending again.');
            if (paths.length) text = [text || 'Please look at these images.', ...paths.map(p => this._quotePath(p))].join('\n');
            const r = await this._api('/api/voice/chat/send', { id, text });
            if (!r?.ok) throw new Error(r?.error || 'Could not send. Your draft is kept.');
        } catch (err) {
            this._voiceStatus(err.message);
            return;
        } finally {
            this._chatSending = false;
            this._chatAttachments.setBusy(false);
            send.disabled = false;
        }
        this._pushChat(id, { from: 'you', full: [raw, ...attachments.map(a => 'Image: ' + a.file.name)].filter(Boolean).join('\n'), t: Date.now() });
        this._chatAttachments.remove(id, attachments);
        if (this._activeTabId === id && this.chatInput.value.trim() === raw) this.chatInput.value = '';
        if (this._chatDrafts.get(id)?.trim() === raw) this._chatDrafts.set(id, '');
        this._saveHistory(id);
        this.chatInput.style.height = 'auto';
        this._renderChat();
        sounds.play('tabSwitch');
        this._voiceStatus('Sent.');
    }

    _voiceStatus(text) {
        const el = document.getElementById('voice-chat-status');
        if (el) el.textContent = text;
    }

    _wireVoiceChat() {
        const mic = document.getElementById('chat-mic');
        const view = document.getElementById('chat-view');
        // The draft drives whether Send is on screen at all, so it is kept in
        // sync from both directions: speech writing into the field, and the
        // user typing or clearing it by hand.
        const syncDraft = () => view.classList.toggle('vc-has-draft', !!this.chatInput.value.trim());
        this.chatInput.addEventListener('input', syncDraft);
        this._syncVoiceDraft = syncDraft;
        this._voiceChat = new VoiceChat({
            onDraft: text => { this.chatInput.value = text; this.chatInput.dispatchEvent(new Event('input')); },
            onState: state => {
                const active = this._voiceChat.active;
                // The glyph never changes — the button's STATE does (colour,
                // halo, pulse). Swapping the icon mid-turn is what made the old
                // Talk/Done control read as two different buttons.
                mic.setAttribute('aria-pressed', String(active));
                mic.setAttribute('aria-label', active ? 'Stop listening' : 'Speak a message');
                view.classList.toggle('vc-listening', state === 'listening');
                view.classList.toggle('vc-starting', state === 'starting');
                if (!active) view.style.setProperty('--mic', '0');
                this._voiceStatus(({ starting: 'Opening the microphone…', listening: 'Listening — tap the mic when you are done.',
                    finishing: 'Finishing…', review: 'Check it reads right, then send.', idle: 'Tap the mic and speak.' })[state]);
                syncDraft();
            },
            onError: text => this._voiceStatus(text),
            // Written straight to the custom property: the ring, the halo and
            // the status dot all read it, so they can never fall out of step.
            onLevel: v => view.style.setProperty('--mic', v.toFixed(3)),
        });
        mic.addEventListener('click', () => {
            if (this._voiceChat.active) this._voiceChat.stop();
            else {
                this._dictation?.stop();
                this._stopMicMonitor();
                this.chatInput.blur();
                this._voiceChat.start(this.chatInput.value);
            }
        });
        document.getElementById('chat-manager').addEventListener('click', () => this._openVoiceManager());
        document.getElementById('chat-read').addEventListener('click', () => {
            this.btnSpeak.click();
            document.getElementById('chat-read').setAttribute('aria-pressed', String(this._ttsEnabled));
        });
        document.getElementById('chat-read').setAttribute('aria-pressed', String(this._ttsEnabled));
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) { this._voiceChat.cancel(); window.speechSynthesis?.cancel(); }
        });
        if (!this._voiceChat.supported) this._voiceStatus('Use your keyboard’s dictation microphone to speak a message.');
        syncDraft();
    }

    // Dictation (⋯ sheet → Dictate): speech typed into whichever field has
    // focus — the terminal's compose box, the chat composer, a search field.
    // The compose box forwards what lands in it as term-keys, so the terminal
    // receives dictated words exactly as if they were typed; nothing presses
    // Enter. The light on the top-bar mic shows it is running. Engine choice,
    // capture and typing live in dictation.js (shared with the desktop).
    _wireDictation() {
        const btn = document.getElementById('btn-dictate');
        const cap = document.getElementById('dictate-cap');
        if (!btn) return;
        const light = document.createElement('span');
        light.className = 'dictate-light';
        light.setAttribute('aria-hidden', 'true');
        light.hidden = true;
        this.btnMic.appendChild(light);
        const STATE_TEXT = { listening: 'listening', transcribing: 'transcribing', error: 'problem' };
        let lastNotice = 0;
        this._dictation = new Dictation({
            // Mac Whisper behind the paired daemon's /preview/6082, with the same
            // token + unlock as every other API call. This page may be served by
            // another origin (the public site): the daemon answers its
            // allowlisted origins with CORS. No paired daemon → no URL, and the
            // browser engines start at once.
            whisperUrl: p => {
                const b = this.socket && this.socket.baseUrl;
                if (!b || !/^(wss?|https?):\/\//i.test(b)) return null;
                return this._apiUrl('/preview/6082' + p);
            },
            onState: st => {
                light.hidden = !st.on;
                light.dataset.state = st.on ? st.state : 'idle';
                btn.setAttribute('aria-pressed', String(st.on));
                if (cap) cap.textContent = st.on ? 'Dictating' : 'Dictate';
                const text = st.on ? 'Dictation on · ' + st.label + ' · ' + (st.detail || STATE_TEXT[st.state] || '') : 'Dictation off';
                btn.title = text;
                light.title = text;
                if (st.on && st.state === 'error' && st.detail) this._toast(st.detail);
            },
            onNotice: text => {
                // "Not typed" can repeat with every phrase; one toast per few seconds.
                if (/^Not typed/.test(text) && Date.now() - lastNotice < 4000) return;
                lastNotice = Date.now();
                this._toast(text);
            },
        });
        btn.addEventListener('click', () => {
            if (this._dictation.on) { this._dictation.stop(); this._toast('Dictation off'); return; }
            // One microphone: the chat's own voice turn and the mic test yield.
            this._voiceChat?.cancel();
            this._stopMicMonitor();
            this._dictation.start();
            this._toast('Dictation on — tap a text field and speak');
        });
    }

    async _openVoiceManager() {
        if (this._openingVoiceManager) return;
        this._openingVoiceManager = true;
        this._showView('chat-view');
        this._voiceStatus('Connecting to your voice manager…');
        try {
            const r = await this._api('/api/voice/chat/session', {});
            if (!r?.ok) throw new Error(r?.error || 'Could not open the manager.');
            this._voiceManagerId = r.tab.id;
            this._applySnapshot({ ...this._snapshot, tabs: r.tabs });
            this._switchTabLocal(r.tab.id);
            this._voiceStatus(r.created ? 'Manager terminal opened — finish any sign-in in TERM first.' : 'Tap the mic and speak.');
        } catch (err) { this._voiceStatus(err.message); }
        finally { this._openingVoiceManager = false; }
    }

    // Chat-mode quick commands: map a typed slash-command to a plain-English
    // instruction the agent understands. Returns null for normal messages.
    _chatCommand(raw) {
        const map = {
            '/brief':   '[chat-mode] Keep replies brief: short, direct, proportional to my input — no tables or headers.',
            '/verbose': '[chat-mode] Verbose replies are OK until I send /brief.',
            '/details': '[chat-mode] Expand your previous reply with full detail.',
        };
        return map[raw.toLowerCase()] || null;
    }

    // Trim an agent message to ≤50 words for the bubble; the full text stays
    // available behind a tap (expandable). Keeps the IM glanceable.
    _summarize(text, limit = 50) {
        const clean = String(text).replace(/\s+/g, ' ').trim();
        const words = clean.split(' ');
        if (words.length <= limit) return { short: clean, truncated: false };
        return { short: words.slice(0, limit).join(' ') + '…', truncated: true };
    }

    _renderChat() {
        this._chatAttachments?.render();
        this._syncVoiceDraft?.();
        this._renderChatFeedback();
        if (!this.chatLog) return;
        const target = document.getElementById('chat-target');
        if (target) target.textContent = this._tabName(this._activeTabId);
        const thread = this._chatThreads.get(this._activeTabId) || [];
        if (!thread.length) {
            this.chatLog.innerHTML =
                `<div class="chat-empty">No messages yet on this tab.<br>` +
                `Type below to prompt the agent — its replies appear here, summarized. ` +
                `Switch tabs to follow another conversation.</div>`;
            return;
        }
        const frag = document.createDocumentFragment();
        thread.forEach((m, i) => {
            const bubble = document.createElement('div');
            bubble.className = 'chat-msg ' + (m.from === 'you' ? 'you' : 'agent');
            if (m.from === 'agent') {
                const { short, truncated } = this._summarize(m.full);
                if (truncated) {
                    bubble.classList.add('expandable');
                    bubble.dataset.expanded = '0';
                    bubble.textContent = short;
                    const more = document.createElement('span');
                    more.className = 'chat-more';
                    more.textContent = ' more';
                    bubble.appendChild(more);
                    bubble.addEventListener('click', () => {
                        const exp = bubble.dataset.expanded === '1';
                        bubble.dataset.expanded = exp ? '0' : '1';
                        bubble.textContent = exp ? short : m.full.replace(/\s+/g, ' ').trim();
                        if (exp) { const mm = document.createElement('span'); mm.className = 'chat-more'; mm.textContent = ' more'; bubble.appendChild(mm); }
                        this._scrollChatBottom();
                    });
                } else {
                    bubble.textContent = short;
                }
            } else {
                bubble.textContent = m.full;
            }
            frag.appendChild(bubble);

            // Timestamp at the end of each sender "run" — a sender change or a
            // >2min gap ends a run, so rapid bursts collapse into one time label
            // instead of a stamp under every bubble. Completes the long-defined
            // but never-rendered .chat-meta style.
            const next = thread[i + 1];
            const endOfRun = !next || next.from !== m.from ||
                (next.t && m.t && (next.t - m.t) > 2 * 60 * 1000);
            if (endOfRun && m.t) {
                const meta = document.createElement('div');
                meta.className = 'chat-meta' + (m.from === 'you' ? ' you' : '');
                meta.textContent = this._fmtTime(m.t);
                frag.appendChild(meta);
            }
        });
        this.chatLog.innerHTML = '';
        this.chatLog.appendChild(frag);
        this._scrollChatBottom();
    }

    // Compact IM timestamp: "9:41 AM" today, "Jul 15, 9:41 AM" on earlier days.
    _fmtTime(t) {
        try {
            const d = new Date(t);
            const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
            const sameDay = d.toDateString() === new Date().toDateString();
            return sameDay ? time
                : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time;
        } catch (_) { return ''; }
    }

    _scrollChatBottom() {
        if (this.chatLog) this.chatLog.scrollTop = this.chatLog.scrollHeight;
    }

    // Live status strip: reflects the active tab's detected agent state so you
    // can see it's thinking / waiting on you even between final messages.
    _renderChatStatus() {
        this._renderChatFeedback();
        if (!this.chatStatus) return;
        const status = (this._mobileStatus && this._mobileStatus.get(this._activeTabId)) || 'idle';
        const css = cssStatus(status);   // working→running, attention→input, done→completed
        const map = {
            running:   { state: 'working',   text: 'Agent working' },
            input:     { state: 'input',     text: 'Awaiting your input' },
            error:     { state: 'error',     text: 'API error' },
            completed: { state: 'completed', text: 'Done' },
        };
        const m = map[css];
        const textEl = this.chatStatus.querySelector('.chat-status-text');
        const pct = this._ctxPct.get(this._activeTabId);
        const ctxSuffix = (pct != null) ? ` · ctx ${pct}%` : '';
        this.chatStatus.hidden = false;
        if (!m) {
            // idle: keep a quiet "ready" line rather than hiding, so the strip
            // doesn't flicker in and out as state changes.
            this.chatStatus.removeAttribute('data-state');
            if (textEl) textEl.textContent = 'Idle · ready' + ctxSuffix;
            return;
        }
        this.chatStatus.setAttribute('data-state', m.state);
        if (textEl) textEl.textContent = m.text + ctxSuffix;
    }

    _renderChatFeedback() {
        if (this._currentView !== 'chat-view') return;
        if (!this._chatFeedback) {
            const panel = document.createElement('details');
            panel.id = 'chat-feedback';
            const summary = document.createElement('summary');
            const preview = document.createElement('pre');
            const open = document.createElement('button');
            open.type = 'button'; open.textContent = 'Open terminal to respond';
            open.onclick = () => this._showView('terminal-view');
            const play = document.createElement('button');
            play.type = 'button'; play.textContent = 'Play latest reply';
            play.onclick = () => {
                const reply = this._chatThreads.get(this._activeTabId)?.filter(m => m.from === 'agent').at(-1);
                if (reply) this._speak(reply.full);
            };
            panel.append(summary, preview, open, play);
            this.chatLog.before(panel);
            this._chatFeedback = { panel, summary, preview, play };
        }
        const { panel, summary, preview, play } = this._chatFeedback;
        const text = this._tabStates.get(this._activeTabId)?.term.recentText(24).trim() || '';
        const status = this._mobileStatus?.get(this._activeTabId);
        const needsInput = status === 'attention';
        const label = needsInput ? 'Agent needs your input — view question'
            : status === 'error' ? 'API error — view details'
            : status === 'working' ? 'Agent working — view activity' : 'View terminal activity / play reply';
        if (summary.textContent !== label) summary.textContent = label;
        const value = text || 'Waiting for terminal output…';
        if (preview.textContent !== value) preview.textContent = value;
        if (needsInput && !this._chatNeedsInput) panel.open = true;
        this._chatNeedsInput = needsInput;
        play.hidden = !this._chatThreads.get(this._activeTabId)?.some(m => m.from === 'agent');
    }

    _updateChatBadge() {
        if (!this.chatBadge) return;
        if (this._chatUnread > 0) {
            this.chatBadge.textContent = this._chatUnread > 99 ? '99+' : String(this._chatUnread);
            this.chatBadge.hidden = false;
        } else {
            this.chatBadge.hidden = true;
        }
    }

    // ── MEET — group meetings ────────────────────────────────────────────────
    // A meeting is an IM groupchat: the user picks the agents, and every line
    // anyone says is relayed to the others so separate Claude instances actually
    // answer each other. The phone is a first-class seat in that room — the REST
    // surface is cookie-authed and manager-entitled precisely so it reaches over
    // the tunnel.
    //
    // Two things here are not stylistic choices:
    //   - a message is ONE POST to /api/meetings/:room/say, never a term-keys
    //     fan-out into each member's terminal. A fan-out hands every agent your
    //     text and none of each other's, which IS the "talking past each other"
    //     bug this feature exists to fix;
    //   - every bubble carries a sender label. CHAT can leave identity implicit
    //     because it is one agent; a room cannot.
    _wireMeet() {
        if (this.meetComposer && this.meetInput) {
            const autosize = () => {
                this.meetInput.style.height = 'auto';
                this.meetInput.style.height = Math.min(120, this.meetInput.scrollHeight) + 'px';
            };
            this.meetInput.addEventListener('input', autosize);
            this.meetComposer.addEventListener('submit', (e) => { e.preventDefault(); this._sendMeet(); });
            // Enter sends; Shift+Enter inserts a newline — same as the chat composer.
            this.meetInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this._sendMeet(); }
            });
        }
        if (this.meetBar) this.meetBar.addEventListener('click', (e) => this._onMeetBarClick(e));

        const close = document.getElementById('convene-close');
        if (close) close.addEventListener('click', () => this._closeConvene());
        const overlay = document.getElementById('convene-overlay');
        if (overlay) overlay.addEventListener('click', (e) => { if (e.target === overlay) this._closeConvene(); });
        const form = document.getElementById('convene-form');
        if (form) form.addEventListener('submit', (e) => { e.preventDefault(); this._startMeeting(); });

        const picker = document.getElementById('convene-members');
        if (picker) picker.addEventListener('click', (e) => {
            const b = e.target.closest('[data-cand]');
            if (!b) return;
            this._toggleCandidate(Number(b.dataset.cand));
        });
        const rooms = document.getElementById('convene-rooms');
        if (rooms) rooms.addEventListener('click', (e) => {
            const b = e.target.closest('[data-room]');
            if (!b) return;
            this._selectMeetRoom((this._meetRooms || []).find(r => r.room === b.dataset.room) || null);
            this._closeConvene();
            this._renderMeet();
            this._pullMeetTranscript().then(() => this._renderMeet());
        });
    }

    _onMeetBarClick(e) {
        const act = e.target.closest('[data-meet]');
        if (act) {
            if (act.dataset.meet === 'end') this._endMeeting();
            else this._openConvene();
            return;
        }
        // A roster chip is also a shortcut into that agent's terminal — the
        // meeting says what it said, the terminal says what it is doing.
        const chip = e.target.closest('[data-meet-tab]');
        if (chip) this._openSession(Number(chip.dataset.meetTab));
    }

    // Point the view at a room, given a <meetView> or just a room name. Switching
    // rooms resets the thread AND the cursor together: a cursor carried across
    // rooms is higher than the new room's backlog, so the next `?since=` read
    // would come back empty forever.
    _selectMeetRoom(view) {
        const isView = !!(view && typeof view === 'object');
        const name = isView ? (view.room || null) : (view || null);
        if (name !== this._meetRoom) {
            this._meetRoom = name;
            this._meetMsgs = [];
            this._meetSeen = new Set();
            this._meetCursor = 0;
            this._roomView = null;
        }
        // Only a real <meetView> may drive the strip. A bare name must NOT become
        // a stub view — the meters would render as 0/0 and "✉ 0", which reads as
        // an exhausted room until the next snapshot corrects it.
        if (isView && Array.isArray(view.members)) this._roomView = view;
    }

    // Rooms AND picker candidates in ONE request — the server bundles them so
    // opening this view can't race /api/manager — then the transcript delta.
    async _pullMeetings() {
        if (!(this._caps && this._caps.manager)) return;
        try {
            const d = await this._api('/api/meetings');
            if (d && d.ok !== false) {
                this._meetRooms = Array.isArray(d.rooms) ? d.rooms : [];
                // Never offer the MANAGER tab as a participant. A manager runs
                // the fleet; seating it in a room would poke it with meeting
                // briefs, so its own oversight turns compete with the meeting's.
                // (`meet start` excludes the CALLER server-side, but the caller
                // here is the phone, not the manager tab.)
                const mgrId = d.managerTabId;
                this._meetCands = (Array.isArray(d.candidates) ? d.candidates : [])
                    .filter(c => mgrId == null || c.id !== mgrId);
                // Keep reading the room we were on; else take the first one the
                // server listed (it sorts OPEN rooms first, then most recent).
                const keep = this._meetRooms.find(r => r.room === this._meetRoom);
                this._selectMeetRoom(keep || this._meetRooms[0] || null);
            }
        } catch (_) { /* keep whatever the last WS push left on screen */ }
        await this._pullMeetTranscript();
        this._renderMeet();
        const overlay = document.getElementById('convene-overlay');
        if (overlay && overlay.classList.contains('visible')) this._renderConvene();
    }

    // Transcript delta for the room being read. `since` is the max seq SEEN, so
    // this is safe to call repeatedly — it never replays and never rewinds.
    async _pullMeetTranscript() {
        if (!this._meetRoom) return;
        const asked = this._meetRoom;   // capture: the user can switch rooms mid-flight
        try {
            // `| 0` here would be a real bug: a seq is epoch-ms (~1.79e12), which a
            // bitwise coerce truncates to 32 bits, so `since` would always be a
            // tiny number and the delta endpoint would re-send the whole window
            // on every poll.
            const since = Number(this._meetCursor) || 0;
            const path = '/api/meetings/' + encodeURIComponent(asked) + '?since=' + since;
            const d = await this._api(path);
            // The awaited reply belongs to the room we ASKED about. Applying it
            // blind would merge another room's transcript into the visible thread
            // (or clear the room the user just picked) whenever a slow fetch lands
            // after a room switch.
            if (asked !== this._meetRoom) return;
            if (!d || d.ok === false) {
                // 404: the room was pruned out from under us (ten closed rooms is
                // all manager.json keeps). Drop it rather than polling a ghost.
                this._selectMeetRoom(null);
                return;
            }
            if (d.room) this._roomView = d.room;
            this._pushMeetMsgs(d.msgs);
        } catch (_) { /* transient — the WS push is the live path anyway */ }
    }

    /**
     * A `meeting` frame arrived: one or more lines were just said in a room.
     *
     * Pushes land ahead of the 3s snapshot, so this is what makes the thread feel
     * live. A push for a room this phone is NOT reading is still news — it badges
     * the MEET button without rewriting what's on screen.
     */
    _onMeeting(d) {
        const msgs = (d && Array.isArray(d.msgs)) ? d.msgs : [];
        if (!d || !d.room || !msgs.length) return;
        // Adopt a room we have none for: the meeting may well have been convened
        // from the desktop or by an agent's `soa-meet`, not from this phone. The
        // name is all a push carries; the roster arrives with the next snapshot.
        if (!this._meetRoom) this._selectMeetRoom(d.room);
        const mine = d.room === this._meetRoom;
        const added = mine ? this._pushMeetMsgs(msgs) : msgs.length;
        if (!added) return;
        if (mine && this._currentView === 'meet-view') { this._renderMeet(); return; }
        // Its OWN counter, never the chat one: that is a single global number, so
        // sharing it would badge messages the user is already looking at.
        this._meetUnread += added;
        this._updateMeetBadge();
    }

    /**
     * Merge pushed / fetched lines into the thread. Returns how many were new.
     *
     * Deduped on `seq` (a Set, not a high-water mark) because a WS push and an
     * in-flight `?since=` read legitimately overlap: a push can arrive first and
     * carry a HIGHER seq than the fetch that is still returning the backlog, and
     * a high-water comparison would drop that entire backlog on the floor.
     */
    _pushMeetMsgs(msgs) {
        let added = 0;
        for (const m of msgs || []) {
            const seq = m && Number(m.seq);
            if (!seq || this._meetSeen.has(seq)) continue;
            this._meetSeen.add(seq);
            this._meetMsgs.push(m);
            added++;
        }
        if (!added) return 0;
        this._meetMsgs.sort((a, b) => a.seq - b.seq);
        // Cap the visible window like the chat threads do. Safe here: the ledger
        // is server-side, so this is a viewport over the record, not the record.
        while (this._meetMsgs.length > MEET_THREAD_MAX) {
            const dropped = this._meetMsgs.shift();
            if (dropped) this._meetSeen.delete(Number(dropped.seq));
        }
        this._meetCursor = this._meetMsgs.length
            ? Number(this._meetMsgs[this._meetMsgs.length - 1].seq) : this._meetCursor;
        return added;
    }

    // Say something to the room. ONE post — see the section comment for why this
    // is emphatically not a sendInput('term-keys') fan-out.
    async _sendMeet() {
        const text = ((this.meetInput && this.meetInput.value) || '').trim();
        if (!text) return;
        if (!this._meetRoom) { this._openConvene(); return; }
        this.meetInput.value = '';
        this.meetInput.style.height = 'auto';
        const restore = () => {
            // Never eat the user's sentence on a refusal — put it back so they
            // can re-send it into the next room.
            if (this.meetInput && !this.meetInput.value) {
                this.meetInput.value = text;
                this.meetInput.style.height = 'auto';
            }
        };
        try {
            const r = await this._api('/api/meetings/' + encodeURIComponent(this._meetRoom) + '/say', { text });
            if (!r || r.ok === false) {
                restore();
                this._toast(this._meetRefusal(r));
                if (r && r.roomView) this._roomView = r.roomView;
                this._renderMeet();
                return;
            }
            if (r.roomView) this._roomView = r.roomView;
            // The echoed msg is the same shape the WS push carries, and the
            // dedupe means seeing it twice is free.
            if (r.msg) this._pushMeetMsgs([r.msg]);
            this._renderMeet();
            sounds.play('tabSwitch');
        } catch (_) {
            restore();
            this._toast('Could not reach the meeting.');
        }
    }

    // A refusal is a rule doing its job — say which rule, in a sentence.
    _meetRefusal(r) {
        const code = r && r.code;
        return MEET_REFUSALS[code] || (r && r.error) || 'The meeting refused that.';
    }

    _renderMeet() {
        this._renderMeetRoster();
        this._renderMeetLog();
    }

    /**
     * Compact roster strip: who is in the room, who is reachable, and the two
     * numbers that explain a silence.
     *
     * `relayHops`/`relayMax` is the anti-echo-storm rule made visible — agents may
     * answer each other that many rounds and then the room waits for the user, so
     * a quiet room is usually "your turn", not a bug. `msgBudget` is the hard stop
     * after which the room adjourns itself.
     */
    _renderMeetRoster() {
        const bar = this.meetBar;
        if (!bar) return;
        const v = this._roomView;
        if (!v) {
            // Either nothing is open, or a push named a room whose roster hasn't
            // landed yet — name it rather than claiming there is no meeting.
            const pending = this._meetRoom;
            bar.innerHTML =
                `<div class="meet-row">` +
                    `<span class="meet-title">${pending ? escapeHtml(pending) : 'NO MEETING'}</span>` +
                    (pending ? `<span class="meet-state">joining…</span>` : '') +
                    `<span class="meet-spacer"></span>` +
                    `<button class="meet-act" data-meet="convene">＋ CONVENE</button>` +
                `</div>`;
            bar.hidden = false;
            return;
        }
        const hops = Math.max(0, (v.relayMax | 0) - (v.relayHops | 0));
        const quiet = v.open && hops <= 0;
        const state = !v.open
            ? `<span class="meet-state closed">ADJOURNED${v.closedWhy ? ' · ' + escapeHtml(v.closedWhy) : ''}</span>`
            : (quiet ? `<span class="meet-state quiet">YOUR TURN</span>`
                     : `<span class="meet-state live">LIVE · ${v.live | 0}/${(v.members || []).length}</span>`);
        const chips = (v.members || []).map((m, i) => {
            const label = m.id != null
                ? `#${m.id} ${m.title || ''}`.trim()
                : (m.title || (String(m.cwd || '').split('/').filter(Boolean).pop() || '?'));
            const css = m.id != null ? cssStatus(m.status) : null;
            const why = m.id == null
                ? `<span class="meet-chip-why">${escapeHtml(MEET_UNRESOLVED[m.resolved] || 'offline')}</span>` : '';
            const attrs = m.id != null
                ? ` data-meet-tab="${m.id}" title="${escapeHtml(label)} — tap to open its terminal"`
                : ` disabled title="${escapeHtml(label)} — no live tab resolves to this member"`;
            return `<button class="meet-chip${m.id == null ? ' gone' : ''}"${attrs}` +
                (css ? ` data-status="${css}"` : '') +
                ` style="--meet-ink:${this._meetInkAt(i)}">` +
                `<span class="meet-dot"></span>` +
                `<span class="meet-chip-name">${escapeHtml(label)}</span>${why}</button>`;
        }).join('');
        bar.innerHTML =
            `<div class="meet-row">` +
                `<span class="meet-title">${escapeHtml(v.title || v.room)}</span>` +
                state +
                `<span class="meet-meter" title="Replies the agents may exchange before the room waits for you">↻ ${hops}/${v.relayMax | 0}</span>` +
                `<span class="meet-meter" title="Messages left before this meeting adjourns itself">✉ ${v.msgBudget | 0}</span>` +
                `<span class="meet-spacer"></span>` +
                (v.open ? `<button class="meet-act" data-meet="end">× END</button>`
                        : `<button class="meet-act" data-meet="convene">＋ CONVENE</button>`) +
                `<button class="meet-act meet-act-icon" data-meet="rooms" aria-label="Other meetings" title="Switch meeting / convene another">≡</button>` +
            `</div>` +
            (chips ? `<div class="meet-roster">${chips}</div>` : '');
        bar.hidden = false;
    }

    _renderMeetLog() {
        if (!this.meetLog) return;
        if (!this._meetRoom) {
            this.meetLog.innerHTML =
                `<div class="chat-empty">No meeting open.<br>` +
                `Tap CONVENE to put a few agents in one room — every line you send is ` +
                `relayed to all of them, so they answer each other instead of you ` +
                `repeating yourself in five terminals.</div>`;
            return;
        }
        if (!this._meetMsgs.length) {
            this.meetLog.innerHTML =
                `<div class="chat-empty">Nobody has spoken yet.<br>` +
                `Say something below — only a message from YOU starts a round.</div>`;
            return;
        }
        const frag = document.createDocumentFragment();
        let lastWho = null;
        this._meetMsgs.forEach((m, i) => {
            // `who` is 'user' | '<tabId as string>' | 'system'.
            const mine = m.who === 'user';
            if (m.who === 'system') {
                const sys = document.createElement('div');
                sys.className = 'meet-sys';
                sys.textContent = m.text;           // untrusted: textContent only
                frag.appendChild(sys);
                lastWho = null;
                return;
            }
            // The sender label is the whole point of a group thread. `from` is
            // already formatted server-side ("#7 api", "you (manager)"), and it
            // is printed once per RUN so a burst doesn't repeat the name.
            if (m.who !== lastWho) {
                const who = document.createElement('div');
                who.className = 'meet-who' + (mine ? ' you' : '');
                // The ink goes in a custom property, not straight into `color`, so
                // a skin can still tune it — the light scheme darkens these labels,
                // which an inline colour would have locked out.
                if (!mine) who.style.setProperty('--meet-ink', this._meetInk(m.who));
                who.textContent = m.from || (mine ? 'you (manager)' : '#' + m.who);
                frag.appendChild(who);
            }
            const bubble = document.createElement('div');
            bubble.className = 'meet-msg ' + (mine ? 'you' : 'agent');
            if (!mine) bubble.style.setProperty('--meet-ink', this._meetInk(m.who));
            // Agent text is UNTRUSTED — textContent, never innerHTML. It is
            // already capped to one line of ≤280 chars server-side, so there is
            // nothing to summarize or expand the way a chat bubble does.
            bubble.textContent = m.text;
            frag.appendChild(bubble);
            lastWho = m.who;

            // Timestamp at the end of each speaker "run" — same rule as chat: a
            // speaker change or a >2min gap ends a run.
            const next = this._meetMsgs[i + 1];
            const endOfRun = !next || next.who !== m.who ||
                (next.t && m.t && (next.t - m.t) > 2 * 60 * 1000);
            if (endOfRun && m.t) {
                const meta = document.createElement('div');
                meta.className = 'chat-meta' + (mine ? ' you' : '');
                meta.textContent = this._fmtTime(m.t);
                frag.appendChild(meta);
            }
        });
        this.meetLog.replaceChildren(frag);
        this._scrollMeetBottom();
    }

    _scrollMeetBottom() {
        if (this.meetLog) this.meetLog.scrollTop = this.meetLog.scrollHeight;
    }

    _meetInkAt(seat) {
        const n = MEET_INKS.length;
        return MEET_INKS[(((seat | 0) % n) + n) % n];
    }

    // Colour for a speaker id, keyed by its SEAT in the roster so a member's
    // bubbles match its chip. A speaker no longer on the roster (it left, or a
    // restart reassigned ids) falls back to a stable hash rather than silently
    // borrowing seat 0's colour.
    _meetInk(who) {
        const members = (this._roomView && this._roomView.members) || [];
        const seat = members.findIndex(m => m.id != null && String(m.id) === String(who));
        if (seat >= 0) return this._meetInkAt(seat);
        const s = String(who == null ? '' : who);
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 997;
        return this._meetInkAt(h);
    }

    // Is this tab a member of the OPEN room currently on screen? Used to mute the
    // speech / toast paths: in a meeting an agent is poked every round, and its
    // words are already visible as a bubble, so the usual "the agent texted you"
    // signals would fire continuously for something the user is watching.
    _meetMuted(tabId) {
        if (tabId == null || this._currentView !== 'meet-view') return false;
        const v = this._roomView;
        if (!v || !v.open) return false;
        return (v.members || []).some(m => m.id != null && m.id === tabId);
    }

    _updateMeetBadge() {
        if (!this.meetBadge) return;
        if (this._meetUnread > 0) {
            this.meetBadge.textContent = this._meetUnread > 99 ? '99+' : String(this._meetUnread);
            this.meetBadge.hidden = false;
        } else {
            this.meetBadge.hidden = true;
        }
    }

    // Adopt the rooms carried by a manager snapshot. Keeps the strip's roster,
    // relay meter and budget honest, and picks up a meeting convened elsewhere
    // (the desktop, or an agent running `soa-meet start`) without a poll.
    _applyMeetings(rooms) {
        if (!Array.isArray(rooms)) return;
        this._meetRooms = rooms;
        const cur = this._meetRoom ? rooms.find(r => r.room === this._meetRoom) : null;
        if (cur) this._roomView = cur;
        else if (!this._meetRoom && rooms.length) this._selectMeetRoom(rooms[0]);
        this._refreshLiveViews();
    }

    // ── CONVENE sheet — pick the agents, open the room ───────────────────────
    _openConvene() {
        const overlay = document.getElementById('convene-overlay');
        if (!overlay) return;
        this._renderConvene();
        overlay.classList.add('visible');
        this._pullMeetings();          // freshen candidates behind the sheet
    }

    _closeConvene() {
        const overlay = document.getElementById('convene-overlay');
        if (overlay) overlay.classList.remove('visible');
    }

    _toggleCandidate(id) {
        const c = (this._meetCands || []).find(x => x.id === id);
        // A tab may only sit in one open room: two rooms poking one terminal
        // would interleave two conversations into a single prompt stream.
        if (c && c.meeting) { this._toast(`#${id} is already in "${c.meeting}".`); return; }
        if (this._meetPick.has(id)) this._meetPick.delete(id);
        else if (this._meetPick.size >= MEET_MAX_MEMBERS) { this._toast(MEET_REFUSALS.ROSTER_CAP); return; }
        else this._meetPick.add(id);
        this._renderConvene();
    }

    _renderConvene() {
        // Existing rooms double as a switcher, so one sheet covers "start a
        // meeting" and "read another one".
        const rooms = this._meetRooms || [];
        const roomsEl = document.getElementById('convene-rooms');
        const roomsLabel = document.getElementById('convene-rooms-label');
        if (roomsEl) {
            roomsEl.innerHTML = rooms.map(r =>
                `<button class="bcast-chip${r.room === this._meetRoom ? ' on' : ''}${r.open ? '' : ' empty'}" ` +
                `data-room="${escapeHtml(r.room)}">${escapeHtml(r.title || r.room)}` +
                `<span class="bcast-n">${r.open ? (r.live | 0) + ' live' : 'closed'}</span></button>`).join('');
            roomsEl.hidden = !rooms.length;
        }
        if (roomsLabel) roomsLabel.hidden = !rooms.length;

        const cands = this._meetCands || [];
        const el = document.getElementById('convene-members');
        if (el) {
            el.innerHTML = cands.length ? cands.map(c => {
                const busy = !!c.meeting;
                const note = busy ? 'in ' + c.meeting : (c.status || '');
                return `<button class="bcast-chip${this._meetPick.has(c.id) ? ' on' : ''}${busy ? ' empty' : ''}" ` +
                    `data-cand="${c.id}"${busy ? ` title="Already in &quot;${escapeHtml(c.meeting)}&quot; — one room per tab"` : ''}>` +
                    `#${c.id} ${escapeHtml(c.title || '')}` +
                    (note ? `<span class="bcast-n">${escapeHtml(note)}</span>` : '') +
                    `</button>`;
            }).join('') : '<div class="m-tile-empty">No agents to invite yet — open a tab first.</div>';
        }
        const count = document.getElementById('convene-count');
        if (count) count.textContent = String(this._meetPick.size);
    }

    async _startMeeting() {
        const input = document.getElementById('convene-room');
        const room = ((input && input.value) || '').trim() || 'huddle';
        const ids = Array.from(this._meetPick);
        if (!ids.length) { this._toast('Pick at least one agent for the room.'); return; }
        try {
            const r = await this._api('/api/meetings', { op: 'start', room, members: ids.map(id => ({ id })) });
            if (!r || r.ok === false) { this._toast(this._meetRefusal(r)); return; }
            this._selectMeetRoom(r.room);
            this._meetPick.clear();
            if (input) input.value = '';
            this._closeConvene();
            this._showView('meet-view');
            this._toast(`"${this._meetRoom}" is open — say something to start the round.`);
        } catch (_) { this._toast('Could not reach the meeting service.'); }
    }

    async _endMeeting() {
        if (!this._meetRoom) return;
        try {
            const r = await this._api('/api/meetings', { op: 'end', room: this._meetRoom });
            if (!r || r.ok === false) { this._toast(this._meetRefusal(r)); return; }
            if (r.room) this._roomView = r.room;
            this._renderMeet();
            this._toast('Meeting adjourned.');
        } catch (_) { this._toast('Could not reach the meeting service.'); }
    }

    _speak(text) {
        if (this._voiceChat?.active) return;
        try {
            const synth = window.speechSynthesis;
            if (!synth) return;
            if (!this._ttsVoice) this._ttsVoice = this._pickVoice();
            synth.cancel();
            const u = new SpeechSynthesisUtterance(String(text).slice(0, 4000));
            u.onerror = () => this._voiceStatus('Reply received. Tap Play latest reply to hear it.');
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
                || voices.find(v => /^en/i.test(v.lang)) || null;
        } catch (_) { return null; }
    }

    // ── Camera / photo → prompt ──────────────────────────────────────────
    _wireTopCamera() {
        const btn = this.btnTopCam, menu = this.cameraMenu;
        const HOLD_MS = 450;
        let timer = null, held = false;
        const closeMenu = () => {
            if (!menu || menu.hidden) return;
            menu.hidden = true;
            btn.setAttribute('aria-expanded', 'false');
        };
        const openMenu = () => {
            if (!menu) return;
            const r = btn.getBoundingClientRect();
            menu.hidden = false;
            // Under the button, kept on screen (the button sits near the right edge).
            const w = menu.offsetWidth || 180;
            menu.style.top = Math.round(r.bottom + 6) + 'px';
            menu.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))) + 'px';
            btn.setAttribute('aria-expanded', 'true');
            menu.querySelector('button')?.focus({ preventScroll: true });
            if ('vibrate' in navigator) try { navigator.vibrate(8); } catch (_) {}
        };
        btn.addEventListener('pointerdown', () => {
            held = false;
            clearTimeout(timer);
            timer = setTimeout(() => { held = true; openMenu(); }, HOLD_MS);
        });
        for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, () => clearTimeout(timer));
        // Long-press on iOS/Android would otherwise also raise the system
        // callout / context menu; on desktop right-click is the "hold".
        btn.addEventListener('contextmenu', e => { e.preventDefault(); clearTimeout(timer); if (!held) { held = true; openMenu(); } });
        btn.addEventListener('click', e => {
            if (held) { held = false; e.preventDefault(); return; }   // the hold opened the menu
            closeMenu();
            this.cameraInput.click();
        });
        menu?.addEventListener('click', e => {
            const pick = e.target.closest('[data-pick]')?.dataset.pick;
            if (!pick) return;
            closeMenu();
            (pick === 'library' ? (this.photoInput || this.cameraInput) : this.cameraInput).click();
        });
        document.addEventListener('pointerdown', e => {
            if (menu && !menu.hidden && !menu.contains(e.target) && e.target !== btn) closeMenu();
        }, true);
        document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
    }

    async _sendPhoto(file) {
        if (this._currentView === 'chat-view') {
            // add() drops a file silently with no tab or mid-send: say why instead.
            const chatBlocker = () => this._activeTabId == null ? photoBlocker({ connected: true, tabId: null })
                : this._chatAttachments.busy ? 'Wait for the current send to finish, then add the photo.' : '';
            let blocked = chatBlocker();
            if (blocked) { this._voiceStatus(blocked); return; }
            const tabId = this._activeTabId;
            // Shrink first: a full-size camera shot often exceeds the 10 MB
            // draft cap, so hold the result under it (8 MB leaves headroom).
            this._voiceStatus('Preparing photo…');
            const img = await shrinkPhoto(file, { maxBytes: 8 * 1024 * 1024 });
            blocked = chatBlocker();
            if (blocked) { this._voiceStatus(blocked); return; }
            this._chatAttachments.add([img], tabId);
            return;
        }
        const id = this._activeTabId;
        const connected = () => this.socket?.state === SocketState.CONNECTED;
        const blocked = photoBlocker({ connected: connected(), tabId: id, short: true });
        if (blocked) { this._toast(blocked, 4500); return; }
        const name = shortTitle(this._tabName(id));
        // Held up until the request settles; the upload itself gives up after
        // 90 s so a stalled tunnel ends in a 'Photo not sent' toast.
        this._toast('Sending photo…', 120000);
        try {
            const img = await shrinkPhoto(file);
            const path = await this._uploadImage(img, { timeoutMs: 90000 });
            if (!connected()) throw Object.assign(new Error('connection lost before the paste'), { short: 'connection lost' });
            // Bracketed paste (ESC[200~ … ESC[201~) so Claude Code treats the
            // path like a drag-drop and attaches the image, not as typed text.
            this.socket.sendInput('term-keys', { id, text: '\x1b[200~' + this._quotePath(path) + '\x1b[201~' });
            if ('vibrate' in navigator) try { navigator.vibrate(12); } catch (_) {}
            this._toast('Photo sent to ' + name, 3000);
        } catch (err) {
            // Toast: the outcome plus a few words (it is one ~32-character
            // line). The terminal notice carries the full reason and next step,
            // in the same 'Photo not sent: <why>' form.
            const told = err && err.message && err.name !== 'AbortError' && !(err instanceof TypeError) && err.message !== 'bad response';
            // Name the failure once: drop _uploadImage's own 'Image upload
            // failed' wrapper and start the reason lower-case ('failed: <msg>').
            const why = told ? err.message.replace(/\.$/, '').replace(/^Image upload failed \((\d+)\)$/, 'the desktop answered $1')
                    .replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase())
                : err?.name === 'AbortError' ? 'upload timed out' : 'desktop not reachable';
            const short = told ? (err.short || 'see terminal')
                : err?.name === 'AbortError' ? 'timed out' : 'unreachable';
            this._toast('Photo not sent: ' + short, 5000);
            this._showNotice({ level: 'warn', text: 'Photo not sent: ' + why
                + (told ? '' : '. Check the desktop is on and connected, then try again.') });
        }
    }

    async _uploadImage(blob, { timeoutMs = 0 } = {}) {
        const ctl = timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
        let res, data;
        try {
            res = await fetch(this._apiUrl('/api/paste-image'), {
                method: 'POST', credentials: 'include', signal: ctl?.signal,
                headers: { 'Content-Type': blob.type || 'image/jpeg' }, body: blob,
            });
            data = await res.json().catch(() => null);
        } finally {
            clearTimeout(timer);
        }
        // `short` is the few words the camera's one-line toast shows.
        if (!res.ok) throw Object.assign(new Error(data?.passwordRequired ? 'Unlock this desktop again to upload images.' : data?.error || 'Image upload failed (' + res.status + ').'),
            { short: data?.passwordRequired ? 'unlock first' : 'desktop refused' });
        if (!data || !data.ok || !data.path) throw new Error('bad response');
        return data.path;
    }

    _quotePath(p) {
        if (/^[\w@%+=:,./-]+$/.test(p)) return p;
        return "'" + String(p).replace(/'/g, "'\\''") + "'";
    }

    // ── Focus: app controls only ─────────────────────────────────────────
    _toggleFocus(force) {
        this._metricCache = null;   // focus mode changes #term's padding
        const app = document.getElementById('app');
        const on = force != null ? force : !app.classList.contains('focus-mode');
        app.classList.toggle('focus-mode', on);
        if (this.btnFocus) this.btnFocus.setAttribute('aria-pressed', String(on));
        setTimeout(() => this._scrollTermBottom(), 120);
    }

    // ── Screen wake lock — keep the display on while streaming ────────────
    async _acquireWakeLock() {
        try {
            if (!('wakeLock' in navigator) || this._wakeLock) return;
            this._wakeLock = await navigator.wakeLock.request('screen');
            this._wakeLock.addEventListener('release', () => { this._wakeLock = null; });
        } catch (_) { this._wakeLock = null; }
    }

    _releaseWakeLock() {
        try { if (this._wakeLock) { this._wakeLock.release(); this._wakeLock = null; } } catch (_) {}
    }

    // ── Web preview ──────────────────────────────────────────────────────
    // Open a local dev-server port (proxied via /preview/<port>/ so it's
    // viewable through the tunnel) or an arbitrary URL in an embedded frame.
    _wireWebPreview() {
        this._webPortSel = document.getElementById('web-port');
        this._webUrlInp = document.getElementById('web-url');
        this._webFrame = document.getElementById('web-frame');
        this._webEmpty = document.getElementById('web-empty');
        this._agentFrame = document.getElementById('agent-frame');
        this._agentToggle = document.getElementById('agent-toggle');
        this._desktopFrame = document.getElementById('desktop-frame');
        this._desktopEmpty = document.getElementById('desktop-empty');
        this._desktopToggle = document.getElementById('desktop-toggle');
        this._desktopRetry = document.getElementById('desktop-retry');
        const go = document.getElementById('web-go');
        const reload = document.getElementById('web-reload');
        if (!this._webFrame) return;

        const openUrl = (raw) => {
            const u = (raw || '').trim();
            if (!u) return;
            if (this._desktopMode) this._setDesktopMode(false);
            if (this._agentMode) { this._agentNavigate(u); return; }
            this._openWeb(this._resolveWebTarget(u));
        };

        this._webPortSel.addEventListener('change', () => {
            const p = this._webPortSel.value;
            if (!p) return;
            if (this._desktopMode) this._setDesktopMode(false);
            this._webUrlInp.value = '';
            if (this._agentMode) this._agentNavigate('localhost:' + p);
            else this._openWeb(this._proxyUrl(`/preview/${p}/`));
        });
        go.addEventListener('click', () => openUrl(this._webUrlInp.value));
        this._webUrlInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') openUrl(this._webUrlInp.value); });
        if (reload) reload.addEventListener('click', () => { if (!this._agentMode && this._webFrame.src) this._webFrame.src = this._webFrame.src; });

        if (this._agentToggle) this._agentToggle.addEventListener('click', () => this._setAgentMode(!this._agentMode));
        if (this._desktopToggle) this._desktopToggle.addEventListener('click', () => this._setDesktopMode(!this._desktopMode));
        if (this._desktopRetry) this._desktopRetry.addEventListener('click', () => this.socket.sendInput('desktop-restart'));
        // Full control (tap, scroll, type) is a separate page served by the
        // soa-desktop-remote service through the preview proxy, so it rides the
        // same tunnel and pairing. Opened as its own tab: it wants the whole
        // viewport and its own gesture handling.
        const control = document.getElementById('desktop-control');
        if (control) control.addEventListener('click', () => {
            openMacControl(this._proxyUrl('/preview/6081/'));
        });
        // The same page from the ⋯ sheet, so it is reachable without finding WEB.
        const macTile = document.getElementById('btn-mac');
        if (macTile) macTile.addEventListener('click', () => {
            openMacControl(this._proxyUrl('/preview/6081/'));
        });
        // System health (⋯ → Health): temperature, heavy processes and the
        // monitor / auto-stop switches, from soa-health via /preview/6084/.
        const healthTile = document.getElementById('btn-health');
        if (healthTile) healthTile.addEventListener('click', () => this._openHealth(null));
        const usageAccountsTile = document.getElementById('btn-usage-accounts');
        if (usageAccountsTile) usageAccountsTile.addEventListener('click', async () => {
            try {
                const { openQuotaAccountsSheet } = await import('./quotaAccounts.js?v=usage-hover-20261103');
                openQuotaAccountsSheet({ api: p => this._proxyUrl(p), available: !!this.socket?.baseUrl });
            } catch (_) { this._toast?.('Account monitor could not load. Reload and retry.'); }
        });
        // ⋯ → Artifacts: the claude.ai pages the agents made, from soa-artifacts
        // via /preview/6085/, scoped to this tab's project or to all of them.
        const artifactsTile = document.getElementById('btn-artifacts');
        if (artifactsTile) artifactsTile.addEventListener('click', () => this._openArtifacts());
        // ⋯ → Permissions: what can reach this Mac and what this phone allows,
        // from soa-permissions via /preview/6086/ plus the daemon's own status.
        const permissionsTile = document.getElementById('btn-permissions');
        if (permissionsTile) permissionsTile.addEventListener('click', () => this._openPermissions());
        // Settings → Permissions opens the same sheet.
        const permissionsSetting = document.getElementById('btn-settings-permissions');
        if (permissionsSetting) permissionsSetting.addEventListener('click', () => { this._closeSettings?.(); this._openPermissions(); });
        // A second notification tapped while this page is already open.
        window.addEventListener('hashchange', () => {
            const f = parseHealthLink(location.hash);
            if (f) { this._clearHealthHash(); this._openHealth(f); }
        });

        // Tap the live agent view → forward as a click at the page's coords.
        if (this._agentFrame) {
            this._agentFrame.addEventListener('click', (e) => {
                const r = this._agentFrame.getBoundingClientRect();
                if (!r.width || !r.height) return;
                const x = Math.round((e.clientX - r.left) / r.width * 1024);
                const y = Math.round((e.clientY - r.top) / r.height * 768);
                this.socket.sendInput('browser-click', { x, y });
            });
        }
    }

    // ── Agent browser (live, isolated headless Chrome) ───────────────────
    _onBrowserFrame(d) {
        if (this._agentFrame && d && d.data) this._agentFrame.src = 'data:image/jpeg;base64,' + d.data;
    }

    _setAgentMode(on) {
        if (on && this._desktopMode) this._setDesktopMode(false);
        this._agentMode = on;
        if (this._agentToggle) this._agentToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
        if (this._agentFrame) this._agentFrame.hidden = !on;
        if (this._webFrame) this._webFrame.style.display = on ? 'none' : '';
        if (this._webEmpty) this._webEmpty.style.display = on ? 'none' : '';
        if (this._webUrlInp) this._webUrlInp.placeholder = on ? 'agent browser — type a URL' : 'localhost:3000 or https://…';
        this.socket.sendInput(on ? 'browser-subscribe' : 'browser-unsubscribe');
    }

    _setDesktopMode(on) {
        if (on && this._agentMode) this._setAgentMode(false);
        this._desktopMode = on;
        this._desktopToggle?.setAttribute('aria-pressed', on ? 'true' : 'false');
        this._desktopToggle?.closest('.web-bar')?.classList.toggle('desktop-mode', on);
        if (this._desktopRetry) this._desktopRetry.hidden = !on;
        if (this._desktopFrame) {
            this._desktopFrame.hidden = !on || !this._desktopFrame.src;
            if (!on) this._desktopFrame.removeAttribute('src');
        }
        if (this._desktopEmpty) {
            this._desktopEmpty.hidden = !on;
            if (on) this._desktopEmpty.textContent = 'Start screen sharing from ⋯ MORE on the Mac.';
        }
        if (this._webFrame) this._webFrame.style.display = on ? 'none' : (this._webFrame.src ? 'block' : '');
        if (this._webEmpty) this._webEmpty.style.display = on ? 'none' : '';
        this.socket.sendInput(on ? 'desktop-subscribe' : 'desktop-unsubscribe');
    }

    _onDesktopFrame(d) {
        if (!this._desktopMode || this._currentView !== 'web-view' || !d?.data || !this._desktopFrame) return;
        this._desktopFrame.src = 'data:image/jpeg;base64,' + d.data;
        this._desktopFrame.hidden = false;
        if (this._desktopEmpty) this._desktopEmpty.hidden = true;
    }

    _onDesktopStatus(d) {
        if (!this._desktopMode || !this._desktopEmpty || !d) return;
        if (d.state === 'live' || d.state === 'ready') {
            if (this._desktopFrame?.src) return;
            this._desktopEmpty.textContent = 'Connecting to the Mac display…';
        } else {
            if (this._desktopFrame) { this._desktopFrame.hidden = true; this._desktopFrame.removeAttribute('src'); }
            this._desktopEmpty.textContent = d.state === 'error'
                ? (d.message || 'Screen capture unavailable.')
                : 'Start screen sharing from ⋯ MORE on the Mac.';
        }
        this._desktopEmpty.hidden = false;
    }

    async _agentCmd(action, args) {
        try {
            // _apiUrl carries the token AND the password unlock: the endpoint
            // is authenticated now, and home-screen PWAs drop the cookie.
            const res = await fetch(this._apiUrl('/api/agent-browser'), {
                method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...args }),
            });
            return res.ok ? res.json() : null;
        } catch (_) { return null; }
    }

    _agentNavigate(url) { this._agentCmd('navigate', { url }); }

    _openWeb(src) {
        if (!this._webFrame) return;
        this._webFrame.src = src;
        this._webFrame.style.display = 'block';
        if (this._webEmpty) this._webEmpty.style.display = 'none';
    }

    // New-tab chooser: every "+" asks what to open — a Terminal (shell tab), a
    // Localhost port, or a Webpage URL. The two web options land in the preview
    // pane (not a persistent tab).
    _showNewTabChooser() {
        if (this._newTabSheet) return;
        const sheet = document.createElement('div');
        sheet.className = 'newtab-sheet';
        sheet.innerHTML =
            '<div class="newtab-card">' +
              '<div class="newtab-title">OPEN NEW…</div>' +
              '<button class="newtab-opt" data-kind="terminal"><span class="nt-ico">❯_</span><span class="nt-txt"><b>Terminal</b><i>A shell in a new tab</i></span></button>' +
              '<button class="newtab-opt" data-kind="localhost"><span class="nt-ico">◉</span><span class="nt-txt"><b>Localhost</b><i>Preview a local port (e.g. 5555)</i></span></button>' +
              '<button class="newtab-opt" data-kind="webpage"><span class="nt-ico">⊕</span><span class="nt-txt"><b>Webpage</b><i>Open any URL</i></span></button>' +
              '<button class="newtab-cancel" type="button">Cancel</button>' +
            '</div>';
        document.body.appendChild(sheet);
        this._newTabSheet = sheet;
        const close = () => { if (this._newTabSheet) { this._newTabSheet.remove(); this._newTabSheet = null; } };
        sheet.addEventListener('click', (e) => {
            if (e.target === sheet || e.target.classList.contains('newtab-cancel')) { close(); return; }
            const opt = e.target.closest('.newtab-opt');
            if (!opt) return;
            const kind = opt.dataset.kind;
            close();
            if (kind === 'terminal') {
                // This device is creating the tab, so it SHOULD focus the new
                // server-assigned tab. Capture the current id set; _applySnapshot
                // adopts the activeId of the first snapshot naming an id NOT in
                // this set (the genuinely new tab), so a racing poll/device-count
                // snapshot carrying an old id can't steal the focus.
                this._adoptNewTabIds = new Set((this._snapshot && this._snapshot.tabs || []).map(t => t.id));
                this.socket.sendInput('new-tab');
            }
            else if (kind === 'localhost') this._promptLocalhost();
            else if (kind === 'webpage') this._promptWebpage();
        });
    }

    _promptLocalhost() {
        const raw = prompt('Local port (e.g. 5555):');
        if (raw == null) return;
        const port = String(raw).trim().replace(/[^\d]/g, '');
        if (!/^\d{1,5}$/.test(port)) return;
        this._showView('web-view');
        if (this._webUrlInp) this._webUrlInp.value = port;
        this._openWeb(this._proxyUrl(`/preview/${port}/`));
    }

    _promptWebpage() {
        const raw = prompt('Web address (URL or localhost:port):');
        if (raw == null) return;
        const u = String(raw).trim();
        if (!u) return;
        this._showView('web-view');
        if (this._webUrlInp) this._webUrlInp.value = u;
        this._openWeb(this._resolveWebTarget(u));
    }

    // ⋯ → Health, or a notification's deep link (focus = parseHealthLink()).
    // On the Mac's own origin the sheet calls soa-health same-origin. On another
    // origin (the public companion) it calls the paired Mac's /preview/6084/
    // cross-origin: the daemon answers CORS for that origin and soa-health takes
    // a cross-site request from it through the proxy. If the Mac's soa-health
    // refuses (an older one), the sheet shows the alert and a link to the Mac's
    // own companion with the same alert preselected.
    _openHealth(focus) {
        const urlFor = p => this._proxyUrl('/preview/6084' + p);
        // No socket yet means no paired Mac: never call this page's own origin
        // when it is not the Mac (on the public site that is the landing page).
        const paired = !!(this.socket && this.socket.baseUrl);
        const local = sameOrigin(urlFor('/status'));
        const home = paired && !local ? this._healthHomeUrl(focus) : null;
        if (!paired && !local) return openHealthSheet({ urlFor, away: { href: null }, focus });
        openHealthSheet({ urlFor, focus, fallback: home ? { href: home } : null });
    }

    // ⋯ → Artifacts. Same origin rules as Health: never call this page's own
    // origin when it is not the Mac; on another origin call the paired Mac's
    // /preview/6085/ cross-origin, with its own companion as the way out if
    // that is refused.
    _openArtifacts() {
        const urlFor = p => this._proxyUrl('/preview/6085' + p);
        const paired = !!(this.socket && this.socket.baseUrl);
        const local = sameOrigin(urlFor('/artifacts'));
        const t = this._snapshot?.tabs?.find(x => x.id === this._activeTabId);
        const tab = t && t.cwd ? { cwd: t.cwd, title: this._tabName(t.id) } : null;
        if (!paired && !local) return openArtifactsSheet({ urlFor, tab, away: { href: null } });
        const home = paired && !local ? this._healthHomeUrl(null) : null;
        openArtifactsSheet({ urlFor, tab, fallback: home ? { href: home } : null });
    }

    // ⋯ → Permissions. Same origin rules as Health: never call this page's own
    // origin when it is not the Mac; on another origin call the paired Mac's
    // /preview/6086/ and /api/ cross-origin, with its own companion as the way
    // out if that is refused. The module is shared with the dashboard and
    // loaded on first use, so a missing or stale copy can never stop the
    // companion itself from starting.
    async _openPermissions() {
        let mod;
        try { mod = await import('./permissions.js'); } catch (e) {
            this._toast?.('Permissions could not load. Reload and try again.');
            return;
        }
        const svcFor = p => this._proxyUrl('/preview/6086' + p);
        const apiFor = p => this._apiUrl(p);
        const postFor = (p, b) => this._api(p, b || {});
        const paired = !!(this.socket && this.socket.baseUrl);
        const local = sameOrigin(svcFor('/permissions'));
        if (!paired && !local) return mod.openPermissionsSheet({ svcFor, apiFor, postFor, away: { href: null } });
        const home = paired && !local ? this._healthHomeUrl(null) : null;
        mod.openPermissionsSheet({ svcFor, apiFor, postFor, fallback: home ? { href: home } : null });
    }

    _openPendingHealth() {
        const f = PENDING_HEALTH;
        if (!f) return;
        PENDING_HEALTH = null;
        this._clearHealthHash();
        this._openHealth(f);
    }

    _clearHealthHash() {
        try {
            if (/(?:^#|&)health=/.test(location.hash) && history.replaceState) {
                history.replaceState(history.state, '', location.pathname + location.search);
            }
        } catch (_) {}
    }

    // The paired Mac's own companion (same alert preselected), for when this
    // origin cannot use the monitor. An in-app hand-off only; push links never
    // carry a token.
    _healthHomeUrl(focus) {
        const b = this.socket && this.socket.baseUrl;
        if (!b) return null;
        try {
            const u = new URL('/m/', b.replace(/^ws(s?):\/\//, 'http$1://'));
            if (this.socket.token) u.searchParams.set('t', this.socket.token);
            return u.toString() + healthLinkHash(focus);
        } catch (_) { return null; }
    }

    /* ── CODE view ── */

    // The active tab's folder, from the daemon's own snapshot (tabs[].cwd —
    // the same field Artifacts uses), so a `cd` in the shell moves it too.
    _activeCwd() {
        const t = this._snapshot?.tabs?.find(x => x.id === this._activeTabId);
        return (t && t.cwd) || '';
    }

    async _showCode() {
        const section = document.getElementById('code-view');
        if (!section) return;
        if (this._code) { this._code.show(); this._codeFollowCwd(); return; }
        if (this._codeLoading) return;
        this._codeLoading = true;
        try {
            const mod = await import('/assets/codePanel.js?v=pdf-20261229');
            // The same origin + credentials as _apiUrl / _proxyUrl: the paired
            // Mac's http(s) origin, its token, and the unlock it issued. Passed
            // as functions so a reconnect through another door is picked up.
            const backend = () => ((this.socket && this.socket.baseUrl)
                ? this.socket.baseUrl.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '')
                : location.origin);
            const token = () => (this.socket && this.socket.token) || '';
            const unlock = () => this.socket?.unlock || readUnlock(this._unlockOwnerFor(backend())) || '';
            section.textContent = '';
            this._code = mod.mountCodePanel(section, {
                layout: 'phone', backend, token, unlock,
                getCwd: () => this._activeCwd(),
            });
            this._codeCwd = this._activeCwd();
            if (this._currentView === 'code-view') this._code.show();
            else this._code.hide();
        } catch (e) {
            console.warn('[code]', e);
            section.innerHTML = '<p class="code-view-msg">The code editor could not load. Reload the app and try again.</p>';
        } finally {
            this._codeLoading = false;
        }
    }

    // Follow tab switches (and cds) while nothing is unsaved; with unsaved
    // edits the panel keeps its project and offers the switch itself.
    _codeFollowCwd() {
        if (!this._code) return;
        const cwd = this._activeCwd();
        if (!cwd || cwd === this._codeCwd) return;
        // While it is on screen the panel follows the tab by itself.
        if (this._currentView === 'code-view') { this._codeCwd = cwd; return; }
        if (this._code.isDirty()) return;
        this._codeCwd = cwd;
        this._code.setRoot(cwd);
    }

    // Build an absolute /preview/ URL against the BACKEND origin (not the page
    // origin — the client may be served from Vercel or a cached SW, where a
    // relative /preview/ would 404 to the SoA landing page). Carry the session
    // token so the proxy is reachable from a remote device.
    _proxyUrl(path) {
        const base = (this.socket && this.socket.baseUrl)
            ? this.socket.baseUrl.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '')
            : location.origin;
        const tok = this.socket && this.socket.token;
        let url = base + path;
        if (tok) url += (url.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(tok);
        // This desktop's own unlock, for when iOS has dropped the cookie. The
        // frame URL never becomes a top-level history entry.
        const unlock = readUnlock(this._unlockOwnerFor(base));
        if (unlock) url += (url.includes('?') ? '&' : '?') + 'u=' + encodeURIComponent(unlock);
        return url;
    }

    // Turn a user string into a frame URL. Bare port (5555) or localhost:5555 /
    // 127.0.0.1:5555 → proxied through the backend; anything else → external URL.
    _resolveWebTarget(raw) {
        let u = (raw || '').trim();
        const lm = u.replace(/^https?:\/\//, '').match(/^(?:localhost|127\.0\.0\.1):(\d{1,5})(\/.*)?$/i);
        if (lm) return this._proxyUrl(`/preview/${lm[1]}${lm[2] || '/'}`);
        if (/^\d{1,5}$/.test(u)) return this._proxyUrl(`/preview/${u}/`);   // bare port → localhost
        return /^https?:\/\//.test(u) ? u : 'https://' + u;
    }

    async _refreshWebPorts() {
        if (!this._webPortSel) return;
        try {
            const base = (this.socket && this.socket.baseUrl)
                ? this.socket.baseUrl.replace(/^ws(s?):\/\//, 'http$1://') : '';
            const res = await fetch(base + '/api/ports', { credentials: 'include', cache: 'no-store' });
            if (!res.ok) return;
            const { data } = await res.json();
            const cur = this._webPortSel.value;
            const ports = (data && data.ports) || [];
            this._webPortSel.innerHTML = '<option value="">port…</option>' +
                ports.map(p => `<option value="${p.port}">:${p.port} ${escapeHtml(p.process || '')}</option>`).join('');
            if (cur) this._webPortSel.value = cur;
        } catch (_) { /* ports are best-effort */ }
    }

    _setStatus(state, text) {
        this._updateHistoryButton();
        this.statusDot.setAttribute('data-state', state);
        this.statusText.textContent = text;
        if (state === 'connected' && !this._diagTimer) {
            this._diagTimer = setInterval(() => this._updateDiagStatus(), 2000);
        }
    }

    _updateDiagStatus() {
        if (this.socket.state !== 'connected') {
            if (this._diagTimer) { clearInterval(this._diagTimer); this._diagTimer = null; }
            return;
        }
        const s = this._msgCounts.snapshot;
        const t = this._msgCounts['term-data'];
        this.statusText.textContent = `paired · S:${s} T:${t}`;
    }

    diag() {
        const age = this._lastMsgAt ? ((Date.now() - this._lastMsgAt) / 1000).toFixed(1) + 's ago' : 'never';
        return {
            socketState: this.socket.state,
            messages: { ...this._msgCounts },
            lastMessage: age,
            activeTab: this._activeTab,
            activeTabId: this._activeTabId,
            connectedDevices: this._connectedDevices,
            tabStates: Array.from(this._tabStates.entries()).map(([k, v]) => ({
                tab: k,
                lines: v.term ? v.term.lineCount() : 0,
            })),
            termChildNodes: this.termEl.childNodes.length,
        };
    }

    // ── On-screen diagnostics panel ──────────────────────────────────────
    // A phone has no console. This builds an always-available log/status panel
    // toggled by a floating "LOG" chip (bottom-left). It surfaces the build
    // marker (to detect stale cache), connection state, message counts, the
    // resolved activeTabId, per-tab buffered bytes (orphan detection), and a
    // live event log — everything needed to diagnose "screen stays blank".
    _buildDiagPanel() {
        const btn = document.createElement('button');
        btn.id = 'diag-toggle';
        btn.textContent = 'LOG';
        btn.setAttribute('aria-label', 'Diagnostics');
        // Sit in the top bar next to the brand name so it never overlaps the
        // bottom control bar. Falls back to floating if the brand isn't found.
        const brandHost = document.querySelector('#topbar .brand');

        const panel = document.createElement('div');
        panel.id = 'diag-panel';
        panel.hidden = true;
        panel.innerHTML =
            '<div class="diag-head">' +
              '<span class="diag-title">DIAGNOSTICS</span>' +
              '<span class="diag-build"></span>' +
              '<button class="diag-copy" type="button">COPY</button>' +
              '<button class="diag-close" type="button">×</button>' +
            '</div>' +
            '<pre class="diag-summary"></pre>' +
            '<div class="diag-log-h">EVENT LOG (newest first)</div>' +
            '<pre class="diag-log"></pre>';

        if (brandHost) brandHost.appendChild(btn); else document.body.appendChild(btn);
        document.body.appendChild(panel);

        this._diagPanel = panel;
        this._diagSummaryEl = panel.querySelector('.diag-summary');
        this._diagLogEl = panel.querySelector('.diag-log');
        panel.querySelector('.diag-build').textContent = MOBILE_BUILD;

        const toggle = () => {
            panel.hidden = !panel.hidden;
            if (!panel.hidden) {
                this._updateDiagPanel();
                this._diagPanelTimer = setInterval(() => this._updateDiagPanel(), 1000);
            } else if (this._diagPanelTimer) {
                clearInterval(this._diagPanelTimer); this._diagPanelTimer = null;
            }
        };
        btn.addEventListener('click', toggle);
        panel.querySelector('.diag-close').addEventListener('click', toggle);
        panel.querySelector('.diag-copy').addEventListener('click', () => {
            const text = this._diagSummaryEl.textContent + '\n\n' + this._diagLogEl.textContent;
            try { navigator.clipboard.writeText(text); } catch (_) {}
            const c = panel.querySelector('.diag-copy');
            c.textContent = 'COPIED'; setTimeout(() => { c.textContent = 'COPY'; }, 1200);
        });
        pushLog('diag panel ready · build ' + MOBILE_BUILD);
    }

    _updateDiagPanel() {
        if (!this._diagPanel || this._diagPanel.hidden) return;
        const d = this.diag();
        let endpoint = '(none)';
        try { endpoint = new URL(this.socket.baseUrl.replace(/^ws/, 'http')).host; } catch (_) {}
        const ctrl = (navigator.serviceWorker && navigator.serviceWorker.controller) ? 'yes' : 'no';
        const tabs = d.tabStates.map(t =>
            `#${t.tab}${t.tab === d.activeTabId ? '*' : ''} ln=${t.lines}`).join('  ') || '(none)';
        // One <div> per row (see _paintRows), so count rows, not newlines.
        const allLines = Array.from(this.termEl.children, r => r.textContent || '');
        const blank = allLines.filter(l => l.trim() === '').length;
        this._diagSummaryEl.textContent =
            `BUILD     ${MOBILE_BUILD}\n` +
            `PATH      ${location.pathname}   SW-ctrl: ${ctrl}\n` +
            `SOCKET    ${d.socketState}\n` +
            `ENDPOINT  ${endpoint}\n` +
            `MSGS      hello=${d.messages.hello||0} snap=${d.messages.snapshot||0} term=${d.messages['term-data']||0} notice=${d.messages.notice||0}\n` +
            `ACTIVE    tabIndex=${d.activeTab}  activeTabId=${d.activeTabId}\n` +
            `TABS      ${tabs}\n` +
            `LAST MSG  ${d.lastMessage}\n` +
            `TERMLINES ${allLines.length} (blank ${blank})   nodes=${d.termChildNodes}\n` +
            `DEVICES   ${d.connectedDevices}`;
        const log = getLogBuffer();
        const lines = [];
        for (let i = log.length - 1; i >= 0 && lines.length < 80; i--) {
            const e = log[i];
            const ts = new Date(e.t).toLocaleTimeString();
            lines.push(`${ts}  ${e.line}`);
        }
        this._diagLogEl.textContent = lines.join('\n');
    }

    // Debounced overlay: only raise RECONNECTING if we're STILL down after a
    // grace period. If the link comes back first (the common case for a tunnel
    // blip), _hideReconnect cancels the pending show and nothing ever flashes.
    _scheduleReconnect(text) {
        if (text) this._pendingReconnectText = text;
        // Already visible → just keep the subtext fresh, no re-arm needed.
        if (this.reconnectOverlay && !this.reconnectOverlay.hidden) {
            if (text) this.reconnectSub.textContent = text;
            return;
        }
        if (this._reconnectTimer) return;   // one pending show at a time
        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            // Reconciled? Only show if we haven't recovered in the meantime.
            if (!this.socket || this.socket.state !== SocketState.CONNECTED) {
                this._showReconnect(this._pendingReconnectText || 'reconnecting…');
            }
        }, RECONNECT_OVERLAY_DELAY_MS);
    }

    _showReconnect(text) {
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
        this.reconnectOverlay.hidden = false;
        if (text) this.reconnectSub.textContent = text;
        this._mountSavedLinks(document.getElementById('reconnect-saved'));
        this.reconnectRetry.hidden = false;
        // The way back in that needs neither the QR nor the old token: the
        // desktop's link + its pairing password (when the desktop allows it).
        if (this.reconnectPassword) this.reconnectPassword.hidden = false;
    }
    _hideReconnect() {
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
        this.reconnectOverlay.hidden = true;
        this.reconnectDiag.hidden = true;
        this.reconnectRetry.hidden = true;
        this.reconnectOpenBrowser.hidden = true;
        if (this.reconnectCloud) this.reconnectCloud.hidden = true;
        if (this.reconnectPassword) this.reconnectPassword.hidden = true;
    }

    _showDiagnosis(diag) {
        if (diag === Diagnosis.CONNECTED || diag === Diagnosis.NONE) {
            this.reconnectDiag.hidden = true;
            this.reconnectOpenBrowser.hidden = true;
            if (this.reconnectCloud) this.reconnectCloud.hidden = true;
            return;
        }
        // A real diagnosis (captive portal, server unreachable, offline) is a
        // persistent problem, not a blip — surface the overlay now rather than
        // waiting out the debounce.
        this._showReconnect();
        this.reconnectDiag.hidden = false;
        this.reconnectRetry.hidden = false;
        this.reconnectOpenBrowser.hidden = true;

        switch (diag) {
            case Diagnosis.CAPTIVE_PORTAL:
                this.reconnectDiag.textContent =
                    'WiFi login required — complete the WiFi sign-in page, then tap RETRY.';
                this.reconnectOpenBrowser.hidden = false;
                break;
            case Diagnosis.SERVER_UNREACHABLE: {
                const cloud = !!readCloudConfig();
                this.reconnectDiag.textContent =
                    'Desktop not reachable on this network. Public WiFi often blocks local connections — re-scan the PUB (tunnel) QR code from the desktop.'
                    + (cloud ? ' Or tap FIND MY DESKTOP to look up its current address with your account.' : '');
                if (this.reconnectCloud) this.reconnectCloud.hidden = !cloud;
                break;
            }
            case Diagnosis.NETWORK_OFFLINE:
                this.reconnectDiag.textContent =
                    'No internet connection. Connect to a network and tap RETRY.';
                break;
        }
    }

    _applyHello(data) {
        if (!data) return;
        for (const ts of this._tabStates.values()) ts.term.reset();
        for (const timer of this._detectTimers?.values() || []) clearTimeout(timer);
        this._detectTimers?.clear();
        this._detectAt?.clear();
        this._mobileStatus?.clear();
        // The detector writes data-status straight into the tab buttons, which
        // the strip's skip signature never sees; a full-state HELLO always rebuilds.
        this._tabsSig = null;
        // HELLO carries the full initial state: tabs, activeId, replay (scrollback)
        this._applySnapshot(data);
        // Replay scrollback for each tab so the terminal shows existing output
        const replay = data.replay || [];
        for (const r of replay) {
            if (r.id != null && r.data) {
                this._applyTerminalChunk({ id: r.id, data: r.data });
            }
        }
        // TermBuffer.onChange classifies each replay once its paint is parsed.
        this._refreshLiveViews();
    }

    // Switch the viewed tab OPTIMISTICALLY-LOCAL, then notify the server. A
    // mobile switch is a server round-trip, but we must NOT wait for the echo:
    // the server suppresses the echo snapshot when the session-global active tab
    // is already this id (e.g. the desktop is sitting on it), which would leave
    // the tap dead. Rendering locally also means no intent flag that could dangle
    // and later hijack an unrelated snapshot. We re-apply the last snapshot with
    // _activeTabId pre-set: its keep-path resolves activeId to our new id and
    // repaints tabs + terminal. Output for every tab is already buffered, so the
    // switched-to tab shows correct content immediately.
    _switchTabLocal(id) {
        this._saveHistory();
        this._voiceChat?.cancel();
        if (id !== this._activeTabId && this.chatInput) {
            if (!this._chatDrafts) this._chatDrafts = new Map();
            this._chatDrafts.set(this._activeTabId, this.chatInput.value);
            this.chatInput.value = this._chatDrafts.get(id) || '';
        }
        if (id == null) return;
        if (this._activeTabId !== id) this._markTabUsed(id, true);
        if (this._activeTabId !== id && this._snapshot) {
            this._activeTabId = id;
            this._applySnapshot(this._snapshot);
        }
        this.socket.sendInput('switch-tab', { id });
    }

    _applySnapshot(snap) {
        if (!snap) return;
        this._snapshot = snap;

        // Server sends: { tabs: [{id, title, cols, rows, exited}], activeId: N }
        // Normalize to the shape our renderer expects.
        const rawTabs = snap.tabs || [];
        if (reconcile(this._tabOrg, this._tabOrgKey(), rawTabs)) saveRecord(this._tabOrgStore, this._tabOrg);
        for (const [id, images] of this._chatAttachments?.drafts || []) {
            if (!rawTabs.some(t => t.id === id)) this._chatAttachments.remove(id, images);
        }
        for (const tab of rawTabs) {
            const key = this._history.key(this._historySource, tab);
            if (this._historyKeys.get(tab.id) === key) continue;
            if (this._historyKeys.has(tab.id)) this._chatAttachments?.remove(tab.id, this._chatAttachments.get(tab.id));
            const saved = this._history.get(this._historySource, tab);
            this._historyKeys.set(tab.id, key);
            this._chatThreads.set(tab.id, saved?.messages || []);
            this._chatDrafts.set(tab.id, saved?.draft || '');
            if (tab.id === this._activeTabId && this.chatInput) this.chatInput.value = saved?.draft || '';
        }
        // Per-device active-tab resolution.
        //
        // "Which tab this phone is viewing" is a CLIENT-LOCAL concept. The server
        // keeps one session-global active tab and re-stamps it into snap.activeId
        // on its 3s cwd poll, on device connect/disconnect, and on ANY device's
        // switch. If we adopted snap.activeId every time, another device switching
        // tabs would involuntarily yank this phone's view. So we adopt the server
        // activeId in only two cases:
        //   1. INITIAL load / manual resync — !this._hasReceivedSnapshot. Covers
        //      a fresh page and _resync() (which clears the flag); _applyHello()
        //      funnels through here before _hasReceivedSnapshot is set, so HELLO
        //      is covered. NOTE: a transparent auto-reconnect does NOT clear the
        //      flag, so it intentionally keeps this phone's current tab.
        //   2. THIS device just created a tab: _adoptNewTabIds holds the id set
        //      captured at new-tab time, and we adopt the activeId of the first
        //      snapshot naming an id NOT in that set (the genuinely new tab).
        //      Matching the NEW id rather than "any valid activeId" means a racing
        //      cwd-poll/device-count/foreign-switch snapshot carrying the
        //      old-but-still-valid activeId cannot burn the intent.
        // A user TAP is not handled here at all — _switchTabLocal sets the active
        // tab optimistically, so it works even when the server suppresses the echo
        // (it does when the session-global tab is already that id). For every
        // other snapshot we KEEP this._activeTabId, applying the close-active-tab
        // fallback only if the tab we're viewing vanished from the list.
        //
        // Defensive note (kept): snapshot broadcasts can carry activeId:0 or omit
        // it entirely. We only accept activeId when it names a real tab; otherwise
        // we keep the current tab so TERM_DATA frames keep matching _activeTabId
        // (mismatched frames buffer forever — blank screen).
        const idList = rawTabs.map(t => t.id);
        let activeId;
        if (!this._hasReceivedSnapshot) {
            this._adoptNewTabIds = null;
            const recent = this._history.records.find(r => rawTabs.some(t => this._history.key(this._historySource, t) === r.key));
            const savedTab = recent && rawTabs.find(t => this._history.key(this._historySource, t) === recent.key);
            activeId = savedTab ? savedTab.id : idList.includes(snap.activeId) ? snap.activeId
                : (idList.includes(this._activeTabId) ? this._activeTabId : (idList[0] || 0));
            this._rememberLink();
        } else if (this._adoptNewTabIds && idList.includes(snap.activeId) && !this._adoptNewTabIds.has(snap.activeId)) {
            this._adoptNewTabIds = null;
            activeId = snap.activeId;
        } else {
            // Keep the device-local active tab; fall back to the first tab only if
            // the one we were viewing is gone (e.g. it was just closed).
            activeId = idList.includes(this._activeTabId) ? this._activeTabId : (idList[0] || 0);
        }
        // A saved-connection tap's tab: taken from the first snapshot that has
        // tabs (a rehydrating desktop may send an empty one first), then gone.
        // Same id first — titles get renumbered, ids don't; a title stands in
        // only when that id is gone and the title is unique.
        const resume = this._takeResume(rawTabs);
        if (resume) {
            const byTitle = resume.tabTitle ? rawTabs.filter(t => String(t.title || '').slice(0, 120) === resume.tabTitle) : [];
            const wanted = rawTabs.find(t => t.id === resume.tabId) || (byTitle.length === 1 ? byTitle[0] : null);
            if (wanted) activeId = wanted.id;
        }
        // A fresh load does not land on a tab this device archived (it would
        // be missing from the strip) while any other tab is still on it.
        if (!this._hasReceivedSnapshot && isArchived(this._tabOrg, this._tabOrgKey(), activeId)) {
            const vis = idList.find(id => !isArchived(this._tabOrg, this._tabOrgKey(), id));
            if (vis != null) activeId = vis;
        }
        const tabs = rawTabs.map((t, i) => ({
            index: i,
            id: t.id,
            name: t.title || `TAB ${i + 1}`,
            active: t.id === activeId,
            status: t.exited ? 'exited' : null,
            cols: t.cols,
            rows: t.rows,
        }));

        const activeTab = tabs.find(t => t.active);
        const newActiveTab = activeTab ? activeTab.index : 0;
        if (this._hasReceivedSnapshot && newActiveTab !== this._activeTab) {
            sounds.play('tabSwitch');
        }
        // _switchTabLocal sets _activeTabId before applying a snapshot.
        // Compare with the tab we last displayed, including plain shells.
        if (!this._hasReceivedSnapshot || this._displayedTab !== activeId) {
            this._displayedTab = activeId;
            this._termHistory?.clear();
            this._userScrolledUp = this._paintHeld = this._termTouch = false;
            this._pullStart = null;
            this._updateTermJump();
        }
        this._hasReceivedSnapshot = true;
        if (this._activeTabId !== activeId && this.chatInput) {
            // Persist the outgoing tab's draft now: a debounced save still
            // pending would otherwise run after the swap, for the new tab.
            clearTimeout(this._draftSaveT);
            this._saveHistory();
            this._chatDrafts.set(this._activeTabId, this.chatInput.value);
            this.chatInput.value = this._chatDrafts.get(activeId) || '';
        }
        if (this._activeTabId !== activeId) this._markTabUsed(activeId, true);
        this._activeTab = newActiveTab;
        this._activeTabId = activeId;
        this._codeFollowCwd();
        if (this._linkId) this._links.setTab(this._linkId, rawTabs.find(t => t.id === activeId));
        pushLog(`snapshot: raw=${JSON.stringify(snap.activeId)} → resolved activeId=${activeId} tabs=[${idList.join(',')}]`);
        console.log('%c[app] snapshot activeId=' + activeId + ' (type: ' + typeof activeId + ')', 'color:#ff9');

        for (const t of tabs) {
            this._getTabState(t.id).term.setSize(t.cols, t.rows);
            this._sizeClaim.observe(t.id, t.cols, t.rows);
        }
        for (const [id, ts] of this._tabStates) {
            if (!tabs.some(t => t.id === id)) {
                ts.term.dispose();
                this._tabStates.delete(id);
                this._mobileStatus?.delete(id);
                this._detectAt?.delete(id);
                clearTimeout(this._detectTimers?.get(id));
                this._detectTimers?.delete(id);
            }
        }

        this._connectedDevices = snap.connectedDevices || 0;
        this._stripTabs = tabs;
        this._renderTabs(tabs);
        this._updateTabChip();
        if (this.tabsheetOverlay && this.tabsheetOverlay.classList.contains('open')) this._renderTabSheet();
        this._renderActiveTerminal();
        this._updateDeviceCount();
        // Keep the dashboard in sync with tab add/remove/switch when it's open.
        if (this._tilesTimer) this._renderTiles();
        // Follow the active tab's conversation when a conversation view is open.
        this._refreshLiveViews({ thread: true });
    }

    _renderTabs(tabs) {
        // Check for status transitions before re-rendering
        for (const t of tabs) {
            const prev = this._tabStatuses.get(t.id);
            if (prev !== undefined && prev !== t.status && t.status === 'input' && !this._meetMuted(t.id)) {
                this._showAgentToast(t.name || `TAB ${t.index + 1}`);
            }
            this._tabStatuses.set(t.id, t.status);
        }
        // Archived tabs stay off the strip; the rest follow the sort mode.
        const all = tabs;
        const order = this._tabOrgOrder(all.map(t => t.id));
        const byId = new Map(all.map(t => [t.id, t]));
        tabs = order.map(id => byId.get(id));
        this.tabsEl.classList.toggle('tabs-sorted', this._tabOrg.sort !== 'manual');
        const frag = document.createDocumentFragment();
        for (const t of tabs) {
            const el = document.createElement('button');
            el.type = 'button';
            el.className = 'tab' + (t.active ? ' active' : '');
            if (t.active) el.setAttribute('aria-current', 'true');
            el.dataset.tabIndex = String(t.index);
            el.dataset.tabId = String(t.id);
            // Prefer our locally-detected agent status (server sends none);
            // fall back to any status the snapshot happened to include.
            const mob = this._mobileStatus && this._mobileStatus.get(t.id);
            const status = mob ? cssStatus(mob) : (t.status || null);
            if (status) el.setAttribute('data-status', status);
            el.innerHTML = `<span class="tab-name">${escapeHtml(t.name)}</span>`;
            this._attachTabPointerHandlers(el, t);
            frag.appendChild(el);
        }

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'tab tab-add';
        addBtn.textContent = '+';
        addBtn.addEventListener('click', () => this._showNewTabChooser());
        frag.appendChild(addBtn);

        // Skip a rebuild that would produce the same strip — every snapshot
        // used to rebuild it, restarting each tab's status pulse. The live DOM
        // must still match (a cancelled drag can leave tabs reordered), so
        // its order and active tab are checked too.
        const sig = this._tabOrg.sort + '\u0003' + tabs.map(t => [t.id, t.index, t.name, t.active ? 1 : 0,
            (this._mobileStatus && this._mobileStatus.get(t.id)) || t.status || ''].join('\u0001')).join('\u0002');
        const live = Array.from(this.tabsEl.children, el => el.dataset.tabId || '+').join(',');
        const want = tabs.map(t => String(t.id)).concat('+').join(',');
        const liveActive = this.tabsEl.querySelector('.tab.active')?.dataset.tabId;
        const wantActive = tabs.find(t => t.active)?.id;
        if (sig === this._tabsSig && live === want && String(liveActive ?? '') === String(wantActive ?? '')) return;
        this._tabsSig = sig;
        this.tabsEl.innerHTML = '';
        this.tabsEl.appendChild(frag);
        // Bring the current tab into view when it changes (a switch from
        // another device, a resumed session) — not on every repaint, which
        // would fight the user scrolling the strip.
        const active = tabs.find(t => t.active);
        if (active && active.id !== this._tabsScrolledTo) {
            this._tabsScrolledTo = active.id;
            const el = this.tabsEl.querySelector('.tab.active');
            if (el) requestAnimationFrame(() => { try { el.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }); } catch (_) {} });
        }
    }

    /* ── Overflow actions sheet ── */

    _wireOverflow() {
        if (this.btnOverflow) this.btnOverflow.addEventListener('click', () => this._openOverflow());
        // Re-pair mid-session: the tunnel rotated or the token aged out, and
        // the terminal is there but dead. Same in-app camera as the welcome
        // screen, so it never bounces out to the system browser.
        const scanBtn = document.getElementById('btn-scan');
        if (scanBtn) scanBtn.addEventListener('click', () => {
            this._showWelcome('Scan the code on your computer again to reconnect this phone.');
            this._openScanner();
        });
        const reloadBtn = document.getElementById('btn-reload-app');
        if (reloadBtn) reloadBtn.addEventListener('click', () => this._reloadApp());
        if (this.overflowOverlay) {
            this.overflowOverlay.addEventListener('click', (e) => {
                if (e.target === this.overflowOverlay) this._closeOverflow();
            });
            const closeBtn = document.getElementById('overflow-close');
            if (closeBtn) closeBtn.addEventListener('click', () => this._closeOverflow());
            // Dismiss the sheet after any action button is tapped — the button's
            // own handler still runs (this is a bubbled listener), so e.g. tapping
            // Settings closes this sheet and opens the settings overlay.
            const grid = this.overflowOverlay.querySelector('.overflow-grid');
            if (grid) grid.addEventListener('click', (e) => {
                if (e.target.closest('.overflow-btn')) { this._closeOverflow(); return; }
                // The whole tile is the target, caption included — not just the
                // icon square in its middle.
                const tile = e.target.closest('.overflow-tile');
                const btn = tile && tile.querySelector('.overflow-btn');
                if (btn && !btn.disabled) btn.click();
            });
        }
    }

    _openOverflow() {
        if (this.overflowOverlay) this.overflowOverlay.classList.add('open');
    }

    // Reload app (⋯ sheet): a fresh UI without quitting the home-screen app.
    // Unlike Force reload in Settings this keeps the cache and every key in
    // storage (token, unlock, saved links, preferred door); it only asks the
    // service worker for an update, lets a new one take over, then reloads.
    async _reloadApp() {
        if (this._reloadingApp) return;
        if ((this._chatSending || this._chatAttachments?.drafts.size)
            && !confirm('A message or image is still being sent. Reload anyway?')) return;
        this._reloadingApp = true;
        this._voiceStatus?.('Reloading…');
        try { this._saveHistory(); } catch (_) {}
        try {
            const sw = navigator.serviceWorker;
            const reg = sw && !window.Capacitor ? await sw.getRegistration() : null;
            if (reg) {
                const wait = (ms) => new Promise(r => setTimeout(r, ms));
                await Promise.race([reg.update().catch(() => {}), wait(3000)]);
                const next = reg.waiting || reg.installing;
                if (next) {
                    // Let the new worker take over before reloading, or the
                    // reload is answered from the old worker's cache.
                    next.postMessage({ type: 'SKIP_WAITING' });
                    await Promise.race([new Promise(r => {
                        const done = () => { if (next.state === 'activated' || next.state === 'redundant') r(); };
                        next.addEventListener('statechange', done);
                        done();
                    }), wait(4000)]);
                }
            }
        } catch (_) {}
        location.reload();
    }

    _closeOverflow() {
        if (this.overflowOverlay) this.overflowOverlay.classList.remove('open');
    }

    /* ── Tab jump sheet ── */

    _wireTabSheet() {
        if (this.btnTabchip) this.btnTabchip.addEventListener('click', () => this._openTabSheet());
        if (this.tabsheetOverlay) {
            this.tabsheetOverlay.addEventListener('click', (e) => {
                if (e.target === this.tabsheetOverlay) this._closeTabSheet();
            });
            const closeBtn = document.getElementById('tabsheet-close');
            if (closeBtn) closeBtn.addEventListener('click', () => this._closeTabSheet());
        }
        if (this.tabsheetSearch) {
            this.tabsheetSearch.addEventListener('input', () => { this._tabsheetHi = 0; this._renderTabSheet(); });
            this.tabsheetSearch.addEventListener('keydown', (e) => this._onTabSheetKey(e));
        }
        const sort = document.getElementById('tabsheet-sort');
        if (sort) sort.addEventListener('click', (e) => {
            const b = e.target.closest('[data-sort]');
            if (b) this._setTabSort(b.dataset.sort);
        });
        // Hold re-sorts while a finger (or mouse) is on the strip, so a tab
        // never moves out from under it; catch up once it lets go.
        if (this.tabsEl) {
            const on = () => { this._tabsTouching = true; };
            const off = () => { if (!this._tabsTouching) return; this._tabsTouching = false; this._queueTabResort(); };
            this.tabsEl.addEventListener('pointerenter', on);
            this.tabsEl.addEventListener('pointerdown', on);
            this.tabsEl.addEventListener('pointerleave', off);
            this.tabsEl.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') off(); });
            this.tabsEl.addEventListener('pointercancel', off);
        }
    }

    /* ── Tab organizer: archive · sort (per-device view state) ── */

    // The daemon this page talks to — the same key the session history uses.
    _tabOrgKey() { return this._historySource || location.origin; }

    // Display order for `ids` (manual order in): archived tabs dropped, the
    // rest sorted. A computed order is kept for TAB_RESORT_MS, and while the
    // pointer is on the strip, unless a user action marked it stale.
    _tabOrgOrder(ids) {
        const key = this._tabOrgKey();
        const arch = archivedIds(this._tabOrg, key);
        const visible = ids.filter(id => !arch.has(String(id)));
        const mode = this._tabOrg.sort;
        if (mode === 'manual') { this._tabOrder = null; return visible; }
        const now = Date.now();
        const cached = this._tabOrder;
        if (cached && !this._tabOrderStale && (this._tabsTouching || now - this._tabOrderAt < TAB_RESORT_MS)) {
            const keep = cached.filter(id => visible.includes(id));
            return keep.concat(visible.filter(id => !keep.includes(id)));
        }
        this._tabOrder = sortIds(visible, mode, {
            activityOf: id => this._tabOutputAt.get(id) || 0,
            usedOf: id => lastUsed(this._tabOrg, key, id),
        });
        this._tabOrderAt = now;
        this._tabOrderStale = false;
        return this._tabOrder.slice();
    }

    // Background change (output, a tab used): repaint once the throttle
    // window is over and the pointer is off the strip.
    _queueTabResort() {
        if (this._tabOrg.sort === 'manual' || this._tabResortT) return;
        const wait = Math.max(250, TAB_RESORT_MS - (Date.now() - this._tabOrderAt));
        this._tabResortT = setTimeout(() => {
            this._tabResortT = null;
            if (this._tabsTouching) { this._queueTabResort(); return; }
            this._refreshTabView();
        }, wait);
    }

    // User action (sort mode, archive): re-sort now.
    _refreshTabView(fresh) {
        if (fresh) this._tabOrderStale = true;
        if (this._stripTabs) this._renderTabs(this._stripTabs);
        this._updateTabChip();
        if (this._tilesTimer) this._renderTiles();
        if (this.tabsheetOverlay && this.tabsheetOverlay.classList.contains('open')) this._renderTabSheet();
    }

    _setTabSort(mode) {
        if (!SORT_MODES.includes(mode) || mode === this._tabOrg.sort) return;
        this._tabOrg.sort = mode;
        saveRecord(this._tabOrgStore, this._tabOrg);
        this._refreshTabView(true);
    }

    // Last used: stamped on every switch and keystroke, saved at most every 5 s.
    // A switch is the user's own action, so it re-sorts at the next render
    // (both callers render right after) — unless a finger is on the strip,
    // then as soon as it lifts. Keystrokes stay on the background throttle.
    _markTabUsed(id, switched) {
        if (id == null) return;
        markUsed(this._tabOrg, this._tabOrgKey(), id);
        if (!this._tabOrgSaveT) {
            this._tabOrgSaveT = setTimeout(() => {
                this._tabOrgSaveT = null;
                saveRecord(this._tabOrgStore, this._tabOrg);
            }, 5000);
        }
        if (this._tabOrg.sort !== 'recent') return;
        if (switched && !this._tabsTouching) { this._tabOrderStale = true; return; }
        if (switched) this._tabOrderAt = 0;
        this._queueTabResort();
    }

    _archiveTab(id, on) {
        const tabs = (this._snapshot && this._snapshot.tabs) || [];
        const t = tabs.find(x => x.id === id);
        if (!t) return;
        const key = this._tabOrgKey();
        if (on && id === this._activeTabId) {
            // Step off the tab first: the next visible one, else the one before.
            const order = this._tabOrgOrder(tabs.map(x => x.id));
            const at = order.indexOf(id);
            const next = order[at + 1] ?? order[at - 1];
            if (next != null) this._switchTabLocal(next);
        }
        setArchived(this._tabOrg, key, { id, cwd: t.cwd, title: t.title }, on);
        saveRecord(this._tabOrgStore, this._tabOrg);
        this._refreshTabView(true);
        if (on) this._toast(`Archived ${t.title || 'tab'} — it keeps running`);
    }

    // Keep the top-bar chip showing the tab this phone is viewing (the active
    // pill often scrolls off the strip) plus the total count.
    _updateTabChip() {
        if (!this.btnTabchip) return;
        const tabs = (this._snapshot && this._snapshot.tabs) || [];
        if (this.tabchipName)  this.tabchipName.textContent = this._tabName(this._activeTabId) || '—';
        const shown = tabs.filter(t => !isArchived(this._tabOrg, this._tabOrgKey(), t.id)).length;
        if (this.tabchipCount) this.tabchipCount.textContent = shown ? String(shown) : '';
    }

    _openTabSheet() {
        if (!this.tabsheetOverlay) return;
        if (this.tabsheetSearch) this.tabsheetSearch.value = '';
        this._tabsheetHi = 0;
        this._renderTabSheet();
        this.tabsheetOverlay.classList.add('open');
    }

    _closeTabSheet() {
        if (this.tabsheetOverlay) this.tabsheetOverlay.classList.remove('open');
        try { if (this.tabsheetSearch) this.tabsheetSearch.blur(); } catch (_) {}
    }

    _renderTabSheet() {
        if (!this.tabsheetList) return;
        const tabs = (this._snapshot && this._snapshot.tabs) || [];
        const q = (this.tabsheetSearch && this.tabsheetSearch.value || '').trim();
        const key = this._tabOrgKey();
        const mode = this._tabOrg.sort;
        const sort = document.getElementById('tabsheet-sort');
        if (sort) for (const b of sort.querySelectorAll('[data-sort]')) {
            b.textContent = SORT_LABELS[b.dataset.sort] || b.textContent;
            b.setAttribute('aria-checked', b.dataset.sort === mode ? 'true' : 'false');
        }
        const hint = document.getElementById('tabsheet-hint');
        if (hint) hint.textContent = SORT_HINTS[mode] + (mode === 'manual' ? '' : '. Switch to Manual to drag.');
        const nameOf = (t) => t.title || `TAB ${tabs.indexOf(t) + 1}`;
        // Mark each searched word inside the name (the sheet's one accent).
        const words = q.toLowerCase().split(/\s+/).filter(w => w && !w.startsWith('#'));
        const mark = (name) => {
            if (!words.length) return escapeHtml(name);
            const low = name.toLowerCase(), on = new Array(name.length).fill(false);
            for (const w of words) for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + 1)) on.fill(true, i, i + w.length);
            let out = '', i = 0;
            while (i < name.length) {
                let j = i; while (j < name.length && on[j] === on[i]) j++;
                const part = escapeHtml(name.slice(i, j));
                out += on[i] ? `<mark>${part}</mark>` : part; i = j;
            }
            return out;
        };
        const hit = (t) => matches(q, { id: t.id, title: nameOf(t), cwd: t.cwd });
        const byId = new Map(tabs.map(t => [t.id, t]));
        const shown = this._tabOrgOrder(tabs.map(t => t.id)).map(id => byId.get(id)).filter(hit);
        const archived = tabs.filter(t => isArchived(this._tabOrg, key, t.id));
        const archShown = archived.filter(hit).sort((a, b) => archivedAt(this._tabOrg, key, b.id) - archivedAt(this._tabOrg, key, a.id));
        // Rows the keyboard can land on, in list order (Enter opens one).
        const targets = [];
        const open = (t) => () => {
            if (isArchived(this._tabOrg, key, t.id)) this._archiveTab(t.id, false);
            this._switchTabLocal(t.id);
            this._showView('terminal-view');
            this._closeTabSheet();
        };
        const frag = document.createDocumentFragment();
        for (const t of shown) {
            const name = nameOf(t);
            const mob = this._mobileStatus && this._mobileStatus.get(t.id);
            const status = mob ? cssStatus(mob) : (t.exited ? 'exited' : null);
            const pct = this._ctxPct && this._ctxPct.get(t.id);
            const item = document.createElement('div');
            item.className = 'tabsheet-item';
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'tabsheet-row' + (t.id === this._activeTabId ? ' active' : '');
            if (status) row.setAttribute('data-status', status);
            row.innerHTML =
                `<span class="tabsheet-dot"></span>` +
                `<span class="tabsheet-name">${mark(name)}</span>` +
                (pct != null ? `<span class="tabsheet-ctx">${pct}%</span>` : '') +
                (t.id === this._activeTabId ? `<span class="tabsheet-here">VIEWING</span>` : '');
            row.addEventListener('click', open(t));
            const arch = document.createElement('button');
            arch.type = 'button';
            arch.className = 'tabsheet-act';
            arch.textContent = 'Archive';
            arch.title = 'Hide this tab from the strip. It keeps running — restore it any time.';
            arch.setAttribute('aria-label', `Archive ${name}`);
            arch.addEventListener('click', (e) => { e.stopPropagation(); this._archiveTab(t.id, true); });
            item.append(row, arch);
            frag.appendChild(item);
            targets.push({ el: row, open: open(t) });
        }
        if (!shown.length && !archShown.length) {
            const empty = document.createElement('div');
            empty.className = 'tabsheet-empty';
            empty.textContent = q ? `No tabs match \u201c${q}\u201d` : (archived.length ? 'Every tab is archived.' : 'No open tabs.');
            frag.appendChild(empty);
        }
        if (archShown.length) {
            const head = document.createElement('div');
            head.className = 'tabsheet-section';
            head.textContent = `Archived (${archived.length})`;
            frag.appendChild(head);
            for (const t of archShown) {
                const name = nameOf(t);
                const item = document.createElement('div');
                item.className = 'tabsheet-item archived';
                const when = agoText(archivedAt(this._tabOrg, key, t.id));
                // A button like the live rows (same type styling, dot, focus);
                // tapping it opens the tab, as Open does.
                const mob = this._mobileStatus && this._mobileStatus.get(t.id);
                const status = mob ? cssStatus(mob) : (t.exited ? 'exited' : null);
                const label = document.createElement('button');
                label.type = 'button';
                label.className = 'tabsheet-row';
                if (status) label.setAttribute('data-status', status);
                label.addEventListener('click', open(t));
                label.innerHTML =
                    `<span class="tabsheet-dot"></span>` +
                    `<span class="tabsheet-name">${mark(name)}</span>` +
                    (when ? `<span class="tabsheet-ctx">${escapeHtml(when)}</span>` : '');
                const restore = document.createElement('button');
                restore.type = 'button';
                restore.className = 'tabsheet-act';
                restore.textContent = 'Restore';
                restore.title = 'Put this tab back on the strip.';
                restore.setAttribute('aria-label', `Restore ${name}`);
                restore.addEventListener('click', () => this._archiveTab(t.id, false));
                item.append(label, restore);
                frag.appendChild(item);
                targets.push({ el: label, open: open(t) });
            }
        }
        this._tabsheetTargets = targets;
        this._tabsheetHi = Math.min(this._tabsheetHi || 0, Math.max(0, targets.length - 1));
        if (q && targets[this._tabsheetHi]) targets[this._tabsheetHi].el.classList.add('kb-hi');
        this.tabsheetList.innerHTML = '';
        this.tabsheetList.appendChild(frag);
    }

    // Search box keys: Enter opens the highlighted match (the first by
    // default), ArrowUp/ArrowDown move the highlight, Escape closes.
    _onTabSheetKey(e) {
        const targets = this._tabsheetTargets || [];
        if (e.key === 'Escape') { e.preventDefault(); this._closeTabSheet(); return; }
        if (e.key === 'Enter') {
            const t = targets[this._tabsheetHi || 0];
            if (t) { e.preventDefault(); t.open(); }
            return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' || !targets.length) return;
        e.preventDefault();
        const n = targets.length;
        this._tabsheetHi = ((this._tabsheetHi || 0) + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        targets.forEach((t, i) => t.el.classList.toggle('kb-hi', i === this._tabsheetHi));
        try { targets[this._tabsheetHi].el.scrollIntoView({ block: 'nearest' }); } catch (_) {}
    }

    _renderActiveTerminal() {
        if (this._currentView !== 'terminal-view' || document.hidden) return;
        this._updateHistoryButton();
        // Repaint the active tab's grid buffer (e.g. after a tab switch or a
        // snapshot). Content lives in each tab's TermBuffer; here we just render
        // whichever is active and fit the font.
        const activeTab = this._snapshot && this._snapshot.tabs
            ? this._snapshot.tabs.find(t => t.id === this._activeTabId)
            : null;
        if (activeTab && activeTab.cols) this._fitTerminalFont(activeTab.cols);
        const ts = this._getTabState(this._activeTabId);
        if (activeTab && activeTab.rows) ts.term.setRows(activeTab.rows);
        this._renderActive();
    }

    _updateDeviceCount() {
        const count = this._connectedDevices || 0;
        if (count > 1) {
            this.statusText.textContent = `paired · ${count} devices`;
        }
    }

    // Unified pointer state machine for each tab:
    //   tap                      → switch-tab
    //   hold ~280ms + drag       → reorder (see _beginTabDrag)
    //   hold ~500ms stationary   → open menu
    _attachTabPointerHandlers(el, tab) {
        const DRAG_ARM_MS = 280;
        const MENU_MS = 500;
        const MOVE_THRESHOLD = 8;
        const state = { startX: 0, startY: 0, armed: false, dragging: false, cancelled: false, didMenu: false };
        let armTimer = null, menuTimer = null;
        const clearTimers = () => {
            if (armTimer) { clearTimeout(armTimer); armTimer = null; }
            if (menuTimer) { clearTimeout(menuTimer); menuTimer = null; }
        };

        el.addEventListener('pointerdown', (e) => {
            if (e.button != null && e.button !== 0) return;
            state.startX = e.clientX;
            state.startY = e.clientY;
            state.armed = false;
            state.dragging = false;
            state.cancelled = false;
            state.didMenu = false;
            clearTimers();
            armTimer = setTimeout(() => {
                if (state.cancelled || state.dragging) return;
                state.armed = true;
                el.classList.add('tab-armed');
                try { if (navigator.vibrate) navigator.vibrate(8); } catch (_) {}
            }, DRAG_ARM_MS);
            menuTimer = setTimeout(() => {
                if (state.dragging || state.cancelled) return;
                state.didMenu = true;
                el.classList.remove('tab-armed');
                this._showTabMenu(tab, el);
            }, MENU_MS);
        });

        el.addEventListener('pointermove', (e) => {
            if (state.cancelled || state.dragging) return;
            const moved = Math.hypot(e.clientX - state.startX, e.clientY - state.startY) > MOVE_THRESHOLD;
            if (!moved) return;
            // Activity / Last used order is computed, so there is nothing to
            // drag into: the gesture pans the strip (the sheet says so).
            if (!state.armed || this._tabOrg.sort !== 'manual') {
                el.classList.remove('tab-armed');
                state.armed = false;
                // Moved before the drag-arm fired — treat as a scroll gesture
                // and let the strip pan horizontally.
                clearTimers();
                state.cancelled = true;
                return;
            }
            state.dragging = true;
            clearTimers();
            el.classList.remove('tab-armed');
            this._beginTabDrag(el, tab, e, state);
        });

        const endTap = (e) => {
            if (!state.dragging && !state.cancelled && !state.didMenu && !state.armed) {
                // User tapped this tab on THIS device — switch optimistically
                // (a mobile switch is a server round-trip whose echo may be
                // suppressed when another device already sits on this tab).
                this._switchTabLocal(tab.id);
            } else if (state.armed && !state.dragging && !state.didMenu) {
                el.classList.remove('tab-armed');
                this._showTabMenu(tab, el);
                if (e && e.preventDefault) e.preventDefault();
            }
            clearTimers();
            if (!state.dragging) el.classList.remove('tab-armed');
            state.cancelled = true;
        };
        el.addEventListener('pointerup', endTap);
        el.addEventListener('pointercancel', () => {
            clearTimers();
            el.classList.remove('tab-armed');
            state.cancelled = true;
        });
    }

    // Drag-reorder implementation. Browser-tab feel: the picked-up tab floats
    // under the finger; neighbors slide live as you move; on release we send
    // `move-tab` to the desktop, which authoritatively reorders its strip and
    // the next snapshot confirms the new order.
    _beginTabDrag(srcEl, tab, startEvent, state) {
        const strip = this.tabsEl;
        if (!strip) return;

        const startRect = srcEl.getBoundingClientRect();
        const grabOffsetX = startEvent.clientX - startRect.left;
        const ghost = srcEl.cloneNode(true);
        ghost.classList.add('tab-ghost');
        ghost.style.width = `${startRect.width}px`;
        ghost.style.height = `${startRect.height}px`;
        ghost.style.left = `${startRect.left}px`;
        ghost.style.top = `${startRect.top}px`;
        document.body.appendChild(ghost);
        srcEl.classList.add('tab-dragging');

        // Prevent the horizontal strip from scroll-panning while we drag.
        const prevOverflow = strip.style.overflowX;
        strip.style.overflowX = 'hidden';

        let finalBeforeId = null;
        const tabSelector = '.tab:not(.tab-add):not(.tab-dragging)';

        const update = (clientX, clientY) => {
            ghost.style.left = `${clientX - grabOffsetX}px`;
            ghost.style.top = `${startRect.top}px`;

            // Find the tab (or + button) the finger is over within the strip.
            const siblings = Array.from(strip.querySelectorAll(tabSelector));
            const addBtn = strip.querySelector('.tab-add');
            let placeBefore = null; // DOM node to insertBefore(); null = append at end
            for (const sib of siblings) {
                const r = sib.getBoundingClientRect();
                const mid = r.left + r.width / 2;
                if (clientX < mid) { placeBefore = sib; break; }
            }
            if (!placeBefore && addBtn) placeBefore = addBtn;

            if (placeBefore && placeBefore !== srcEl.nextSibling) {
                strip.insertBefore(srcEl, placeBefore);
            }

            // Auto-scroll the strip when the finger nears either edge.
            const sr = strip.getBoundingClientRect();
            const EDGE = 40;
            if (clientX < sr.left + EDGE) strip.scrollLeft -= 8;
            else if (clientX > sr.right - EDGE) strip.scrollLeft += 8;
        };

        const move = (e) => {
            e.preventDefault();
            update(e.clientX, e.clientY);
        };
        const end = (e) => {
            document.removeEventListener('pointermove', move, { capture: true });
            document.removeEventListener('pointerup', end, { capture: true });
            document.removeEventListener('pointercancel', end, { capture: true });

            ghost.remove();
            srcEl.classList.remove('tab-dragging');
            strip.style.overflowX = prevOverflow;

            // Compute neighbor id for the move-tab payload: the tab now to
            // the right of src (skipping the + button). -1 means "append".
            let after = srcEl.nextElementSibling;
            while (after && after.classList.contains('tab-add')) after = after.nextElementSibling;
            let finalBeforeId;
            if (after && after.dataset.tabId != null) {
                finalBeforeId = parseInt(after.dataset.tabId, 10);
            } else {
                finalBeforeId = -1;
            }

            // Only send if the position actually changed since pickup.
            const originalNext = srcEl.dataset.origNextId;
            if (String(finalBeforeId) !== originalNext) {
                this.socket.sendInput('move-tab', { id: tab.id, before: finalBeforeId });
            }
            delete srcEl.dataset.origNextId;
            state.cancelled = true;
        };

        // Record the neighbor id at pickup time so we can skip no-op sends.
        let origNext = srcEl.nextElementSibling;
        while (origNext && origNext.classList.contains('tab-add')) origNext = origNext.nextElementSibling;
        srcEl.dataset.origNextId = String(
            (origNext && origNext.dataset.tabId != null) ? parseInt(origNext.dataset.tabId, 10) : -1
        );

        document.addEventListener('pointermove', move, { capture: true, passive: false });
        document.addEventListener('pointerup', end, { capture: true });
        document.addEventListener('pointercancel', end, { capture: true });

        // Apply the initial position using the pointerdown event that triggered us.
        update(startEvent.clientX, startEvent.clientY);
    }

    _showTabMenu(tab, anchorEl) {
        this._dismissTabMenu();
        const menu = document.createElement('div');
        menu.className = 'tab-menu';

        const rect = anchorEl.getBoundingClientRect();
        menu.style.left = `${rect.left}px`;
        menu.style.top = `${rect.bottom + 4}px`;

        const resyncBtn = document.createElement('button');
        resyncBtn.textContent = 'RESYNC';
        resyncBtn.addEventListener('click', () => {
            this._dismissTabMenu();
            this._resync();
        });

        const renameBtn = document.createElement('button');
        renameBtn.textContent = 'RENAME';
        renameBtn.addEventListener('click', () => {
            this._dismissTabMenu();
            const name = prompt('Tab name:', tab.name || '');
            if (name !== null) this.socket.sendInput('rename-tab', { id: tab.id, title: name });
        });

        const closeBtn = document.createElement('button');
        closeBtn.textContent = 'CLOSE';
        closeBtn.addEventListener('click', () => {
            this._dismissTabMenu();
            if (confirm(`Close ${tab.name || 'this tab'}?`)) {
                this.socket.sendInput('close-tab', { id: tab.id });
            }
        });

        menu.appendChild(resyncBtn);
        menu.appendChild(renameBtn);
        menu.appendChild(closeBtn);
        document.body.appendChild(menu);
        this._tabMenu = menu;

        const dismiss = (e) => {
            if (!menu.contains(e.target)) {
                this._dismissTabMenu();
                document.removeEventListener('pointerdown', dismiss);
            }
        };
        requestAnimationFrame(() => document.addEventListener('pointerdown', dismiss));
    }

    _dismissTabMenu() {
        if (this._tabMenu) {
            this._tabMenu.remove();
            this._tabMenu = null;
        }
    }

    _resync() {
        this._termHistory?.clear();
        for (const ts of this._tabStates.values()) ts.term.dispose();
        this._tabStates.clear();
        this._hasReceivedSnapshot = false;
        this._adoptNewTabIds = null;
        this.termEl.innerHTML = '';
        this.socket.send('request', { what: 'snapshot' });
    }

    _renderTerminalSnapshot(term) {
        const ts = this._getTabState(this._activeTabId);
        ts.term.reset();
        ts.term.setSize(term.cols, term.rows);
        ts.term.write(term.screen || term.recent || '');
        this._renderActive();
        this._fitTerminalFont(term.cols);
        this._scrollTermBottom();
    }

    _applyTerminalChunk(payload) {
        if (!payload || typeof payload.data !== 'string') return;
        // Server sends { id: tabId, data: "..." }. Feed every tab's grid buffer
        // immediately (cheap, no DOM) so switching tabs shows correct state and
        // no frame is ever lost; only the active tab triggers a re-render.
        const tabId = payload.id ?? this._activeTabId;
        const ts = this._getTabState(tabId);
        ts.term.write(payload.data);
        this._tabOutputAt.set(tabId, Date.now());
        if (this._tabOrg.sort === 'activity') this._queueTabResort();
    }

    // Classify a tab's current screen at most every 250 ms (500 ms for tabs
    // that are not on screen), with one trailing pass so the final state is
    // never missed, even on a large replay.
    _queueDetect(id) {
        if (!this._detectAt) { this._detectAt = new Map(); this._detectTimers = new Map(); }
        const gap = id === this._activeTabId ? 250 : 500;
        const wait = gap - (Date.now() - (this._detectAt.get(id) || 0));
        if (wait > 0) {
            if (!this._detectTimers.has(id)) {
                this._detectTimers.set(id, setTimeout(() => {
                    this._detectTimers.delete(id);
                    this._runDetect(id);
                }, wait));
            }
            return;
        }
        this._runDetect(id);
    }

    _runDetect(id) {
        const ts = this._tabStates.get(id);
        if (!ts) return;                          // tab closed meanwhile
        this._detectAt.set(id, Date.now());
        if (!this._mobileStatus) this._mobileStatus = new Map();
        const cur = this._mobileStatus.get(id);
        const screen = screenText(ts.term.term);
        if (id === this._activeTabId) this._updateHistoryButton(screen);
        const next = classifyAgent(screen, cur);
        if (next && next !== cur) {
            this._mobileStatus.set(id, next);
            this._setTabStatusDom(id, next);
            // Initial classification after reconnect is not a new alert.
            if (cur && next === 'attention' && !this._meetMuted(id)) this._showAgentToast(this._tabName(id));
            this._refreshLiveViews({ tabId: id });
        }
        this._scanCtx(id);
    }

    _setTabStatusDom(id, status) {
        const css = cssStatus(status);
        const el = this.tabsEl && this.tabsEl.querySelector(`[data-tab-id="${id}"]`);
        if (!el) return;
        if (css) el.setAttribute('data-status', css);
        else el.removeAttribute('data-status');
    }

    // Read the tab's rendered screen for Claude's context % and record it.
    _scanCtx(id) {
        const ts = this._tabStates.get(id);
        if (!ts || !ts.term) return;
        const pct = extractCtxPct(ts.term.recentText(40));
        if (pct == null || this._ctxPct.get(id) === pct) return;
        this._ctxPct.set(id, pct);
        this._refreshLiveViews({ tabId: id });
    }

    _tabName(id) {
        const t = this._snapshot && this._snapshot.tabs && this._snapshot.tabs.find(x => x.id === id);
        return (t && t.title) || `TAB ${id}`;
    }

    _getTabState(id) {
        if (!this._tabStates.has(id)) {
            this._tabStates.set(id, { term: new TermBuffer({ rows: this._screenRows || 24,
                onChange: () => {
                    const ts = this._tabStates.get(id);
                    if (!ts) return;
                    if (id === this._activeTabId && !this._historyTimer) {
                        this._historyTimer = setTimeout(() => { this._historyTimer = null; this._saveHistory(); }, 1000);
                    }
                    // Classify the current screen, not stale redraw bytes.
                    this._queueDetect(id);
                    if (id === this._activeTabId) this._renderChatFeedback();
                    if (id === this._activeTabId && !this._flushScheduled) {
                        this._flushScheduled = true;
                        requestAnimationFrame(() => this._renderActive());
                    }
                },
            }) });
        }
        return this._tabStates.get(id);
    }

    // Re-render the active tab's grid buffer into the DOM. Coalesced via rAF so
    // a burst of frames produces at most one paint per animation frame.
    _termSelected() {
        const sel = document.getSelection();
        return !!(sel && !sel.isCollapsed && sel.rangeCount && this.termEl.contains(sel.getRangeAt(0).commonAncestorContainer));
    }

    _renderActive() {
        this._flushScheduled = false;
        if (this._activeTabId == null || this._currentView !== 'terminal-view' || document.hidden) return;
        if (this._termSelected()) { this._paintHeld = true; return; }
        // Hold the iOS reading position even when new output rolls the oldest
        // rows out of the grid. The parser stays live until we catch up.
        if (this._termHistory?.node || (this._ios ? this._termTouch || this._userScrolledUp
            : this._termTouch && this._userScrolledUp)) {
            this._paintHeld = true;
            return;
        }
        const ts = this._getTabState(this._activeTabId);
        const stayBottom = !this._userScrolledUp;
        const el = this.termEl;
        const prevTop = el.scrollTop;
        this._paintRows(el, ts.term.toHtml().split('\n'));
        this._pdfAction.refresh();
        // scrollTop tops out at scrollHeight - clientHeight, so compare against
        // that, or every paint while following the tail would still write it.
        const top = stayBottom ? Math.max(0, el.scrollHeight - el.clientHeight) : prevTop;
        if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
    }

    // One <div> per terminal row, and only the rows whose HTML changed are
    // rewritten. Replacing all 400 rows of innerHTML for every spinner tick was
    // the single biggest cost on a phone (measured at 4x CPU throttle: frames
    // over 33 ms while streaming 35/s -> 1-5/s). A row that scrolled off the
    // top is a shift, so the rows below are moved, not re-parsed. Any other
    // writer of termEl (a reset, a resync) empties it, and the length check
    // then rebuilds from scratch, so the cache can never paint stale rows.
    // A blank row is a <br>: exactly one line tall, as a blank line in the old
    // <pre> text was, so spacing and copied text are unchanged.
    _paintRows(el, rows) {
        let prev = this._termRows;
        if (!prev || el.childElementCount !== prev.length) {
            el.textContent = '';
            prev = [];
        }
        if (prev.length === rows.length && prev.length > 8 && prev[0] !== rows[0]) {
            for (let k = 1; k < 64 && k + 2 < prev.length; k++) {
                if (prev[k] === rows[0] && prev[k + 1] === rows[1] && prev[k + 2] === rows[2]) {
                    for (let i = 0; i < k; i++) el.firstElementChild.remove();
                    prev = prev.slice(k);
                    break;
                }
            }
        }
        const kids = el.children;
        for (let i = 0; i < rows.length; i++) {
            const html = rows[i] || '<br>';
            if (i < prev.length) {
                if (prev[i] !== rows[i]) kids[i].innerHTML = html;
            } else {
                const d = document.createElement('div');
                d.innerHTML = html;
                el.appendChild(d);
            }
        }
        while (el.childElementCount > rows.length) el.lastElementChild.remove();
        this._termRows = rows;
    }

    _returnToLive() {
        this._termHistory?.clear();
        this._termTouch = false;
        this._userScrolledUp = false;
        if (this._paintHeld && !this._termSelected()) { this._paintHeld = false; this._renderActive(); }
        this._scrollTermBottom();
        this._updateTermJump();
    }

    _scrollTermBottom() {
        // One pending scroll is enough: every caller wants the same end state.
        if (this._scrollBottomPending) return;
        this._scrollBottomPending = true;
        requestAnimationFrame(() => {
            this._scrollBottomPending = false;
            if (this._termHistory?.node || (this._ios && (this._termTouch || this._userScrolledUp))) return;
            this.termEl.scrollTop = this.termEl.scrollHeight;
        });
    }

    // Show the "↓ latest" pill only while the user is scrolled up AND looking at
    // the terminal. Snapping back to bottom fires a scroll event that clears it.
    _updateTermJump() {
        if (!this.termJump) return;
        const show = !!this._userScrolledUp && this._currentView === 'terminal-view';
        this.termJump.classList.toggle('visible', show);
    }

    _isAtBottom() {
        const el = this.termEl;
        return (el.scrollHeight - el.scrollTop - el.clientHeight) < 10;
    }

    // The terminal's text width and the monospace advance per px of font size
    // (monospace ⇒ width scales linearly with font-size), or null.
    _termMetrics() {
        const cs = getComputedStyle(this.termEl);
        // Every keystroke calls this (_claimSize), and the probe below forces a
        // full layout — while streaming, a layout of the whole dirty terminal.
        // The answer only changes when the terminal's box or its font does, so
        // it is cached and dropped by a ResizeObserver on #term, a web-font
        // load, or a different font family (a theme switch).
        const font = cs.fontFamily;
        const c = this._metricCache;
        if (c && c.font === font) return c.m;
        const availW = this.termEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        if (availW <= 0) return null;
        const REF = 16;
        const probe = document.createElement('span');
        probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font:' + REF + 'px/' + 1.45 + ' ' + cs.fontFamily;
        probe.textContent = 'M';
        document.body.appendChild(probe);
        const charWAtRef = probe.offsetWidth;
        document.body.removeChild(probe);
        if (charWAtRef <= 0) return null;
        const m = { availW, charWPerPx: charWAtRef / REF };
        if (this._metricWatch()) this._metricCache = { font, m };
        return m;
    }

    // Arms the invalidators for _termMetrics' cache once; false (no caching)
    // where ResizeObserver is missing, so such a browser measures every time
    // exactly as before.
    _metricWatch() {
        if (this._metricWatching != null) return this._metricWatching;
        if (typeof ResizeObserver !== 'function') return (this._metricWatching = false);
        const drop = () => { this._metricCache = null; };
        try {
            new ResizeObserver(drop).observe(this.termEl);
            document.fonts?.addEventListener?.('loadingdone', drop);
            window.addEventListener('resize', drop);
            this._metricWatching = true;
        } catch (_) { this._metricWatching = false; }
        return this._metricWatching;
    }

    // Input is going into the active tab: ask for the columns this screen can
    // show at its readable font size (the floor × the user's font scale).
    _claimSize() {
        if (!this._sizeClaim || this._activeTabId == null) return;
        const m = this._termMetrics();
        const cols = m ? colsThatFit(m.availW, m.charWPerPx, this._minFontSize * (this._fontScale || 1)) : 0;
        this._sizeClaim.activity(this._activeTabId, cols);
    }

    _fitTerminalFont(cols) {
        if (cols && cols > 0) this._termCols = cols;

        const m = this._termMetrics();
        if (!m) return;
        const { availW, charWPerPx } = m;

        // The phone mostly VIEWS the desktop's grid: it shrinks its own font so
        // the desktop's `cols` fit, down to a readable floor (wider content pans).
        // While you type here it claims a grid of its own (_claimSize), and the
        // daemon's term-size brings `cols` down to what this screen shows.
        const targetCols = this._termCols || 80;
        let fontSize = availW / (targetCols * charWPerPx);
        fontSize = Math.max(this._minFontSize, Math.min(this._maxFontSize, fontSize));
        // Apply the user's font preference on top of the auto-fit, then clamp to
        // an absolute safety range so an extreme value can't make it unusable.
        fontSize = fontSize * (this._fontScale || 1);
        fontSize = Math.max(4, Math.min(48, fontSize));

        this.termEl.style.fontSize = fontSize + 'px';
    }

    _renderWidgets(widgets, host) {
        const cards = [];
        if (host && host.name) {
            cards.push(card('HOST', host.name, host.platform ? host.platform.toUpperCase() : ''));
        }
        if (widgets.clock) {
            const t = new Date(widgets.clock.time);
            const hh = String(t.getHours()).padStart(2, '0');
            const mm = String(t.getMinutes()).padStart(2, '0');
            const ss = String(t.getSeconds()).padStart(2, '0');
            cards.push(card('CLOCK', `${hh}:${mm}:${ss}`, t.toDateString()));
        }
        if (widgets.cpu) {
            cards.push(meterCard('CPU', widgets.cpu.usagePct));
        }
        if (widgets.ram) {
            cards.push(meterCard('MEMORY', widgets.ram.usagePct));
        }
        if (widgets.net) {
            const inbps  = formatRate(widgets.net.rx_sec || widgets.net.rxBytesPerSec);
            const outbps = formatRate(widgets.net.tx_sec || widgets.net.txBytesPerSec);
            cards.push(card('NETWORK', `${inbps} ↓ · ${outbps} ↑`, ''));
        }
        if (widgets.deviceStatus) {
            const ds = widgets.deviceStatus;
            const batLabel = ds.battery ? ds.battery.label : 'N/A';
            const netLabel = ds.network || '—';
            const cpuLabel = ds.cpuTemp != null ? ds.cpuTemp + '°C' : 'N/A';
            const gpuLabel = ds.gpuTemp != null ? ds.gpuTemp + '°C' : 'N/A';
            cards.push(card('DEVICE STATUS',
                `${batLabel} · ${netLabel}`,
                `CPU ${cpuLabel}  GPU ${gpuLabel}`
            ));
        }
        this.widgetsEl.innerHTML = cards.join('') || `<div class="w-card"><h2>No data yet</h2><div class="w-meta">Waiting for the desktop to push state…</div></div>`;
    }

    _showNotice({ level, text }) {
        if (!text) return;
        const colour = level === 'error' ? '\x1b[91m' : (level === 'warn' ? '\x1b[93m' : '\x1b[92m');
        this._applyTerminalChunk({ data: `\r\n${colour}[${(level || 'info').toUpperCase()}] ${text}\x1b[0m\r\n` });
    }

    // Generic brief toast (reuses the agent-toast element).
    _toast(msg, ms = 2500) {
        const toast = document.getElementById('agent-toast');
        if (!toast) return;
        clearTimeout(this._toastTimer);
        toast.textContent = msg;
        toast.classList.add('visible');
        this._toastTimer = setTimeout(() => toast.classList.remove('visible'), ms);
    }

    _showAgentToast(tabName) {
        const toast = document.getElementById('agent-toast');
        if (!toast) return;
        clearTimeout(this._toastTimer);
        toast.textContent = `Tab ${tabName} needs your attention.`;
        toast.classList.add('visible');
        this._toastTimer = setTimeout(() => toast.classList.remove('visible'), 4000);
        if ('vibrate' in navigator) try { navigator.vibrate([80, 40, 80]); } catch (_) {}
    }

    _showFatal(text) {
        document.getElementById('app').innerHTML = `
            <div style="padding:32px;text-align:center;color:var(--err);font-size:14px;letter-spacing:.18em;">
                <div style="font-size:18px;margin-bottom:14px;color:var(--fg);">SESSION REQUIRED</div>
                <div>${escapeHtml(text)}</div>
            </div>`;
    }
}

// The /m/ welcome's viewfinder drawing: a schematic (window, sidebar strip,
// its Mobile link label, a QR block), not a screenshot of the app.
const WELCOME_VF_ART = `<svg class="welcome-vf-art" viewBox="0 0 320 200" focusable="false">
    <rect class="vf-line" x="28" y="18" width="264" height="164" rx="10"/>
    <path class="vf-line" d="M108 18v164"/>
    <path class="vf-faint" d="M44 40h44M44 54h34M44 68h40"/>
    <text class="vf-label" x="44" y="96">Mobile link</text>
    <g transform="translate(44 106)">
        <rect class="vf-qr-bg" width="52" height="52" rx="4"/>
        <path class="vf-qr-ink" d="M6 6h14v14H6zM32 6h14v14H32zM6 32h14v14H6zM10 10v6h6v-6zM36 10v6h6v-6zM10 36v6h6v-6zM24 6h4v4h-4zM24 14h4v8h-4zM26 26h6v4h-6zM34 26h4v4h-4zM42 26h4v6h-4zM24 34h4v4h-4zM32 32h6v6h-6zM40 38h6v4h-6zM26 42h4v4h-4zM34 42h4v4h-4z"/>
    </g>
    <path class="vf-faint" d="M124 44h96M124 60h132M124 76h72M124 92h112M124 108h56"/>
</svg>`;

function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
        { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]
    ));
}

// Pull Claude Code's context % out of recent terminal text. Mirrors the desktop
// detector: scan lines bottom-up, try several phrasings (used / remaining /
// custom bar-gauge statuslines). Returns a 0–100 integer or null.
function extractCtxPct(text) {
    if (!text) return null;
    const clamp = n => Math.min(100, Math.max(0, Math.round(n)));
    const lines = String(text).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const t = lines[i];
        if (!t || t.indexOf('%') === -1) continue;
        let m;
        if ((m = t.match(/(\d{1,3})\s*%\s*context\s*used/i)))                  return clamp(+m[1]);
        if ((m = t.match(/context\s*used\s*[:\-]?\s*(\d{1,3})\s*%/i)))          return clamp(+m[1]);
        if ((m = t.match(/context\s+is\s+(\d{1,3})\s*%/i)))                    return clamp(+m[1]);
        if ((m = t.match(/(\d{1,3})\s*%\s+(?:left\s+)?until\s+auto-?compact/i))) return clamp(100 - +m[1]);
        if ((m = t.match(/(?:left|remaining)\s+until\s+auto-?compact\s*[:\-]?\s*(\d{1,3})\s*%/i))) return clamp(100 - +m[1]);
        if ((m = t.match(/context\s+left\s*[:\-]?\s*(\d{1,3})\s*%/i)))          return clamp(100 - +m[1]);
        if ((m = t.match(/(\d{1,3})\s*%\s+context\s+(?:left|remaining)/i)))     return clamp(100 - +m[1]);
        if ((m = t.match(/context\s+low\s*\(\s*(\d{1,3})\s*%/i)))              return clamp(100 - +m[1]);
        if (/context/i.test(t) && (m = t.match(/[█▓▒░]\s*(\d{1,3})\s*%/)))      return clamp(+m[1]);
        if ((m = t.match(/[█▓▒░]{3,}\s*(\d{1,3})\s*%/)))                       return clamp(+m[1]);
        if ((m = t.match(/context[^%\d]{0,24}?(\d{1,3})\s*%/i)))               return clamp(+m[1]);
    }
    return null;
}

function ctxColor(pct) {
    return pct >= 80 ? '#ff5555' : pct >= 50 ? '#f1c40f' : '#2ecc71';
}

function card(title, value, meta) {
    return `<div class="w-card"><h2>${escapeHtml(title)}</h2><div class="w-value">${escapeHtml(value)}</div>${meta ? `<div class="w-meta">${escapeHtml(meta)}</div>` : ''}</div>`;
}

function meterCard(title, pct) {
    const v = Math.max(0, Math.min(100, Number(pct) || 0));
    return `<div class="w-card">
        <h2>${escapeHtml(title)}</h2>
        <div class="w-value">${v.toFixed(0)}%</div>
        <div class="w-bar"><span style="width:${v}%"></span></div>
    </div>`;
}

function formatRate(bps) {
    if (!Number.isFinite(bps)) return '—';
    if (bps < 1024) return `${bps.toFixed(0)} B/s`;
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
    return `${(bps / 1024 / 1024).toFixed(2)} MB/s`;
}

window.addEventListener('DOMContentLoaded', () => {
    window._app = new App();
    // What's new: the once-per-release note card and ⋯ → What's new. It lives
    // beside the desktop's assets (same origin as this page) and waits on its
    // own until the welcome and reconnect screens are gone. Lazy and guarded:
    // offline, or in the native shell without /assets/, it simply never shows.
    import('/assets/whatsNew.js')
        .then(m => m.mountWhatsNew({ layout: 'phone' }))
        .catch(() => { document.getElementById('btn-whats-new')?.closest('.overflow-tile')?.remove(); });
    // Cache the shell relative to its own root, including the /m/ deployment.
    // Skip the SW inside the native shell: Capacitor already serves the assets
    // from the app bundle (offline works without it) and registering a SW on the
    // capacitor:// scheme is unreliable. window.Capacitor is injected by the
    // native runtime and is undefined on the plain web build.
    if ('serviceWorker' in navigator && !window.Capacitor) {
        const hadController = !!navigator.serviceWorker.controller;
        const scope = location.pathname.startsWith('/m') ? '/m/' : '/';
        navigator.serviceWorker.register(scope + 'sw.js', { scope }).catch(() => {});
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (window._app?._chatSending || window._app?._chatAttachments?.drafts.size) {
                window._app._voiceStatus('Update ready. Finish sending your message and images, then reload.');
                return;
            }
            if (hadController) { window._app?._saveHistory(); location.reload(); }
        });
    }
    checkVersionMatch();
});

async function checkVersionMatch() {
    try {
        const app = window._app;
        const backend = (app && app.socket && app.socket.baseUrl)
            ? app.socket.baseUrl.replace(/^ws(s?):\/\//, 'http$1://')
            : location.origin;
        const versionUrl = location.pathname.startsWith('/m/') ? 'version.json' : '/version.json';
        const [mobileRes, desktopRes] = await Promise.allSettled([
            fetch(versionUrl, { cache: 'no-store' }),
            fetch(backend + '/api/ping', { cache: 'no-store' }),
        ]);
        if (mobileRes.status !== 'fulfilled' || !mobileRes.value.ok) return;
        if (desktopRes.status !== 'fulfilled' || !desktopRes.value.ok) return;
        const mobile = await mobileRes.value.json();
        const desktop = await desktopRes.value.json();
        if (!mobile.version || !desktop.desktopVersion) return;
        const a = mobile.version.split('.').slice(0, 2).join('.');
        const b = desktop.desktopVersion.split('.').slice(0, 2).join('.');
        if (a === b) return;
        showVersionMismatchBanner(mobile.version, desktop.desktopVersion);
    } catch (_) { /* silent */ }
}

function showVersionMismatchBanner(mobileVersion, desktopVersion) {
    const el = document.createElement('div');
    el.textContent = `VERSION MISMATCH — mobile ${mobileVersion} · desktop ${desktopVersion}. Please update both to the same release.`;
    el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;padding:8px 12px;background:#3a0a0a;color:#ffb3b3;font:12px/1.4 monospace;text-align:center;border-bottom:1px solid #ff5d6f;letter-spacing:.08em;';
    document.body.appendChild(el);
}

/* ── NOTES — the notepad view ────────────────────────────────────────────────
   The phone side of the same store the desktop rail's NOTES tab uses
   (/api/notes → notes.json + lastgood + bak ring + notes.md in the state dir,
   plus a copy inside every Time Machine snapshot). Apple-Notes-shaped: list →
   editor, first line is the title, `[ ] `/`[x] ` lines are todos you tap to
   toggle. The editor is a textarea with an aligned backdrop painting the boxes
   — the textarea keeps the caret and the truth. */
const NOTES_BOX_RE = /^(\s*)\[( |x)\] ?/;

class SoaNotes {
    constructor(app) {
        this.app = app;
        this.notes = [];
        this.openId = null;
        this._dirty = false;
        this._saveTimer = null;
        this.$list = document.getElementById('notes-list');
        this.$listScreen = document.getElementById('notes-list-screen');
        this.$editScreen = document.getElementById('notes-edit-screen');
        this.$search = document.getElementById('notes-search');
        this.$ta = document.getElementById('notes-ta');
        this.$bd = document.getElementById('notes-bd');
        this.$pin = document.getElementById('notes-pin');
        this.$del = document.getElementById('notes-del');
        this.$dot = document.getElementById('notes-savedot');

        document.getElementById('notes-new').addEventListener('click', () => this._create());
        document.getElementById('notes-back').addEventListener('click', () => this._close());
        document.getElementById('notes-box').addEventListener('click', () => { this._makeChecklist(); this.$ta.focus(); });
        this.$pin.addEventListener('click', () => this._togglePin());
        this.$del.addEventListener('click', () => this._delete());
        this.$search.addEventListener('input', () => this._renderList());
        this.$ta.addEventListener('input', () => this._onInput());
        this.$ta.addEventListener('scroll', () => { this.$bd.scrollTop = this.$ta.scrollTop; });
        this.$ta.addEventListener('click', () => this._onTap());
        this.$ta.addEventListener('keydown', (e) => this._onKey(e));
        this.$ta.addEventListener('blur', () => this._flush());
        document.addEventListener('visibilitychange', () => { if (document.hidden) this._flush(); });
        window.addEventListener('pagehide', () => this._flush());
    }

    _url(path) {
        const s = this.app.socket;
        const base = (s && s.baseUrl) ? s.baseUrl.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '') : '';
        const tok = s && s.token;
        return base + path + (tok ? (path.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(tok) : '');
    }

    async _req(path, { method = 'GET', body } = {}) {
        const res = await fetch(this._url(path), {
            method, credentials: 'include', cache: 'no-store',
            headers: body ? { 'content-type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
        });
        if (!res.ok) throw new Error(String(res.status));
        return res.json();
    }

    onShow() { if (!this.openId) this.refresh(); }
    onHide() { this._flush(); }

    async refresh() {
        try {
            const d = await this._req('/api/notes');
            this.notes = Array.isArray(d.notes) ? d.notes : [];
            if (!this.openId) this._renderList();
        } catch (_) {}
    }

    _title(text) {
        const line = (text || '').split('\n').find(l => l.trim().length);
        return line ? (line.replace(NOTES_BOX_RE, '').trim().slice(0, 80) || 'New note') : 'New note';
    }

    _meta(text) {
        let total = 0, done = 0, sawTitle = false, snippet = '';
        for (const l of (text || '').split('\n')) {
            const m = l.match(NOTES_BOX_RE);
            if (m) { total++; if (m[2] === 'x') done++; }
            if (!sawTitle && l.trim().length) { sawTitle = true; continue; }
            if (sawTitle && !snippet && l.trim().length) snippet = l.replace(NOTES_BOX_RE, '').trim();
        }
        return { total, done, snippet: snippet.slice(0, 120) };
    }

    _ago(ms) {
        if (!ms) return '';
        const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
        if (s < 60) return 'now';
        if (s < 3600) return Math.round(s / 60) + 'm';
        if (s < 86400) return Math.round(s / 3600) + 'h';
        return Math.round(s / 86400) + 'd';
    }

    _renderList() {
        const q = (this.$search.value || '').trim().toLowerCase();
        const rows = this.notes.filter(n => !q || (n.text || '').toLowerCase().includes(q));
        this.$list.replaceChildren();
        if (!rows.length) {
            const p = document.createElement('p');
            p.className = 'notes-empty';
            p.textContent = q ? 'no matches' : 'no notes yet — press + NEW';
            this.$list.appendChild(p);
            return;
        }
        for (const n of rows) {
            const meta = this._meta(n.text);
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'notes-row' + (n.pinned ? ' pinned' : '');
            const t = document.createElement('span');
            t.className = 'notes-row-t';
            t.textContent = (n.pinned ? '▸ ' : '') + this._title(n.text);
            b.appendChild(t);
            if (meta.snippet) {
                const sn = document.createElement('span');
                sn.className = 'notes-row-s';
                sn.textContent = meta.snippet;
                b.appendChild(sn);
            }
            const m = document.createElement('span');
            m.className = 'notes-row-m';
            m.textContent = this._ago(n.updatedAt) + (meta.total ? ` · ☑ ${meta.done}/${meta.total}` : '');
            b.appendChild(m);
            b.addEventListener('click', () => this._open(n.id));
            this.$list.appendChild(b);
        }
    }

    _paint() {
        const frag = document.createDocumentFragment();
        const lines = this.$ta.value.split('\n');
        lines.forEach((line, i) => {
            const m = line.match(NOTES_BOX_RE);
            if (m) {
                const row = document.createElement('span');
                row.className = 'notes-l ' + (m[2] === 'x' ? 'notes-done' : 'notes-todo');
                const box = document.createElement('span');
                box.className = 'notes-boxg';
                box.textContent = m[1] + '[' + m[2] + ']';
                row.appendChild(box);
                row.appendChild(document.createTextNode(line.slice(m[1].length + 3)));
                frag.appendChild(row);
            } else {
                frag.appendChild(document.createTextNode(line));
            }
            if (i < lines.length - 1) frag.appendChild(document.createTextNode('\n'));
        });
        frag.appendChild(document.createTextNode('\n'));
        this.$bd.replaceChildren(frag);
        this.$bd.scrollTop = this.$ta.scrollTop;
    }

    _note() { return this.notes.find(n => n.id === this.openId) || null; }

    _open(id) {
        this._flush();
        this.openId = id;
        const n = this._note();
        this.$ta.value = n ? (n.text || '') : '';
        this._paint();
        this.$pin.textContent = n && n.pinned ? '▾ unpin' : '▴ pin';
        this.$del.classList.remove('armed');
        this.$del.textContent = '×';
        this.$dot.className = 'notes-savedot';
        this.$listScreen.hidden = true;
        this.$editScreen.hidden = false;
    }

    _close() {
        this._flush();
        this.openId = null;
        this.$editScreen.hidden = true;
        this.$listScreen.hidden = false;
        this.refresh();
    }

    async _create() {
        try {
            const d = await this._req('/api/notes', { method: 'POST', body: { text: '' } });
            if (d && d.note) { this.notes.unshift(d.note); this._open(d.note.id); this.$ta.focus(); }
        } catch (_) {}
    }

    _onInput() {
        this._paint();
        this._dirty = true;
        this.$dot.className = 'notes-savedot dirty';
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => this._flush(), 600);
    }

    _onTap() {
        const t = this.$ta.value, pos = this.$ta.selectionStart;
        const start = t.lastIndexOf('\n', pos - 1) + 1;
        let end = t.indexOf('\n', start);
        if (end < 0) end = t.length;
        const line = t.slice(start, end);
        const m = line.match(NOTES_BOX_RE);
        if (!m || (pos - start) > m[1].length + 4) return;
        const flipped = m[1] + '[' + (m[2] === 'x' ? ' ' : 'x') + '] ' + line.slice(m[0].length);
        this.$ta.value = t.slice(0, start) + flipped + t.slice(end);
        this.$ta.setSelectionRange(pos, pos);
        this._onInput();
    }

    _onKey(e) {
        if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
        const t = this.$ta.value, pos = this.$ta.selectionStart;
        const start = t.lastIndexOf('\n', pos - 1) + 1;
        const line = t.slice(start, pos);
        const m = line.match(NOTES_BOX_RE);
        if (!m) return;
        e.preventDefault();
        if (!line.slice(m[0].length).trim()) {
            this.$ta.value = t.slice(0, start) + t.slice(pos);
            this.$ta.setSelectionRange(start, start);
        } else {
            const ins = '\n' + m[1] + '[ ] ';
            this.$ta.value = t.slice(0, pos) + ins + t.slice(this.$ta.selectionEnd);
            const p = pos + ins.length;
            this.$ta.setSelectionRange(p, p);
        }
        this._onInput();
    }

    _makeChecklist() {
        const t = this.$ta.value, pos = this.$ta.selectionStart;
        const start = t.lastIndexOf('\n', pos - 1) + 1;
        let end = t.indexOf('\n', start);
        if (end < 0) end = t.length;
        const line = t.slice(start, end);
        const m = line.match(NOTES_BOX_RE);
        const next = m ? line.replace(NOTES_BOX_RE, '$1') : '[ ] ' + line;
        this.$ta.value = t.slice(0, start) + next + t.slice(end);
        const p = start + next.length;
        this.$ta.setSelectionRange(p, p);
        this._onInput();
    }

    async _togglePin() {
        const n = this._note();
        if (!n) return;
        n.pinned = !n.pinned;
        this.$pin.textContent = n.pinned ? '▾ unpin' : '▴ pin';
        try { await this._req('/api/notes', { method: 'POST', body: { id: n.id, pinned: n.pinned } }); } catch (_) {}
    }

    _delete() {
        if (!this.$del.classList.contains('armed')) {
            this.$del.classList.add('armed');
            this.$del.textContent = 'sure?';
            setTimeout(() => { this.$del.classList.remove('armed'); this.$del.textContent = '×'; }, 2500);
            return;
        }
        const id = this.openId;
        this.notes = this.notes.filter(n => n.id !== id);
        this.openId = null;
        this._dirty = false;
        this.$editScreen.hidden = true;
        this.$listScreen.hidden = false;
        this._renderList();
        this._req('/api/notes/' + encodeURIComponent(id), { method: 'DELETE' }).catch(() => {});
    }

    async _flush() {
        clearTimeout(this._saveTimer);
        this._saveTimer = null;
        if (!this._dirty || !this.openId) return;
        this._dirty = false;
        const n = this._note();
        if (n) n.text = this.$ta.value;
        try {
            await this._req('/api/notes', { method: 'POST', body: { id: this.openId, text: this.$ta.value } });
            this.$dot.className = 'notes-savedot';
        } catch (_) {
            this._dirty = true;
            this.$dot.className = 'notes-savedot err';
        }
    }
}
