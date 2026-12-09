const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const identity = require('./sessionIdentity');
const { chooseEffort } = require('./taskEffort');
const { CodexControl } = require('./codexControl');

function identify(tab) {
    const seen = identity.observe(tab.pty?.pid, identity.processTable());
    if (seen?.agent && seen.agent !== tab.agent) { tab.agent = seen.agent; tab.sessionId = null; }
    if (seen?.sessionId) tab.sessionId = seen.sessionId;
    // A bare CLI can have switched away from a remembered thread. Its old
    // persisted ID is not proof of the conversation currently on screen.
    return { agent: tab.agent, sessionId: seen ? seen.sessionId : tab.sessionId || null, live: !!seen };
}
function installSkills(root = path.join(os.homedir(), '.claude/skills')) {
    // Claude's official skill-frontmatter effort applies while this task is
    // active. Do not run /effort: that saves a preference for unrelated tasks.
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
        const dir = path.join(root, 'soa-task-' + level);
        const body = `---\nname: soa-task-${level}\ndescription: Run a Son of Anton queued task with ${level} reasoning effort.\ndisable-model-invocation: true\neffort: ${level}\n---\n\nComplete this task. These instructions apply to this request only.\n\n$ARGUMENTS\n`;
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'SKILL.md');
        if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes('Run a Son of Anton queued task')) throw new Error('Existing skill conflicts: ' + file);
        fs.writeFileSync(file, body);
    }
}
function sameTab(entry, tab) {
    return tab && !tab.exited && (!entry.cwd || tab.cwd === entry.cwd)
        && (!entry.agent || tab.agent === entry.agent)
        && (!entry.sessionId || tab.sessionId === entry.sessionId)
        && (!entry.title || tab.title === entry.title);
}
function resolveTab(manager, entry) {
    const mgr = manager.session.tabMgr;
    let tab = mgr.get(entry.tabId);
    if (sameTab(entry, tab)) return tab;
    // Directory alone is never an agent identity. Several Codex and Claude
    // tabs can share ~/Desktop; do not silently deliver to the first one.
    if (!entry.sessionId) return null;
    const matches = mgr.order.map(id => mgr.get(id)).filter(t => t && !t.exited
        && t.sessionId === entry.sessionId && t.agent === entry.agent);
    return matches.length === 1 ? matches[0] : null;
}

