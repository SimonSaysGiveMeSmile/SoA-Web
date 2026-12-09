/**
 * SoA-Web Protocol
 *
 * Wire format shared by the server and the browser client. Frames are JSON over
 * WebSocket with the shape:
 *
 *   { v: 1, t: <type>, d: <payload>, id?: <correlation id> }
 *
 * This file is copied to both the server and the browser bundle at boot so the
 * two sides never drift.
 */

const PROTOCOL_VERSION = 1;

const MSG = Object.freeze({
    HELLO:      'hello',
    REPLAY:     'replay',
    SNAPSHOT:   'snapshot',
    TERM_DATA:  'term-data',
    TERM_BATCH: 'term-batch', // {items:[{id,data}]} — many tabs' output coalesced into ONE frame
    TERM_SIZE:  'term-size',  // {id,cols,rows} — the AUTHORITATIVE pty geometry for a tab
    TERM_EXIT:  'term-exit',
    NOTICE:     'notice',
    PONG:       'pong',
    BYE:        'bye',
    TTS:        'tts',
    BROWSER_FRAME: 'browser-frame',
    DESKTOP_FRAME: 'desktop-frame',
    DESKTOP_STATUS: 'desktop-status',
    MANAGER:    'manager',
    TAB_MEM:    'tab-mem',   // {mem:{[id]:bytes}} — per-tab process-tree RSS, pushed every ~10s
    TAB_AGENTS: 'tab-agents', // {agents:{[id]:n}} — running background subagents per tab, ~4s (see agentTasks.js)
    MEETING:    'meeting',   // {room, msgs:[…]} — group-meeting transcript delta, pushed as it is said

    AUTH:       'auth',
    INPUT:      'input',
    PING:       'ping',
    REQUEST:    'request',
});

const INPUT_KIND = Object.freeze({
    TERM_KEYS:      'term-keys',
    TERM_RESIZE:    'term-resize',
    SWITCH_TAB:     'switch-tab',
    NEW_TAB:        'new-tab',
    CLOSE_TAB:      'close-tab',
    MOVE_TAB:       'move-tab',
    RENAME_TAB:     'rename-tab',
    RESTORE_TAB:    'restore-tab',
    HOTKEY:         'hotkey',
    SHELL_COMMAND:  'shell-command',
    SET_TITLE:      'set-title',
    CTX_REPORT:     'ctx-report',
    BROWSER_SUBSCRIBE:   'browser-subscribe',
    BROWSER_UNSUBSCRIBE: 'browser-unsubscribe',
    BROWSER_CLICK:       'browser-click',
    DESKTOP_START:       'desktop-start',
    DESKTOP_STOP:        'desktop-stop',
    DESKTOP_SUBSCRIBE:   'desktop-subscribe',
    DESKTOP_UNSUBSCRIBE: 'desktop-unsubscribe',
    DESKTOP_STATUS:      'desktop-status',
    DESKTOP_RESTART:     'desktop-restart',
    WINDOW_CONTROL:      'window-control',
    CLIENT_CAPS:         'client-caps',   // {caps:{termBatch:true}} — what this socket can decode
});

function frame(type, data, id) {
    const f = { v: PROTOCOL_VERSION, t: type, d: data == null ? {} : data };
    if (id) f.id = id;
    return JSON.stringify(f);
}

function parse(raw) {
    try {
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== 'object' || typeof obj.t !== 'string') return null;
        if (obj.v && obj.v !== PROTOCOL_VERSION) return null;
        return obj;
    } catch (_) {
        return null;
    }
}

module.exports = { PROTOCOL_VERSION, MSG, INPUT_KIND, frame, parse };
