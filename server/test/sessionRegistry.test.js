// Claude identity from Claude's own registry (`claude agents --json`).
//
// Claude Code rewrites its process title to a bare `claude`, so the command
// line never carries the thread id, and the id a tab was LAUNCHED with goes
// stale after /clear or /resume. On 2026-10-14 four tabs had tabs.json pointing
// at conversations two weeks older than the ones on screen. These pin:
//   - the registry's id wins over argv and over the remembered id;
//   - only well-formed registry rows are trusted;
//   - the one-shot restart hints correct by position + cwd, never by guess,
//     are ignored when stale, and are retired after one boot.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const si = require('../src/sessionIdentity');

const LIVE = '773fd165-6d6e-4913-b39e-7ed36264f616';
const OLD = 'fd99cf1d-e97c-4581-aba5-c3a9770fa320';
const OTHER = '01a0dbf3-1b52-7500-bff7-d3d897e1e73b';

function table(rows) {
    const procs = new Map();
    const kids = new Map();
    for (const [pid, ppid, cmd] of rows) {
        procs.set(pid, { ppid, cmd });
        if (!kids.has(ppid)) kids.set(ppid, []);
        kids.get(ppid).push(pid);
    }
    return { procs, kids };
}

test('parseAgents keeps well-formed rows only', () => {
    const m = si.parseAgents(JSON.stringify([
        { pid: 10, sessionId: LIVE, status: 'idle' },
        { pid: 11, sessionId: 'not-a-uuid' },
        { pid: '12', sessionId: OTHER },
        { sessionId: OTHER },
        null,
    ]));
    assert.deepEqual([...m.keys()], [10]);
    assert.deepEqual(m.get(10), { sessionId: LIVE, status: 'idle' });
    assert.equal(si.parseAgents('{oops').size, 0);
    assert.equal(si.parseAgents('{"pid":1}').size, 0);
});

test('a bare `claude` gets its thread from the registry', () => {
    const t = table([[100, 1, '-zsh'], [200, 100, 'claude']]);
    const agents = new Map([[200, { sessionId: LIVE, status: 'busy' }]]);
    // observe() also reports pid + source; these pin only the identity.
    const id = o => ({ agent: o.agent, sessionId: o.sessionId });
    assert.deepEqual(id(si.observe(100, t, agents)), { agent: 'claude', sessionId: LIVE });
    assert.deepEqual(id(si.observe(100, t)), { agent: 'claude', sessionId: null }, 'without the registry: kind only');
});

test('a process titled "Claude" (capital C) is still the tab\'s claude', () => {
    assert.deepEqual(si.idFromCommand('Claude'), { agent: 'claude', sessionId: null });
    const t = table([[100, 1, '/bin/zsh'], [200, 100, 'Claude']]);
    assert.equal(si.observe(100, t, new Map([[200, { sessionId: LIVE }]])).sessionId, LIVE);
});

test('the registry beats a stale --resume on the command line', () => {
    const t = table([[100, 1, '-zsh'], [200, 100, `claude --resume ${OLD}`]]);
    const agents = new Map([[200, { sessionId: LIVE }]]);
    assert.equal(si.observe(100, t, agents).sessionId, LIVE);
});

test('the registry never donates a nested subagent thread to the tab', () => {
    // The tab's own claude (200) is unknown to the registry; a nested one (300) is.
    const t = table([[100, 1, '-zsh'], [200, 100, 'claude'], [300, 200, 'claude']]);
    const agents = new Map([[300, { sessionId: OTHER }]]);
    const r = si.observe(100, t, agents);
    assert.deepEqual({ agent: r.agent, sessionId: r.sessionId }, { agent: 'claude', sessionId: null });
});

test('codex is untouched by the claude registry', () => {
    const t = table([[100, 1, '-zsh'], [200, 100, `codex resume ${OTHER}`]]);
    const agents = new Map([[200, { sessionId: LIVE }]]);
    assert.equal(si.observe(100, t, agents).sessionId, OTHER);
});

test('stampTabs replaces a stale remembered id with the live one', () => {
    const t = table([[100, 1, '-zsh'], [200, 100, 'claude']]);
    const tab = { pty: { pid: 100 }, agent: 'claude', sessionId: OLD };
    const r = si.stampTabs([tab], { table: t, agents: new Map([[200, { sessionId: LIVE }]]) });
    assert.equal(tab.sessionId, LIVE);
    assert.equal(r.stamped, 1);
});

// ── restart hints ──────────────────────────────────────────────────────────
function dir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'soa-hints-')); }
function writeHints(d, tabs, savedAt = Date.now()) {
    fs.writeFileSync(si.hintsPath(d), JSON.stringify({ savedAt, tabs }));
}

