import { QuotaAccountsView } from './quotaAccountsView.js?v=claude-pace-20261125';
let closeCurrent;
export function openQuotaAccountsSheet({ api, available = true }) {
    closeCurrent?.();
    const previous = document.activeElement;
    const dialog = document.createElement('dialog'); dialog.className = 'qa-phone-sheet';
    dialog.setAttribute('aria-label', 'Account usage');
    const header = document.createElement('header');
    const title = document.createElement('strong'); title.textContent = 'Account usage';
    const close = document.createElement('button'); close.type = 'button'; close.textContent = 'Done';
    const body = document.createElement('div'); body.className = 'qa-phone-body';
    header.append(title, close); dialog.append(header, body); document.body.append(dialog);
    let view, timer, finished = false; const controllers = new Set();
    const finish = () => { if (finished) return; finished = true; clearInterval(timer); for (const c of controllers) c.abort(); view?.destroy(); dialog.remove(); if (closeCurrent === closeThis) closeCurrent = null; previous?.focus({ preventScroll: true }); };
    const closeThis = () => { dialog.close(); finish(); };
    closeCurrent = closeThis;
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', finish, { once: true });
    if (available) {
        view = new QuotaAccountsView({ parent: body, api });
        // Same cadence and sources as the desktop TOKEN USAGE widget: the
        // quota feed, then each shown local CLI's /api/<provider>-usage, so
        // the cards carry burn, bars and cost (codex cost from the quota feed).
        const usage = {}, ok = {};
        const readUsage = async src => {
            const ctl = new AbortController(); controllers.add(ctl); const t = setTimeout(() => ctl.abort(), 8000);
            try {
                const response = await fetch(api(`/api/${src}-usage`), { credentials: 'include', cache: 'no-store', signal: ctl.signal });
                if (!response.ok) throw new Error('Usage unavailable');
                const { data } = await response.json();
                if (!data || typeof data !== 'object') throw new Error('Invalid usage data');
                usage[src] = data; ok[src] = true;
            } catch (_) { ok[src] = false; }
            finally { clearTimeout(t); controllers.delete(ctl); }
        };
        let ticking = false;
        const tick = async () => {
            if (ticking || finished) return;
            ticking = true;
            try {
                await view.refresh();
                const d = view.data;
                const sources = !d ? ['claude', 'codex'] : d.monitoring ? [...new Set(d.accounts.filter(a => a.system && a.visible && a.enabled).map(a => a.provider))] : [];
                await Promise.all(sources.map(readUsage));
                if (finished) return;
                for (const src of ['claude', 'codex']) if (src in ok) view.setActivity(src, usage[src] || null, src === 'codex' ? view.data?.costs?.codex || null : null, ok[src]);
            } finally { ticking = false; }
        };
        void tick();
        timer = setInterval(() => { if (!document.hidden) void tick(); }, 2500);
    } else {
        body.textContent = 'Pair this device to manage your accounts.';
        const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = new URL('./quotaAccounts.css?v=usage-hover-20261103', import.meta.url); document.head.append(css);
    }
    dialog.showModal(); close.focus({ preventScroll: true });
    return { close: closeThis, view };
}
