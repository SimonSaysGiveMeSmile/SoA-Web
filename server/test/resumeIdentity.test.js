// Context preservation: a tab must resume ITS OWN conversation, and must never
// silently adopt someone else's.
//
// Two separate bugs lived here, and the second is the nastier one:
//   1. a tab never remembered which thread it owned, so every restart
//      re-guessed from the cwd — with several tabs on one project they all got
//      the same answer, and after a reorder they got each other's;
//   2. the fallback chain behind an exact resume was `claude --continue` /
//      `codex resume --last`, both of which attach to the most recent thread IN
//      THAT DIRECTORY. Behind a specific id that is a quiet handover of another
//      agent's history — two corrupted tabs rather than one cold start.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const { launchClaude } = require('../src/sessionManager');

// A cwd with no transcripts, so "no id" genuinely means no id and the tests
// never depend on what happens to be in ~/.claude or ~/.codex.
const BARE = path.join(os.tmpdir(), `soa-resume-none-${process.pid}`);

/** Capture the command line launchClaude submits. */
function fakeTab(extra = {}) {
    const writes = [];
    return Object.assign({ exited: false, write: (s) => writes.push(String(s)), writes }, extra);
}
// submitToTab writes on a microtask, so the command is not there synchronously.
// Flush, then assert — and REQUIRE a non-empty line, because an empty string
// makes every doesNotMatch() assertion pass for entirely the wrong reason.
async function cmdOf(tab) {
    for (let i = 0; i < 5 && !tab.writes.length; i++) await new Promise(r => setImmediate(r));
    assert.ok(tab.writes.length, 'launchClaude must have submitted a command');
    return tab.writes[0];
}

test('an EXACT id never chains into --continue (which would steal a sibling thread)', async () => {
    const tab = fakeTab();
    launchClaude(tab, BARE, { resume: true, sessionId: 'abc-123', coldFallback: false, agent: 'claude' });
    const cmd = await cmdOf(tab);
    assert.match(cmd, /claude --resume abc-123/);
    assert.doesNotMatch(cmd, /--continue/, 'an exact resume must go cold, not adopt the newest conversation here');
});

test('an exact id with coldFallback still only falls back to a FRESH agent', async () => {
    const tab = fakeTab();
    launchClaude(tab, BARE, { resume: true, sessionId: 'abc-123', coldFallback: true, agent: 'claude' });
    const cmd = await cmdOf(tab);
    assert.match(cmd, /claude --resume abc-123 \|\| claude/);
    assert.doesNotMatch(cmd, /--continue/);
});

test('codex: an exact id never chains into `resume --last`', async () => {
    const tab = fakeTab();
    launchClaude(tab, BARE, { resume: true, sessionId: 'uuid-1', coldFallback: false, agent: 'codex' });
    const cmd = await cmdOf(tab);
    assert.match(cmd, /codex resume uuid-1/);
    assert.doesNotMatch(cmd, /--last/, '`--last` is whatever thread ran most recently — possibly another tab\'s');
});

test('a tab REMEMBERS the thread it attached to', async () => {
    const tab = fakeTab();
    launchClaude(tab, BARE, { resume: true, sessionId: 'remember-me', coldFallback: false, agent: 'claude' });
    await cmdOf(tab);
    assert.equal(tab.sessionId, 'remember-me', 'without this the next restart is back to guessing');
});

test('a remembered thread is preferred over any cwd guess, and counts as exact', async () => {
    const tab = fakeTab({ sessionId: 'mine-42' });
    launchClaude(tab, BARE, { resume: true, coldFallback: false, agent: 'claude' });
    const cmd = await cmdOf(tab);
    assert.match(cmd, /claude --resume mine-42/, 'identity beats recency');
    assert.doesNotMatch(cmd, /--continue/, 'a remembered id is exact, so no sibling-stealing fallback');
});

test('codex remembers and prefers its own thread too', async () => {
    const tab = fakeTab({ sessionId: 'codex-mine' });
    launchClaude(tab, BARE, { resume: true, coldFallback: false, agent: 'codex' });
    const cmd = await cmdOf(tab);
    assert.match(cmd, /codex resume codex-mine/);
    assert.doesNotMatch(cmd, /--last/);
});

test('with NO id at all it still cold-starts rather than grabbing a stranger', async () => {
    const tab = fakeTab();
    launchClaude(tab, BARE, { resume: true, coldFallback: false, agent: 'claude' });
    // BARE has no transcripts, so there is nothing to resume and nothing to steal.
    assert.match(await cmdOf(tab), /(?:^|; )claude[;\s]/);
});

test('resume:false is still an honest cold start', async () => {
    const tab = fakeTab({ sessionId: 'ignored' });
    launchClaude(tab, BARE, { resume: false, agent: 'claude' });
    const cmd = await cmdOf(tab);
    assert.doesNotMatch(cmd, /--resume/);
    assert.doesNotMatch(cmd, /--continue/);
});

