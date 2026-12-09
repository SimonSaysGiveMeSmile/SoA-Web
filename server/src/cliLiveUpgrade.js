// One-time installer for a running older daemon. It changes only history and
// queued-task handlers; other pending source changes are not loaded.
const taskControl = require('./taskControl');
const history = require('./cliHistoryUpgrade');
const transcript = require('./agentTranscript');
function install(sessions, app, { submit } = {}) {
    const live = sessions.filter(s => s.tabMgr?.order?.length);
    const stack = app._router.stack;
    const route = (p, method) => stack.find(s => s.route?.path === p && s.route.methods[method])?.route;
    const post = route('/api/queue', 'post'), get = route('/api/queue', 'get');
    if (!post || !get || !live.length || typeof submit !== 'function') throw new Error('Incompatible live daemon');
    if (app._soaCliSupport) return app._soaCliSupport;
    taskControl.installSkills();
    let upgraded = 0;
    const handles = live.map(s => {
        if (!s._manager) throw new Error('Session manager unavailable');
        const h = taskControl.install(s._manager, { submit });
        upgraded += history.install(s.tabMgr);
        // New tabs opened before the next full daemon upgrade also get history.
        const open = s.tabMgr.open.bind(s.tabMgr);
        s.tabMgr.open = (...args) => { const t = open(...args); history.install(s.tabMgr); return t; };
        // Fence existing timers to their actual live agent before any tab IDs
        // can be reused. No timer is fired by the upgrade itself.
        for (const entry of s._manager.state.schedules || []) {
            const tab = s.tabMgr.get(entry.tabId);
            if (tab && (!entry.cwd || tab.cwd === entry.cwd)) {
                const who = taskControl.identify(tab);
                if (['codex', 'claude'].includes(who.agent) && !entry.auto) {
                    Object.assign(entry, who, { title: tab.title, effort: require('./taskEffort').chooseEffort(entry.text, entry.effort?.mode || 'auto') });
                }
            }
        }
        s._manager._saveState();
        return h;
    });
    const getSession = req => req.session?.tabMgr ? req.session : live[0];
    const requireAuthed = get.stack[0].handle;
    const oldPost = post.stack.at(-1).handle, oldGet = get.stack.at(-1).handle;
    post.stack.at(-1).handle = (req, res) => {
        const manager = getSession(req)?._manager;
        try {
            const entry = manager?.queueAdd(Number(req.body?.id), req.body?.text, { effort: req.body?.effort });
            if (!entry) return res.status(400).json({ ok: false, error: 'Empty message, unknown tab, or queue full' });
            res.json({ ok: true, entry });
        } catch (error) { res.status(400).json({ ok: false, error: error.message }); }
    };
    get.stack.at(-1).handle = (req, res) => {
        const manager = getSession(req)?._manager, tab = req.query.tab == null ? null : Number(req.query.tab);
        res.json({ ok: true, queue: manager?.queueList(tab) || [], gate: tab != null ? manager?.queueGate(tab) : null, taskEffort: true });
    };
    transcript.mount(app, requireAuthed, getSession);
    const added = stack.pop();
    stack.splice(stack.findIndex(s => s.route === get) + 1, 0, added);
    // The router and interval both retain the existing Autopilot instance.
    // Replace only its task methods, keeping that instance and timer attached.
    const pilotPath = require.resolve('./autoPilot'), cachedPilot = require.cache[pilotPath];
    if (cachedPilot?.exports?.instance) {
        delete require.cache[pilotPath];
        try {
            const updated = require('./autoPilot');
            for (const key of ['_tick', '_pruneQueued', 'getState', 'addSchedule', 'updateSchedule', 'removeSchedule', 'setPaused', 'setOrchestrator']) {
                cachedPilot.exports.instance[key] = updated.AutoPilot.prototype[key];
            }
        } finally { require.cache[pilotPath] = cachedPilot; }
    }
    app._soaCliSupport = { version: 1, upgraded, tabs: live.reduce((n, s) => n + s.tabMgr.order.length, 0), installedAt: new Date().toISOString() };
    // Retain references for a local administrative rollback without a restart.
    app._soaCliSupportRollback = () => {
        post.stack.at(-1).handle = oldPost; get.stack.at(-1).handle = oldGet;
        for (const h of handles) h.uninstall();
        const i = stack.indexOf(added); if (i >= 0) stack.splice(i, 1);
        delete app._soaCliSupport;
    };
    return app._soaCliSupport;
}
module.exports = { install };
