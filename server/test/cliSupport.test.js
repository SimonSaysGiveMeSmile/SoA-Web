const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chooseEffort, supportedEffort } = require('../src/taskEffort');
const { install, installSkills, resolveTab } = require('../src/taskControl');
const { CodexControl } = require('../src/codexControl');
const { readPage, messageFrom, locate } = require('../src/agentTranscript');
const { install: upgradeHistory } = require('../src/cliHistoryUpgrade');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-cli-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const pause = () => new Promise(resolve => setTimeout(resolve, 30));

test('task effort distinguishes search, consequential decisions, and deep diagnosis', () => {
    assert.equal(chooseEffort('Search for remote engineering jobs').level, 'medium');
    assert.equal(chooseEffort('Rank this job shortlist and submit my application').level, 'high');
    for (const task of ['Review my résumé', 'Tailor my CV for this job', 'Diagnose the wake-word error', 'Investigate a production crash', 'Find the root cause']) assert.equal(chooseEffort(task).level, 'max', task);
    assert.equal(chooseEffort('Debug this crash', 'medium').level, 'medium');
    assert.equal(chooseEffort('Debug this crash', 'inherit').level, null);
    assert.throws(() => chooseEffort('x', 'ultracode'));
    assert.equal(supportedEffort('max', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
    assert.equal(supportedEffort('max', ['high', 'max', 'ultra']), 'max');
    assert.throws(() => supportedEffort('max', []));
});

function fixture(agent = 'codex', options = {}) {
    const writes = [], events = [], saved = [], controlCalls = [];
    const tab = { id: 1, agent, sessionId: '11111111-2222-3333-4444-555555555555', title: 'project', cwd: '/project' };
    const tabs = new Map([[1, tab]]);
    const manager = {
        session: { tabMgr: { get: id => tabs.get(id), order: [1] } },
        state: { queues: [], schedules: [] }, stateForTab: { status: 'done' },
        _saveState() { saved.push(JSON.parse(JSON.stringify(this.state))); },
        _queues() { return this.state.queues; }, _state() { return this.stateForTab; },
        _emit(...args) { events.push(args); }, queueGate() { return { ok: true }; },
        queueAdd(id, text) { const e = { id: String(Math.random()), tabId: id, cwd: tab.cwd, text, at: Date.now() }; this.state.queues.push(e); return e; },
        queueEdit(id, text) { const e = this.state.queues.find(e => e.id === id); e.text = text; return { ...e }; },
        tickQueues() { const e = this.state.queues.shift(); if (e) writes.push(e.text); },
        schedule(id, at, text, extra) { const e = { id: 'timer', tabId: id, at, text, ...extra }; this.state.schedules = [e]; return e.id; },
        unschedule(id) { const n = this.state.schedules.length; this.state.schedules = this.state.schedules.filter(e => e.id !== id); return n !== this.state.schedules.length; },
        _fireDue() { for (const e of this.state.schedules.filter(e => e.at <= Date.now())) writes.push(e.text); this.state.schedules = this.state.schedules.filter(e => e.at > Date.now()); },
    };
    const control = { read: async () => ({ status: { type: 'idle' } }), submit: async (...args) => { controlCalls.push(args); return { ok: true, effort: args[2] }; }, close() {}, ...options.control };
    install(manager, { control, observe: tab => ({ agent: tab.agent, sessionId: tab.sessionId }), skillsRoot: tmp,
        submit: async (tab, text) => { writes.push(text); return true; } });
    return { manager, tab, tabs, writes, saved, controlCalls, events, control };
}
test('Codex delivery uses native effort and no terminal input', async () => {
    const f = fixture(); f.manager.queueAdd(1, 'Review my resume');
    f.manager.tickQueues(); f.manager.tickQueues(); await pause();
    assert.equal(f.controlCalls.length, 1); assert.equal(f.controlCalls[0][2], 'max');
    assert.equal(f.writes.length, 0); assert.equal(f.manager.state.queues.length, 0);
});
test('each queued task selects its own effort, and edits reclassify Auto', async () => {
    const f = fixture(); const a = f.manager.queueAdd(1, 'Review my resume');
    f.manager.queueEdit(a.id, 'Search for jobs'); assert.equal(a.effort.level, 'medium');
    f.manager.queueAdd(1, 'Diagnose the error', { effort: 'high' });
    f.manager.tickQueues(); await pause(); f.manager._taskSentAt.clear(); f.manager.tickQueues(); await pause();
    assert.deepEqual(f.controlCalls.map(c => c[2]), ['medium', 'high']);
});
test('busy Codex, approvals, and limits hold the task', async () => {
    const f = fixture({}); f.tab.agent = 'codex';
    f.control.read = async () => ({ status: { type: 'active' } });
    f.manager.queueAdd(1, 'Search for jobs'); f.manager.tickQueues(); await pause();
    assert.equal(f.manager.state.queues.length, 1); assert.equal(f.controlCalls.length, 0);
    f.control.read = async () => ({ status: { type: 'idle' } });
    f.manager.stateForTab.status = 'attention'; f.manager.tickQueues(); await pause(); assert.equal(f.controlCalls.length, 0);
    f.manager.stateForTab.status = 'done'; f.manager.stateForTab.limit = {}; f.manager.tickQueues(); await pause(); assert.equal(f.controlCalls.length, 0);
});
test('unknown delivery is retained and never retried automatically', async () => {
    const f = fixture({}); f.tab.agent = 'codex'; let calls = 0;
    f.control.submit = async (...args) => { args[4](); calls++; throw new Error('connection lost after submit'); };
    const entry = f.manager.queueAdd(1, 'Submit this job application');
    f.manager.tickQueues(); await pause(); f.manager.tickQueues(); await pause();
    assert.equal(calls, 1); assert.equal(entry.delivery, 'uncertain'); assert.match(entry.why, /connection lost/);
});
test('a due task waits for readiness and remains cancellable by schedule ID', async () => {
    const f = fixture(); f.control.read = async () => ({ status: { type: 'active' } });
    const sid = f.manager.schedule(1, Date.now() - 1, 'Search for jobs', {});
    f.manager._fireDue(); await pause();
    assert.equal(f.writes.length, 0); assert.equal(f.manager.state.queues[0].scheduleId, sid);
    assert.equal(f.manager.state.schedules[0].id, sid, 'cancellation helpers still see the waiting timer');
    f.manager._fireDue(); await pause(); assert.equal(f.manager.state.queues.length, 1, 'a due timer queues only once');
    assert.equal(f.manager.unschedule(sid), true); assert.equal(f.manager.state.queues.length, 0);
});
test('same directory never sends to a different tab or CLI after restart', () => {
    const f = fixture(); const entry = f.manager.queueAdd(1, 'Review my resume');
    f.tab.sessionId = 'other'; f.tabs.set(2, { ...f.tab, id: 2, agent: 'claude' }); f.manager.session.tabMgr.order.push(2);
    assert.equal(resolveTab(f.manager, entry), null);
    f.manager.schedule(1, Date.now() - 1, 'Review my resume', {});
    f.tab.title = 'different task'; f.tab.sessionId = 'changed-again'; f.manager._fireDue();
    assert.equal(f.writes.length, 0); assert.equal(f.manager.state.schedules.length, 1);
});
test('Claude uses task-scoped frontmatter and preserves the default', async () => {
    installSkills(tmp); const f = fixture('claude');
    f.manager.queueAdd(1, 'Review my resume'); f.manager.tickQueues(); await pause();
    assert.deepEqual(f.writes, ['\x1b[200~/soa-task-max Review my resume\x1b[201~']);
    assert.match(fs.readFileSync(path.join(tmp, 'soa-task-max/SKILL.md'), 'utf8'), /\neffort: max\n/);
    assert.equal(fs.existsSync(path.join(tmp, 'settings.json')), false);
});
test('native Codex submission restores future settings without permission changes', async () => {
    const c = new CodexControl(); const calls = [];
    c.read = async () => ({ status: { type: 'idle' }, canAcceptDirectInput: true, model: 'test-model', reasoningEffort: 'medium' });
    c.models = async () => [{ model: 'test-model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'max' }] }];
    c.call = async (method, params) => { calls.push({ method, params }); return method === 'thread/queue/list' ? { data: [] } : { turn: { id: 'turn1' } }; };
    const result = await c.submit('thread1', 'Review my resume', 'max', 'unique');
    assert.equal(result.ok, true);
    assert.equal(calls[1].params.effort, 'max');
    assert.deepEqual(calls[2], { method: 'thread/settings/update', params: { threadId: 'thread1', effort: 'medium' } });
    for (const { params } of calls) { assert.equal(params.permissions, undefined); assert.equal(params.approvalPolicy, undefined); }
});
test('native Codex respects input already queued inside its CLI', async () => {
    const c = new CodexControl(); c.read = async () => ({ status: { type: 'idle' }, canAcceptDirectInput: true });
    c.call = async method => { assert.equal(method, 'thread/queue/list'); return { data: [{ id: 'user-input' }] }; };
    assert.equal((await c.submit('thread', 'x', 'medium', 'id')).ok, false);
});

test('cancelling during native Codex preflight prevents submission', async () => {
    const c = new CodexControl(); const calls = [];
    c.read = async () => ({ status: { type: 'idle' }, canAcceptDirectInput: true, model: 'm', reasoningEffort: 'medium' });
    c.models = async () => [{ model: 'm', supportedReasoningEfforts: [{ reasoningEffort: 'max' }] }];
    c.call = async method => { calls.push(method); return { data: [] }; };
    const result = await c.submit('thread', 'Review my resume', 'max', 'id', () => false);
    assert.deepEqual(result, { ok: false, why: 'cancelled' });
    assert.deepEqual(calls, ['thread/queue/list']);
});

test('Codex readiness is checked again after model discovery', async () => {
    const c = new CodexControl(); let reads = 0; const calls = [];
    c.read = async () => ({ status: { type: 'idle' }, canAcceptDirectInput: ++reads === 1, model: 'm', reasoningEffort: 'medium' });
    c.models = async () => [{ model: 'm', supportedReasoningEfforts: [{ reasoningEffort: 'max' }] }];
    c.call = async method => { calls.push(method); return { data: [] }; };
    assert.deepEqual(await c.submit('thread', 'task', 'max', 'id'), { ok: false, why: 'busy' });
    assert.deepEqual(calls, ['thread/queue/list']);
});

test('bare Codex keeps automatic delivery usable but never ignores an explicit effort', async () => {
    const f = fixture(); f.tab.sessionId = null;
    f.manager.queueAdd(1, 'Search for jobs'); f.manager.tickQueues(); await pause();
    assert.deepEqual(f.writes, ['\x1b[200~Search for jobs\x1b[201~']);
    assert.equal(f.controlCalls.length, 0);
    assert.equal(f.events.some(e => e[0] === 'task-effort-default'), true);
    f.manager._taskSentAt.clear();
    const entry = f.manager.queueAdd(1, 'Review my resume', { effort: 'max' });
    f.manager.tickQueues(); await pause();
    assert.match(entry.why, /thread ID required/);
    assert.equal(f.writes.length, 1);
    assert.equal(f.manager.state.queues.length, 1);
});

test('a verified bare Codex conversation can receive its task effort natively', async () => {
    const matcher = require('../src/codexThreadMatch');
    const original = matcher.resolve;
    const f = fixture(); f.tab.sessionId = null;
    matcher.resolve = async () => '11111111-2222-3333-4444-555555555555';
    try {
        f.manager.queueAdd(1, 'Review my resume', { effort: 'max' });
        f.manager.tickQueues(); await pause();
        assert.equal(f.controlCalls.length, 1);
        assert.equal(f.controlCalls[0][0], '11111111-2222-3333-4444-555555555555');
        assert.equal(f.controlCalls[0][2], 'max');
        assert.equal(f.writes.length, 0);
    } finally { matcher.resolve = original; }
});

test('native delivery cancels if the terminal changes after a bare thread match', async () => {
    const matcher = require('../src/codexThreadMatch');
    const original = matcher.resolve;
    const f = fixture(); f.tab.sessionId = null; f.tab.pty = { pid: 1234 };
    f.tab.replay = () => 'stable terminal output';
    matcher.resolve = async () => '11111111-2222-3333-4444-555555555555';
    f.control.submit = async (...args) => {
        f.tab.replay = () => 'a different conversation';
        return { ok: args[4]() === true, why: 'cancelled' };
    };
    try {
        const entry = f.manager.queueAdd(1, 'Review my resume', { effort: 'max' });
        f.manager.tickQueues(); await pause();
        assert.equal(f.manager.state.queues.includes(entry), true);
        assert.equal(entry.why, 'cancelled');
        assert.equal(f.writes.length, 0);
    } finally { matcher.resolve = original; }
});

test('Codex history advances across a single tool record larger than the scan budget', async () => {
    const file = path.join(tmp, 'oversized.jsonl');
    const row = text => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: text } });
    const budget = 128 * 1024;
    const tool = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(3 * budget) } });
    fs.writeFileSync(file, [row('earlier Montréal'), tool, row('latest'), ''].join('\n'));
    let before;
    const found = [];
    for (let i = 0; i < 8; i++) {
        const page = await readPage(file, 'codex', { before, budget });
        found.unshift(...page.messages.map(m => m.text));
        if (!page.hasMore) break;
        assert.ok(page.nextBefore < (before ?? Infinity), 'every cursor moves towards older messages');
        before = page.nextBefore;
    }
    assert.deepEqual(found, ['earlier Montréal', 'latest']);
});

