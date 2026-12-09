/**
 * notesPanel — the NOTES and RECALL modes of the right rail.
 *
 * NOTES is Apple-Notes-shaped, translated into SoA's phosphor dialect: a list
 * you drill into (pinned first, newest touch next), a title that IS the first
 * line, autosave you never think about, and checklists that live in the text.
 * A line beginning `[ ] ` or `[x] ` is a todo; click its box to toggle it.
 * The editor is a plain textarea — the one text control that never loses input
 * — with a perfectly aligned backdrop that paints the checkboxes and strikes
 * done lines. Same font, same metrics, same wrap: the backdrop draws the ink,
 * the textarea keeps the caret and the truth.
 *
 * The daemon owns the data (/api/notes → notes.json + lastgood + bak ring +
 * notes.md mirror in the state dir), and the Time Machine folds the note set
 * into every snapshot — so the notepad has more copies than the fleet does.
 *
 * RECALL is the retrieval surface: the Time Machine's snapshot history, in the
 * rail where you can reach it, with per-snapshot restore and the full modal a
 * click away.
 */

import { maybeFocus } from '/m/focusPolicy.js?v=kbd-20261029b';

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

function api(base, p) {
    const u = new URL((base || '').replace(/\/+$/, '') + p, location.origin);
    return u.toString();
}

function ago(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'now';
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    return `${Math.round(s / 86400)}d`;
}

// ── shared note-text helpers (mirrored in m/app.js) ─────────────────────────
const BOX_RE = /^(\s*)\[( |x)\] ?/;

export function noteTitle(text) {
    const line = (text || '').split('\n').find(l => l.trim().length);
    if (!line) return 'New note';
    return line.replace(BOX_RE, '').trim().slice(0, 80) || 'New note';
}

export function noteMeta(text) {
    const lines = (text || '').split('\n');
    let total = 0, done = 0, sawTitle = false, snippet = '';
    for (const l of lines) {
        const m = l.match(BOX_RE);
        if (m) { total++; if (m[2] === 'x') done++; }
        if (!sawTitle && l.trim().length) { sawTitle = true; continue; }
        if (sawTitle && !snippet && l.trim().length) snippet = l.replace(BOX_RE, '').trim();
    }
    return { total, done, snippet: snippet.slice(0, 120) };
}

// Toggle the checkbox on the line containing offset `pos`; returns the new
// text, or null when that line is not a checklist line.
export function toggleBoxAt(text, pos) {
    const start = text.lastIndexOf('\n', pos - 1) + 1;
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    const m = line.match(BOX_RE);
    if (!m) return null;
    // Only clicks in the box zone count — the rest of the line is for editing.
    const col = pos - start;
    if (col > m[1].length + 4) return null;
    const flipped = m[1] + '[' + (m[2] === 'x' ? ' ' : 'x') + '] ' + line.slice(m[0].length);
    return text.slice(0, start) + flipped + text.slice(end);
}

// The backdrop ink: same characters, with checkbox glyphs classed so CSS can
// colour the box and strike the done line without ever touching layout.
function paintBackdrop(node, text) {
    const frag = document.createDocumentFragment();
    const lines = (text || '').split('\n');
    lines.forEach((line, i) => {
        const m = line.match(BOX_RE);
        if (m) {
            const row = el('span', { class: 'np-l ' + (m[2] === 'x' ? 'np-done' : 'np-todo') });
            row.append(
                el('span', { class: 'np-box', text: m[1] + '[' + m[2] + ']' }),
                document.createTextNode(line.slice(m[1].length + 3)),
            );
            frag.append(row);
        } else {
            frag.append(document.createTextNode(line));
        }
        if (i < lines.length - 1) frag.append(document.createTextNode('\n'));
    });
    // Trailing newline needs a visible stand-in or the backdrop is one line
    // short of the textarea and every glyph below drifts up.
    frag.append(document.createTextNode('\n'));
    node.replaceChildren(frag);
}

// ── NOTES ────────────────────────────────────────────────────────────────────
export class NotesView {
    constructor(root, { backend, onCount } = {}) {
        this.root = root;
        this.backend = backend || '';
        this.onCount = onCount || (() => {});
        this.notes = [];
        this.openId = null;
        this._dirty = false;
        this._saveTimer = null;
        this._build();
        this.refresh();
        this._timer = setInterval(() => {
            if (!this.root.hidden && !this.openId && !document.hidden) this.refresh();
        }, 6000);
        // The rail can be hidden mid-edit (tab switch, panel collapse): never
        // let that cost the keystrokes that were in the debounce window.
        document.addEventListener('visibilitychange', () => { if (document.hidden) this._flush(); });
        window.addEventListener('beforeunload', () => this._flush());
    }

