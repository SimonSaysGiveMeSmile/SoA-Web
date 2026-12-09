// Codex thread resolution — and the shared-cwd collision that made "codex keeps
// losing context" a real, reproducible data-loss bug rather than a vague feeling.
//
// Three of this fleet's Codex tabs sit on ~/Desktop, which has six separate
// rollouts. latestSessionByCwd() keeps only the newest per cwd, so every one of
// those tabs resumed the SAME conversation and the losers silently adopted a
// stranger's thread. recentSessionsByCwd() keeps the whole list so the resume
// path can hand each tab its own.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// codexSessions reads ~/.codex/sessions, resolved at require() time from
// os.homedir() — so point HOME at a fixture before requiring it.
const TMP = path.join(os.tmpdir(), `soa-codex-sessions-test-${process.pid}`);
process.env.HOME = TMP;
const SESSIONS = path.join(TMP, '.codex', 'sessions');

let uuidN = 0;
const uuid = () => {
    uuidN++;
    return `01a0d488-d80a-7cb2-a7cb-${String(uuidN).padStart(12, '0')}`;
};

/**
 * Write a rollout whose first record is the session_meta Codex actually emits.
 *
 * Current Codex (0.157+) NESTS the fields under `payload` and pads the record
 * out to ~22KB with `base_instructions`; older rollouts carry them flat at the
 * top level. The fixture defaults to the real nested shape — it used to write
 * the flat one, which meant the suite was green against a format that no longer
 * exists on disk.
 */
