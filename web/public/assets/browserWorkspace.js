/** Device-local web tabs. Only the strip is shared with terminal sessions. */
import { maybeFocus } from '/m/focusPolicy.js?v=web-20261102';
import { nativeBrowserAvailable, mountNativeBrowser } from '/assets/nativeBrowser.js?v=web-titles-20261228';
import { mountChat } from '/assets/chatView.js?v=web-titles-20261228';

const LIMIT = 16;
const YOUTUBE = 'https://www.youtube.com/';
const YOUTUBE_HOSTS = new Set(['youtube', 'yt', 'youtube.com', 'www.youtube.com', 'm.youtube.com',
    'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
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

// The site blocks ordinary frames. Browse on the paired computer, but play a
// selected video locally so audio, controls and fullscreen work on this device.
function youtubeTarget(url) {
    const info = { title: 'YouTube', local: false, agent: false, youtube: true };
    const path = url.pathname;
    const id = url.hostname === 'youtu.be' ? path.slice(1).replace(/\/$/, '') :
        path === '/watch' ? url.searchParams.get('v') : path.match(/^\/(?:shorts|embed|live)\/([^/]+)\/?$/)?.[1];
    if (id && VIDEO_ID.test(id)) {
        const time = url.searchParams.get('start') || url.searchParams.get('t') || new URLSearchParams(url.hash.slice(1)).get('t');
        const match = time?.match(/^(?:(\d{1,4})h)?(?:(\d{1,6})m)?(\d{1,8})?s?$/i);
        const seconds = match ? (+match[1] || 0) * 3600 + (+match[2] || 0) * 60 + (+match[3] || 0) : 0;
        // Construct both URLs from known fields. Never send pairing or tracking
        // parameters from a pasted link to the player.
        const target = YOUTUBE + 'watch?v=' + id + (seconds ? '&start=' + seconds : '');
        const player = 'https://www.youtube-nocookie.com/embed/' + id + (seconds ? '?start=' + seconds : '');
        return { ...info, target, player };
    }
    if (url.hostname === 'youtu.be' || url.hostname.endsWith('youtube-nocookie.com')) {
        throw new Error('Enter a valid YouTube video link.');
    }
    url.protocol = 'https:';
    url.hostname = 'www.youtube.com';
    return { ...info, target: url.href };
}

export function resolveTarget(raw) {
    const text = String(raw || '').trim();
    if (!text || text.length > 4096) throw new Error('Enter a web address or local port.');
    if (/^\d{1,5}$/.test(text)) {
        const port = Number(text);
        if (!port || port > 65535) throw new Error('Use a port from 1 to 65535.');
        return { target: String(port), title: `:${port}`, local: true, path: `/preview/${port}/` };
    }
    const search = text.match(/^(?:youtube|yt)\s+(.+)$/i);
    if (search) {
        const results = new URL('results', YOUTUBE);
        results.searchParams.set('search_query', search[1]);
        return youtubeTarget(results);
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
    if (!url.port && YOUTUBE_HOSTS.has(url.hostname)) return youtubeTarget(url);
    const agent = !url.port && AGENT_SITES.find(site => site.hosts.includes(url.hostname));
    if (agent) {
        url.protocol = 'https:';
        // A saved or pasted callback has no matching live login flow. Never
        // replay it, even after removing its single-use query parameters.
        if (/^\/(?:api\/)?(?:auth|oauth)\/callback(?:\/|$)/i.test(url.pathname)) url = new URL(agent.url);
    }
    return { target: url.href, title: agent ? agent.title : url.hostname, local: false, agent: !!agent };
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
function tabName(value, limit = 64) {
    if (typeof value !== 'string') return '';
    const clean = value.slice(0, 512).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/\s+/g, ' ').trim();
    return [...clean].slice(0, limit).join('').trim();
}

function chatName(raw, provider) {
    const brand = provider === 'Gemini' ? '(?:Google )?Gemini' : provider;
    const divider = '\\s+[-–—|·]\\s+';
    const name = tabName(raw, 160).replace(new RegExp('^' + brand + divider + '|' + divider + brand + '$', 'ig'), '').trim();
    return /^(?:new chat|new conversation|ChatGPT|Claude|(?:Google )?Gemini)$/i.test(name) ? '' : name;
}

function storageKey(cfg) {
    try { return 'soa_web_pages:v1:' + new URL(cfg._resolvedBackend || cfg.backend || location.origin).origin; }
    catch (_) { return 'soa_web_pages:v1:local'; }
}

export class BrowserWorkspace {
    constructor(app) {
        this.app = app;
        this.cfg = window.__SOA_WEB__ || {};
        this.key = this.cfg._sandbox ? 'soa_web_pages:v1:sandbox' : storageKey(this.cfg);
        this.pages = [];
        this.views = new Map();
        this.windows = new Map();
        this.active = null;
        this.visible = false;
        this.revision = 0;
        try {
            const saved = JSON.parse(localStorage.getItem(this.key));
            for (const row of (Array.isArray(saved?.pages) ? saved.pages : []).slice(0, LIMIT)) {
                try {
                    const target = savedTarget(row.target);
                    const info = resolveTarget(target);
                    if (this.cfg._sandbox && info.local) continue;
                    const id = typeof row.id === 'string' && /^web-[a-z\d-]{8,80}$/i.test(row.id) ? row.id : null;
                    // Legacy bookmarks without a tab ID cannot distinguish two copies.
                    if (this.pages.some(page => page.id === id) || this.reusablePage(info, !id)) continue;
                    this.pages.push({ id: id || this.newId(), target, title: info.title, customTitle: tabName(row.customTitle) });
                } catch (_) { /* Skip malformed or obsolete bookmarks. */ }
            }
            this.active = this.pages[saved?.activeIndex || 0]?.id || null;
        } catch (_) {}
    }
    newId() { return 'web-' + (globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)); }
    reusablePage(info, legacy = false) {
        // Chats share a launch URL even after navigating to different conversations.
        if (info?.agent && !legacy) return;
        return this.pages.find(page => page.target === (info?.target || ''));
    }
    label(page) {
        if (page.customTitle || page.autoTitle) return page.customTitle || page.autoTitle;
        if (!AGENT_SITES.some(site => site.title === page.title)) return page.title;
        const index = this.pages.filter(p => p.title === page.title).indexOf(page);
        return index > 0 ? page.title + ' ' + (index + 1) : page.title;
    }
    get selectedId() { return this.visible ? this.active : null; }
    get current() { return this.pages.find(page => page.id === this.active); }
    save() {
        try {
            const pages = this.pages.filter(page => page.target);
            localStorage.setItem(this.key, JSON.stringify({
                // Conversation titles are live page metadata, never bookmarks.
                pages: pages.map(page => ({
                    id: page.id, target: savedTarget(page.target), customTitle: page.customTitle || undefined,
                })),
                activeIndex: Math.max(0, pages.indexOf(this.current)),
            }));
        } catch (_) { /* Storage limits must not interrupt a live page. */ }
    }
    button(text, title, click) { return el('button', { class: 'bw-btn', type: 'button', text, title, 'aria-label': title, onclick: click }); }
    finderItem(page) {
        return { id: page.id, title: this.label(page), extra: ['Web', page.title, page.autoTitle].join(' '), web: page };
    }
    paintTitle(page, tab = document.querySelector('[data-web-id="' + page.id + '"]')) {
        if (!tab) return;
        // Patch just this label so a reply never rebuilds the terminal strip
        // or moves keyboard focus away from an in-progress draft.
        const name = this.label(page);
        tab.title = (name === page.title ? name : page.title + ' · ' + name) + ' — Double-click to rename';
        tab.querySelector('.tab-label').textContent = name;
        tab.querySelector('.bw-select').setAttribute('aria-label', name);
        tab.querySelector('.x').setAttribute('aria-label', 'Close ' + name + ' web tab');
    }
    rename(page) {
        if (this.renameDialog?.open || !this.pages.includes(page)) return;
        const input = el('input', { type: 'text', class: 'bw-address', maxlength: '64', autocomplete: 'off',
            'aria-label': 'Tab name', placeholder: 'Automatic' });
        input.value = this.label(page);
        const finish = value => {
            if (this.pages.includes(page)) {
                page.customTitle = tabName(value);
                this.paintTitle(page);
                this.save();
            }
            dialog.close();
        };
        const form = el('form', { onsubmit: e => { e.preventDefault(); finish(input.value); } }, [
            el('strong', { text: 'Rename web tab' }), input,
            el('div', { class: 'bw-rename-actions' }, [
                this.button('Automatic', 'Use automatic name', () => finish('')),
                this.button('Cancel', 'Cancel', () => dialog.close()),
                el('button', { class: 'bw-btn', type: 'submit', text: 'Save' }),
            ]),
        ]);
        const dialog = this.renameDialog = el('dialog', { class: 'bw-rename', 'aria-label': 'Rename web tab',
            onkeydown: e => e.stopPropagation(), onclose: () => {
                if (this.renameDialog === dialog) this.renameDialog = null;
                dialog.remove();
            } }, [form]);
        document.body.append(dialog);
        dialog.showModal();
        input.select();
    }
    tabNodes() {
        return this.pages.map(page => {
            const { id } = page;
            const selected = this.selectedId === id;
            const rename = e => {
                if (e.target.closest('.x')) return;
                e.preventDefault();
                e.stopPropagation();
                this.rename(page);
            };
            const open = el('button', { type: 'button', class: 'bw-select', 'aria-keyshortcuts': 'F2',
                'aria-pressed': String(selected), onclick: () => { if (!selected) this.select(id); },
                onkeydown: e => { if (e.key === 'F2') rename(e); } }, [
                el('span', { class: 'bw-globe', 'aria-hidden': 'true' }),
                el('span', { class: 'tab-main' }, [el('span', { class: 'tab-label', dir: 'auto' })]),
            ]);
            // Match terminal long-press on touch screens without swallowing a swipe.
            open.addEventListener('pointerdown', e => {
                if (e.pointerType !== 'touch' || !e.isPrimary) return;
                const cancel = () => { clearTimeout(timer); hold.abort(); };
                const hold = new AbortController();
                const timer = setTimeout(() => {
                    cancel();
                    if (open.isConnected) this.rename(page);
                }, 550);
                for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
                    open.addEventListener(event, cancel, { signal: hold.signal });
                }
                open.addEventListener('pointermove', move => {
                    if (Math.hypot(move.clientX - e.clientX, move.clientY - e.clientY) > 8) cancel();
                }, { signal: hold.signal });
            });
            const close = el('button', { type: 'button', class: 'x', text: '×', onclick: () => this.close(id) });
            const tab = el('div', { class: 'tab bw-tab' + (selected ? ' active' : ''), 'data-web-id': id,
                ondblclick: rename, oncontextmenu: rename,
                onclick: e => { if (e.target === e.currentTarget && !selected) this.select(id); },
                onauxclick: e => { if (e.button === 1) this.close(id); } }, [open, close]);
            this.paintTitle(page, tab);
            return tab;
        });
    }
    mount() {
        if (this.panel) return;
        this.panel = el('section', { id: 'browser-workspace', class: 'bw-panel', 'aria-label': 'Web page', hidden: '' });
        this.address = el('input', { class: 'bw-address', type: 'text',
            placeholder: this.cfg._sandbox ? 'Web address' : 'Web address or localhost:port',
            'aria-label': 'Web address', autocomplete: 'off', spellcheck: 'false',
            oninput: () => {
                this.current.draft = this.address.value;
                this.updateNavigation(this.views.get(this.active));
            } });
        this.backButton = this.button('←', 'Back', () => {
            const view = this.views.get(this.active);
            if (view?.player && view.chat) {
                this.closePlayer(view);
                this.render();
                return;
            }
            (view?.native || view?.chat)?.back();
        });
        this.forwardButton = this.button('→', 'Forward', () => this.views.get(this.active)?.native?.forward());
        this.dismissButton = this.button('×', 'Close popup', () => this.views.get(this.active)?.native?.dismiss());
        this.reloadButton = this.button('↻', 'Reload active web page', () => this.reload());
        this.loginButton = this.button('Chrome sign-in', 'Chrome sign-in on this Mac', () => this.views.get(this.active)?.chat?.login?.open());
        this.loginButton.classList.add('bw-signin');
        this.windowButton = this.button('↗', 'Open or focus browser window', () => this.openWindow());
        this.goButton = el('button', { class: 'bw-btn', type: 'submit', text: 'Go' });
        this.restartButton = this.button('Start again', '', () => {
            const view = this.views.get(this.active);
            if (view?.player) {
                if (!view.chat) return this.navigate(YOUTUBE);
                this.closePlayer(view);
            }
            view?.chat?.restart();
            this.render();
        });
        const form = el('form', { class: 'bw-navigation', onsubmit: event => {
            event.preventDefault();
            // During sign-in the displayed origin is informational. Submitting
            // it would open the identity provider in an unrelated iframe.
            if (!this.goButton.hidden) this.navigate(this.address.value);
        } }, [this.backButton, this.forwardButton, this.reloadButton, this.address, this.dismissButton,
            this.goButton, this.restartButton, this.loginButton, this.windowButton]);
        this.status = el('div', { class: 'bw-status', role: 'status', 'aria-live': 'polite', hidden: '' });
        this.body = el('div', { class: 'bw-body' });
        this.empty = el('div', { class: 'bw-empty' }, [el('strong', { text: 'Open a web page' }),
            el('div', { class: 'bw-agents' }, [...AGENT_SITES, { title: 'YouTube', url: YOUTUBE }].map(site => this.button(site.title, `Open ${site.title}`, () => {
                this.navigate(site.url);
            }))) ]);
        this.body.append(this.empty);
        this.panel.append(form, this.status, this.body);
        // Same grid cell, separate DOM trees. Never reparent a running terminal or iframe.
        this.app.termsEl.after(this.panel);
        this.panel.addEventListener('keydown', event => {
            if ((event.ctrlKey || event.metaKey) && event.shiftKey) return;
            event.stopPropagation();
            if (event.key === 'Escape' && event.target === this.address) {
                delete this.current.draft;
                const view = this.views.get(this.active);
                this.address.value = view?.videoUrl || view?.host || this.current.target;
                this.updateNavigation(view);
                this.message();
                this.address.blur();
            }
        });
    }
    message(text = '') { this.status.textContent = text; this.status.hidden = !text; }
    nativeStatus(view) {
        this.message(view.state?.error || '');
        if (!view.state?.badRequest) return;
        const home = new URL(view.info.target).origin + '/';
        this.status.append(' ', this.button('Start again', 'Start again at ' + home, () => {
            this.message();
            view.native.navigate(home);
        }));
    }
    show(raw = '') {
        let info;
        try { if (raw) info = resolveTarget(raw); }
        catch (error) { this.show(); this.message(error.message); return; }
        const target = info?.target || '';
        let page = this.reusablePage(info);
        if (!page && this.pages.length >= LIMIT) {
            this.select(this.active || this.pages[0].id);
            this.message(`Close a web tab before adding another (${LIMIT} open).`);
            return;
        }
        if (!page) {
            page = { id: this.newId(), target, title: info?.title || 'New web tab' };
            this.pages.push(page);
            this.revision++;
        }
        this.select(page.id);
    }
    select(id) {
        const page = this.pages.find(p => p.id === id);
        if (!page) return;
        this.mount();
        this.active = id;
        this.visible = true;
        this.app.termsEl.inert = true;
        this.panel.hidden = false;
        this.message();
        this.save();
        this.render();
        this.app._syncTabsUI();
        if (!page.target) maybeFocus(this.address);
    }
    hide(sync = true) {
        if (!this.visible) return;
        this.visible = false;
        this.panel.hidden = true;
        this.views.get(this.active)?.chat?.setActive(false);
        this.views.get(this.active)?.native?.setActive(false);
        this.app.termsEl.inert = false;
        if (sync) this.app._syncTabsUI();
    }
    navigate(raw) {
        let info;
        try { info = resolveTarget(raw); } catch (error) { this.message(error.message); return false; }
        if (info.local && this.cfg._sandbox) { this.message('Connect to a computer to preview a local port.'); return false; }
        const page = this.current;
        delete page.draft;
        const existing = this.reusablePage(info);
        if (existing && existing !== page) {
            this.select(existing.id);
            if (!page.target) this.close(page.id);
            return true;
        }
        const view = this.views.get(page.id);
        if (page.target !== info.target || view?.native || view?.player) {
            if (view?.native && !info.local && info.target.startsWith('https://')) {
                view.info = info;
                view.host = info.target;
                view.native.navigate(savedTarget(info.target));
            } else this.dispose(page.id);
            delete page.windowName;
            page.target = info.target;
            page.title = info.title;
            delete page.autoTitle;
            this.revision++;
        }
        this.select(page.id);
        return true;
    }
    dispose(id) {
        const view = this.views.get(id);
        if (view) { view.abort.abort(); view.node.remove(); this.views.delete(id); }
        this.windows.delete(id);
    }
    close(id) {
        const index = this.pages.findIndex(page => page.id === id);
        if (index < 0) return;
        this.pages.splice(index, 1);
        this.dispose(id);
        this.revision++;
        if (this.active === id) {
            this.active = this.pages[Math.min(index, this.pages.length - 1)]?.id || null;
            if (this.visible && this.active) { this.select(this.active); return; }
            if (this.visible) {
                this.hide(false);
                if (this.app.viewMode === 'chat') this.app._enterChat();
                else if (this.app.viewMode === 'tabs') this.app._focusTerm(this.app.tabs.get(this.app.activeId));
            }
        }
        this.save();
        this.app._syncTabsUI();
    }
    render() {
        const page = this.current;
        this.empty.hidden = !!page.target;
        this.windowButton.disabled = !page.target;
        for (const [id, view] of this.views) view.node.hidden = id !== this.active;
        if (page.target && !this.views.has(page.id)) this.createView(page);
        const current = this.views.get(page.id);
        this.updateNavigation(current);
        if (current?.state?.error) this.nativeStatus(current);
        this.address.value = page.draft ?? current?.videoUrl ?? current?.host ?? page.target;
        for (const [id, view] of this.views) {
            view.chat?.setActive(this.visible && id === this.active && !view.player);
            view.native?.setActive(this.visible && id === this.active);
        }
    }
    updateNavigation(view) {
        this.reloadButton.disabled = !this.current?.target || !!(view && !view.chat && !view.native && !view.player && !view.frame);
        this.backButton.hidden = !view?.chat && !view?.native;
        this.backButton.disabled = !!view?.native && !view.state?.back;
        this.forwardButton.hidden = !view?.native;
        this.forwardButton.disabled = !view?.state?.forward;
        this.dismissButton.hidden = !view?.state?.popup;
        this.loginButton.hidden = !!view?.player || !view?.chat?.login?.available;
        this.goButton.hidden = !!(view?.chat || view?.player) && this.current.draft == null;
        this.restartButton.hidden = !this.goButton.hidden;
        if (this.goButton.hidden) {
            this.restartButton.textContent = view.signingIn ? 'Start again' : 'Home';
            this.restartButton.setAttribute('aria-label', this.restartButton.textContent + ' at ' + this.current.title);
            this.restartButton.title = view.info.youtube ? 'YouTube home' :
                'Start again at ' + this.current.title + '. Unsent text in this tab will be lost.';
        }
        this.address.setAttribute('aria-busy', String(!!view?.state?.loading));
        this.windowButton.title = view?.native ? 'Open site in default browser' : 'Open or focus browser window';
        this.windowButton.setAttribute('aria-label', this.windowButton.title);
    }
    showPlayer(view, info) {
        if (view.player || view.abort.signal.aborted) return;
        view.chat?.setActive(false);
        view.videoUrl = info.target;
        // Use a separate credentialless context under the web app's COEP.
        // The player needs the dashboard origin, never its pairing URL.
        view.player = el('iframe', { class: 'bw-player', title: 'YouTube player',
            credentialless: '', referrerpolicy: 'strict-origin-when-cross-origin',
            allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen', allowfullscreen: '',
            src: info.player });
        view.node.append(view.player);
    }
    closePlayer(view) {
        view.player.remove();
        delete view.player;
        delete view.videoUrl;
    }
    createView(page) {
        const info = resolveTarget(page.target);
        const node = el('div', { class: 'bw-page', id: page.id, role: 'region', 'aria-label': info.title });
        const view = { node, info, abort: new AbortController() };
        this.views.set(page.id, view); this.body.append(node);
        if (!info.local && !this.cfg._sandbox && info.target.startsWith('https://') && nativeBrowserAvailable()) {
            node.classList.add('bw-native');
            view.native = mountNativeBrowser({
                node, url: savedTarget(page.target), signal: view.abort.signal,
                onState: state => {
                    view.state = state;
                    if (state.address) view.host = state.address;
                    if (this.selectedId !== page.id) return;
                    if (view.host && page.draft == null) this.address.value = view.host;
                    this.updateNavigation(view);
                    this.nativeStatus(view);
                },
            });
            return;
        }
        if (info.player) {
            this.showPlayer(view, info);
            return;
        }
        if (info.agent || info.youtube) {
            if (this.cfg._sandbox) {
                node.append(el('div', { class: 'bw-external' }, [el('strong', { text: info.title }),
                    el('p', { text: info.youtube ? 'Paste a video link above to play it here, or connect a computer to browse.' :
                        'Connect a computer to use chat inside this tab.' }),
                    this.button('Open in browser ↗', 'Open or focus ' + info.title, () => this.openWindow(page))]));
                return;
            }
            view.chat = mountChat({
                node, title: info.title, url: savedTarget(page.target), signal: view.abort.signal,
                endpoint: action => previewUrl('/preview/6091/' + action, this.cfg),
                loginEndpoint: action => previewUrl('/preview/6092/' + action, this.cfg),
                onVideo: info.youtube ? id => {
                    if (typeof id !== 'string' || !VIDEO_ID.test(id) || this.selectedId !== page.id) return;
                    this.showPlayer(view, resolveTarget(YOUTUBE + 'watch?v=' + id));
                    this.render();
                } : null,
                onTitle: title => {
                    if (!info.agent || view.signingIn || view.abort.signal.aborted) return;
                    const before = this.label(page);
                    const next = chatName(title, info.title);
                    if (next === page.autoTitle) return;
                    page.autoTitle = next;
                    if (this.label(page) !== before) this.paintTitle(page);
                    if (this.app._tabMgr) this.app._renderTabManager();
                },
                onHost: (host, startUrl) => {
                    // Show the actual sign-in origin, never its OAuth path or tokens.
                    view.signingIn = !YOUTUBE_HOSTS.has(host) && !AGENT_SITES.some(site => site.hosts.includes(host));
                    view.host = host === new URL(startUrl).hostname ? startUrl : 'https://' + host + '/';
                    if (this.selectedId !== page.id) return;
                    if (page.draft == null) this.address.value = view.videoUrl || view.host;
                    this.updateNavigation(view);
                },
            });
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
    reload(page = this.current) {
        if (!page?.target) return;
        const view = this.views.get(page.id);
        if (view?.native) { view.native.reload(); return; }
        if (view?.player) { view.player.src = view.player.src; return; }
        if (view?.chat) { view.chat.reload(); return; }
        view?.abort.abort(); view?.node.remove(); this.views.delete(page.id); this.render();
    }
    openWindow(page = this.current) {
        if (!page?.target) return;
        const native = this.views.get(page.id)?.native;
        if (native) { native.external(); return; }
        const info = resolveTarget(this.views.get(page.id)?.videoUrl || page.target);
        const src = info.local ? previewUrl(info.path, this.cfg) : info.target;
        try {
            if (info.youtube && page.windowTarget !== src) {
                this.windows.delete(page.id);
                delete page.windowName;
                page.windowTarget = src;
            }
            let handle = this.windows.get(page.id);
            if (handle && !handle.closed) { handle.focus(); return; }
            handle = window.open('', page.windowName ||= `soa-${this.newId()}`);
            if (!handle) { this.message('Allow pop-ups for SoA, then try again.'); return; }
            // A previously opened cross-origin window may only allow focus.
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
