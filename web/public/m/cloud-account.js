/** Account discovery uses Supabase Auth + RLS; pairing still gates the desktop. */
import defaultCloud from './cloud-config.js';
export const CLOUD_KEY = 'soa.m.cloud';
const SESSION_KEY = 'soa.m.cloud.session';
let pending = Promise.resolve();
let configVersion = 0;
let memoryConfig = null;
let memorySession = null;

export function normalizeCloudConfig(value) {
    try {
        const u = new URL(String(value?.url || '').trim());
        const anonKey = String(value?.anonKey || '').trim();
        if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') return null;
        if (anonKey.length < 20 || anonKey.startsWith('sb_secret_')) return null;
        try {
            const payload = anonKey.split('.')[1]?.replace(/-/g, '+').replace(/_/g, '/');
            if (payload && JSON.parse(atob(payload)).role === 'service_role') return null;
        } catch (_) {}
        return { url: u.origin, anonKey };
    } catch (_) { return null; }
}

export function readCloudConfig() {
    try {
        const cfg = normalizeCloudConfig(JSON.parse(localStorage.getItem(CLOUD_KEY) || 'null'));
        if (cfg) return cfg;
    } catch (_) { if (memoryConfig) return memoryConfig; }
    return normalizeCloudConfig(globalThis.window?.__SOA_CLOUD__) || normalizeCloudConfig(defaultCloud);
}

export function saveCloudConfig(value) {
    const cfg = normalizeCloudConfig(value);
    if (!cfg) throw new Error('Enter a valid HTTPS project URL and public publishable or anon key.');
    if (readCloudConfig()?.url !== cfg.url) { configVersion++; saveCloudSession(null); }
    memoryConfig = cfg;
    try { localStorage.setItem(CLOUD_KEY, JSON.stringify(cfg)); } catch (_) {}
}

export function readCloudSession() {
    let s;
    try {
        s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    } catch (_) { s = memorySession; }
    // An unbound legacy token must never be sent to a different project.
    return s?.refreshToken && s.project === readCloudConfig()?.url ? s : null;
}

export function saveCloudSession(value) {
    memorySession = value?.refreshToken ? value : null;
    try {
        if (value?.refreshToken) localStorage.setItem(SESSION_KEY, JSON.stringify(value));
        else localStorage.removeItem(SESSION_KEY);
    } catch (_) {}
}

function authError(r) {
    const j = r.json || {};
    return j.error_description || j.msg || j.message || j.error || `Account service error (${r.status}).`;
}
const signedOut = (message = 'Your session expired. Sign in again.') => Object.assign(new Error(message), { signedOut: true });

// Rotating refresh tokens must be used once. Web Locks also serialize across
// tabs; the queue covers WebViews without that API and multiple open dialogs.
function sessionLock(fn) {
    if (globalThis.navigator?.locks) return navigator.locks.request('soa-cloud-session', fn);
    const result = pending.then(fn, fn);
    pending = result.catch(() => {});
    return result;
}

export class CloudClient {
    constructor(cfg) {
        this.cfg = normalizeCloudConfig(cfg);
        if (!this.cfg) throw new Error('Account setup is incomplete.');
        this._access = null;
        this._version = configVersion;
    }

    _check() {
        if (this._version !== configVersion || readCloudConfig()?.url !== this.cfg.url) throw signedOut('Account project changed. Sign in again.');
    }

    async _req(path, { method = 'GET', body, bearer } = {}) {
        const headers = { apikey: this.cfg.anonKey, accept: 'application/json' };
        if (body !== undefined) headers['content-type'] = 'application/json';
        if (bearer) headers.authorization = 'Bearer ' + bearer;
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 12000);
        try {
            const res = await fetch(this.cfg.url + path, {
                method, headers, signal: ctl.signal,
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            let json = null;
            try { json = JSON.parse(await res.text()); } catch (_) {}
            return { ok: res.ok, status: res.status, json };
        } catch (e) {
            throw new Error(e?.name === 'AbortError' ? 'The account service timed out.' : 'The account service is unreachable. Check your connection.');
        } finally { clearTimeout(timer); }
    }

    _keep(j, email, sessionId) {
        this._check();
        if (!j?.access_token || !j?.refresh_token || !j?.user?.id) throw new Error('The account service returned an invalid session. Try again.');
        // getRandomValues also works on HTTP LAN origins; randomUUID does not.
        const id = sessionId || Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
        saveCloudSession({ project: this.cfg.url, sessionId: id, refreshToken: j.refresh_token,
            email: j.user.email || email || '', userId: j.user.id });
        const ttl = Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : 3600000;
        this._access = { token: j.access_token, exp: Date.now() + ttl, sessionId: id };
    }

    signIn(email, password, signup = false) {
        return sessionLock(async () => {
            this._check();
            const r = await this._req(signup ? '/auth/v1/signup' : '/auth/v1/token?grant_type=password',
                { method: 'POST', body: { email: String(email).trim().toLowerCase(), password } });
            this._check();
            if (!r.ok) throw new Error(authError(r));
            if (signup && !r.json?.access_token && (r.json?.id || r.json?.user?.id)) return { pending: true };
            this._keep(r.json, email);
            return { pending: false };
        });
    }

    token(force = false) { return sessionLock(() => this._token(force)); }

    async _token(force = false) {
        this._check();
        const s = readCloudSession();
        if (!s) throw signedOut('Sign in to continue.');
        if (!force && this._access?.sessionId === s.sessionId && this._access.exp - 60000 > Date.now()) return this._access.token;
        const r = await this._req('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: s.refreshToken } });
        this._check();
        if (readCloudSession()?.refreshToken !== s.refreshToken) throw signedOut('Account changed. Sign in again.');
        if (!r.ok) {
            if ([400, 401, 403].includes(r.status)) {
                saveCloudSession(null); this._access = null;
                throw signedOut();
            }
            throw new Error(authError(r));
        }
        this._keep(r.json, s.email, s.sessionId);
        return this._access.token;
    }

    async instances() {
        const path = '/rest/v1/soa_instances?select=install_id,host,version,public_url,lan_urls,pair_token,password_required,updated_at&order=updated_at.desc';
        let r = await this._req(path, { bearer: await this.token() });
        if (r.status === 401) r = await this._req(path, { bearer: await this.token(true) });
        this._check();
        if (!readCloudSession()) throw signedOut('Signed out.');
        if (!r.ok) throw new Error(authError(r));
        if (!Array.isArray(r.json)) throw new Error('Could not read your desktops. Try again.');
        return r.json;
    }

    signOut() {
        return sessionLock(async () => {
            this._check();
            let bearer;
            try { bearer = await this._token(); } catch (_) {}
            this._check();
            saveCloudSession(null); this._access = null;
            if (bearer) {
                try { await this._req('/auth/v1/logout?scope=local', { method: 'POST', bearer }); } catch (_) {}
            }
        });
    }
}