    _build() {
        this._search = el('input', {
            class: 'np-search', type: 'search', placeholder: 'search notes',
            oninput: () => this._renderList(),
        });
        this._newBtn = el('button', {
            class: 'np-new', type: 'button', text: '+ NEW',
            title: 'New note (writes as you type)',
            onclick: () => this._create(),
        });
        this._list = el('div', { class: 'np-list' });
        this._listWrap = el('div', { class: 'np-screen np-screen-list' }, [
            el('div', { class: 'np-bar' }, [this._search, this._newBtn]),
            this._list,
        ]);

        this._backBtn = el('button', { class: 'np-tool np-back', type: 'button', text: '‹ NOTES', onclick: () => this._close() });
        this._pinBtn = el('button', { class: 'np-tool', type: 'button', title: 'Pin to top', onclick: () => this._togglePin() });
        this._boxBtn = el('button', {
            class: 'np-tool', type: 'button', text: '☐', title: 'Checklist line (⌘/Ctrl+L)',
            onclick: () => { this._makeChecklist(); this._ta.focus(); },
        });
        this._delBtn = el('button', { class: 'np-tool np-del', type: 'button', text: '×', title: 'Delete note', onclick: () => this._delete() });
        this._saveDot = el('span', { class: 'np-savedot', title: 'saved' });

        this._bd = el('div', { class: 'np-bd', 'aria-hidden': 'true' });
        this._ta = el('textarea', {
            class: 'np-ta', spellcheck: 'false', placeholder: 'First line is the title.\n[ ] and a space makes a todo.',
        });
        this._ta.addEventListener('input', () => this._onInput());
        this._ta.addEventListener('scroll', () => { this._bd.scrollTop = this._ta.scrollTop; });
        this._ta.addEventListener('click', () => this._onClick());
        this._ta.addEventListener('keydown', (e) => this._onKey(e));
        this._ta.addEventListener('blur', () => this._flush());

        this._editWrap = el('div', { class: 'np-screen np-screen-edit', hidden: '' }, [
            el('div', { class: 'np-bar np-bar-edit' }, [
                this._backBtn, this._saveDot,
                el('span', { class: 'np-tools' }, [this._boxBtn, this._pinBtn, this._delBtn]),
            ]),
            el('div', { class: 'np-editor' }, [this._bd, this._ta]),
        ]);

        this.root.replaceChildren(this._listWrap, this._editWrap);
    }

    async refresh() {
        try {
            const r = await fetch(api(this.backend, '/api/notes'), { credentials: 'include', cache: 'no-store' });
            if (!r.ok) throw new Error(String(r.status));
            const d = await r.json();
            this.notes = Array.isArray(d.notes) ? d.notes : [];
            this.onCount(this.notes.length);
            if (!this.openId) this._renderList();
        } catch (_) { /* keep the last good view */ }
    }

    // Switching the rail to NOTES is not a tap on the note, so on a touch
    // screen the caret waits for one (focusPolicy.js).
    onShow() { if (this.openId) maybeFocus(this._ta); else this.refresh(); }
    onHide() { this._flush(); }

    _renderList() {
        const q = (this._search.value || '').trim().toLowerCase();
        const rows = this.notes.filter(n => !q || (n.text || '').toLowerCase().includes(q));
        if (!rows.length) {
            this._list.replaceChildren(el('p', { class: 'ctx-muted', text: q ? 'no matches' : 'no notes yet — press + NEW' }));
            return;
        }
        this._list.replaceChildren(...rows.map(n => {
            const meta = noteMeta(n.text);
            const bits = [ago(n.updatedAt)];
            if (meta.total) bits.push(`☑ ${meta.done}/${meta.total}`);
            return el('button', {
                class: 'np-row' + (n.pinned ? ' pinned' : ''), type: 'button',
                onclick: () => this._open(n.id),
            }, [
                el('span', { class: 'np-row-t', text: (n.pinned ? '▸ ' : '') + noteTitle(n.text) }),
                meta.snippet ? el('span', { class: 'np-row-s', text: meta.snippet }) : null,
                el('span', { class: 'np-row-m', text: bits.join(' · ') }),
            ]);
        }));
    }

