/** Persistent web companions for the desktop terminal. No daemon state. */
import { maybeFocus } from '/m/focusPolicy.js?v=web-20261102';

const VERSION = 'browser-workspace-20261220';
const LIMIT = 16;
export const AGENT_SITES = [
    { title: 'ChatGPT', url: 'https://chatgpt.com/', hosts: ['chatgpt.com', 'chat.openai.com'] },
    { title: 'Claude', url: 'https://claude.ai/', hosts: ['claude.ai'] },
    { title: 'Gemini', url: 'https://gemini.google.com/', hosts: ['gemini.google.com'] },
];
function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key === 'text') node.textContent = value;
        else if (key === 'class') node.className = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else if (value != null) node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
}

export function resolveTarget(raw) {
    const text = String(raw || '').trim();
    if (!text || text.length > 4096) throw new Error('Enter a web address or local port.');
    if (/^\d{1,5}$/.test(text)) {
        const port = Number(text);
        if (!port || port > 65535) throw new Error('Use a port from 1 to 65535.');
        return { target: String(port), title: `:${port}`, local: true, path: `/preview/${port}/` };
    }
    let value = text;
    if (!/^https?:\/\//i.test(value)) {
        if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^(?:localhost|127\.0\.0\.1):\d/i.test(value)) {
            throw new Error('Use an http or https web address.');
        }
        value = (/^(?:localhost|127\.0\.0\.1):/i.test(value) ? 'http://' : 'https://') + value;
    }
    let url;
    try { url = new URL(value); } catch (_) { throw new Error('Enter a valid web address.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Use an http or https address without a username or password.');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (local) {
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
        return { target: url.href, title: `:${port}`, local: true,
            path: `/preview/${port}${url.pathname}${url.search}${url.hash}` };
    }
    const agent = AGENT_SITES.find(site => site.hosts.some(h => url.hostname === h || url.hostname.endsWith('.' + h)));
    return { target: url.href, title: agent ? agent.title : url.hostname, local: false, external: !!agent };
}

// Bookmarks never include SoA pairing credentials or OAuth/login secrets.
export function savedTarget(raw) {
    const target = resolveTarget(raw).target;
    if (/^\d+$/.test(target)) return target;
    const url = new URL(target);
    for (const key of [...url.searchParams.keys()]) {
        if (/^(?:t|u|backend|token|access_token|refresh_token|id_token|password|code|state)$/i.test(key)) url.searchParams.delete(key);
    }
    if (/(?:^|[?&])(?:t|u|token|access_token|refresh_token|id_token|password|code)=/i.test(url.hash.slice(1))) url.hash = '';
    return url.href;
}
export function previewUrl(path, cfg = {}, origin = location.origin) {
    const base = String(cfg._resolvedBackend || cfg.backend || origin).replace(/\/+$/, '');
    const url = new URL(base + path);
    if (cfg._resolvedToken) url.searchParams.set('t', cfg._resolvedToken);
    if (cfg._resolvedUnlock) url.searchParams.set('u', cfg._resolvedUnlock);
    return url.href;
}
function storageKey(cfg) {
    try { return 'soa_web_pages:v1:' + new URL(cfg._resolvedBackend || cfg.backend || location.origin).origin; }
    catch (_) { return 'soa_web_pages:v1:local'; }
}

