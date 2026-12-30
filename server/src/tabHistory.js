/**
 * tabHistory.js — a RENDERED history per tab, so a browser reload replays
 * what the user could scroll back to, not the last few seconds of bytes.
 *
 * The replay buffer used to be the raw PTY byte stream (a 256 KiB ring per
 * tab). That is the right thing for catching up a socket that dropped for a
 * moment, and the wrong thing for a reload: an agent TUI repaints its screen
 * many times a second, so at the measured ~20 KB/s a ring of 256 KiB holds
 * roughly the last thirteen seconds — and every line that had scrolled off
 * the screen before that is gone. Measured on the live fleet on 2026-09-28:
 * the busiest tabs' rings were ~2,000 cursor-up sequences deep and held no
 * history at all.
 *
 * This keeps a headless xterm per tab (the same emulator the browser runs)
 * fed with every byte the PTY emits. Its buffer IS the history: repaints
 * overwrite in place exactly as they do on screen, and what scrolled off
 * stays in scrollback up to HISTORY_LINES rows. A snapshot serialises that
 * buffer back into a byte stream — text with its colours and attributes,
 * wrapped rows re-joined so they reflow, the cursor and the terminal modes
 * restored at the end — which a fresh browser terminal replays in one write.
 *
 * Two details keep the snapshot exact rather than approximately right:
 *
 *   - xterm parses asynchronously. Bytes handed to write() may not be in the
 *     buffer yet when a snapshot is taken, so the still-unparsed chunks are
 *     appended verbatim after the serialised screen: the client applies them
 *     to precisely the state they were meant for, and no byte is seen twice.
 *   - Cursor visibility and SGR mouse encoding are not exposed by the buffer
 *     API, so they are tracked from the stream itself (DECSET/DECRST 25 and
 *     1006) and re-emitted.
 *
 * Memory is the price: ~12 bytes per cell, so 3,000 rows × 160 cols ≈ 6 MB
 * per tab. SOA_WEB_HISTORY_LINES tunes it; SOA_WEB_HISTORY_LINES=0 turns the
 * feature off and falls back to the raw ring.
 */

let Terminal = null;
try { ({ Terminal } = require('@xterm/headless')); } catch (_) { Terminal = null; }