    _note() { return this.notes.find(n => n.id === this.openId) || null; }

    _open(id) {
        this._flush();
        this.openId = id;
        const n = this._note();
        this._ta.value = n ? (n.text || '') : '';
        paintBackdrop(this._bd, this._ta.value);
        this._pinBtn.textContent = n && n.pinned ? '▾ unpin' : '▴ pin';
        this._delBtn.classList.remove('armed');
        this._delBtn.textContent = '×';
        this._listWrap.hidden = true;
        this._editWrap.hidden = false;
        this._saveDot.className = 'np-savedot';
        this._ta.focus();
    }

    _close() {
        this._flush();
        this.openId = null;
        this._editWrap.hidden = true;
        this._listWrap.hidden = false;
        this.refresh();
    }

    async _create() {
        try {
            const r = await fetch(api(this.backend, '/api/notes'), {
                method: 'POST', credentials: 'include',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ text: '' }),
            });
            const d = await r.json();
            if (d && d.note) {
                this.notes.unshift(d.note);
                this.onCount(this.notes.length);
                this._open(d.note.id);
            }
        } catch (_) {}
    }

    _onInput() {
        paintBackdrop(this._bd, this._ta.value);
        this._bd.scrollTop = this._ta.scrollTop;
        this._dirty = true;
        this._saveDot.className = 'np-savedot dirty';
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => this._flush(), 500);
    }

    _onClick() {
        const next = toggleBoxAt(this._ta.value, this._ta.selectionStart);
        if (next == null) return;
        const pos = this._ta.selectionStart;
        this._ta.value = next;
        this._ta.setSelectionRange(pos, pos);
        this._onInput();
    }

    _onKey(e) {
        if ((e.metaKey || e.ctrlKey) && (e.key === 'l' || e.key === 'L')) {
            e.preventDefault();
            this._makeChecklist();
            return;
        }
        if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
        // Checklist continuation, the Apple Notes contract: Enter on a checklist
        // line starts the next box; Enter on an EMPTY box ends the list.
        const t = this._ta.value, pos = this._ta.selectionStart;
        const start = t.lastIndexOf('\n', pos - 1) + 1;
        const line = t.slice(start, pos);
        const m = line.match(BOX_RE);
        if (!m) return;
        e.preventDefault();
        if (!line.slice(m[0].length).trim()) {
            // empty box → clear it
            this._ta.value = t.slice(0, start) + t.slice(pos);
            this._ta.setSelectionRange(start, start);
        } else {
            const ins = '\n' + m[1] + '[ ] ';
            this._ta.value = t.slice(0, pos) + ins + t.slice(this._ta.selectionEnd);
            const p = pos + ins.length;
            this._ta.setSelectionRange(p, p);
        }
        this._onInput();
    }

    _makeChecklist() {
        const t = this._ta.value, pos = this._ta.selectionStart;
        const start = t.lastIndexOf('\n', pos - 1) + 1;
        let end = t.indexOf('\n', start);
        if (end < 0) end = t.length;
        const line = t.slice(start, end);
        const m = line.match(BOX_RE);
        const next = m ? line.replace(BOX_RE, '$1') : '[ ] ' + line;
        this._ta.value = t.slice(0, start) + next + t.slice(end);
        const p = start + next.length;
        this._ta.setSelectionRange(p, p);
        this._onInput();
    }

    async _togglePin() {
        const n = this._note();
        if (!n) return;
        n.pinned = !n.pinned;
        this._pinBtn.textContent = n.pinned ? '▾ unpin' : '▴ pin';
        try {
            await fetch(api(this.backend, '/api/notes'), {
                method: 'POST', credentials: 'include',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: n.id, pinned: n.pinned }),
            });
        } catch (_) {}
    }

    // Deleting is two presses of the same key in the same place — armed state
    // is visible, and anything else disarms it.
    _delete() {
        if (!this._delBtn.classList.contains('armed')) {
            this._delBtn.classList.add('armed');
            this._delBtn.textContent = 'sure?';
            setTimeout(() => { this._delBtn.classList.remove('armed'); this._delBtn.textContent = '×'; }, 2500);
            return;
        }
        const id = this.openId;
        this.notes = this.notes.filter(n => n.id !== id);
        this.onCount(this.notes.length);
        this.openId = null;
        this._dirty = false;
        this._editWrap.hidden = true;
        this._listWrap.hidden = false;
        this._renderList();
        fetch(api(this.backend, `/api/notes/${encodeURIComponent(id)}`), {
            method: 'DELETE', credentials: 'include',
        }).catch(() => {});
    }

    async _flush() {
        clearTimeout(this._saveTimer);
        this._saveTimer = null;
        if (!this._dirty || !this.openId) return;
        this._dirty = false;
        const n = this._note();
        if (n) n.text = this._ta.value;
        try {
            const r = await fetch(api(this.backend, '/api/notes'), {
                method: 'POST', credentials: 'include',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: this.openId, text: this._ta.value }),
            });
            if (!r.ok) throw new Error(String(r.status));
            this._saveDot.className = 'np-savedot';
        } catch (_) {
            // Say so, and retry on the next edit/flush instead of losing it.
            this._dirty = true;
            this._saveDot.className = 'np-savedot err';
        }
    }
}