test('fresh hints correct saved ids by position + cwd, then retire', () => {
    const d = dir();
    const entries = [
        { cwd: '/a', agent: 'claude', sessionId: OLD },
        { cwd: '/b', agent: 'claude', sessionId: null },
        { cwd: '/c', agent: 'claude', sessionId: OTHER },
    ];
    writeHints(d, [
        { index: 0, cwd: '/a', sessionId: LIVE },
        { index: 1, cwd: '/b', sessionId: OTHER },
        { index: 2, cwd: '/c', sessionId: null },          // no live claude: keep saved
    ]);
    const r = si.applyHints(entries, d);
    assert.equal(r.applied, 2);
    assert.deepEqual(entries.map(e => e.sessionId), [LIVE, OTHER, OTHER]);
    assert.ok(!fs.existsSync(si.hintsPath(d)), 'retired after one boot');
    assert.ok(fs.existsSync(si.hintsPath(d) + '.applied'));
    assert.equal(si.applyHints(entries, d).reason, 'none', 'a second boot sees nothing');
});

test('stale hints are ignored (and still retired)', () => {
    const d = dir();
    const entries = [{ cwd: '/a', agent: 'claude', sessionId: OLD }];
    writeHints(d, [{ cwd: '/a', sessionId: LIVE }], Date.now() - 31 * 60 * 1000);
    assert.equal(si.applyHints(entries, d).reason, 'stale');
    assert.equal(entries[0].sessionId, OLD);
    assert.ok(!fs.existsSync(si.hintsPath(d)));
});

test('a shifted order matches by cwd only when it is unique on both sides', () => {
    const d = dir();
    const entries = [
        { cwd: '/solo', agent: 'claude', sessionId: OLD },
        { cwd: '/twin', agent: 'claude', sessionId: OLD },
        { cwd: '/twin', agent: 'claude', sessionId: OLD },
    ];
    writeHints(d, [
        { cwd: '/twin', sessionId: OTHER },
        { cwd: '/solo', sessionId: LIVE },
        { cwd: '/elsewhere', sessionId: OTHER },
    ]);
    si.applyHints(entries, d);
    assert.equal(entries[0].sessionId, LIVE, 'unique cwd re-paired');
    assert.equal(entries[1].sessionId, OLD, 'ambiguous twins left alone');
    assert.equal(entries[2].sessionId, OLD);
});

test('hints never touch a codex tab or accept a malformed id', () => {
    const d = dir();
    const entries = [
        { cwd: '/a', agent: 'codex', sessionId: OTHER },
        { cwd: '/b', agent: 'claude', sessionId: OLD },
    ];
    writeHints(d, [{ cwd: '/a', sessionId: LIVE }, { cwd: '/b', sessionId: 'rm -rf /' }]);
    assert.equal(si.applyHints(entries, d).applied, 0);
    assert.deepEqual(entries.map(e => e.sessionId), [OTHER, OLD]);
});

test('missing or malformed hint files are harmless', () => {
    const d = dir();
    assert.equal(si.applyHints([{ cwd: '/a' }], d).reason, 'none');
    fs.writeFileSync(si.hintsPath(d), '{nope');
    assert.equal(si.applyHints([{ cwd: '/a' }], d).reason, 'none');
});

test('headless claude runs (-p, SDK hosts) never claim a tab', () => {
    assert.equal(si.idFromCommand('claude -p "summarise"'), null);
    assert.equal(si.idFromCommand('claude --print --output-format stream-json'), null);
    assert.equal(si.idFromCommand('/x/claude_agent_sdk/_bundled/claude --input-format stream-json'), null);
    // The tab's TUI has exited; an SDK app under the same shell must not donate its thread.
    const t = table([[100, 1, '-zsh'], [200, 100, 'python app.py'], [300, 200, '/v/claude_agent_sdk/_bundled/claude --output-format stream-json']]);
    const tab = { pty: { pid: 100 }, agent: 'claude', sessionId: OLD };
    si.stampTabs([tab], { table: t, agents: new Map([[300, { sessionId: OTHER }]]) });
    assert.equal(tab.sessionId, OLD);
});

test('a change of agent kind drops the other agent\'s id', () => {
    const t = table([[100, 1, '-zsh'], [200, 100, 'codex']]);
    const tab = { pty: { pid: 100 }, agent: 'claude', sessionId: OLD };
    const r = si.stampTabs([tab], { table: t });
    assert.equal(tab.agent, 'codex');
    assert.equal(tab.sessionId, null, 'never `codex resume <claude id>`');
    assert.equal(r.agents, 1);
    // ...and the new kind's id is taken when it is known.
    const t2 = table([[100, 1, '-zsh'], [200, 100, 'claude']]);
    si.stampTabs([tab], { table: t2, agents: new Map([[200, { sessionId: LIVE }]]) });
    assert.deepEqual([tab.agent, tab.sessionId], ['claude', LIVE]);
});

test('a hinted id marks an agent-less entry as claude', () => {
    const d = dir();
    const entries = [{ cwd: '/a', agent: null, sessionId: null }];
    writeHints(d, [{ cwd: '/a', sessionId: LIVE }]);
    si.applyHints(entries, d);
    assert.deepEqual([entries[0].agent, entries[0].sessionId], ['claude', LIVE]);
});
