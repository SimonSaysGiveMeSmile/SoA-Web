const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolve, matchScore, liveCodexPid } = require('../src/codexThreadMatch');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-codex-match-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const words = Array.from({ length: 52 }, (_, i) => `specific${i}monitoring`).join(' ');
const file = path.join(tmp, 'thread.jsonl');
fs.writeFileSync(file, JSON.stringify({ type: 'response_item', payload: {
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: words }],
} }) + '\n');
const id = '11111111-2222-3333-4444-555555555555';
const other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const tab = () => ({ cwd: '/project', pty: { pid: 12345 }, replay: () => '\x1b[32m' + words + '\x1b[0m' });
const control = (threads = [{ id, cwd: '/project', createdAt: 1000, canAcceptDirectInput: true }]) => ({
    connected: false,
    async connect() { this.connected = true; },
    call: async function (method) { assert.equal(this.connected, true); assert.equal(method, 'thread/loaded/list'); return { data: threads.map(t => t.id) }; },
    read: async threadId => threads.find(t => t.id === threadId),
});
const options = { cliPid: tab => tab.pty.pid, startMs: () => 1000000,
    cwdForPid: () => '/project', findFile: () => file };

test('new bare Codex process matches one visible thread from its start time and transcript', async () => {
    assert.ok(matchScore(tab().replay(), [{ role: 'assistant', text: words }]) >= 2);
    assert.equal(await resolve(tab(), control(), options), id);
});

test('a resumed thread, shared directory, or uncorrelated transcript stays unbound', async () => {
    const old = { id, cwd: '/project', createdAt: 900, canAcceptDirectInput: true };
    assert.equal(await resolve(tab(), control([old]), options), null, 'resume age differs from CLI process start');
    const duplicate = { id: other, cwd: '/project', createdAt: 1001, canAcceptDirectInput: true };
    assert.equal(await resolve(tab(), control([controlThread(), duplicate]), options), null, 'two startup candidates are ambiguous');
    const wrongScreen = tab(); wrongScreen.replay = () => 'another conversation '.repeat(50);
    assert.equal(await resolve(wrongScreen, control(), options), null, 'startup time alone is insufficient');
    assert.equal(await resolve({ ...tab(), cwd: '/elsewhere' }, control(),
        { ...options, cwdForPid: () => null }), null, 'the tab directory is used when the CLI cwd is unavailable');
});

test('the CLI child start time is used even when its PTY shell started earlier', () => {
    const table = { procs: new Map([
        [12345, { cmd: '-zsh' }],
        [54321, { cmd: 'codex' }],
    ]), kids: new Map([[12345, [54321]]]) };
    assert.equal(liveCodexPid(tab(), table), 54321);
});

test('the running CLI directory overrides the directory in which its tab was created', async () => {
    const moved = { ...tab(), cwd: '/desktop' };
    assert.equal(await resolve(moved, control(), options), id);
    assert.equal(await resolve(moved, control(), { ...options, cwdForPid: () => '/other-project' }), null);
});

test('a screen change during discovery invalidates the match', async () => {
    const changing = tab(); let reads = 0;
    changing.replay = () => ++reads === 1 ? words : 'a new conversation '.repeat(50);
    assert.equal(await resolve(changing, control(), options), null);
    reads = 0;
    assert.equal(await resolve(changing, control(), { ...options, requireStable: false }), id,
        'read-only history remains bound during a terminal redraw');
});

function controlThread() { return { id, cwd: '/project', createdAt: 1000, canAcceptDirectInput: true }; }