// ── RECALL — the retrieval tab ───────────────────────────────────────────────
export class RecallView {
    constructor(root, { getShell } = {}) {
        this.root = root;
        this.getShell = getShell || (() => null);
        this._tm = null;
        this._rows = el('div', { class: 'rc-list' });
        this._openBtn = el('button', {
            class: 'np-new', type: 'button', text: 'TIME MACHINE ⧖',
            title: 'Open the full Time Machine',
            onclick: async () => {
                const tm = await this._mod();
                const shell = this.getShell();
                if (tm && shell) tm.openTimemachineModal(shell);
            },
        });
        this._sub = el('span', { class: 'ctx-sub' });
        this.root.replaceChildren(
            el('div', { class: 'np-bar' }, [this._sub, this._openBtn]),
            this._rows,
        );
    }

    async _mod() {
        if (!this._tm) {
            try { this._tm = await import('/assets/timemachine.js?v=5'); } catch (_) { this._tm = null; }
        }
        return this._tm;
    }

    async onShow() {
        const tm = await this._mod();
        if (!tm) { this._rows.replaceChildren(el('p', { class: 'ctx-muted', text: 'time machine unavailable' })); return; }
        let snaps = [];
        try { snaps = await tm.listSnapshots(); } catch (_) {}
        const err = tm.storageError && tm.storageError();
        this._sub.textContent = snaps.length ? `${snaps.length} snapshots` : '';
        if (!snaps.length) {
            this._rows.replaceChildren(el('p', { class: 'ctx-muted', text: err ? `snapshots unavailable: ${err}` : 'no snapshots yet — one lands every 5 minutes' }));
            return;
        }
        const fmt = (ts) => {
            const d = new Date(ts);
            const today = new Date().toDateString() === d.toDateString();
            const hm = d.toTimeString().slice(0, 5);
            return today ? hm : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${hm}`;
        };
        this._rows.replaceChildren(...snaps.slice(0, 60).map(s => {
            const restore = el('button', { class: 'rc-restore', type: 'button', text: 'RESTORE' });
            restore.addEventListener('click', async () => {
                if (!restore.classList.contains('armed')) {
                    restore.classList.add('armed');
                    restore.textContent = 'SURE?';
                    setTimeout(() => { restore.classList.remove('armed'); restore.textContent = 'RESTORE'; }, 3000);
                    return;
                }
                restore.textContent = '…';
                restore.disabled = true;
                try {
                    const tm2 = await this._mod();
                    await tm2.restoreSnapshot(s.ts, this.getShell());
                    restore.textContent = 'DONE';
                } catch (_) { restore.textContent = 'FAILED'; }
                setTimeout(() => { restore.disabled = false; restore.classList.remove('armed'); restore.textContent = 'RESTORE'; }, 2500);
            });
            const bits = [`${s.tabCount} tabs`];
            if (s.noteCount) bits.push(`${s.noteCount} notes`);
            if (!s.cwdCount) bits.push('replay only');
            return el('div', { class: 'rc-row' }, [
                el('span', { class: 'rc-when', text: fmt(s.ts) }),
                el('span', { class: 'rc-what', text: bits.join(' · ') }),
                restore,
            ]);
        }));
    }
}
