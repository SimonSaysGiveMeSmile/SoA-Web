// Connections this device has made, kept so a dropped link is one tap from
// back. Stored ONLY in this browser's localStorage: nothing here is sent to
// the account, the desktop, or any other server. The token and unlock never
// appear in the list UI or in ANY URL: a reconnect always happens in place
// (app.js _connectSaved), because a navigated URL — fragment included — is
// written to browser history and history sync.
const KEY = 'soa.m.links.v1';
const MAX = 12;

// A stable, token-free id: FNV-1a over backend + token. It is a list key, not
// a secret, and it is short so it can never be mistaken for the token itself.
function linkId(backend, token) {
    let h = 0x811c9dc5;
    for (const ch of `${backend}\n${token}`) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
}

function clean(origin) {
    try { const u = new URL(origin); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch (_) { return null; }
}

export class SavedLinks {
    constructor(storage) {
        this.storage = storage;
        this.links = [];
        try {
            const saved = JSON.parse(storage.getItem(KEY) || 'null');
            if (saved?.version === 1 && Array.isArray(saved.links))
                this.links = saved.links.filter(l => l && clean(l.backend) && typeof l.token === 'string' && l.token).slice(0, MAX);
        } catch (_) { /* corrupt or blocked storage must not prevent boot */ }
    }

    _persist() {
        try { this.storage.setItem(KEY, JSON.stringify({ version: 1, links: this.links })); } catch (_) { /* private mode */ }
    }

    /** Record (or refresh) the connection that just authenticated. */
    remember({ backend, token, altOrigin = null, unlock = '' }) {
        backend = clean(backend);
        if (!backend || !token) return null;
        const id = linkId(backend, token);
        // One row per desktop: re-pairing it replaces the old token rather
        // than leaving a dead row beside the live one.
        const old = this.links.find(l => l.backend === backend);
        this.links = this.links.filter(l => l.backend !== backend);
        const link = { id, backend, token, created: old && old.token === token ? old.created : Date.now(),
            tabId: old && old.token === token ? old.tabId : undefined, tabTitle: old && old.token === token ? old.tabTitle : undefined,
            // An empty unlock means "not known now" (a ping timed out, say),
            // not "has none": keep the one this token already had.
            altOrigin: clean(altOrigin), unlock: unlock || (old && old.token === token && old.unlock) || '', used: Date.now() };
        this.links.unshift(link);
        this.links.length = Math.min(this.links.length, MAX);
        this._persist();
        return link;
    }

    /** The tab this device was last looking at on that connection. */
    setTab(id, tab) {
        const link = this.links.find(l => l.id === id);
        if (!link || !tab) return;
        const title = String(tab.title || tab.name || '').slice(0, 120);
        if (link.tabId === tab.id && link.tabTitle === title) return;
        Object.assign(link, { tabId: tab.id, tabTitle: title });
        this._persist();
    }

    get(id) { return this.links.find(l => l.id === id) || null; }
    forget(id) { this.links = this.links.filter(l => l.id !== id); this._persist(); }
    forgetAll() { this.links = []; this._persist(); }
}

/** What the list shows: host, last tab, last used. Never the token. */
export function describeLink(link, now = Date.now()) {
    let host = link.backend;
    try { host = new URL(link.backend).host; } catch (_) {}
    const mins = Math.max(0, Math.round((now - (link.used || 0)) / 60000));
    const ago = mins < 1 ? 'just now' : mins < 60 ? `${mins}m ago` : mins < 2880 ? `${Math.round(mins / 60)}h ago` : `${Math.round(mins / 1440)}d ago`;
    return { host, tab: link.tabTitle ? `#${link.tabId} ${link.tabTitle}` : '', ago };
}