const HISTORY_LINES = (() => {
    const n = parseInt(process.env.SOA_WEB_HISTORY_LINES || '3000', 10);
    return Number.isFinite(n) && n >= 0 ? n : 3000;
})();
const DEC_MODE_RE = /\x1b\[\?([0-9;]+)([hl])/g;

class TabHistory {
    /** null when the headless emulator is unavailable or history is disabled. */
    static create({ cols, rows, lines = HISTORY_LINES } = {}) {
        if (!Terminal || !lines) return null;
        try { return new TabHistory({ cols, rows, lines }); } catch (_) { return null; }
    }

    constructor({ cols, rows, lines }) {
        this.term = new Terminal({
            cols: Math.max(2, cols | 0 || 80),
            rows: Math.max(1, rows | 0 || 24),
            scrollback: lines,
            allowProposedApi: true,
        });
        this.lines = lines;
        this._unparsed = [];        // chunks handed to write() whose callback has not fired
        this.cursorHidden = false;  // DECTCEM (?25)
        this.sgrMouse = false;      // ?1006
        this.bytes = 0;
        this.disposed = false;
    }

    get parsing() { return this._unparsed.length > 0; }

    feed(data) {
        if (this.disposed || typeof data !== 'string' || !data.length) return;
        this.bytes += data.length;
        this._trackModes(data);
        const chunk = { data };
        this._unparsed.push(chunk);
        try {
            this.term.write(data, () => {
                const i = this._unparsed.indexOf(chunk);
                if (i !== -1) this._unparsed.splice(i, 1);
            });
        } catch (_) {
            // xterm refuses writes past its discard watermark (50 MB pending).
            // Drop the chunk from the tail list too, or it would replay twice
            // once the emulator catches up on nothing.
            const i = this._unparsed.indexOf(chunk);
            if (i !== -1) this._unparsed.splice(i, 1);
        }
    }

    _trackModes(data) {
        if (data.indexOf('\x1b[?') === -1) return;
        DEC_MODE_RE.lastIndex = 0;
        let m;
        while ((m = DEC_MODE_RE.exec(data))) {
            const on = m[2] === 'h';
            for (const p of m[1].split(';')) {
                if (p === '25') this.cursorHidden = !on;
                else if (p === '1006') this.sgrMouse = on;
            }
        }
    }

    resize(cols, rows) {
        if (this.disposed) return;
        try { this.term.resize(Math.max(2, cols | 0), Math.max(1, rows | 0)); } catch (_) {}
    }

    /**
     * The history as a byte stream a fresh terminal can replay.
     * maxLines caps rows from the top (the newest are kept); maxBytes trims
     * whole leading rows once the result would exceed it.
     */
    snapshot({ maxLines = Infinity, maxBytes = Infinity } = {}) {
        if (this.disposed || !this.bytes) return '';   // never written → nothing to replay
        let out;
        try { out = serialize(this.term, { maxLines, cursorHidden: this.cursorHidden, sgrMouse: this.sgrMouse }); }
        catch (_) { return this._unparsed.map(c => c.data).join(''); }
        if (out.length > maxBytes) {
            const cut = out.indexOf('\r\n', out.length - maxBytes);
            out = cut === -1 ? '' : '\x1b[0m' + out.slice(cut + 2);
        }
        for (const c of this._unparsed) out += c.data;
        return out;
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this._unparsed = [];
        try { this.term.dispose(); } catch (_) {}
    }
}

// ── serialiser ────────────────────────────────────────────────────────────
function sgrFor(cell) {
    const p = [];
    if (cell.isBold()) p.push(1);
    if (cell.isDim()) p.push(2);
    if (cell.isItalic()) p.push(3);
    if (cell.isUnderline()) p.push(4);
    if (cell.isBlink()) p.push(5);
    if (cell.isInverse()) p.push(7);
    if (cell.isInvisible()) p.push(8);
    if (cell.isStrikethrough()) p.push(9);
    if (cell.isFgPalette()) {
        const c = cell.getFgColor();
        p.push(c < 8 ? 30 + c : c < 16 ? 90 + (c - 8) : `38;5;${c}`);
    } else if (cell.isFgRGB()) {
        const c = cell.getFgColor();
        p.push(`38;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`);
    }
    if (cell.isBgPalette()) {
        const c = cell.getBgColor();
        p.push(c < 8 ? 40 + c : c < 16 ? 100 + (c - 8) : `48;5;${c}`);
    } else if (cell.isBgRGB()) {
        const c = cell.getBgColor();
        p.push(`48;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`);
    }
    return p.length ? `\x1b[${p.join(';')}m` : '';
}

function serializeBuffer(buf, cols, { maxLines }) {
    const cell = buf.getNullCell();
    // Rows below the last one with content (and below the cursor) are just
    // the empty bottom of the screen: leave them out, so an idle shell with a
    // prompt on row 1 serialises to one line, not a page of blanks.
    let total = 0;
    for (let y = buf.length - 1; y >= 0; y--) {
        const line = buf.getLine(y);
        if (line && line.translateToString(true).length) { total = y + 1; break; }
    }
    total = Math.max(total, Math.min(buf.length, buf.baseY + buf.cursorY + 1));
    const start = Math.max(0, total - (Number.isFinite(maxLines) ? maxLines : total));
    const parts = [];
    let sgr = '';   // SGR currently in effect in the emitted stream
    for (let y = start; y < total; y++) {
        const line = buf.getLine(y);
        if (!line) continue;
        const nextWrapped = y + 1 < total && buf.getLine(y + 1) && buf.getLine(y + 1).isWrapped;
        // Trim trailing blank default-attribute cells, but never on a row that
        // continues onto the next one: the wrap only happens if the row is full.
        let end = cols;
        if (!nextWrapped) {
            end = 0;
            for (let x = cols - 1; x >= 0; x--) {
                line.getCell(x, cell);
                const chars = cell.getChars();
                if ((chars !== '' && chars !== ' ') || !cell.isBgDefault() || cell.isUnderline() || cell.isInverse() || cell.isStrikethrough()) { end = x + 1; break; }
            }
        }
        let row = '';
        for (let x = 0; x < end; x++) {
            line.getCell(x, cell);
            if (cell.getWidth() === 0) continue;        // right half of a wide glyph
            const want = sgrFor(cell);
            if (want !== sgr) { row += (want ? '\x1b[0m' + want : '\x1b[0m'); sgr = want; }
            const chars = cell.getChars();
            row += chars === '' ? ' ' : chars;
        }
        parts.push(row);
        if (!nextWrapped && y + 1 < total) parts.push('\r\n');
    }
    if (sgr) parts.push('\x1b[0m');
    return parts.join('');
}

function serialize(term, { maxLines, cursorHidden, sgrMouse }) {
    const cols = term.cols;
    const active = term.buffer.active;
    const normal = term.buffer.normal;
    // Everything starts from a known state: the client brackets the replay
    // with RIS, but a snapshot fed into a live terminal must reset itself.
    let out = '\x1b[0m\x1b[?25h';
    out += serializeBuffer(normal, cols, { maxLines });
    if (active.type === 'alternate') {
        out += '\x1b[?1049h\x1b[H\x1b[2J';
        out += serializeBuffer(active, cols, { maxLines: term.rows });
    }
    out += `\x1b[${active.cursorY + 1};${active.cursorX + 1}H`;
    // Modes the buffer cannot express, so the client's input path behaves as
    // the TUI expects (mouse reports, bracketed paste, cursor keys).
    const m = term.modes || {};
    if (m.applicationCursorKeysMode) out += '\x1b[?1h';
    if (m.applicationKeypadMode) out += '\x1b=';
    if (m.bracketedPasteMode) out += '\x1b[?2004h';
    const mouse = { x10: '\x1b[?9h', vt200: '\x1b[?1000h', drag: '\x1b[?1002h', any: '\x1b[?1003h' }[m.mouseTrackingMode];
    if (mouse) out += mouse;
    if (sgrMouse) out += '\x1b[?1006h';
    if (cursorHidden) out += '\x1b[?25l';
    return out;
}

module.exports = { TabHistory, serialize, HISTORY_LINES, available: !!Terminal };
