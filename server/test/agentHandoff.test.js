// agentHandoff — the provider-neutral context document that lets a tab's work
// move between Claude Code and Codex CLI when one of them runs out of usage.
//
// The document is assembled from what both agents already write to disk, so
// these tests feed the extractors REAL record shapes (a Claude Code transcript
// line, a Codex rollout line) and check that only the conversation survives:
// tool traffic, environment scaffolding and sidechains must not leak into the
// handoff, and the history directory must not grow without bound.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-handoff-test-'));
process.env.HOME = TMP;                       // ~/.claude and ~/.codex do not exist here
process.env.SOA_WEB_STATE_DIR = path.join(TMP, 'state');

const handoff = require('../src/agentHandoff');

const jl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const ts = (i) => new Date(Date.UTC(2026, 8, 29, 12, i)).toISOString();

test('extractClaude keeps user prompts + assistant text, drops tool traffic and scaffolding', () => {
    const file = path.join(TMP, 'claude.jsonl');
    fs.writeFileSync(file, jl([
        { type: 'user', timestamp: ts(1), message: { role: 'user', content: '<local-command-caveat>Caveat: generated</local-command-caveat>' } },
        { type: 'user', timestamp: ts(2), message: { role: 'user', content: 'fix the login redirect on mobile' } },
        { type: 'assistant', timestamp: ts(3), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret plan' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
        { type: 'user', timestamp: ts(4), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'lots of output' }] } },
        { type: 'assistant', timestamp: ts(5), message: { role: 'assistant', content: [{ type: 'text', text: 'The redirect drops the hash; I am patching auth.js.' }] } },
        { type: 'user', timestamp: ts(6), isSidechain: true, message: { role: 'user', content: 'subagent chatter' } },
        { type: 'user', timestamp: ts(7), message: { role: 'user', content: [{ type: 'text', text: '[Image #1]' }] } },
        { type: 'user', timestamp: ts(8), message: { role: 'user', content: [{ type: 'text', text: 'also add a test' }, { type: 'image', source: {} }] } },
        { type: 'attachment', attachment: { type: 'environment' } },
    ]));
    const r = handoff.extractClaude(file);
    assert.deepEqual(r.prompts.map(p => p.text), ['fix the login redirect on mobile', 'also add a test']);
    assert.deepEqual(r.replies.map(p => p.text), ['The redirect drops the hash; I am patching auth.js.']);
    assert.ok(r.lastAt > 0);
});