// ── the allocator: identity first, recency only as filler ──────────────────
// Mirrors scheduleAutoResume's logic so the invariants are pinned even though
// the loop itself lives inline in index.js.
function allocate(tabs, pool) {
    const queues = new Map([['codex\0/p', pool.slice()]]);
    const claimed = new Set();
    for (const t of tabs) {
        if (!t.sessionId) continue;
        const q = queues.get('codex\0' + t.cwd);
        if (q) { const i = q.indexOf(t.sessionId); if (i !== -1) q.splice(i, 1); }
        claimed.add(t.sessionId);
    }
    const take = (cwd, fb) => {
        const q = queues.get('codex\0' + cwd);
        while (q && q.length) { const id = q.shift(); if (!claimed.has(id)) return id; }
        return fb;
    };
    return tabs.map(t => ({ title: t.title, got: t.sessionId || take(t.cwd, pool[0]) }));
}

test('tabs sharing a project get distinct threads, and keep them across a reorder', async () => {
    const pool = ['t1', 't2', 't3', 't4'];
    const fresh = [{ title: 'a', cwd: '/p' }, { title: 'b', cwd: '/p' }, { title: 'c', cwd: '/p' }];
    const first = allocate(fresh, pool);
    assert.equal(new Set(first.map(x => x.got)).size, 3, 'no two tabs share a conversation');

    // They now remember. Reorder them — the mixing case.
    const owned = first.map(x => ({ title: x.title, cwd: '/p', sessionId: x.got }));
    const shuffled = [owned[2], owned[0], owned[1]];
    const after = allocate(shuffled, pool);
    for (const t of shuffled) {
        assert.equal(after.find(x => x.title === t.title).got, t.sessionId, `${t.title} kept its own thread`);
    }
});

test('a new tab on a busy project never takes a thread someone already owns', async () => {
    const pool = ['t1', 't2', 't3', 't4'];
    const owned = [
        { title: 'a', cwd: '/p', sessionId: 't1' },
        { title: 'b', cwd: '/p', sessionId: 't2' },
    ];
    const out = allocate([...owned, { title: 'new', cwd: '/p' }], pool);
    const got = out.find(x => x.title === 'new').got;
    assert.ok(!['t1', 't2'].includes(got), 'the newcomer must not be handed a claimed conversation');
    assert.equal(new Set(out.map(x => x.got)).size, 3);
});

test('a remembered thread is resumed even when its cwd offers NO candidates', async () => {
    // The boot allocator used to `continue` past any tab whose cwd produced no
    // recent transcript, which skipped the agent launch entirely — including for
    // tabs that knew exactly which thread they owned. Identity must be
    // sufficient on its own: the cwd lookup only ever supplied a fallback.
    const eligible = (tab, hit) => !!(hit || tab.sessionId);
    assert.equal(eligible({ sessionId: 'mine-1' }, null), true, 'identity alone must still resume');
    assert.equal(eligible({}, { sessionId: 'recent' }), true, 'no identity but a cwd hit still resumes');
    assert.equal(eligible({}, null), false, 'nothing known → nothing to resume, correctly skipped');

    // And end to end: BARE has no transcripts at all, yet a remembered id still
    // produces an exact resume rather than a cold start.
    const tab = fakeTab({ sessionId: 'mine-1' });
    launchClaude(tab, BARE, { resume: true, coldFallback: false, agent: 'claude' });
    assert.match(await cmdOf(tab), /claude --resume mine-1/);
});

// Codex's startup update prompt defaults to "Update now" (a curl | sh
// reinstall); the first Enter automation types into a resumed tab would run it.
test('codex: every SoA launch line skips the startup update check', async () => {
    const { resumeLineFor } = require('../src/sessionManager');
    const tab = fakeTab();
    launchClaude(tab, BARE, { resume: true, sessionId: 'uuid-2', coldFallback: true, agent: 'codex' });
    const cmd = await cmdOf(tab);
    const invocations = cmd.split(/;|\|\|/).filter(part => /^\s*codex\b/.test(part));
    assert.ok(invocations.length, 'the launch must invoke Codex');
    for (const part of invocations) {
        assert.match(part, /check_for_update_on_startup=false/, `each codex invocation in "${part.trim()}"`);
    }
    const empty = { claude: new Map(), codex: new Map() };
    assert.match(resumeLineFor('codex', BARE, { maps: empty }), /codex resume --last -c check_for_update_on_startup=false/);
    const own = resumeLineFor('codex', BARE, { maps: empty, sessionId: 'uuid-3' });
    assert.match(own, /^codex resume uuid-3 -c check_for_update_on_startup=false/);
    assert.doesNotMatch(own, /--last/, 'a tab that knows its thread never falls back to the newest one');
});
