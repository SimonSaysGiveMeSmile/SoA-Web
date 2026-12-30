const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const test = require('node:test'), assert = require('node:assert/strict');
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-pilot-tasks-'));
process.env.SOA_WEB_STATE_DIR = stateDir;
process.env.SOA_BUS_DIR = path.join(stateDir, 'a2a');
process.env.SOA_WEB_SUBMIT_DELAY_MS = '5';
const { AutoPilot } = require('../src/autoPilot');
test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
function fixture(agent) {
    fs.rmSync(path.join(stateDir, 'autopilot.json'), { force: true });
    const writes = [], calls = [];
    const manager = { state: { queues: [] }, _queues() { return this.state.queues; }, _saveState() {},
        queueAdd(id, text, options) { calls.push({ id, text, ...options }); const e = { id: 'q' + calls.length, tabId: id, text }; this.state.queues.push(e); return e; } };
    const tab = { id: 1, agent, write: d => writes.push(d) };
    const pilot = new AutoPilot(); pilot._tabMgr = { get: id => id === 1 ? tab : null, _taskManager: manager };
    pilot._agentStatus = () => 'done';
    return { pilot, manager, writes, calls };
}
test('scheduled messages wait while a tab is busy, asking for input, or reporting an error', () => {
    const f = fixture('codex');
    f.pilot.addSchedule({ tabId: 1, message: 'Review my resume', intervalMs: 10000 });
    for (const status of ['working', 'attention', 'error']) {
        f.pilot._agentStatus = () => status;
        f.pilot._tick();
    }
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
    f.pilot._agentStatus = () => 'done';
    f.pilot._tick();
    assert.equal(f.calls.length, 1);
});
for (const agent of ['codex', 'claude']) test(`${agent} repeating tasks use the shared effort queue, once`, () => {
    const f = fixture(agent);
    const timer = f.pilot.addSchedule({ tabId: 1, message: 'Review my resume', effort: 'max', intervalMs: 10000 });
    f.pilot._tick();
    assert.deepEqual(f.calls, [{ id: 1, text: 'Review my resume', effort: 'max' }]);
    assert.equal(f.writes.length, 0);
    f.pilot.updateSchedule(timer.id, { lastFired: 0 }); f.pilot._tick();
    assert.equal(f.calls.length, 1);
    f.pilot.setPaused(true); assert.equal(f.manager.state.queues.length, 0);
    f.pilot._tick(); assert.equal(f.calls.length, 1);
    f.pilot.setPaused(false); f.pilot._tick(); assert.equal(f.calls.length, 2);
    f.pilot.updateSchedule(timer.id, { enabled: false }); assert.equal(f.manager.state.queues.length, 0);
    f.pilot.updateSchedule(timer.id, { enabled: true, lastFired: 0 }); f.pilot._tick();
    f.pilot.removeSchedule(timer.id); assert.equal(f.manager.state.queues.length, 0);
});
test('invalid repeating input cannot crash the daemon or consume the schedule', () => {
    const f = fixture('codex'); f.pilot.addSchedule({ tabId: 1, message: 'x' });
    f.manager.queueAdd = () => { throw new Error('invalid input'); };
    assert.doesNotThrow(() => f.pilot._tick());
    assert.equal(f.pilot.getState().schedules[0].lastFired, 0);
});
test('an unattached legacy session still gets split-write submission', async () => {
    const f = fixture('claude'); delete f.pilot._tabMgr._taskManager;
    f.pilot.addSchedule({ tabId: 1, message: 'continue' }); f.pilot._tick();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(f.writes, ['continue', '\r']);
});