export class BrowserWorkspace {
    constructor(app) {
        this.app = app;
        this.cfg = window.__SOA_WEB__ || {};
        this.key = storageKey(this.cfg);
        this.pages = [];
        this.views = new Map();
        this.windows = new Map();
        this.active = null;
        this.visible = false;
        try {
            const saved = JSON.parse(localStorage.getItem(this.key));
            for (const row of (Array.isArray(saved?.pages) ? saved.pages : []).slice(0, LIMIT)) {
                try {
                    const target = savedTarget(row.target);
                    const id = /^web-[a-z\d-]{8,80}$/i.test(row.id) ? row.id : this.newId();
                    if (!this.pages.some(page => page.target === target || page.id === id)) this.pages.push({ id, target });
                } catch (_) { /* Skip malformed or obsolete bookmarks. */ }
            }
            this.active = this.pages[saved?.activeIndex || 0]?.id || null;
            this.expanded = !!saved?.expanded;
        } catch (_) {}
    }
    newId() { return 'web-' + (globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)); }
    save() {
        try {
            localStorage.setItem(this.key, JSON.stringify({
                pages: this.pages.map(page => ({ id: page.id, target: savedTarget(page.target) })),
                activeIndex: Math.max(0, this.pages.findIndex(page => page.id === this.active)), expanded: !!this.expanded,
            }));
        } catch (_) { /* Storage limits must not interrupt a live page. */ }
    }
    button(text, title, click) { return el('button', { class: 'bw-btn', type: 'button', text, title, 'aria-label': title, onclick: click }); }
    mount() {
        if (this.panel) return;
        if (!document.getElementById('browser-workspace-css')) document.head.append(el('link', {
            id: 'browser-workspace-css', rel: 'stylesheet', href: `/assets/browserWorkspace.css?v=${VERSION}`,
        }));
        const terms = this.app.termsEl || document.getElementById('terms');
        this.host = el('div', { class: 'bw-work-area' });
        terms.before(this.host);
        this.host.append(terms);
        this.panel = el('section', { id: 'browser-workspace', class: 'bw-panel', 'aria-label': 'Web workspace', hidden: '' });
        this.tabs = el('div', { class: 'bw-tabs', role: 'tablist', 'aria-label': 'Saved web pages' });
        this.sizeButton = this.button('⤢', 'Expand web workspace', () => this.expand());
        const header = el('div', { class: 'bw-head' }, [el('span', { class: 'bw-caption', text: 'WEB' }), this.tabs,
            this.button('+', 'New web page', () => { this.address.value = ''; maybeFocus(this.address); }),
            this.sizeButton, this.button('×', 'Hide web workspace', () => this.hide())]);
        this.address = el('input', { class: 'bw-address', type: 'text', placeholder: 'URL or localhost:port',
            'aria-label': 'Web address', autocomplete: 'off', spellcheck: 'false' });
        const form = el('form', { class: 'bw-navigation', onsubmit: event => {
            event.preventDefault(); this.add(this.address.value);
        } }, [this.address, el('button', { class: 'bw-btn', type: 'submit', text: 'Go' }),
            this.button('↻', 'Reload active web page', () => this.reload()),
            this.button('↗', 'Open or focus browser window', () => this.openWindow())]);
        this.status = el('div', { class: 'bw-status', role: 'status', 'aria-live': 'polite', hidden: '' });
        this.body = el('div', { class: 'bw-body' });
        this.empty = el('div', { class: 'bw-empty' }, [el('strong', { text: 'Your web workspace' }),
            el('span', { text: 'Keep pages beside your terminal.' }),
            el('div', { class: 'bw-agents' }, AGENT_SITES.map(site => this.button(site.title, `Add ${site.title}`, () => {
                if (this.add(site.url)) this.openWindow();
            }))) ]);
        this.body.append(this.empty);
        this.panel.append(header, form, this.status, this.body);
        this.host.append(this.panel);
        this.panel.addEventListener('keydown', event => {
            event.stopPropagation();
            if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); this.hide(); }
        });
    }
    message(text = '') { this.status.textContent = text; this.status.hidden = !text; }
    show(target) {
        this.mount(); this.visible = true; this.panel.hidden = false;
        this.host.classList.add('bw-open');
        this.host.classList.toggle('bw-expanded', !!this.expanded);
        this.syncButton();
        if (target) this.add(target); else this.render();
    }
    hide() {
        this.visible = false;
        if (this.panel) this.panel.hidden = true;
        this.host?.classList.remove('bw-open', 'bw-expanded');
        this.syncButton();
        const terminal = this.app.tabs?.get(this.app.activeId);
        if (terminal) this.app._focusTerm?.(terminal);
    }
    syncButton() { document.getElementById('toggle-web')?.setAttribute('aria-expanded', String(this.visible)); }
    expand() {
        this.expanded = !this.expanded;
        this.host.classList.toggle('bw-expanded', this.expanded);
        this.sizeButton.textContent = this.expanded ? '◧' : '⤢';
        const title = this.expanded ? 'Show terminal beside web page' : 'Expand web workspace';
        this.sizeButton.title = title;
        this.sizeButton.setAttribute('aria-label', title);
        this.save();
    }
    add(raw) {
        let info;
        try { info = resolveTarget(raw); } catch (error) { this.message(error.message); return false; }
        const existing = this.pages.find(page => page.target === info.target);
        if (!existing && this.pages.length >= LIMIT) { this.message(`Close a web tab before adding another (${LIMIT} open).`); return false; }
        const page = existing || { id: this.newId(), target: info.target };
        if (!existing) this.pages.push(page);
        this.active = page.id;
        this.message(); this.save(); this.render();
        return true;
    }
    close(id) {
        const index = this.pages.findIndex(page => page.id === id);
        if (index < 0) return;
        this.pages.splice(index, 1);
        const view = this.views.get(id);
        if (view) { view.abort.abort(); view.node.remove(); this.views.delete(id); }
        if (this.active === id) this.active = this.pages[Math.min(index, this.pages.length - 1)]?.id || null;
        this.save(); this.render();
    }
    render() {
        this.mount();
        this.tabs.replaceChildren(...this.pages.map(page => {
            const info = resolveTarget(page.target);
            return el('div', { class: 'bw-tab-group' }, [el('button', {
                class: 'bw-tab', type: 'button', role: 'tab', text: info.title,
                'aria-selected': String(page.id === this.active), 'aria-controls': page.id,
                tabindex: page.id === this.active ? '0' : '-1', title: page.target,
                onclick: () => { this.active = page.id; this.message(); this.save(); this.render(); },
                onkeydown: event => {
                    const index = this.pages.indexOf(page);
                    const next = event.key === 'ArrowRight' ? (index + 1) % this.pages.length
                        : event.key === 'ArrowLeft' ? (index + this.pages.length - 1) % this.pages.length : -1;
                    if (next < 0) return;
                    event.preventDefault(); this.active = this.pages[next].id; this.save(); this.render();
                    this.tabs.querySelector('[aria-selected="true"]')?.focus();
                },
            }), this.button('×', `Close ${info.title} web tab`, () => this.close(page.id))]);
        }));
        const page = this.pages.find(page => page.id === this.active);
        this.empty.hidden = !!page;
        for (const [id, view] of this.views) view.node.hidden = id !== this.active;
        if (!page) { this.address.value = ''; return; }
        this.address.value = page.target;
        if (!this.views.has(page.id)) this.createView(page);
        this.views.get(page.id).node.hidden = false;
    }
    createView(page) {
        const info = resolveTarget(page.target);
        const node = el('div', { class: 'bw-page', id: page.id, role: 'tabpanel', 'aria-label': info.title });
        const view = { node, info, abort: new AbortController() };
        this.views.set(page.id, view); this.body.append(node);
        if (info.external) {
            node.append(el('div', { class: 'bw-external' }, [el('strong', { text: info.title }),
                el('p', { text: 'This site requires its own browser window.' }),
                this.button(`Open ${info.title} ↗`, `Open or focus ${info.title}`, () => this.openWindow(page)),
                el('span', { text: 'Uses your browser’s existing sign-in.' })]));
            return;
        }
        const frame = el('iframe', { class: 'bw-frame', title: info.title, referrerpolicy: 'no-referrer',
            sandbox: 'allow-scripts allow-forms allow-same-origin allow-popups allow-modals allow-downloads' });
        view.frame = frame;
        const load = async () => {
            const src = info.local ? previewUrl(info.path, this.cfg) : info.target;
            if (info.local) {
                const loading = el('p', { class: 'bw-loading', text: 'Connecting…' }); node.append(loading);
                try {
                    const response = await fetch(src, { credentials: 'include', cache: 'no-store', signal: view.abort.signal });
                    const type = response.headers.get('content-type') || '';
                    if (!response.ok) throw new Error(`Could not open this port (HTTP ${response.status}).`);
                    if (!type.includes('text/html')) throw new Error('This port serves data rather than a web page.');
                    await response.body?.cancel();
                } catch (error) {
                    if (!view.abort.signal.aborted) {
                        loading.textContent = error.message || 'Could not reach this port.';
                        node.append(this.button('Retry', 'Retry local web page', () => this.reload(page)));
                    }
                    return;
                }
                loading.remove();
            }
            if (!this.views.has(page.id) || view.abort.signal.aborted) return;
            frame.src = src; node.append(frame);
            if (!info.local) node.append(el('div', { class: 'bw-frame-note' }, [el('span', { text: 'Page blocked or blank?' }),
                this.button('Open window ↗', 'Open or focus browser window', () => this.openWindow(page))]));
        };
        load();
    }
    reload(page = this.pages.find(row => row.id === this.active)) {
        if (!page) return;
        const view = this.views.get(page.id);
        if (view?.info.external) { this.openWindow(page); return; }
        view?.abort.abort(); view?.node.remove(); this.views.delete(page.id); this.render();
    }
    openWindow(page = this.pages.find(row => row.id === this.active)) {
        if (!page) return;
        const info = resolveTarget(page.target);
        const src = info.local ? previewUrl(info.path, this.cfg) : info.target;
        try {
            let handle = this.windows.get(page.id);
            if (handle && !handle.closed) { handle.focus(); return; }
            handle = window.open('', `soa-${page.id}`);
            if (!handle) { this.message('Allow pop-ups for SoA, then try again.'); return; }
            // A named window can survive a dashboard reload. Cross-origin access
            // throws for that existing window; focus it without resetting a chat.
            let blank = false;
            try { blank = handle.location.href === 'about:blank'; } catch (_) {}
            handle.opener = null;
            if (blank) handle.location.href = src;
            this.windows.set(page.id, handle); handle.focus(); this.message();
        } catch (_) { this.message('Could not open the browser window.'); }
    }
}
export function workspace(app) {
    if (!app._browserWorkspace) app._browserWorkspace = new BrowserWorkspace(app);
    return app._browserWorkspace;
}
export function installBrowserWorkspace(app) {
    document.getElementById('toggle-web')?.addEventListener('click', () => {
        const panel = workspace(app);
        if (panel.visible) panel.hide(); else panel.show();
    });
}