function install(manager, { control = new CodexControl(), submit, observe = identify,
    skillsRoot = path.join(os.homedir(), '.claude/skills') } = {}) {
    if (manager._taskControl) return manager._taskControl;
    const old = {};
    for (const key of ['queueAdd', 'queueEdit', 'tickQueues', '_fireDue', 'schedule', 'unschedule', 'destroy']) old[key] = manager[key];
    const running = new Set();
    const save = () => manager._saveState();
    const attach = (entry, tab, mode = 'auto') => {
        const who = observe(tab);
        Object.assign(entry, { agent: who.agent, sessionId: who.sessionId, title: tab.title,
            effort: chooseEffort(entry.text, mode), clientId: crypto.randomUUID() });
        return entry;
    };
    manager.queueAdd = function (id, text, options = {}) {
        const tab = this.session.tabMgr.get(id);
        // Validate before adding, so a bad setting cannot leave a phantom task.
        chooseEffort(text, options.effort || 'auto');
        if (/[\x00-\x08\x0b-\x1f\x7f]/.test(String(text))) throw new Error('Task contains terminal control characters');
        const entry = old.queueAdd.call(this, id, text);
        if (entry && tab && ['claude', 'codex'].includes(observe(tab).agent)) {
            attach(entry, tab, options.effort || 'auto'); save();
        }
        return entry;
    };
    manager.queueEdit = function (id, text) {
        const entry = old.queueEdit.call(this, id, text);
        const stored = this._queues().find(e => e.id === id);
        if (stored?.effort) { stored.effort = chooseEffort(stored.text, stored.effort.mode); save(); return { ...stored }; }
        return entry;
    };
    manager.schedule = function (id, at, text, options = {}) {
        chooseEffort(text, options.effort || 'auto');
        this.state.queues = this._queues().filter(e => e.tabId !== id || !e.scheduleId || e.delivery);
        const sid = old.schedule.call(this, id, at, text, options);
        const entry = this.state.schedules.find(s => s.id === sid);
        const tab = this.session.tabMgr.get(id);
        if (entry && tab && !entry.auto && ['claude', 'codex'].includes(observe(tab).agent)) {
            attach(entry, tab, options.effort || 'auto'); save();
        }
        return sid;
    };
    manager.unschedule = function (sid) {
        const removed = old.unschedule.call(this, sid);
        const before = this._queues().length;
        this.state.queues = this._queues().filter(e => e.scheduleId !== sid);
        if (before !== this.state.queues.length) save();
        return removed || before !== this.state.queues.length;
    };
    manager._fireDue = function () {
        // Convert a due user task to a durable gated queue. Rate-limit resumes
        // retain the existing recovery behavior; shell schedules stay unchanged.
        for (const s of this.state.schedules.slice()) {
            if (s.auto || s.at > Date.now() || s.queuedTaskId) continue;
            const tab = resolveTab(this, s);
            if (!tab || !['claude', 'codex'].includes(observe(tab).agent)) continue;
            const entry = this.queueAdd(tab.id, s.text, { effort: s.effort?.mode || 'auto' });
            if (!entry) continue;
            entry.scheduleId = s.id;
            // Keep the timer visible to `schedules` until delivery succeeds,
            // so existing cancellation commands can still find and remove it.
            s.queuedTaskId = entry.id;
            s.effort = entry.effort;
            save();
        }
        const held = this.state.schedules.filter(s => s.effort && !s.auto && s.at <= Date.now());
        this.state.schedules = this.state.schedules.filter(s => !held.includes(s));
        const persist = this._saveState;
        if (held.length) this._saveState = () => {};
        try { old._fireDue.call(this); }
        finally {
            this.state.schedules.push(...held);
            this._saveState = persist;
            if (held.length) save();
        }
        this.tickQueues();
    };
    manager.tickQueues = function () {
        const managed = this._queues().filter(e => e.effort && ['claude', 'codex'].includes(e.agent));
        // Preserve ordinary shell queue handling without allowing the old loop
        // to consume agent entries before native delivery has acknowledged them.
        const all = this.state.queues;
        this.state.queues = all.filter(e => !managed.includes(e));
        const persist = this._saveState;
        this._saveState = () => {};
        try { old.tickQueues.call(this); }
        finally {
            this.state.queues = this.state.queues.concat(managed).sort((a, b) => a.at - b.at);
            this._saveState = persist;
            if (this.state.queues.length !== all.length) save();
        }
        for (const entry of managed) {
            if (managed.find(e => e.tabId === entry.tabId) !== entry || running.has(entry.tabId)) continue;
            if (entry.delivery === 'uncertain' || entry.delivery === 'sending') continue;
            const tab = resolveTab(this, entry);
            if (!tab) { entry.why = 'session identity changed'; continue; }
            const state = this._state(tab.id);
            if (observe(tab).live === false) { entry.why = 'agent is not running'; continue; }
            if (state.limit || state.status === 'attention') { entry.why = state.limit ? 'limited' : 'attention'; continue; }
            const last = this._taskSentAt?.get(tab.id) || 0;
            if (Date.now() - last < 6000) continue;
            if (state.status === 'working' || !this.queueGate(tab.id).ok) { entry.why = 'busy'; continue; }
            running.add(entry.tabId);
            void (async () => {
                try {
                    let result;
                    if (entry.agent === 'codex') {
                        const who = observe(tab);
                        const matcher = require('./codexThreadMatch');
                        if (!who.sessionId) {
                            try { who.sessionId = await matcher.resolve(tab, control); }
                            catch (_) { /* Keep the safe terminal/default-effort fallback. */ }
                        }
                        if (!who.sessionId) {
                            // A bare CLI may not expose its thread ID. Keep the
                            // existing automation functional using its current
                            // setting; never claim an effort change we could
                            // not apply, or guess a thread from a shared cwd.
                            if (state.status === 'working' || !this.queueGate(tab.id).ok) { entry.why = 'busy'; return; }
                            if (!['auto', 'inherit'].includes(entry.effort.mode)) throw new Error('Codex thread ID required to apply the selected effort; resume this conversation by ID');
                            entry.delivery = 'sending'; save();
                            result = { ok: await submit(tab, '\x1b[200~' + entry.text + '\x1b[201~'), effort: null,
                                effortFallback: 'Session default: Codex did not expose its thread ID' };
                        } else {
                        if (entry.sessionId && who.sessionId !== entry.sessionId) throw new Error('Codex conversation changed');
                        const originalPid = tab.pty?.pid;
                        const originalAgentPid = matcher.liveCodexPid(tab);
                        const originalScreen = matcher.normalize(matcher.screenFor(tab)).slice(-6000);
                        const thread = await control.read(who.sessionId);
                        if (thread.status?.type !== 'idle') { entry.why = 'busy'; return; }
                        if (!this._queues().includes(entry) || resolveTab(this, entry) !== tab) return;
                        // Once delivery starts, a disconnect must NOT cause an
                        // automatic repeat of a consequential task.
                        result = await control.submit(who.sessionId, entry.text, entry.effort.level, entry.clientId, () => {
                            if (!this._queues().includes(entry) || resolveTab(this, entry) !== tab
                                || !this.queueGate(tab.id).ok || tab.pty?.pid !== originalPid
                                || (originalAgentPid && matcher.liveCodexPid(tab) !== originalAgentPid)
                                || matcher.normalize(matcher.screenFor(tab)).slice(-6000) !== originalScreen) return false;
                            entry.delivery = 'sending'; save(); return true;
                        });
                        }
                    } else {
                        if (entry.effort.level && !fs.existsSync(path.join(skillsRoot, 'soa-task-' + entry.effort.level, 'SKILL.md'))) throw new Error('Claude effort skill is unavailable');
                        entry.delivery = 'sending'; save();
                        const text = entry.effort.level ? '/soa-task-' + entry.effort.level + ' ' + entry.text : entry.text;
                        result = { ok: await submit(tab, '\x1b[200~' + text + '\x1b[201~'), effort: entry.effort.level };
                    }
                    if (!result.ok) { delete entry.delivery; entry.why = result.why || 'delivery failed'; return; }
                    this.state.queues = this._queues().filter(e => e.id !== entry.id);
                    if (entry.scheduleId) this.state.schedules = this.state.schedules.filter(s => s.id !== entry.scheduleId);
                    this._taskSentAt ||= new Map(); this._taskSentAt.set(tab.id, Date.now());
                    this._emit('queue-sent', tab.id, { detail: `${result.effort || 'default'} effort · ${entry.text.slice(0, 50)}` });
                    if (result.effortFallback) this._emit('task-effort-default', tab.id, { detail: result.effortFallback });
                    if (result.restoreError) this._emit('task-effort-error', tab.id, { detail: 'Task started; restoring the prior effort failed: ' + result.restoreError });
                } catch (error) {
                    if (entry.delivery === 'sending') entry.delivery = 'uncertain';
                    entry.why = error.message;
                } finally { running.delete(entry.tabId); save(); }
            })();
        }
    };
    const handle = { version: 1, control, uninstall() { for (const key of Object.keys(old)) manager[key] = old[key]; control.close(); delete manager._taskControl; } };
    manager.destroy = function (...args) { control.close(); return old.destroy?.apply(this, args); };
    manager._taskControl = handle;
    manager.session.tabMgr._taskManager = manager;
    return handle;
}
module.exports = { install, installSkills, identify, resolveTab };
