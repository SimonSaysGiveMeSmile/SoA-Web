/**
 * Resolve the latest Codex CLI thread per project cwd — the Codex twin of
 * claudeSessions.js, so the fleet can `codex resume <id>` a Codex tab instead
 * of blindly `claude --resume`-ing it.
 *
 * Two sources, merged, because Codex changed where it keeps threads:
 *   1. ~/.codex/state_<N>.sqlite, table `threads` (id, cwd, updated_at,
 *      archived, source). Since 0.162 a thread's turns go to SQLite
 *      ("paginated" history) and its rollout file STOPS changing, so this is
 *      the only place that knows a thread was used today.
 *   2. ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl, first
 *      record `session_meta` carrying {id|session_id, cwd} — older builds, and
 *      a fallback when the database cannot be read.
 * Reading only (2) leaves every Codex tab at a bare shell after a restart:
 * no thread looks newer than the window, so boot resume finds nothing.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const CODEX_DIR = path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(CODEX_DIR, 'sessions');
// A real session_meta record is ~22KB (it embeds base_instructions), so a 16KB
// window silently truncated it on this machine's Codex build and identity
// vanished. Read generously — only rollouts inside the time window are opened.
const HEAD_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readMeta(file) {
    let fd = null;
    try {
        fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(HEAD_BYTES);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        // FIRST LINE ONLY. session_meta is record 0; later records are turns, and
        // a turn that ran a shell command carries its own "cwd" — reading past
        // the newline would attribute the thread to whatever directory an agent
        // last cd'd into. If the line is longer than the buffer we keep the
        // truncated head, which is fine: the regexes tolerate truncation.
        const raw = buf.toString('utf8', 0, n);
        const nl = raw.indexOf('\n');
        const head = nl === -1 ? raw : raw.slice(0, nl);
        // Matched by regex rather than JSON.parse on purpose: the fields sit at
        // the top level in older rollouts and under `payload` in current ones
        // (0.157+), and this reads both without tracking the schema.
        const cwd = (head.match(/"cwd"\s*:\s*"([^"]+)"/) || [])[1] || null;
        const id = (head.match(/"(?:session_id|id)"\s*:\s*"([0-9a-f-]{36})"/i) || [])[1] || null;
        return { cwd, id: id && UUID.test(id) ? id : null };
    } catch (_) {
        return { cwd: null, id: null };
    } finally {
        if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
    }
}

function numericDirs(dir) {
    try { return fs.readdirSync(dir).filter(x => /^\d+$/.test(x)).sort((a, b) => +b - +a); }
    catch (_) { return []; }
}

/**
 * cwd -> [{ sessionId, mtime }…], newest first — EVERY recent thread, not just
 * the newest one.
 *
 * This is the Codex twin of fleetRestore.recentSessionsByCwd, and it exists for
 * the same reason: several tabs routinely share one directory (three of this
 * fleet's Codex tabs sit on ~/Desktop, which has six separate threads), and a
 * one-id-per-cwd map hands all of them the SAME conversation. The tabs that
 * lose the race silently resume a stranger's thread and their own work
 * disappears — which is what "codex keeps losing context" actually was.
 */
function recentSessionsByCwd(hours = 72) {
    // Newest sighting of each thread across both sources, so a thread seen in
    // the database AND as a rollout is listed once, at its real recency.
    const byId = new Map();
    const see = ({ cwd, id, mtime }) => {
        const prev = byId.get(id);
        if (!prev || mtime > prev.mtime) byId.set(id, { cwd: (prev && prev.cwd) || cwd, id, mtime });
    };
    for (const t of threadsFromState(hours)) see(t);
    for (const t of walkRollouts(hours)) see(t);
    const byCwd = new Map();
    for (const { cwd, id, mtime } of byId.values()) {
        if (!byCwd.has(cwd)) byCwd.set(cwd, []);
        byCwd.get(cwd).push({ sessionId: id, mtime });
    }
    for (const list of byCwd.values()) list.sort((a, b) => b.mtime - a.mtime);
    return byCwd;
}

/** The live state database: the highest-numbered ~/.codex/state_<N>.sqlite. */
function stateDbPath(dir = CODEX_DIR) {
    let best = null, bestN = -1;
    try {
        for (const f of fs.readdirSync(dir)) {
            const m = /^state_(\d+)\.sqlite$/.exec(f);
            if (m && +m[1] > bestN) { bestN = +m[1]; best = path.join(dir, f); }
        }
    } catch (_) {}
    return best;
}