test('extractCodex reads rollout messages and the final task_complete summary', () => {
    const file = path.join(TMP, 'rollout.jsonl');
    fs.writeFileSync(file, jl([
        { type: 'session_meta', timestamp: ts(0), payload: { id: '01a0ebea-6fc9-76a2-a8ca-510b4191b01b', cwd: '/x' } },
        { type: 'response_item', timestamp: ts(1), payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<skills_instructions>…' }] } },
        { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/x</cwd>' }] } },
        { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ship the burn-rate widget' }] } },
        { type: 'response_item', timestamp: ts(4), payload: { type: 'custom_tool_call', name: 'exec', input: 'ls' } },
        { type: 'response_item', timestamp: ts(5), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Widget staged; deploying next.' }] } },
        { type: 'event_msg', timestamp: ts(6), payload: { type: 'task_complete', last_agent_message: 'Deployed dpl_123 to s0a.app.' } },
    ]));
    const r = handoff.extractCodex(file);
    assert.deepEqual(r.prompts.map(p => p.text), ['ship the burn-rate widget']);
    assert.deepEqual(r.replies.map(p => p.text), ['Widget staged; deploying next.', 'Deployed dpl_123 to s0a.app.']);
});

test('buildDocument: to-dos lead, conversation is capped, terminal tail is fenced', () => {
    const doc = handoff.buildDocument({
        tabId: 7, title: 'api', cwd: '/Users/me/api', branch: 'main', fromAgent: 'claude',
        sessionId: 'abc123def', reason: 'limited (claude: resets 9pm)', savedAt: Date.UTC(2026, 8, 29, 12, 30),
        prompts: [{ text: 'add rate limiting', at: 1 }, { text: 'and log it', at: 3 }],
        replies: [{ text: 'Done with the limiter; logging next.', at: 2 }],
        todos: [{ status: 'in_progress', subject: 'log limiter hits', description: 'structured, per route' }],
        steps: [{ text: 'add rate limiting', status: 'completed' }, { text: 'write the changelog', status: 'pending' }],
        artifacts: [{ url: 'https://claude.ai/code/artifact/abcdef12', title: 'Limiter design' }],
        terminal: '\x1b[32m❯\x1b[0m npm test\nall green\n```escape```',
    });
    assert.match(doc, /^# Handoff — api/);
    assert.match(doc, /- Directory: `\/Users\/me\/api`/);
    assert.match(doc, /from Claude Code \(session abc123def\) · reason: limited/);
    // open work first, in-progress marked, completed steps listed as done
    assert.match(doc, /## What is left\n- \[~\] log limiter hits — structured, per route\n- \[ \] write the changelog\n- \[x\] add rate limiting/);
    assert.match(doc, /## Artifacts\n- Limiter design — https:\/\/claude\.ai\/code\/artifact\/abcdef12/);
    // conversation in time order, user and agent labelled
    const conv = doc.slice(doc.indexOf('## Recent conversation'), doc.indexOf('## Terminal'));
    assert.ok(conv.indexOf('**User') < conv.indexOf('**Agent') && conv.indexOf('**Agent') < conv.lastIndexOf('**User'));
    // the terminal block is fenced, colour-free, and cannot break out of its fence
    assert.match(doc, /## Terminal \(last screen\)\n```\n❯ npm test\nall green\n'''escape'''\n```/);
    assert.ok(!doc.includes('\x1b'));
});

test('buildDocument survives a tab with nothing on disk', () => {
    const doc = handoff.buildDocument({ tabId: 3, cwd: '/tmp/x', fromAgent: 'codex', savedAt: Date.now(), terminal: '' });
    assert.match(doc, /_No recorded to-dos/);
    assert.match(doc, /_No transcript found/);
    assert.match(doc, /_empty_/);
});

test('conversation section respects the byte cap, keeping the newest turns', () => {
    const big = 'x'.repeat(1500);
    const prompts = Array.from({ length: 8 }, (_, i) => ({ text: `${i}:${big}`, at: i + 1 }));
    const doc = handoff.buildDocument({ tabId: 1, cwd: '/x', fromAgent: 'claude', savedAt: 1, prompts, replies: [], terminal: '' });
    const conv = doc.slice(doc.indexOf('## Recent conversation'), doc.indexOf('## Terminal'));
    assert.ok(conv.length < 7 * 1024, `conversation is ${conv.length} bytes`);
    assert.ok(conv.includes('**User · '), 'has at least one turn');
    assert.ok(conv.includes('7:xxx'), 'the newest prompt survives');
    assert.ok(!conv.includes('0:xxx'), 'the oldest prompt is trimmed first');
});

test('persist writes doc + sidecar and caps the per-tab history at HISTORY_KEEP', () => {
    const dir = path.join(TMP, 'handoff');
    for (let i = 0; i < handoff.HISTORY_KEEP + 4; i++) {
        handoff.persist(5, `# doc ${i}\n`, { tabId: 5, savedAt: Date.UTC(2026, 0, 1, 0, 0, i), fromAgent: 'claude', reason: 'test' }, dir);
    }
    assert.equal(fs.readFileSync(path.join(dir, '5.md'), 'utf8'), `# doc ${handoff.HISTORY_KEEP + 3}\n`);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, '5.json'), 'utf8'));
    assert.equal(meta.fromAgent, 'claude');
    assert.equal(meta.path, path.join(dir, '5.md'));
    const hist = fs.readdirSync(path.join(dir, 'history')).filter(f => f.startsWith('5-'));
    assert.equal(hist.length, handoff.HISTORY_KEEP);
    assert.ok(hist.sort()[0].includes('00-04'), 'the oldest four were dropped');
    // private to the user: the doc carries prompts and terminal output
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, '5.md')).mode & 0o777, 0o600);
});

test('claudeTodos reads the on-disk task store and skips completed items', () => {
    const sid = 'sess-0123456789';
    const dir = path.join(TMP, '.claude', 'tasks', sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '1.json'), JSON.stringify({ id: '1', subject: 'done thing', status: 'completed' }));
    fs.writeFileSync(path.join(dir, '2.json'), JSON.stringify({ id: '2', subject: 'current thing', status: 'in_progress', description: 'half way' }));
    fs.writeFileSync(path.join(dir, '10.json'), JSON.stringify({ id: '10', subject: 'later thing', status: 'pending' }));
    const t = handoff.claudeTodos(sid);
    assert.deepEqual(t.map(x => [x.status, x.subject]), [['in_progress', 'current thing'], ['pending', 'later thing']]);
    assert.deepEqual(handoff.claudeTodos('missing-session-id'), []);
});

test('assemble works end-to-end against a fake session with no ~/.claude or ~/.codex', () => {
    const tab = { id: 9, title: 'demo', cwd: TMP, agent: 'codex', sessionId: null, exited: false };
    const session = { tabMgr: { get: id => (id === 9 ? tab : null), scrollback: () => 'line one\n\x1b[31mred line\x1b[0m\n\n\n' } };
    const { doc, meta } = handoff.assemble(session, 9, { reason: 'unit' });
    assert.equal(meta.fromAgent, 'codex');
    assert.equal(meta.cwd, TMP);
    assert.match(doc, /- Tab: #9 "demo"/);
    assert.match(doc, /```\nline one\nred line\n```/);
    assert.match(handoff.bootstrapPrompt('/x/9.md', 'codex'), /^Read \/x\/9\.md first — it is a context handoff from Codex CLI/);
});
