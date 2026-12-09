// fleetRestore must reopen each saved tab's OWN conversation, in the right
// agent, and never hand one conversation to two tabs (2026-11-16: three tabs on
// ~/Desktop/Side-Proj were all resumed onto one stray transcript).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
process.env.SOA_WEB_STATE_DIR = path.join(os.tmpdir(), `soa-web-fleetrestore-test-${process.pid}`);
const { restoreFleet } = require('../src/fleetRestore');

// Ids are real-shaped UUIDs: identityOf ignores anything SAFE_SESSION_ID rejects.
function mkSession(live) {
    const tabs = new Map(); const order = [];
    live.forEach((t, i) => { tabs.set(i + 1, t); order.push(i + 1); });
    return { tabMgr: { tabs, order } };
}
const D = os.tmpdir();   // a cwd that exists

test('identity: saved entries already live by id are skipped; the rest open with their own id + agent', () => {
    const s = mkSession([{ cwd: D, sessionId: '11111111-1111-4111-8111-111111111111' }]);
    const out = restoreFleet(s, { dryRun: true, tabs: [
        { cwd: D, sessionId: '11111111-1111-4111-8111-111111111111', agent: 'claude' },
        { cwd: D, sessionId: '22222222-2222-4222-8222-222222222222', agent: 'codex' },
        { cwd: D, sessionId: '33333333-3333-4333-8333-333333333333', agent: 'claude' },
    ] });
    assert.deepEqual(out.opened.map(e => [e.sessionId, e.agent]), [['22222222-2222-4222-8222-222222222222', 'codex'], ['33333333-3333-4333-8333-333333333333', 'claude']]);
});

test('identity: a live tab with a DIFFERENT id does not swallow a saved entry on the same cwd', () => {
    // An id counts only with its agent (tabPersist.identityOf), as every saved tab carries one.
    const s = mkSession([{ cwd: D, agent: 'claude', sessionId: '44444444-4444-4444-8444-444444444444' }]);
    const out = restoreFleet(s, { dryRun: true, tabs: [{ cwd: D, agent: 'claude', sessionId: '55555555-5555-4555-8555-555555555555' }] });
    assert.equal(out.opened.length, 1);
});

test('identity: an unidentified live tab on the cwd counts as open (no double-open)', () => {
    const s = mkSession([{ cwd: D }]);
    const out = restoreFleet(s, { dryRun: true, tabs: [{ cwd: D, sessionId: '55555555-5555-4555-8555-555555555555' }] });
    assert.equal(out.opened.length, 0);
});

test('identity: a duplicated id in the source is resumed at most once', () => {
    const s = mkSession([]);
    const out = restoreFleet(s, { dryRun: true, resume: false, tabs: [
        { cwd: D, sessionId: '66666666-6666-4666-8666-666666666666' }, { cwd: D, sessionId: '66666666-6666-4666-8666-666666666666' },
    ] });
    const ids = out.opened.map(e => e.sessionId).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(out.opened.length, 2);
});
