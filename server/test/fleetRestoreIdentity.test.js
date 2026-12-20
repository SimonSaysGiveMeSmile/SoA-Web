// fleetRestore must reopen each saved tab's OWN conversation, in the right
// agent, and never hand one conversation to two tabs (2026-11-16: three tabs on
// ~/Desktop/Side-Proj were all resumed onto one stray transcript).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
process.env.SOA_WEB_STATE_DIR = path.join(os.tmpdir(), `soa-web-fleetrestore-test-${process.pid}`);
const { restoreFleet } = require('../src/fleetRestore');

function mkSession(live) {
    const tabs = new Map(); const order = [];
    live.forEach((t, i) => { tabs.set(i + 1, t); order.push(i + 1); });
    return { tabMgr: { tabs, order } };
}
const D = os.tmpdir();   // a cwd that exists

test('identity: saved entries already live by id are skipped; the rest open with their own id + agent', () => {
    const s = mkSession([{ cwd: D, sessionId: 'live-1' }]);
    const out = restoreFleet(s, { dryRun: true, tabs: [
        { cwd: D, sessionId: 'live-1', agent: 'claude' },
        { cwd: D, sessionId: 'mine-2', agent: 'codex' },
        { cwd: D, sessionId: 'mine-3', agent: 'claude' },
    ] });
    assert.deepEqual(out.opened.map(e => [e.sessionId, e.agent]), [['mine-2', 'codex'], ['mine-3', 'claude']]);
});

test('identity: a live tab with a DIFFERENT id does not swallow a saved entry on the same cwd', () => {
    const s = mkSession([{ cwd: D, sessionId: 'other' }]);
    const out = restoreFleet(s, { dryRun: true, tabs: [{ cwd: D, sessionId: 'mine' }] });
    assert.equal(out.opened.length, 1);
});

test('identity: an unidentified live tab on the cwd counts as open (no double-open)', () => {
    const s = mkSession([{ cwd: D }]);
    const out = restoreFleet(s, { dryRun: true, tabs: [{ cwd: D, sessionId: 'mine' }] });
    assert.equal(out.opened.length, 0);
});

test('identity: a duplicated id in the source is resumed at most once', () => {
    const s = mkSession([]);
    const out = restoreFleet(s, { dryRun: true, resume: false, tabs: [
        { cwd: D, sessionId: 'dup' }, { cwd: D, sessionId: 'dup' },
    ] });
    const ids = out.opened.map(e => e.sessionId).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(out.opened.length, 2);
});
