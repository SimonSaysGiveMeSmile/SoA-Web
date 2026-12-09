/**
 * NotesStore — the notepad behind the right rail's NOTES tab (and the mobile
 * NOTE view). Apple-Notes-shaped: plain text notes, first line is the title,
 * `[ ]` / `[x]` lines are checklist items the clients render as toggles.
 *
 * The user called this data "extremely important", so it gets the same
 * durability contract as the fleet itself (tabPersist.js):
 *
 *   ~/.soa-web-local/notes.json           — the live store. Atomic tmp→rename.
 *   ~/.soa-web-local/notes.json.lastgood  — last NON-SHRINKING copy. A save that
 *                                           wipes most of the store never
 *                                           overwrites it (fat-finger guard).
 *   ~/.soa-web-local/notes.json.bak-*     — timestamped ring, ≤12, rotated at
 *                                           most every 5 minutes.
 *   ~/.soa-web-local/notes.md             — human-readable mirror, so the notes
 *                                           are greppable/cat-able even with the
 *                                           daemon down.
 *
 * On top of that the browser's Time Machine snapshots include the note set
 * (timemachine.js fetches /api/notes into each snapshot), giving an off-daemon
 * fourth copy in IndexedDB.
 *
 * Load order on boot: notes.json → .lastgood → newest .bak → empty. A parse
 * failure never deletes anything — the corrupt file is left in place for
 * forensics and the next save writes fresh.
 */

const fs = require('fs');
const path = require('path');

const { STATE_DIR } = require('./stateDir');
const FILE = path.join(STATE_DIR, 'notes.json');
const LASTGOOD = FILE + '.lastgood';
const MIRROR = path.join(STATE_DIR, 'notes.md');
const MAX_BACKUPS = 12;
const ROTATE_MS = 5 * 60 * 1000;
const DEBOUNCE_MS = 300;

// Sanity caps: a note is a note, not a data lake.
const MAX_NOTES = 500;
const MAX_TEXT = 256 * 1024;

let _notes = null;          // Array<{id,text,pinned,createdAt,updatedAt}>
let _saveTimer = null;
let _lastRotate = 0;

function _readJson(file) {
    try {
        const raw = fs.readFileSync(file, 'utf8');
        const d = JSON.parse(raw);
        if (d && Array.isArray(d.notes)) return d.notes.filter(n => n && typeof n.id === 'string');
    } catch (_) {}
    return null;
}

function _newestBackup() {
    try {
        const dir = fs.readdirSync(STATE_DIR)
            .filter(f => f.startsWith('notes.json.bak-'))
            .sort()
            .reverse();
        return dir.length ? path.join(STATE_DIR, dir[0]) : null;
    } catch (_) { return null; }
}

function load() {
    if (_notes) return _notes;
    let from = 'fresh';
    let notes = _readJson(FILE);
    if (notes) from = 'notes.json';
    if (!notes) { notes = _readJson(LASTGOOD); if (notes) from = 'lastgood'; }
    if (!notes) {
        const bak = _newestBackup();
        if (bak) { notes = _readJson(bak); if (notes) from = path.basename(bak); }
    }
    _notes = notes || [];
    if (from !== 'notes.json' && from !== 'fresh') {
        console.warn(`[notes] notes.json unreadable — recovered ${_notes.length} note(s) from ${from}`);
    }
    return _notes;
}

function _atomicWrite(file, data) {
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function _mirror(notes) {
    // Best-effort readable copy. Never allowed to fail a save.
    try {
        const lines = [`# SoA notes — mirrored ${new Date().toISOString()}`, ''];
        for (const n of notes) {
            lines.push('---', '');
            lines.push(n.text.trimEnd(), '');
        }
        _atomicWrite(MIRROR, lines.join('\n'));
    } catch (_) {}
}

function _flush() {
    _saveTimer = null;
    const notes = _notes || [];
    const payload = JSON.stringify({ savedAt: Date.now(), notes }, null, 1);
    try {
        // Shrink guard for the protected copy: a save that drops the store to
        // less than half of what lastgood holds (and holds fewer than it) keeps
        // lastgood intact. Deleting your one grocery list still propagates —
        // the guard only bites on a mass wipe.
        let prevCount = -1;
        const prev = _readJson(LASTGOOD);
        if (prev) prevCount = prev.length;
        _atomicWrite(FILE, payload);
        if (prevCount < 0 || notes.length >= Math.max(1, Math.ceil(prevCount / 2)) || notes.length >= prevCount) {
            _atomicWrite(LASTGOOD, payload);
        }
        const now = Date.now();
        if (now - _lastRotate > ROTATE_MS && notes.length) {
            _lastRotate = now;
            const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
            _atomicWrite(path.join(STATE_DIR, `notes.json.bak-${stamp}`), payload);
            const baks = fs.readdirSync(STATE_DIR).filter(f => f.startsWith('notes.json.bak-')).sort();
            while (baks.length > MAX_BACKUPS) {
                const drop = baks.shift();
                try { fs.unlinkSync(path.join(STATE_DIR, drop)); } catch (_) {}
            }
        }
        _mirror(notes);
    } catch (err) {
        console.warn('[notes] save failed:', err && err.message);
    }
}

function _save() {
    if (_saveTimer) return;
    _saveTimer = setTimeout(_flush, DEBOUNCE_MS);
}

// Flush synchronously on shutdown so a graceful restart never loses the last edit.
function flushNow() { if (_saveTimer) { clearTimeout(_saveTimer); _flush(); } }

function list() {
    // Pinned first, then most recently touched — the Apple Notes order.
    return [...load()].sort((a, b) =>
        (b.pinned === true) - (a.pinned === true) || (b.updatedAt || 0) - (a.updatedAt || 0));
}

function upsert({ id, text, pinned }) {
    const notes = load();
    const now = Date.now();
    if (typeof text === 'string' && text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
    let n = id ? notes.find(x => x.id === id) : null;
    if (!n) {
        if (notes.length >= MAX_NOTES) throw Object.assign(new Error('too many notes'), { status: 413 });
        n = {
            id: id || ('n_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 8)),
            text: '', pinned: false, createdAt: now, updatedAt: now,
        };
        notes.push(n);
    }
    if (typeof text === 'string') n.text = text;
    if (typeof pinned === 'boolean') n.pinned = pinned;
    n.updatedAt = now;
    _save();
    return n;
}

function remove(id) {
    const notes = load();
    const i = notes.findIndex(n => n.id === id);
    if (i < 0) return false;
    notes.splice(i, 1);
    _save();
    return true;
}

function mount(app, requireAuthed) {
    const express = require('express');
    app.get('/api/notes', requireAuthed, (req, res) => {
        res.json({ ok: true, notes: list() });
    });
    app.post('/api/notes', requireAuthed, express.json({ limit: '512kb' }), (req, res) => {
        const b = req.body || {};
        if (b.id != null && typeof b.id !== 'string') return res.status(400).json({ ok: false, error: 'bad id' });
        try {
            const note = upsert({ id: b.id, text: b.text, pinned: b.pinned });
            res.json({ ok: true, note });
        } catch (err) {
            res.status(err.status || 500).json({ ok: false, error: err.message });
        }
    });
    app.delete('/api/notes/:id', requireAuthed, (req, res) => {
        res.json({ ok: true, removed: remove(String(req.params.id)) });
    });
}

module.exports = { mount, load, list, upsert, remove, flushNow, FILE, LASTGOOD };
