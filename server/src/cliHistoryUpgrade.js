// Upgrade a pre-history daemon without respawning its running PTYs.
const { TabHistory } = require('./tabHistory');
function install(tabMgr) {
    let upgraded = 0;
    for (const id of tabMgr.order) {
        const tab = tabMgr.get(id);
        if (!tab || tab.history) continue;
        const history = TabHistory.create({ cols: tab.cols, rows: tab.rows });
        if (!history) throw new Error('Rendered terminal history unavailable');
        history.feed(tab.scrollback.snapshot());
        tab.history = history;
        const push = tab.scrollback.push.bind(tab.scrollback);
        tab.scrollback.push = data => { push(data); history.feed(data); };
        const resize = tab.resize.bind(tab);
        tab.resize = (cols, rows) => { resize(cols, rows); history.resize(cols, rows); };
        const kill = tab.kill?.bind(tab);
        if (kill) tab.kill = (...args) => { history.dispose(); return kill(...args); };
        tab.scrollback.snapshot = () => history.snapshot();
        upgraded++;
    }
    return upgraded;
}
module.exports = { install };
