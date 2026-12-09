// Shared desktop/tablet/phone account monitor. Nodes survive polling so inputs,
// focus, open sign-in controls and scroll position do not reset on each reading.
const NS = 'http://www.w3.org/2000/svg';
function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (key === 'text') node.textContent = value;
        else if (key === 'class') node.className = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
}
const button = (text, label, fn) => el('button', { type: 'button', text, 'aria-label': label, onclick: fn });
// ── Shared figures (2026-11-19) ─────────────────────────────────────────
// Pure helpers that reproduce the desktop TOKEN USAGE card (assets/widgets.js)
// number for number, so the phone sheet and the sidebar never disagree on a
// burn rate, a dollar figure, a range or which rings a card draws.
export const fmtTok = n => {
    n = n || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k';
    return String(Math.round(n));
};
// Dollars always carry cents; only five-figure sums collapse to k on a card.
const usdFmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const fmtUsd = n => '$' + usdFmt.format(Number.isFinite(n) ? n : 0);
export const fmtUsdTight = n => {
    if (!Number.isFinite(n)) return '—';
    if (n >= 10000) return '$' + (n / 1000).toFixed(1) + 'k';
    return fmtUsd(n);
};
export const fmtDur = ms => {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
    return h ? `${h}h ${m}m` : `${m}m`;
};
// Per-session "leaning hard on the model" thresholds (est. USD), the same as
// soa-usage-alert and the desktop TOP SESSIONS highlight.
export const HOT_COST = { block: 20, today: 60 };
// Burn as shown: the mean of the last BURN_AVG_MIN one-minute buckets.
export const BURN_AVG_MIN = 5;
export const burnAvg = h => {
    const v = (h || []).slice(-BURN_AVG_MIN).filter(n => n !== null);
    return v.length ? v.reduce((s, n) => s + n, 0) / v.length : null;
};
// The last 12 one-minute buckets, or null when the collector reading is not
// current. Missing/negative buckets stay gaps (null), never made-up zeros.
export function burnHistory(activity, fresh = true, now = Date.now()) {
    const series = activity?.series;
    const current = fresh && activity?.available !== false && activity?.hasData &&
        Number.isFinite(activity?.updatedAt) && Math.abs(now - activity.updatedAt) < 15000;
    const valid = current && Array.isArray(series) && series.length >= 1 && activity.seriesMinutes === series.length &&
        Number.isFinite(series.at(-1)) && series.at(-1) >= 0;
    return valid ? series.slice(-12).map(n => Number.isFinite(n) && n >= 0 ? n : null) : null;
}
// Shared zero-based bar scale: the next 1/2/5/10 step above the peak.
export function burnCeiling(histories) {
    const peak = Math.max(0, ...histories.flatMap(h => h || []).filter(n => n !== null));
    const magnitude = 10 ** Math.floor(Math.log10(peak || 1));
    return [1, 2, 5, 10].map(n => n * magnitude).find(n => n >= peak) || magnitude * 10;
}
export function burnReading(activity, history) {
    const burn = burnAvg(history);
    return {
        burn,
        value: burn === null ? '—' : `${activity?.partialHistory && burn > 0 ? '≈' : ''}${fmtTok(burn)}`,
        unit: burn === null ? '' : ' tok/min',
        title: burn === null ? 'Current token activity is unavailable.' :
            'Burn, 5-minute average: recorded tokens per minute over the last 5 minutes on this device. Includes input, output and cache tokens. Refreshes every 2.5 seconds as usage records arrive.' +
            (activity?.partialHistory ? ' Some local history is incomplete; this rate is approximate.' : ''),
    };
}
// windowStatus.session: 'reported' | 'not-reported' | 'retired'.
export const sessionRetired = q => q?.windowStatus?.session === 'retired';
export const sessionReported = q => q?.windowStatus?.session === 'reported' || (q?.windowStatus?.session !== 'retired' && !!q?.windows?.session);
// 'single' = the weekly ring alone. A provider that merely does not report a
// session window follows its neighbour, so side-by-side cards match.
export function cardLayout(q, other) {
    if (sessionRetired(q)) return 'single';
    if (sessionReported(q)) return 'dual';
    return sessionRetired(other) ? 'single' : 'dual';
}
export const blockRowShown = (claude, codex) => cardLayout(claude, codex) === 'dual' && cardLayout(codex, claude) === 'dual';
export const limitCurrent = (w, now = Date.now()) => Number.isFinite(w?.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 &&
    (w.resetsAt == null || w.resetsAt > now);
export const periodLabel = (key, w) => {
    const d = w?.windowMinutes || (key === 'weekly' ? 10080 : 300);
    return d % 1440 === 0 ? `${d / 1440}d` : d % 60 === 0 ? `${d / 60}h` : `${d}m`;
};
// API-list-price estimates; never a bill. cells.* is null where unknown.
export function costFor(provider, activity, codexCosts, { quotaFresh = true, blockRow = true, now = Date.now() } = {}) {
    const NONE = { block: null, today: null, week: null };
    if (provider === 'codex') {
        const data = codexCosts, age = now - data?.updatedAt;
        const fresh = quotaFresh && data?.available && data.status === 'ready' &&
            data.basis === 'standard-api-equivalent' && Number.isFinite(age) && age >= -5000 && age <= 15000;
        const cells = { ...NONE }, partial = {}, details = {};
        const basis = 'Estimated USD at Standard API prices for tokens recorded on this device; not subscription charges.';
        const labels = { block: data?.blockBasis === 'quota-window' ? 'Current 5-hour quota window' : 'Last 5 hours',
            today: 'Today, since local midnight', week: 'Last 7 days' };
        for (const key of Object.keys(cells)) {
            const w = data?.windows?.[key];
            if (fresh && Number.isFinite(w?.cost) && w.cost >= 0) cells[key] = w.cost;
            partial[key] = !!w?.partial;
            details[key] = `${labels[key]}: ${cells[key] === null ? 'unavailable' : `≈${fmtUsd(cells[key])}`}. ${basis}` +
                (w?.unpriced ? ` ${w.unpriced} responses have no published rate or usable token count and are excluded (*).` : '') +
                (data?.unreadableFiles ? ' Some local records could not be read (*).' : '');
        }
        return { cells, partial, details, hot: cells.block !== null && cells.block >= HOT_COST.block,
            title: fresh ? basis : data?.status === 'indexing' ? 'Reading local Codex usage records…' : 'Codex cost data unavailable. Retrying.' };
    }
    const b = activity?.block, today = activity?.today, week = activity?.week;
    const live = !!(b && b.active && Number.isFinite(b.cost));
    const cells = {
        block: live ? b.cost : null,
        today: Number.isFinite(today?.cost) ? today.cost : null,
        week: Number.isFinite(week?.cost) ? week.cost : null,
    };
    if (cells.block === null && cells.today === null && cells.week === null) {
        return { cells: NONE, partial: {}, details: {}, hot: false, title: 'No usage records on this device yet, so there is nothing to price.' };
    }
    return { cells, partial: {}, details: {}, hot: live && b.cost >= HOT_COST.block,
        title: [
            'Estimated from the token records on this device at API list prices. This is NOT a bill — a subscription does not charge these amounts, and other devices are not counted.',
            !blockRow ? '' :
            live ? `This 5-hour block: ≈${fmtUsd(b.cost)}${Number.isFinite(b.projectedCost) ? `, on track for ≈${fmtUsd(b.projectedCost)} by its reset` : ''}.`
                 : 'No 5-hour block is active right now, so 5H is blank.',
            Number.isFinite(today?.cost) ? `Today, since midnight: ≈${fmtUsd(today.cost)}.` : '',
            Number.isFinite(week?.cost) ? `Last 7 days: ≈${fmtUsd(week.cost)}.` : '',
        ].filter(Boolean).join(' ') };
}
// Range: weekly pace first; a still-reported session window only as fallback.
export function rangeFor(quota, layout, quotaFresh = true, now = Date.now()) {
    const windows = quotaFresh && quota?.status !== 'unavailable' ? Object.entries(quota?.windows || {})
        .filter(([, w]) => limitCurrent(w, now) && Number.isFinite(w.updatedAt) && w.updatedAt > 0 && w.updatedAt <= now + 5000 && now - w.updatedAt <= 300000)
        .map(([key, w]) => ({ key, w, pace: quota.pace?.[key] })) : [];
    const usable = windows.filter(({ w, pace }) => pace?.updatedAt === w.updatedAt && Number.isFinite(pace?.remainingMs) && pace.remainingMs >= 0 &&
        ['limited', 'estimated', 'reset-first'].includes(pace.state));
    const candidates = usable.filter(({ key }) => key !== 'session' || layout === 'dual');
    const weeklyPace = candidates.find(({ key }) => key === 'weekly');
    const beforeReset = candidates.filter(({ pace }) => pace.state !== 'reset-first');
    const choice = weeklyPace || (beforeReset.length ? beforeReset : candidates).sort((a, b) => a.pace.remainingMs - b.pace.remainingMs)[0];
    const sessionFirst = choice?.key === 'weekly' && candidates.find(({ key, pace }) => key === 'session' &&
        ['limited', 'estimated'].includes(pace.state) && pace.remainingMs < choice.pace.remainingMs);
    const trend = !windows.length ? 'unknown' : windows.every(({ pace }) => pace?.state === 'steady') ? 'steady' : 'warming';
    const out = { value: '—', state: choice?.pace.state || trend, window: choice?.key || '',
        title: !windows.length ? 'No current quota reading is available to estimate range.' :
            trend === 'steady' ? 'The reported percentage has not moved. An unchanged percentage cannot establish unlimited range.' :
            'Range uses up to 10 minutes of official quota changes, with at least 2 minutes of observations.' };
    if (choice) {
        const { key, w, pace } = choice;
        const windowName = key === 'weekly' ? 'Weekly' : w.windowMinutes === 300 ? '5h' : `${w.windowMinutes / 60}h`;
        out.value = pace.state === 'limited' ? 'At limit' : pace.state === 'reset-first' ? 'Reset first' :
            pace.remainingMs < 60000 ? '≈ <1m' : `≈ ${fmtDur(pace.remainingMs)}`;
        out.title = pace.state === 'limited' ? `${windowName} quota is at 100% in the latest report.` :
            `${windowName} quota only. Estimated time to 100% at the recent pace, based on ${Math.round(pace.sampledMs / 60000)} minutes of official account readings. ` +
            (pace.state === 'reset-first' ? 'This quota resets before the projected limit.' : 'The estimate changes with your usage.') +
            (Number.isFinite(pace.percentPerHour) ? ` Recent consumption: ${pace.percentPerHour.toFixed(1)} percentage points/hour.` : '') +
            (sessionFirst ? ` The 5-hour session quota is on pace to run out sooner, in about ${fmtDur(sessionFirst.pace.remainingMs)}.` : '');
    }
    return out;
}
// Live figures count up instead of jumping once per poll: roll(el, [numbers],
// render) tweens linearly over ROLL_MS on one shared animation frame loop. The
// first value, a hidden page and prefers-reduced-motion set the text directly.
const ROLL_MS = 2400;
const rolling = new Set();
let rollRaf = 0;
const rollReduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; } };
function rollFrame(now) {
    rollRaf = 0;
    for (const node of rolling) {
        const r = node._qaRoll;
        const k = Math.min(1, (now - r.start) / ROLL_MS);
        r.cur = r.to.map((t, i) => r.from[i] + (t - r.from[i]) * k);
        node.textContent = r.render(r.cur);
        if (k >= 1) rolling.delete(node);
    }
    if (rolling.size) rollRaf = requestAnimationFrame(rollFrame);
}
export function roll(node, values, render) {
    if (!node) return;
    const to = values.map(v => (Number.isFinite(v) ? v : 0));
    const r = node._qaRoll;
    if (!r || r.to.length !== to.length || document.hidden || rollReduced()) {
        node._qaRoll = { from: to, to, cur: to, start: 0, render };
        rolling.delete(node);
        node.textContent = render(to);
        return;
    }
    if (to.every((t, i) => t === r.to[i])) { r.render = render; if (!rolling.has(node)) node.textContent = render(r.cur); return; }
    node._qaRoll = { from: r.cur, to, cur: r.cur, start: performance.now(), render };
    rolling.add(node);
    if (!rollRaf) rollRaf = requestAnimationFrame(rollFrame);
}
export function unroll(node) { if (node) { rolling.delete(node); node._qaRoll = null; } }
const providerName = p => p === 'codex' ? 'Codex' : 'Claude';
let sequence = 0;
export class QuotaAccountsView {
    constructor({ parent, api = x => x, onData = () => {}, onDetails = null, externalDetailsId = null, cards = true, request = (...args) => fetch(...args) }) {
        // cards:false = toolbar and account list only; the host draws the cards.
        this.showCards = cards;
        this.api = api; this.request = request; this.onData = onData; this.onDetails = onDetails;
        this.externalDetailsId = externalDetailsId; this.openAccountId = null;
        this.rows = new Map(); this.cards = new Map(); this.activity = {}; this.controllers = new Set(); this.dead = false; this.busy = false;
        this.pendingFields = new Map();
        this.data = null; this.online = true;
        if (!document.querySelector('link[data-quota-accounts]')) document.head.append(el('link', {
            rel: 'stylesheet', href: new URL('./quotaAccounts.css?v=usage-hover-20261103', import.meta.url).href, 'data-quota-accounts': '' }));
        this.root = el('section', { class: 'quota-accounts', 'aria-label': 'Account usage' });
        this.manage = button('Accounts', 'Choose monitored accounts', () => this.setManage(this.manager.hidden));
        this.manage.setAttribute('aria-expanded', 'false');
        this.pause = button('Pause', 'Pause all monitoring', () => this.act({ action: 'monitoring', enabled: !this.data?.monitoring }));
        this.state = el('span', { class: 'qa-state' });
        this.bar = el('div', { class: 'qa-toolbar' }, [this.manage, this.state, this.pause]);
        this.error = el('p', { class: 'qa-error', role: 'status', 'aria-live': 'polite' }); this.error.hidden = true;
        this.list = el('div', { class: 'qa-account-list' });
        this.provider = el('select', { 'aria-label': 'Provider' }, [el('option', { value: 'claude', text: 'Claude' }), el('option', { value: 'codex', text: 'Codex' })]);
        this.label = el('input', { type: 'text', maxlength: '48', placeholder: 'Account name', 'aria-label': 'New account name', autocomplete: 'off' });
        this.add = button('Add & connect', 'Add and connect account', () => this.addAccount());
        this.form = el('form', { class: 'qa-add', onsubmit: e => { e.preventDefault(); void this.addAccount(); } }, [this.provider, this.label, this.add]);
        this.manager = el('div', { class: 'qa-manager', id: 'qa-manager-' + ++sequence }, [this.list, this.form]);
        this.manager.hidden = true; this.manage.setAttribute('aria-controls', this.manager.id);
        this.grid = el('div', { class: 'qa-grid' });
        this.details = el('div', { class: 'qa-details', id: 'qa-details-' + sequence });
        this.details.hidden = true;
        this.empty = button('Choose accounts to show', 'Choose accounts to show in this panel', () => this.setManage(true));
        this.empty.className = 'qa-empty';
        this.root.append(this.bar, this.error, this.manager, this.grid, this.details, this.empty);
        parent.append(this.root);
    }
    setManage(open) { this.manager.hidden = !open; this.manage.setAttribute('aria-expanded', String(open)); }
    toggleDetails(account) {
        if (account.system && this.onDetails) { this.onDetails(account.provider); return; }
        const next = this.openAccountId === account.id ? null : account.id;
        this.onDetails?.(null);
        this.openAccountId = next;
        this.renderDetails();
    }
    setExternalOpen(id) {
        if (id || this.data?.accounts.find(a => a.id === this.openAccountId)?.system) this.openAccountId = id;
        this.renderDetails();
    }
    focusAccount(id) { (this.cards.get(id)?.gauge.disabled === false ? this.cards.get(id).gauge : this.manage).focus({ preventScroll: true }); }
    renderDetails() {
        if (!this.showCards) { this.details.hidden = true; return; }
        const account = this.data?.accounts.find(a => a.id === this.openAccountId && a.visible);
        for (const [id, c] of this.cards) {
            const open = account?.id === id;
            c.gauge.setAttribute('aria-expanded', String(open));
            c.gauge.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} ${c.title.textContent} usage details`);
            c.gauge.title = open ? 'Hide details' : 'Show details';
        }
        this.details.hidden = !account || !!(account.system && this.onDetails);
        if (this.details.hidden) return;
        const q = account.quota || {}, rows = [el('strong', { text: account.label })], layout = this.layoutFor(account);
        for (const key of ['weekly', 'session']) {
            const w = q.windows?.[key], minutes = w?.windowMinutes;
            if (key === 'session' && layout === 'single' || !limitCurrent(w)) continue;
            const label = key === 'weekly' ? (minutes && minutes !== 10080 ? `${minutes / 1440}-day` : 'Weekly') :
                (minutes && minutes !== 300 ? (minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`) : 'Session · 5h');
            const left = Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt - Date.now() : null;
            rows.push(el('div', { class: 'qa-detail-row' }, [el('span', { text: label }), el('strong', { text: `${Math.round(w.usedPercent)}%` }),
                el('span', { class: 'qa-detail-reset', text: left === null ? 'Reset not reported' : left > 0 ? `Resets in ${fmtDur(left)}` : 'Awaiting reset update' })]));
        }
        if (rows.length === 1) rows.push(el('span', { text: 'Usage not reported' }));
        const source = q.source === 'codex-app-server' ? 'Codex' : q.source === 'claude-code-statusline' ? 'Claude Code' : 'Claude';
        rows.push(el('span', { class: 'qa-detail-source', text: `${source}${q.available && (!this.online || q.status !== 'ready') ? ' · Cached' : ''}` }));
        this.details.dataset.account = account.id;
        this.details.replaceChildren(...rows);
    }
    async refresh() {
        if (this.loading || this.dead) return;
        this.loading = true;
        const ctl = new AbortController(); this.controllers.add(ctl); const timer = setTimeout(() => ctl.abort(), 10000);
        try {
            const response = await this.request(this.api('/preview/4011/api/usage-quota'), { credentials: 'include', cache: 'no-store', signal: ctl.signal });
            if (!response.ok) throw new Error('Account monitor unavailable');
            const data = await response.json(); this.setData(data); this.onData(data);
        } catch (_) { this.setOffline(); }
        finally { clearTimeout(timer); this.controllers.delete(ctl); this.loading = false; }
    }
    act(body) {
        const token = {}, fields = body.action === 'update' ? ['visible', 'enabled', 'label'].filter(k => k in body) : [];
        for (const field of fields) this.pendingFields.set(`${body.id}/${field}`, { token, value: body[field] });
        const pending = (this.mutations || Promise.resolve()).then(() => this.post(body));
        this.mutations = pending.catch(() => {});
        return pending.finally(() => {
            for (const field of fields) {
                const key = `${body.id}/${field}`;
                if (this.pendingFields.get(key)?.token === token) this.pendingFields.delete(key);
            }
            this.render();
        });
    }
    async post(body) {
        if (this.dead || !this.data?.actionToken) return null;
        this.busy = true; this.error.hidden = true; this.root.setAttribute('aria-busy', 'true');
        const ctl = new AbortController(); this.controllers.add(ctl); const timer = setTimeout(() => ctl.abort(), 14000);
        try {
            const response = await this.request(this.api('/preview/4011/api/usage-quota/accounts'), {
                method: 'POST', credentials: 'include', cache: 'no-store', signal: ctl.signal,
                headers: { 'content-type': 'text/plain;charset=UTF-8', 'x-soa-quota-action': this.data.actionToken }, body: JSON.stringify(body) });
            const data = await response.json();
            if (!response.ok || !data.ok) throw new Error(data.error || 'Could not update this account.');
            this.setData(data); this.onData(data); return data;
        } catch (error) {
            if (!this.dead) { this.error.textContent = error.name === 'AbortError' ? 'Connection timed out. Retry.' : error.message; this.error.hidden = false; this.render(); }
            return null;
        } finally { clearTimeout(timer); this.controllers.delete(ctl); this.busy = false; this.root.removeAttribute('aria-busy'); }
    }
    async addAccount() {
        const before = new Set(this.data?.accounts.map(a => a.id));
        const provider = this.provider.value;
        const label = this.label.value.trim() || `${providerName(provider)} ${(this.data?.accounts.filter(a => a.provider === provider).length || 0) + 1}`;
        const data = await this.act({ action: 'create', provider, label });
        if (!data) return;
        this.label.value = ''; this.setManage(true);
        const added = data.accounts.find(a => !before.has(a.id));
        if (added) { await this.act({ action: 'login', id: added.id }); this.rows.get(added.id)?.name.focus(); }
    }
    setData(data) {
        if (this.dead || data?.service !== 'soa-usage-quota' || !Array.isArray(data.accounts)) return false;
        if (this.data && data.revision < this.data.revision) return false;
        this.data = data; this.online = true;
        if (this.openAccountId && (!data.monitoring || !data.accounts.some(a => a.id === this.openAccountId && a.visible && a.enabled))) {
            this.openAccountId = null; this.onDetails?.(null);
        }
        this.render(); return true;
    }
    setOffline() { if (!this.dead) { this.online = false; this.render(); } }
    // fresh = the last read of this provider's local collector succeeded (the
    // desktop's _<src>Fresh); desktop callers omit it.
    setActivity(provider, data, costs, fresh = true) { this.activity[provider] = { data, costs, fresh }; this.renderCards(); }
    // The two local providers' quota readings, for layout decisions.
    providerQuota(provider) { return this.data?.data?.[provider] || this.data?.accounts.find(a => a.system && a.provider === provider)?.quota || null; }
    layoutFor(account) {
        // Desktop _cardLayout(key): a saved account's card key is never
        // 'claude', so its neighbour is always the local Claude card.
        const other = account.system ? (account.provider === 'claude' ? 'codex' : 'claude') : 'claude';
        return cardLayout(account.system ? this.providerQuota(account.provider) || account.quota : account.quota, this.providerQuota(other));
    }
    createRow(account) {
        const name = el('input', { type: 'text', maxlength: '48', 'aria-label': `Name for ${account.label}`, autocomplete: 'off',
            onchange: () => this.act({ action: 'update', id: account.id, label: name.value }) });
        const info = el('span', { class: 'qa-account-info' });
        const check = (key, text) => {
            const input = el('input', { type: 'checkbox', 'aria-label': `${text} ${account.label}`, onchange: () => this.act({ action: 'update', id: account.id, [key]: input.checked }) });
            return { input, label: el('label', { class: 'qa-check' }, [input, el('span', { text })]) };
        };
        const visible = check('visible', 'Show'), enabled = check('enabled', 'Monitor');
        const connect = button('Connect', `Connect ${account.label}`, () => this.act({ action: 'login', id: account.id }));
        const local = el('span', { class: 'qa-local', text: 'Local CLI' });
        const login = el('div', { class: 'qa-login' }); login.hidden = true;
        const link = el('a', { target: '_blank', rel: 'noopener noreferrer', text: 'Continue sign-in ↗' });
        const code = el('code', { class: 'qa-user-code' });
        const status = el('span', { class: 'qa-login-status' });
        const codeInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Code from Claude', 'aria-label': `Sign-in code for ${account.label}` });
        const submit = button('Finish', 'Submit sign-in code', async () => { const value = codeInput.value; codeInput.value = ''; await this.act({ action: 'code', id: account.id, code: value }); });
        const cancel = button('Cancel', 'Cancel sign-in', () => this.act({ action: 'cancel', id: account.id }));
        const codeForm = el('div', { class: 'qa-code-form' }, [codeInput, submit]);
        codeInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit.click(); } });
        login.append(status, link, code, codeForm, cancel);
        const row = el('div', { class: 'qa-account-row', 'data-account': account.id }, [
            el('div', { class: 'qa-account-name' }, [name, info]),
            el('div', { class: 'qa-account-options' }, [visible.label, enabled.label, connect, local]), login]);
        this.list.append(row);
        const result = { row, name, info, visible, enabled, connect, local, login, link, code, codeForm, status, cancel };
        this.rows.set(account.id, result); return result;
    }
    createCard(account) {
        const title = el('strong', { class: 'qa-card-name' });
        const subtitle = el('span', { class: 'qa-card-provider' });
        const hide = button('×', `Hide ${account.label} from panel`, () => this.act({ action: 'update', id: account.id, visible: false }));
        hide.className = 'qa-hide';
        const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 100 100'); svg.setAttribute('aria-hidden', 'true');
        const rings = {};
        for (const [key, radius] of [['weekly', 43], ['session', 32]]) {
            const group = document.createElementNS(NS, 'g'); group.setAttribute('class', 'qa-ring-' + key);
            for (const type of ['track', 'value']) {
                const circle = document.createElementNS(NS, 'circle');
                for (const [k, v] of Object.entries({ cx: 50, cy: 50, r: radius, fill: 'none', 'stroke-width': 6, class: type })) circle.setAttribute(k, v);
                if (type === 'value') { circle.setAttribute('stroke-dasharray', String(2 * Math.PI * radius)); circle.setAttribute('stroke-linecap', 'round'); rings[key] = { circle, length: 2 * Math.PI * radius, group }; }
                group.append(circle);
            }
            svg.append(group);
        }
        // The classic dial: one row per window inside the rings, label left,
        // reading right, each in its ring's colour.
        const percent = el('strong', { class: 'qa-percent' }), period = el('span', { class: 'qa-period', text: '7d' });
        const sessionPct = el('strong', { class: 'qa-percent' });
        const sessionRow = el('div', { class: 'qa-leg', 'data-window': 'session' }, [el('span', { class: 'qa-period', text: '5h' }), sessionPct]);
        const gauge = el('button', { type: 'button', class: 'qa-gauge', 'aria-expanded': 'false',
            'aria-controls': account.system && this.onDetails ? this.externalDetailsId : this.details.id,
            onclick: () => this.toggleDetails(account) }, [svg, el('div', { class: 'qa-center' }, [
                el('div', { class: 'qa-leg', 'data-window': 'weekly' }, [period, percent]), sessionRow])]);
        const session = el('div', { class: 'qa-session' });
        const reset = el('div', { class: 'qa-reset' });
        const state = el('div', { class: 'qa-card-state' });
        const resume = button('Resume', `Resume monitoring ${account.label}`, () => this.data.monitoring ? this.act({ action: 'update', id: account.id, enabled: true }) : this.act({ action: 'monitoring', enabled: true }));
        const range = el('div', { class: 'qa-range' });
        const activity = el('div', { class: 'qa-activity' });
        const card = el('article', { class: 'qa-card', 'data-account': account.id, 'data-provider': account.provider }, [el('div', { class: 'qa-card-header' }, [title, hide]), subtitle, gauge, session, reset, state, resume, range, activity]);
        this.grid.append(card);
        const result = { card, title, hide, subtitle, gauge, rings, percent, period, sessionPct, sessionRow, session, reset, state, resume, range, activity };
        this.cards.set(account.id, result); return result;
    }
    render() {
        if (!this.data || this.dead) return;
        const accounts = this.data.accounts, ids = new Set(accounts.map(a => a.id));
        this.manage.textContent = `Accounts · ${accounts.length}`;
        this.state.textContent = !this.online ? 'Offline' : !this.data.monitoring ? 'Paused' : '';
        this.pause.textContent = this.data.monitoring ? 'Pause' : 'Resume';
        this.pause.setAttribute('aria-label', this.data.monitoring ? 'Pause all monitoring' : 'Resume all monitoring');
        this.pause.disabled = !this.online;
        for (const [id, row] of this.rows) if (!ids.has(id)) { row.row.remove(); this.rows.delete(id); }
        for (const a of accounts) {
            const r = this.rows.get(a.id) || this.createRow(a), conn = a.quota?.connection;
            if (document.activeElement !== r.name) r.name.value = this.pendingFields.get(`${a.id}/label`)?.value ?? a.label;
            r.info.textContent = [providerName(a.provider), conn?.email || conn?.plan || (conn?.state === 'connected' ? 'Connected' : 'Not connected')].filter(Boolean).join(' · ');
            r.visible.input.checked = this.pendingFields.get(`${a.id}/visible`)?.value ?? a.visible;
            r.enabled.input.checked = this.pendingFields.get(`${a.id}/enabled`)?.value ?? a.enabled;
            for (const input of [r.name, r.visible.input, r.enabled.input]) input.disabled = !this.online;
            r.connect.hidden = a.system; r.local.hidden = !a.system;
            r.connect.textContent = conn?.state === 'connected' ? 'Reconnect' : 'Connect';
            r.connect.disabled = !this.online || !a.enabled || !this.data.monitoring || a.login?.state === 'pending';
            r.login.hidden = !a.login;
            if (a.login) {
                r.status.textContent = a.login.message || (a.login.url ? 'Finish in your provider’s sign-in page.' : 'Preparing sign-in…');
                r.link.hidden = !a.login.url; if (a.login.url) r.link.href = a.login.url; else r.link.removeAttribute('href');
                r.code.textContent = a.login.code || ''; r.code.hidden = !a.login.code;
                r.codeForm.hidden = a.provider !== 'claude' || !a.login.url || a.login.state !== 'pending';
                r.cancel.hidden = a.login.state !== 'pending';
            }
        }
        this.add.disabled = !this.online || accounts.length >= this.data.maxAccounts;
        this.renderCards();
    }
    renderCards() {
        if (!this.data || this.dead) return;
        if (!this.showCards) {
            this.grid.hidden = this.details.hidden = true;
            this.empty.hidden = this.data.accounts.some(a => a.visible);
            return;
        }
        const accounts = this.data.accounts.filter(a => a.visible), ids = new Set(accounts.map(a => a.id));
        // The 5-hour cost row exists only while both local cards still have a
        // session window; otherwise it goes on every card and TODAY leads.
        const blockRow = blockRowShown(this.providerQuota('claude'), this.providerQuota('codex'));
        this.grid.classList.toggle('qa-has-session-cost', blockRow);
        for (const [id, c] of this.cards) if (!ids.has(id)) { c.card.remove(); this.cards.delete(id); }
        this.empty.hidden = accounts.length > 0;
        const now = Date.now();
        // One zero-based scale for both providers' bars, as on the desktop.
        const histories = Object.fromEntries(['claude', 'codex'].map(p => [p, burnHistory(this.activity[p]?.data, this.activity[p]?.fresh, now)]));
        const ceiling = burnCeiling(Object.values(histories));
        for (const a of accounts) {
            const c = this.cards.get(a.id) || this.createCard(a), q = a.quota || {}, paused = !this.data.monitoring || !a.enabled;
            const layout = this.layoutFor(a);
            const week = limitCurrent(q.windows?.weekly, now) ? q.windows.weekly : null;
            const session = layout === 'dual' && limitCurrent(q.windows?.session, now) ? q.windows.session : null;
            const fresh = this.online && !paused && q.status === 'ready' && q.updatedAt && now - q.updatedAt < 300000;
            c.title.textContent = a.label; c.title.title = a.label;
            c.hide.setAttribute('aria-label', `Hide ${a.label} from panel`); c.hide.disabled = !this.online;
            c.subtitle.textContent = [a.label.toLowerCase() === a.provider ? '' : providerName(a.provider), q.connection?.plan].filter(Boolean).join(' · ');
            c.subtitle.hidden = !c.subtitle.textContent;
            c.card.dataset.state = paused ? 'paused' : fresh ? 'ready' : 'stale';
            c.gauge.disabled = paused;
            c.percent.textContent = week ? `${Math.round(week.usedPercent)}%` : '—';
            c.sessionPct.textContent = session ? `${Math.round(session.usedPercent)}%` : '—';
            c.period.textContent = periodLabel('weekly', q.windows?.weekly);
            c.sessionRow.firstChild.textContent = periodLabel('session', q.windows?.session);
            c.gauge.dataset.layout = layout;
            for (const [row, w] of [[c.percent.parentNode, week], [c.sessionRow, session]]) row.dataset.level = w?.usedPercent >= 95 ? 'critical' : w?.usedPercent >= 80 ? 'high' : '';
            for (const [key, w] of [['weekly', week], ['session', session]]) {
                const r = c.rings[key];
                r.circle.setAttribute('stroke-dashoffset', String(r.length * (1 - (w?.usedPercent || 0) / 100)));
                r.circle.style.visibility = w && w.usedPercent > 0 ? '' : 'hidden';
                r.group.style.display = key === 'session' && layout === 'single' ? 'none' : '';
                r.group.dataset.level = w?.usedPercent >= 95 ? 'critical' : w?.usedPercent >= 80 ? 'high' : '';
            }
            c.session.textContent = session ? `${session.windowMinutes === 300 ? '5h' : 'Session'} · ${Math.round(session.usedPercent)}%` : '';
            c.session.hidden = true;
            const next = [['weekly', week], ['session', session]].filter(([, w]) => w && Number.isFinite(w.resetsAt)).sort((x, y) => x[1].resetsAt - y[1].resetsAt)[0];
            const left = next ? fmtDur(next[1].resetsAt - now) : '—';
            c.reset.textContent = next ? `↻ ${periodLabel(next[0], next[1])} ${left}` : '—';
            c.reset.title = next ? `Next reset: ${next[0] === 'session' ? 'session' : 'weekly'} quota in ${left}. ${new Date(next[1].resetsAt).toLocaleString()}` : 'Next reset time not reported.';
            const connection = q.connection?.state;
            c.state.textContent = !this.online ? 'Offline' : paused ? 'Paused' : connection === 'sign-in-required' ? 'Connect in Accounts' : connection === 'reconnect' ? 'Reconnect' : q.official?.error === 'rate limited' && !fresh ? `Rate limited · retrying${Number.isFinite(q.official.retryAt) ? ' at ' + new Date(q.official.retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}` :
                !q.available ? 'Waiting for usage' : !fresh ? 'Cached' : '';
            c.state.title = q.updatedAt ? `Last reading ${new Date(q.updatedAt).toLocaleString()}` : 'No reading yet';
            c.state.hidden = !c.state.textContent;
            c.resume.hidden = !paused; c.resume.disabled = !this.online;
            const range = rangeFor(q, layout, this.online, now);
            c.range.textContent = `Range ${range.value}`;
            c.range.title = range.title;
            c.range.dataset.state = range.state;
            c.range.dataset.rangeWindow = range.window;
            c.range.hidden = false; // desktop paints Range on paused cards too
            this.paintActivity(a, c, { histories, ceiling, blockRow });
        }
        this.renderDetails();
    }
    createActivity(c) {
        const burnLabel = el('span', { text: 'Burn' }), burnValue = el('strong');
        const burn = el('div', { class: 'qa-local-burn' }, [burnLabel, burnValue]);
        const chart = el('div', { class: 'qa-bars', role: 'img' });
        const bars = Array.from({ length: 12 }, () => { const bar = el('i'); chart.append(bar); return bar; });
        const cells = {};
        for (const [key, label] of [['block', 'Cost 5h'], ['today', 'Today'], ['week', '7d']]) {
            const l = el('span', { class: 'qa-cost-l', text: label }), v = el('span', { class: 'qa-cost-v', text: '—' });
            cells[key] = { el: el('span', { 'data-period': key }, [l, ' ', v]), l, v };
        }
        const costs = el('div', { class: 'qa-local-costs' }, Object.values(cells).map(x => x.el));
        c.activity.replaceChildren(burn, chart, costs);
        return (c.act = { burn, burnValue, chart, bars, costs, cells });
    }
    paintActivity(a, c, { histories, ceiling, blockRow }) {
        // The local collectors are provider-wide: only the two local CLI cards
        // carry them, never additional account profiles. Shown regardless of
        // the account quota's freshness; burn reads — once the reading ages.
        const entry = a.system ? this.activity[a.provider] : null;
        c.activity.hidden = !entry;
        if (!entry) return;
        const x = c.act || this.createActivity(c), d = entry.data, history = histories[a.provider];
        const reading = burnReading(d, history);
        x.burnValue.textContent = reading.value + reading.unit;
        x.burn.title = reading.title;
        const chartTitle = history ? `${history.length} min · 1-min bars · shared scale 0–${fmtTok(ceiling)} tok/min` : 'Burn history unavailable';
        x.chart.style.visibility = history ? '' : 'hidden';
        x.chart.title = chartTitle; x.chart.setAttribute('aria-label', chartTitle);
        x.chart.dataset.scale = String(ceiling);
        x.bars.forEach((bar, i) => {
            const n = history?.[i - (12 - history.length)] ?? null;
            bar.style.height = (n === null ? 0 : 100 * n / ceiling) + '%';
            bar.dataset.tokens = n === null ? '' : String(n);
        });
        const money = costFor(a.provider, d, entry.costs, { quotaFresh: this.online, blockRow });
        x.costs.title = money.title;
        x.cells.block.el.hidden = !blockRow;
        x.cells.today.l.textContent = blockRow ? 'Today' : 'Cost today';
        for (const [key, cell] of Object.entries(x.cells)) {
            const n = money.cells[key];
            if (n === null || n === undefined) { unroll(cell.v); cell.v.textContent = '—'; }
            else { const star = money.partial?.[key] ? '*' : ''; roll(cell.v, [n], ([v]) => `≈${fmtUsdTight(v)}${star}`); }
            cell.el.title = money.details?.[key] || money.title;
            cell.el.classList.toggle('unknown', n === null || n === undefined);
            cell.el.dataset.state = key === 'block' && money.hot ? 'hot' :
                key === 'today' && !blockRow && Number.isFinite(n) && n >= HOT_COST.today ? 'hot' : '';
        }
    }
    destroy() { this.dead = true; for (const c of this.controllers) c.abort(); this.controllers.clear(); this.root.remove(); }
}
