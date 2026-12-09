/** Read-only xterm parser with a touch-friendly HTML surface. */
import { Terminal } from './vendor/xterm-headless.mjs';
import { escHtml, spanFor, palette256 } from './ansi.js';

export class TermBuffer {
    constructor({ rows = 24, cols = 80, maxRows = 600, onChange = () => {} } = {}) {
        this.term = new Terminal({ rows: dimension(rows, 24, 200), cols: dimension(cols, 80, 512),
            scrollback: dimension(maxRows, 600, 1200), allowProposedApi: true });
        this.onChange = onChange;
        this._disposed = false;
        this._sync = false;
        // DEC synchronized output: publish the completed repaint, or release
        // after a bounded wait if a broken stream omits its closing marker.
        for (const final of ['h', 'l']) this.term.parser.registerCsiHandler(
            { prefix: '?', final }, params => {
                if (!params.includes(2026)) return false;
                this._sync = final === 'h';
                clearTimeout(this._syncTimer);
                if (this._sync) this._syncTimer = setTimeout(() => {
                    this._sync = false;
                    this._changed();
                }, 1000);
                return false;
            });
    }

    setSize(cols, rows) {
        if (this._disposed) return;
        cols = dimension(cols, this.term.cols, 512);
        rows = dimension(rows, this.term.rows, 200);
        if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
    }
    setRows(rows) { this.setSize(null, rows); }
    write(text, done) {
        if (this._disposed) return;
        this.term.write(text, () => {
            if (this._disposed) return;
            if (!this._sync) this._changed();
            if (done) done();
        });
    }
    reset() {
        clearTimeout(this._syncTimer);
        this._sync = false;
        // Ordered behind writes already accepted by the asynchronous parser.
        this.write('\x18\x1bc');
    }
    _changed() {
        if (this._disposed || this._changeTimer) return;
        this._changeTimer = setTimeout(() => {
            this._changeTimer = null;
            if (!this._disposed && !this._sync) this.onChange();
        }, 50);
    }
    dispose() {
        this._disposed = true;
        clearTimeout(this._syncTimer);
        clearTimeout(this._changeTimer);
        this.term.dispose();
    }
    lineCount() { return this.term.buffer.active.length; }
    recentText(n = 40) {
        const b = this.term.buffer.active, out = [];
        for (let i = Math.max(0, b.length - n); i < b.length; i++)
            out.push(b.getLine(i)?.translateToString(true) || '');
        return out.join('\n');
    }
    tailText(n = 4) { return this.recentText(this.lineCount()).split('\n').filter(s => s.trim()).slice(-n).join('\n'); }
    previewLines(n = 3) {
        return this.recentText(this.lineCount()).split('\n')
            .map(s => s.replace(/[─-▟⠀-⣿■-◿]/g, ' ').replace(/\s+/g, ' ').trim())
            .filter(s => s.length > 1 && /[\p{L}\p{N}]/u.test(s)).slice(-n).join('\n');
    }
    toHtml(maxRows = 400) {
        const b = this.term.buffer.active, out = [];
        const color = (cell, fg) => {
            const n = fg ? cell.getFgColor() : cell.getBgColor();
            if (fg ? cell.isFgRGB() : cell.isBgRGB()) return '#' + n.toString(16).padStart(6, '0');
            if (fg ? cell.isFgPalette() : cell.isBgPalette()) return palette256(n);
            return null;
        };
        const first = Math.max(0, b.length - maxRows);
        const links = findLinks(b, first, b.length, this.term.cols);
        for (let r = first; r < b.length; r++) {
            const line = b.getLine(r);
            const ranges = links.get(r) || [];
            let html = '', run = '', signature = '', tag = null, href = null;
            const flush = () => { if (run) html += (tag || '') + escHtml(run) + (tag ? '</span>' : ''); run = ''; };
            for (let c = 0; line && c < line.length; c++) {
                const cell = line.getCell(c);
                if (!cell || cell.getWidth() === 0) continue;
                const link = ranges.find(l => c >= l.start && c < l.end)?.href || null;
                if (link !== href) {
                    flush();
                    if (href) html += '</a>';
                    if (link) html += `<a class="ansi-link" href="${escHtml(link)}" target="_blank" rel="noopener">`;
                    href = link;
                }
                const style = { bold: cell.isBold(), dim: cell.isDim(), italic: cell.isItalic(),
                    underline: cell.isUnderline(), reverse: cell.isInverse(),
                    fg: color(cell, true), bg: color(cell, false) };
                const next = spanFor(style);
                if (next !== signature) { flush(); signature = tag = next; }
                run += cell.isInvisible() ? ' ' : cell.getChars() || ' ';
            }
            flush();
            if (href) html += '</a>';
            out.push(html);
        }
        return out.join('\n');
    }
}