for (const agent of ['codex', 'claude']) test(`${agent} durable history paginates UTF-8 without duplicates or internal reasoning`, async () => {
    const file = path.join(tmp, agent + '.jsonl'); const records = [];
    for (let i = 0; i < 135; i++) {
        const message = { type: 'message', role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `消息 ${i} résumé ` + 'x'.repeat(2100) }] };
        records.push(JSON.stringify(agent === 'codex' ? { type: 'response_item', payload: message } : { type: message.role, message }));
        records.push('{bad row');
    }
    fs.writeFileSync(file, records.join('\n') + '\n');
    let before, all = [], pages = 0;
    do { const page = await readPage(file, agent, { before, limit: 17 }); all = page.messages.concat(all); before = page.nextBefore; pages++; if (pages > 12) assert.fail('pagination loop'); } while (before != null);
    assert.equal(all.length, 135); assert.equal(new Set(all.map(m => m.offset)).size, 135);
    all.forEach((m, i) => assert.ok(m.text.startsWith(`消息 ${i} résumé`)));
    assert.equal(messageFrom({ type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'analysis', content: [{ type: 'text', text: 'private' }] } }, 'codex'), null);
    assert.equal(locate(agent, '../other', tmp), null);
});
test('legacy daemon upgrade retains rendered lines through more than 512KB of redraws', async () => {
    let raw = ''; const tab = { cols: 80, rows: 24, scrollback: { push: text => { raw = (raw + text).slice(-1024); }, snapshot: () => raw }, resize() {}, kill() {} };
    const mgr = { order: [1], get: () => tab };
    assert.equal(upgradeHistory(mgr), 1); assert.equal(upgradeHistory(mgr), 0);
    tab.scrollback.push('FIRST SENTINEL\r\n' + 'line\r\n'.repeat(50));
    const repaint = '\x1b[24;1H\x1b[2Kworking ' + 'x'.repeat(60);
    for (let i = 0; i < 8000; i++) tab.scrollback.push(repaint);
    await new Promise(resolve => tab.history.term.write('', resolve));
    assert.ok(tab.scrollback.snapshot().includes('FIRST SENTINEL'));
    tab.kill();
});