function rollout({ cwd, id = uuid(), when = new Date(), ageMs = 0, flat = false, padKB = 0 }) {
    const y = when.getFullYear();
    const m = String(when.getMonth() + 1).padStart(2, '0');
    const d = String(when.getDate()).padStart(2, '0');
    const dir = path.join(SESSIONS, String(y), m, d);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-${Date.now()}-${id}.jsonl`);
    const meta = flat
        ? { type: 'session_meta', id, cwd, timestamp: when.toISOString() }
        : {
            type: 'session_meta', timestamp: when.toISOString(), ordinal: 0,
            payload: {
                ...(padKB ? { base_instructions: 'x'.repeat(padKB * 1024) } : {}),
                id, session_id: id, cwd, cli_version: '0.157.1',
            },
        };
    // A second record whose own `cwd` is a DIFFERENT directory: a turn that ran
    // a shell command elsewhere. Reading past the first line would attribute the
    // thread to this one instead.
    fs.writeFileSync(file, JSON.stringify(meta) + '\n'
        + JSON.stringify({ type: 'turn', payload: { cwd: '/tmp/somewhere-else' } }) + '\n');
    if (ageMs) {
        const t = new Date(Date.now() - ageMs);
        fs.utimesSync(file, t, t);
    }
    return { id, file };
}

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(SESSIONS, { recursive: true });

const codexSessions = require('../src/codexSessions');

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

test('recentSessionsByCwd keeps EVERY recent thread for a cwd, newest first', () => {
    const shared = '/tmp/proj-shared';
    const a = rollout({ cwd: shared, ageMs: 3 * 3600e3 });
    const b = rollout({ cwd: shared, ageMs: 2 * 3600e3 });
    const c = rollout({ cwd: shared, ageMs: 1 * 3600e3 });

    const list = codexSessions.recentSessionsByCwd(72).get(shared);
    assert.ok(list, 'the shared cwd must be present');
    assert.equal(list.length, 3, 'all three threads are kept, not just the newest');
    assert.deepEqual(list.map(x => x.sessionId), [c.id, b.id, a.id], 'newest first');

    // The old map is still one-per-cwd — that is exactly the collision.
    const latest = codexSessions.latestSessionByCwd(72).get(shared);
    assert.equal(latest.sessionId, c.id);
});

test('tabs sharing a cwd each get their OWN thread', () => {
    const shared = '/tmp/proj-shared';
    // The allocator the resume path runs: a queue per cwd, one id per tab,
    // falling back to the newest once the queue is spent.
    const queues = new Map();
    for (const [cwd, list] of codexSessions.recentSessionsByCwd(72)) {
        queues.set(cwd, list.map(x => x.sessionId));
    }
    const newest = codexSessions.latestSessionByCwd(72).get(shared).sessionId;
    const take = (cwd, fallback) => {
        const q = queues.get(cwd);
        return (q && q.length ? q.shift() : null) || fallback;
    };

    const got = [take(shared, newest), take(shared, newest), take(shared, newest)];
    assert.equal(new Set(got).size, 3, 'three tabs on one project must not share one conversation');

    // Spent queue → the newest id, i.e. exactly the old behaviour. A fourth tab
    // is no worse off than before; it is never handed undefined.
    const fourth = take(shared, newest);
    assert.equal(fourth, newest);
});

test('a cwd with one thread is unaffected', () => {
    const solo = '/tmp/proj-solo';
    const only = rollout({ cwd: solo, ageMs: 60e3 });
    const list = codexSessions.recentSessionsByCwd(72).get(solo);
    assert.deepEqual(list.map(x => x.sessionId), [only.id]);
    assert.equal(codexSessions.latestSessionByCwd(72).get(solo).sessionId, only.id);
});

test('threads outside the window are ignored', () => {
    const old = '/tmp/proj-stale';
    rollout({ cwd: old, ageMs: 30 * 24 * 3600e3 });
    assert.equal(codexSessions.recentSessionsByCwd(72).has(old), false, 'a month-old thread is not a resume candidate');
    // Widen the window and it reappears — the file was found, just filtered.
    assert.equal(codexSessions.recentSessionsByCwd(24 * 365).has(old), true);
});

test('a rollout with no cwd or no id is skipped, not crashed on', () => {
    const dir = path.join(SESSIONS, '2026', '09', '26');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rollout-broken-nocwd.jsonl'), JSON.stringify({ type: 'session_meta', id: uuid() }) + '\n');
    fs.writeFileSync(path.join(dir, 'rollout-broken-noid.jsonl'), JSON.stringify({ type: 'session_meta', cwd: '/tmp/x' }) + '\n');
    fs.writeFileSync(path.join(dir, 'rollout-broken-garbage.jsonl'), 'not json at all\n');
    assert.doesNotThrow(() => codexSessions.recentSessionsByCwd(72));
    assert.equal(codexSessions.recentSessionsByCwd(72).has('/tmp/x'), false, 'no id → not a resume candidate');
});

// ── format resilience ──────────────────────────────────────────────────────
// These are the shapes that actually exist on disk. The suite previously only
// exercised the flat one, so a nested-only build would have read as "no Codex
// threads anywhere" — i.e. every Codex tab resuming by recency — with all tests
// still green.

test('the CURRENT nested payload format is read', () => {
    const cwd = '/tmp/proj-nested';
    const r = rollout({ cwd, ageMs: 60e3 });
    const list = codexSessions.recentSessionsByCwd(72).get(cwd);
    assert.deepEqual(list.map(x => x.sessionId), [r.id], 'payload.{id,cwd} must resolve');
});

test('the LEGACY flat format still reads, so old rollouts are not orphaned', () => {
    const cwd = '/tmp/proj-flat';
    const r = rollout({ cwd, ageMs: 60e3, flat: true });
    assert.deepEqual(codexSessions.recentSessionsByCwd(72).get(cwd).map(x => x.sessionId), [r.id]);
});

test('a session_meta padded past the old 16KB head window still resolves', () => {
    // base_instructions is ~20KB in real rollouts and can precede the id.
    const cwd = '/tmp/proj-padded';
    const r = rollout({ cwd, ageMs: 60e3, padKB: 64 });
    assert.deepEqual(codexSessions.recentSessionsByCwd(72).get(cwd).map(x => x.sessionId), [r.id],
        'a large leading blob must not push identity out of the read window');
});

test('a thread is attributed to session_meta cwd, not a later record\'s cwd', () => {
    // Every fixture rollout has a second record pointing at /tmp/somewhere-else.
    assert.equal(codexSessions.recentSessionsByCwd(72).has('/tmp/somewhere-else'), false,
        'a directory an agent merely cd\'d into is not the thread\'s project');
});

// Two ways a restart can find no Codex threads at all, leaving Codex tabs at a
// bare shell. Both covered here.

test('a long-running thread filed under an OLD day folder is still found by its mtime', () => {
    // Codex files a rollout under the day the thread STARTED, and a thread can
    // keep growing for weeks. Skipping folders by their date hid it.
    const cwd = '/tmp/proj-long-running';
    const started = new Date(Date.now() - 23 * 86400e3);
    const { id } = rollout({ cwd, when: started });          // mtime = now
    const hit = codexSessions.latestSessionByCwd(72).get(cwd);
    assert.ok(hit, 'the thread must be found despite its old folder');
    assert.equal(hit.sessionId, id);
});

test('threads Codex keeps in state_<N>.sqlite are found even when the rollout went stale', (t) => {
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { t.skip('node:sqlite unavailable'); return; }
    // Since 0.162 turns go to SQLite and the rollout file stops changing, so
    // only the database knows the thread was used today.
    const cwd = '/tmp/proj-paginated';
    const live = rollout({ cwd, ageMs: 20 * 86400e3 });       // stale file
    const db = new DatabaseSync(path.join(TMP, '.codex', 'state_5.sqlite'));
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL)');
    const now = Math.floor(Date.now() / 1000);
    const ins = db.prepare('INSERT INTO threads (id, cwd, updated_at, archived, source) VALUES (?, ?, ?, ?, ?)');
    ins.run(live.id, cwd, now - 60, 0, 'vscode');
    const archived = uuid(), sub = uuid(), old = uuid();
    ins.run(archived, cwd, now, 1, 'cli');
    ins.run(sub, cwd, now, 0, JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: live.id } } }));
    ins.run(old, cwd, now - 30 * 86400, 0, 'cli');
    db.close();

    const list = codexSessions.recentSessionsByCwd(72).get(cwd) || [];
    assert.deepEqual(list.map(x => x.sessionId), [live.id],
        'the live thread only: not archived, not a subagent, not outside the window — and listed once');
    assert.equal(codexSessions.latestSessionByCwd(72).get(cwd).sessionId, live.id);
    fs.rmSync(path.join(TMP, '.codex', 'state_5.sqlite'), { force: true });
});