// URLs in the rendered grid, as column ranges per row. Soft-wrapped rows are
// read as one line. A TUI also hard-wraps a long URL at the pane width (no
// wrap flag) and indents the continuation, so a URL that runs to the end of a
// full line continues on the next line's first word; each piece links to the
// whole address.
const URL_START = /\bhttps?:\/\/[^\s<>"'`…]+/g;
const URL_PART = /^[^\s<>"'`│┃…]+/;
const EDGE = /[\s│┃]/;
function findLinks(buffer, first, last, width) {
    const lines = [];
    for (let r = first; r < last; r++) {
        const line = buffer.getLine(r);
        if (!line?.isWrapped || !lines.length) lines.push({ text: '', at: [] });
        const cur = lines[lines.length - 1];
        for (let c = 0; line && c < line.length; c++) {
            const cell = line.getCell(c);
            if (!cell || cell.getWidth() === 0) continue;
            const ch = cell.getChars() || ' ';
            for (let k = 0; k < ch.length; k++) cur.at.push([r, c]);
            cur.text += ch;
        }
    }
    for (const l of lines) {
        l.end = l.text.length;
        while (l.end > 0 && EDGE.test(l.text[l.end - 1])) l.end--;
    }
    const out = new Map();
    const add = (l, from, to, href) => {
        for (let k = from; k < to; k++) {
            const [r, c] = l.at[k];
            const list = out.get(r) || [];
            const last = list[list.length - 1];
            if (last && last.href === href && last.end === c) last.end = c + 1;
            else if (!(last && last.href === href && c < last.end)) list.push({ start: c, end: c + 1, href });
            out.set(r, list);
        }
    };
    let skip = 0;
    for (let i = 0; i < lines.length; i++) {
        URL_START.lastIndex = skip;
        skip = 0;
        for (let m; (m = URL_START.exec(lines[i].text));) {
            const pieces = [{ l: lines[i], from: m.index, to: m.index + m[0].length }];
            let url = m[0], j = i;
            for (; j + 1 < lines.length; j++) {
                const at = pieces[pieces.length - 1], next = lines[j + 1];
                if (at.to !== at.l.end || at.l.at[at.l.end - 1][1] < width - 12) break;
                let lead = 0;
                while (lead < next.text.length && EDGE.test(next.text[lead])) lead++;
                const part = next.text.slice(lead).match(URL_PART);
                // A hard break before a capitalised word is the next sentence.
                if (!part || /^[A-Z][a-z]+[.,:;!?]?$/.test(part[0])) break;
                pieces.push({ l: next, from: lead, to: lead + part[0].length });
                url += part[0];
            }
            // Sentence punctuation after a URL is not part of it.
            let trimmed = url;
            for (;;) {
                const before = trimmed;
                trimmed = trimmed.replace(/[.,;:!?]+$/, '');
                if (trimmed.endsWith(')') && trimmed.split(')').length > trimmed.split('(').length) trimmed = trimmed.slice(0, -1);
                if (trimmed === before) break;
            }
            let cut = url.length - trimmed.length;
            for (let p = pieces.length - 1; p >= 0 && cut > 0; p--) {
                const take = Math.min(cut, pieces[p].to - pieces[p].from);
                pieces[p].to -= take; cut -= take;
            }
            let href;
            try { href = new URL(trimmed).href; } catch { continue; }
            for (const p of pieces) add(p.l, p.from, p.to, href);
            if (j !== i) { skip = pieces[pieces.length - 1].to; i = j - 1; break; }
        }
    }
    return out;
}

function dimension(value, fallback, max) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(max, Math.floor(n))) : fallback;
}