/**
 * Top-level threads used inside the window, from Codex's own database.
 * Archived threads and spawned subagents (whose `source` is a JSON object
 * naming a parent) are left out: neither is a conversation a tab owns.
 * Opened read-only and closed at once; any failure (no node:sqlite, a
 * schema Codex renamed, a locked file) yields nothing and the rollout walk
 * still answers.
 */
function threadsFromState(hours) {
    const file = stateDbPath();
    if (!file) return [];
    let db = null;
    try {
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(file, { readOnly: true });
        const cutoffSec = Math.floor((Date.now() - hours * 3600 * 1000) / 1000);
        const rows = db.prepare(
            "SELECT id, cwd, updated_at FROM threads WHERE archived = 0 AND updated_at >= ? AND substr(source, 1, 1) <> '{'"
        ).all(cutoffSec);
        return rows
            .filter(r => r && typeof r.id === 'string' && UUID.test(r.id) && typeof r.cwd === 'string' && r.cwd)
            .map(r => ({ cwd: r.cwd, id: r.id, mtime: Number(r.updated_at) * 1000 }));
    } catch (_) {
        return [];
    } finally {
        if (db) { try { db.close(); } catch (_) {} }
    }
}

/** Every rollout touched inside the window, as {cwd, id, mtime}. */
function* walkRollouts(hours) {
    const cutoff = Date.now() - hours * 3600 * 1000;
    for (const y of numericDirs(SESSIONS_DIR)) {
        for (const m of numericDirs(path.join(SESSIONS_DIR, y))) {
            for (const d of numericDirs(path.join(SESSIONS_DIR, y, m))) {
                // NO skip by folder date. A rollout lives under the day its
                // thread STARTED and keeps growing for weeks, so "this day is
                // older than the window" says nothing about the file: a thread
                // started weeks ago can have been written to today. Only the
                // file's own mtime decides (a stat per file).
                const dir = path.join(SESSIONS_DIR, y, m, d);
                let files;
                try { files = fs.readdirSync(dir).filter(f => f.startsWith('rollout-') && f.endsWith('.jsonl')); }
                catch (_) { continue; }
                for (const f of files) {
                    const file = path.join(dir, f);
                    let mt = 0;
                    try { mt = fs.statSync(file).mtimeMs; } catch (_) { continue; }
                    if (mt < cutoff) continue;
                    const meta = readMeta(file);
                    if (!meta.cwd || !meta.id) continue;
                    yield { cwd: meta.cwd, id: meta.id, mtime: mt };
                }
            }
        }
    }
}

/**
 * Map of real cwd -> { sessionId, mtime } for the most recent Codex thread in
 * each project touched within the last `hours`. Empty Map on any FS error.
 * The head of recentSessionsByCwd, so both read the same two sources.
 */
function latestSessionByCwd(hours = 72) {
    const map = new Map();
    for (const [cwd, list] of recentSessionsByCwd(hours)) if (list.length) map.set(cwd, list[0]);
    return map;
}

/**
 * The working directory a Codex thread was started in. Used to resume a thread
 * from its own project when the tab's shell sits elsewhere. Read from its own
 * rollout (`rollout-<ts>-<uuid>.jsonl`), falling back to the `threads` table of
 * the state database (0.162+ builds keep turns there). null when not found.
 */
function cwdForSession(sessionId) {
    if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
    const suffix = `-${sessionId}.jsonl`;
    for (const y of numericDirs(SESSIONS_DIR)) {
        for (const m of numericDirs(path.join(SESSIONS_DIR, y))) {
            for (const d of numericDirs(path.join(SESSIONS_DIR, y, m))) {
                const dir = path.join(SESSIONS_DIR, y, m, d);
                let files;
                try { files = fs.readdirSync(dir); } catch (_) { continue; }
                const hit = files.find(f => f.startsWith('rollout-') && f.endsWith(suffix));
                if (hit) {
                    const cwd = readMeta(path.join(dir, hit)).cwd;
                    if (cwd) return cwd;
                }
            }
        }
    }
    const file = stateDbPath();
    if (!file) return null;
    let db = null;
    try {
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(file, { readOnly: true });
        const row = db.prepare('SELECT cwd FROM threads WHERE id = ?').get(sessionId);
        return row && typeof row.cwd === 'string' && row.cwd ? row.cwd : null;
    } catch (_) {
        return null;
    } finally {
        if (db) { try { db.close(); } catch (_) {} }
    }
}

module.exports = { latestSessionByCwd, recentSessionsByCwd, cwdForSession, threadsFromState, stateDbPath, SESSIONS_DIR };
