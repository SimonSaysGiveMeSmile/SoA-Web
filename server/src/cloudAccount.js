/**
 * cloudAccount.js — an OPTIONAL account layer: "find my desktop" when the QR
 * and the tunnel are both gone.
 *
 * The pairing QR hands the phone a bearer URL (tunnel origin + session token).
 * That URL is only as durable as the tunnel: a quick tunnel rotates on every
 * restart, a laptop that slept through the night comes back on a new hostname,
 * and the phone is left holding a dead door with no way to learn the new one
 * except walking back to the desktop and scanning again. This module gives
 * the phone a second way in that does not depend on the desktop being in
 * front of the user: the desktop signs in to an account, and keeps ONE row
 * per install up to date with its current doors (tunnel URL, LAN URLs,
 * optionally the pairing token). The phone signs in to the same account, reads
 * the row, and connects with the ordinary pairing flow — nothing downstream
 * changes.
 *
 * The shape is lifted from an earlier app's account layer (local-first, Supabase Auth,
 * one JSONB-ish row per identity, Row-Level Security as the boundary) with the
 * same three properties kept on purpose:
 *
 *   - OFF UNTIL CONFIGURED. With no project URL + anon key (env or state file)
 *     every function is a no-op, no account UI is offered, and the daemon
 *     behaves exactly as it did before this existed.
 *   - THE DESKTOP OWNS THE DATA. The row is a *cache of a fact the daemon
 *     already knows* (its own doors). Losing the cloud loses nothing; the row
 *     is re-published on the next tick. Nothing is ever READ back into the
 *     daemon from the cloud.
 *   - RLS IS THE BOUNDARY, NOT APP CODE. `auth.uid() = user_id` on every policy
 *     means a signed-in phone can only ever see its own account's installs;
 *     the anon key is public by design (see deploy/supabase/soa_instances.sql).
 *
 * Only the daemon's USER session is stored (a refresh token, 0600): no service
 * key exists anywhere. The pairing token is published only while the
 * `publishToken` switch is on (default on — that is the whole point of the
 * fallback); the pairing PASSWORD (clientAuth) is never published, so it stays
 * the factor the cloud row cannot carry, exactly like the QR.
 *
 * Talks to Supabase's REST surface (GoTrue + PostgREST) with plain fetch:
 * four endpoints, no SDK, no new dependency.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateFile } = require('./stateDir');

const FILE = stateFile('cloud-account.json');
const TABLE = 'soa_instances';
const AGENT = 'soa-web';
const POLL_MS = 30 * 1000;               // how often the doors are compared
const HEARTBEAT_MS = 10 * 60 * 1000;     // re-publish an unchanged row this often (liveness)
const FETCH_TIMEOUT_MS = 10 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;       // refresh the access token this long before it expires

function _readFile() {
    try {
        const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        return j && typeof j === 'object' ? j : {};
    } catch (_) { return {}; }
}
function _writeFile(rec) {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(FILE, 0o600);
}

function _cleanUrl(u) {
    try {
        const p = new URL(String(u || '').trim());
        if (p.protocol !== 'https:' || p.username || p.password || p.search || p.hash || p.pathname !== '/') return '';
        return p.origin;
    } catch (_) { return ''; }
}

function _publicKey(key) {
    if (key.length < 20 || key.startsWith('sb_secret_')) return false;
    try { if (JSON.parse(Buffer.from(key.split('.')[1], 'base64url')).role === 'service_role') return false; } catch (_) {}
    return true;
}

function _hasSession(rec, p) {
    return !!(p && rec.refreshToken && (rec.sessionProject || rec.url) === p.url);
}

function _dropSession(rec) {
    for (const key of ['refreshToken', 'email', 'userId', 'sessionProject', 'signedInAt']) delete rec[key];
    return rec;
}

/** The project this install talks to: env wins, then the state file, else null. */
function project(env = process.env) {
    const rec = _readFile();
    const fromEnv = _cleanUrl(env.SOA_CLOUD_URL) && String(env.SOA_CLOUD_ANON_KEY || '').trim();
    const url = fromEnv ? _cleanUrl(env.SOA_CLOUD_URL) : _cleanUrl(rec.url);
    const anonKey = fromEnv ? String(env.SOA_CLOUD_ANON_KEY).trim() : String(rec.anonKey || '').trim();
    if (!url || !_publicKey(anonKey)) return null;
    return { url, anonKey, source: fromEnv ? 'env' : 'file' };
}

/** A stable per-install id, minted once. Also the row's primary key. */
function installId() {
    const rec = _readFile();
    if (typeof rec.installId === 'string' && rec.installId.length >= 16) return rec.installId;
    const id = crypto.randomUUID();
    try { _writeFile({ ...rec, installId: id }); } catch (_) { /* read-only fs: ephemeral id */ }
    return id;
}

class CloudAccount {
    constructor({ fetch: fetchImpl, now, log, hostname, version, env } = {}) {
        this._fetch = fetchImpl || globalThis.fetch;
        this._now = now || Date.now;
        this._log = log || ((...a) => console.log('cloud:', ...a));
        this._hostname = hostname || (() => os.hostname());
        this._version = version || 'dev';
        this._env = env || process.env;
        this._access = null;         // { token, exp } — memory only, never on disk
        this._lastPayload = null;    // serialised row last accepted by the cloud
        this._lastPublish = null;    // { at, ok, error, publicUrl }
        this._timer = null;
        this._snapshot = null;
        this._inflight = null;
        this._refresh = null;
        this._generation = 0;
        this._signingOut = false;
    }

    // ── config ──────────────────────────────────────────────────────────
    configured() { return !!project(this._env); }

    /** What /api/ping may advertise: the public half only (the anon key is public by design). */
    publicConfig() {
        const p = project(this._env);
        return p ? { url: p.url, anonKey: p.anonKey } : null;
    }

    status() {
        const p = project(this._env);
        const rec = _readFile();
        return {
            configured: !!p,
            source: p ? p.source : null,
            url: p ? p.url : null,
            installId: p ? installId() : null,
            signedIn: _hasSession(rec, p),
            email: _hasSession(rec, p) ? rec.email || null : null,
            userId: _hasSession(rec, p) ? rec.userId || null : null,
            publishToken: rec.publishToken !== false,
            lastPublish: this._lastPublish,
            table: TABLE,
        };
    }

    setProject({ url, anonKey } = {}) {
        if (this._signingOut) return { ok: false, error: 'sign-out in progress' };
        const cleanUrl = _cleanUrl(url);
        const key = String(anonKey || '').trim();
        if (!cleanUrl) return { ok: false, error: 'project URL must be https://<ref>.supabase.co (no path)' };
        if (!_publicKey(key)) return { ok: false, error: 'use a publishable or anon key, never a secret or service-role key' };
        const rec = _readFile();
        // A different project means a different auth server: the stored
        // session cannot be valid there, so drop it rather than loop on 401s.
        const changed = rec.url !== cleanUrl;
        const next = { ...rec, url: cleanUrl, anonKey: key, updatedAt: new Date(this._now()).toISOString() };
        if (changed) { _dropSession(next); this._invalidate(); }
        _writeFile(next);
        this._lastPayload = null;
        return { ok: true, ...this.status() };
    }

    clearProject() {
        if (this._signingOut) return { ok: false, error: 'sign-out in progress' };
        const rec = _readFile();
        _writeFile({ installId: rec.installId, publishToken: rec.publishToken });
        this._invalidate();
        return { ok: true, ...this.status() };
    }

    setPublishToken(on) {
        const rec = _readFile();
        _writeFile({ ...rec, publishToken: !!on });
        this._lastPayload = null;   // the row's content changed shape: republish
        return { ok: true, ...this.status() };
    }

    // ── auth (GoTrue REST) ──────────────────────────────────────────────
    async signIn({ email, password, signup = false } = {}) {
        if (this._signingOut) return { ok: false, error: 'sign-out in progress' };
        const p = project(this._env);
        if (!p) return { ok: false, error: 'cloud account is not configured' };
        const em = String(email || '').trim().toLowerCase();
        const pw = String(password || '');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return { ok: false, error: 'enter a valid email' };
        if (!pw || (signup && pw.length < 6)) return { ok: false, error: signup ? 'password must be at least 6 characters' : 'enter your password' };
        if (this.status().signedIn) return { ok: false, error: 'sign out before switching accounts' };
        this._invalidate();
        const generation = this._generation;

        const path_ = signup ? '/auth/v1/signup' : '/auth/v1/token?grant_type=password';
        let res;
        try {
            res = await this._req(p, path_, { method: 'POST', body: { email: em, password: pw } });
        } catch (e) {
            return { ok: false, error: e.message };
        }
        if (!this._current(p, generation)) return { ok: false, error: 'account changed — try again' };
        if (!res.ok) return { ok: false, error: _authError(res) };
        const j = res.json || {};
        // Sign-up with email confirmation ON returns the user but no session:
        // the account exists, the user must click the mail, then sign in.
        if (!j.access_token || !j.refresh_token) {
            if (!signup || !(j.id || j.user?.id)) return { ok: false, error: 'the account service did not return a session — try again' };
            return { ok: true, pending: true, error: null, ...this.status(),
                     message: 'account created — confirm the email, then sign in' };
        }
        try { this._storeSession(j, em, p); }
        catch (e) { return { ok: false, error: e.message }; }
        this._lastPayload = null;
        // Publish right away when the loop is running, so the phone can find
        // this desktop the moment the desktop signs in.
        if (this._snapshot) this.publishNow().catch(() => {});
        return { ok: true, pending: false, ...this.status() };
    }

    async signOut() {
        if (this._signingOut) return { ok: false, error: 'sign-out in progress' };
        this._signingOut = true;
        const p = project(this._env);
        // Cancel late sign-ins; let an already-sent publish finish before
        // deleting its row so it cannot reappear after sign-out.
        this._generation++;
        try {
            if (this._inflight) await this._inflight;
            if (this._refresh) { try { await this._refresh; } catch (_) {} }
            let bearer;
            try { if (_hasSession(_readFile(), p)) bearer = await this._accessToken(p); } catch (_) {}
            const id = _readFile().installId;
            _writeFile(_dropSession(_readFile()));
            this._invalidate();
            if (bearer) {
                try { await this._req(p, `/rest/v1/${TABLE}?install_id=eq.${encodeURIComponent(id)}`,
                    { method: 'DELETE', bearer, prefer: 'return=minimal' }); } catch (_) {}
                try { await this._req(p, '/auth/v1/logout?scope=local', { method: 'POST', bearer }); } catch (_) {}
            }
        } finally {
            this._signingOut = false;
        }
        return { ok: true, ...this.status() };
    }

    _invalidate() {
        this._generation++;
        this._access = null;
        this._refresh = null;
        this._lastPayload = null;
        this._lastPublish = null;
    }

    _current(p, generation) {
        return generation === this._generation && project(this._env)?.url === p.url;
    }

    _storeSession(j, email, p) {
        if (!j?.access_token || !j?.refresh_token || !j?.user?.id) throw new Error('the account service returned an invalid session');
        const rec = _readFile();
        _writeFile({
            ...rec,
            refreshToken: j.refresh_token,
            sessionProject: p.url,
            email: (j.user && j.user.email) || email || rec.email || null,
            userId: (j.user && j.user.id) || rec.userId || null,
            signedInAt: new Date(this._now()).toISOString(),
        });
        const ttl = Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : 3600 * 1000;
        this._access = { token: j.access_token, exp: this._now() + ttl, project: p.url };
    }

    /** A live access token, refreshing (and rotating the stored refresh token) when needed. */
    async _accessToken(p, { force = false } = {}) {
        const rec = _readFile();
        if (!_hasSession(rec, p) || project(this._env)?.url !== p.url) throw Object.assign(new Error('not signed in'), { signedOut: true });
        if (!force && this._access?.project === p.url && this._access.exp - REFRESH_SKEW_MS > this._now()) return this._access.token;
        if (this._refresh) return this._refresh;
        const generation = this._generation;
        const run = this._refreshToken(p, rec, generation);
        this._refresh = run;
        try { return await run; } finally { if (this._refresh === run) this._refresh = null; }
    }

    async _refreshToken(p, rec, generation) {
        const res = await this._req(p, '/auth/v1/token?grant_type=refresh_token',
                                    { method: 'POST', body: { refresh_token: rec.refreshToken } });
        if (!this._current(p, generation)) throw new Error('account changed — try again');
        if (!res.ok) {
            // 400/401 here means the refresh token is dead (revoked, rotated
            // elsewhere, project reset): we are signed out, and pretending
            // otherwise would just loop. Anything else is transient.
            if (res.status === 400 || res.status === 401 || res.status === 403) {
                const cur = _readFile();
                _writeFile(_dropSession(cur));
                this._access = null;
                throw Object.assign(new Error('session expired — sign in again'), { signedOut: true });
            }
            throw new Error(`token refresh failed: ${_authError(res)}`);
        }
        this._storeSession(res.json, rec.email, p);
        return this._access.token;
    }

    // ── publish (PostgREST upsert) ──────────────────────────────────────
    /**
     * The row for this install. `snapshot` is what the daemon knows right now:
     *   { publicUrl, lanUrls, pairToken, passwordRequired, state }
     */
    buildRow(snapshot = {}) {
        const rec = _readFile();
        const shareToken = rec.publishToken !== false;
        return {
            install_id: installId(),
            user_id: rec.userId || null,
            host: String(this._hostname() || '').slice(0, 120),
            agent: AGENT,
            version: String(this._version || 'dev').slice(0, 60),
            public_url: snapshot.publicUrl || null,
            lan_urls: Array.isArray(snapshot.lanUrls) ? snapshot.lanUrls.slice(0, 8) : [],
            pair_token: shareToken && snapshot.pairToken ? String(snapshot.pairToken) : null,
            password_required: !!snapshot.passwordRequired,
            state: snapshot.state && typeof snapshot.state === 'object' ? snapshot.state : {},
            updated_at: new Date(this._now()).toISOString(),
        };
    }

    /**
     * Upsert the row if it changed (or the heartbeat is due). Returns
     * { published: bool, reason } and never throws — the daemon must not care.
     */
    async publish(snapshot, { force = false } = {}) {
        if (this._signingOut) return { published: false, reason: 'sign-out in progress' };
        const p = project(this._env);
        if (!p) return { published: false, reason: 'not configured' };
        const rec = _readFile();
        if (!_hasSession(rec, p)) return { published: false, reason: 'not signed in' };
        if (this._inflight) return this._inflight;
        this._inflight = this._publish(p, snapshot, force).finally(() => { this._inflight = null; });
        return this._inflight;
    }

    async _publish(p, snapshot, force) {
        const generation = this._generation;
        const row = this.buildRow(snapshot);
        // updated_at is the heartbeat; compare everything else.
        const { updated_at, ...rest } = row;
        const key = JSON.stringify(rest);
        const heartbeatDue = !this._lastPublish || !this._lastPublish.ok
            || (this._now() - this._lastPublish.at) >= HEARTBEAT_MS;
        const changed = key !== this._lastPayload;
        if (!force && !changed && !heartbeatDue) return { published: false, reason: 'unchanged' };

        const attempt = async (forceRefresh) => {
            const bearer = await this._accessToken(p, { force: forceRefresh });
            if (!this._current(p, generation)) throw new Error('account changed — try again');
            if (!row.user_id) row.user_id = _readFile().userId || null;
            return this._req(p, `/rest/v1/${TABLE}?on_conflict=install_id`, {
                method: 'POST', bearer, body: row,
                prefer: 'resolution=merge-duplicates,return=minimal',
            });
        };
        try {
            let res = await attempt(false);
            if (!this._current(p, generation)) return { published: false, reason: 'account changed' };
            // A 401 with a token we thought was fresh: refresh once and retry.
            if (res.status === 401) res = await attempt(true);
            if (!this._current(p, generation)) return { published: false, reason: 'account changed' };
            if (!res.ok) {
                const err = _restError(res);
                this._lastPublish = { at: this._now(), ok: false, error: err, publicUrl: row.public_url };
                this._log('publish failed:', err);
                return { published: false, reason: err };
            }
            this._lastPayload = key;
            this._lastPublish = { at: this._now(), ok: true, error: null, publicUrl: row.public_url };
            return { published: true, reason: changed ? 'changed' : (force ? 'forced' : 'heartbeat') };
        } catch (e) {
            const err = e && e.message || String(e);
            if (this._current(p, generation)) this._lastPublish = { at: this._now(), ok: false, error: err, publicUrl: row.public_url, signedOut: !!(e && e.signedOut) };
            this._log('publish failed:', err);
            return { published: false, reason: err };
        }
    }

    // ── the loop ────────────────────────────────────────────────────────
    /** `snapshot()` is asked every tick for the daemon's current doors. */
    start({ snapshot, intervalMs = POLL_MS } = {}) {
        this._snapshot = snapshot || (() => ({}));
        this.stop();
        this._timer = setInterval(() => { this._tick().catch(() => {}); }, intervalMs);
        if (this._timer.unref) this._timer.unref();
        return this._tick();
    }

    stop() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
    }

    async _tick(force = false) {
        if (!this._snapshot) return { published: false, reason: 'not started' };
        if (!this.configured() || !_readFile().refreshToken) return { published: false, reason: 'off' };
        let snap = {};
        try { snap = (await this._snapshot()) || {}; } catch (_) { /* a broken snapshot must not stop the loop */ }
        return this.publish(snap, { force });
    }

    publishNow() { return this._tick(true); }

    // ── transport ───────────────────────────────────────────────────────
    async _req(p, path_, { method = 'GET', body, bearer, prefer } = {}) {
        const headers = { apikey: p.anonKey, accept: 'application/json' };
        if (body !== undefined) headers['content-type'] = 'application/json';
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        if (prefer) headers.prefer = prefer;
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
        if (timer.unref) timer.unref();
        try {
            const res = await this._fetch(p.url + path_, {
                method, headers, signal: ctl.signal,
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            let json = null;
            try { const t = await res.text(); json = t ? JSON.parse(t) : null; } catch (_) { json = null; }
            return { ok: res.ok, status: res.status, json };
        } catch (e) {
            const msg = e && e.name === 'AbortError' ? 'cloud request timed out' : `cloud unreachable: ${e && e.message || e}`;
            throw new Error(msg);
        } finally { clearTimeout(timer); }
    }
}

function _authError(res) {
    const j = res.json || {};
    const m = j.error_description || j.msg || j.message || j.error || (j.error_code ? String(j.error_code) : '');
    return m ? `${m}` : `HTTP ${res.status}`;
}
function _restError(res) {
    const j = res.json || {};
    const m = j.message || j.hint || j.details || j.error || '';
    const hint = res.status === 404 ? ` — is the ${TABLE} table created? (deploy/supabase/${TABLE}.sql)` : '';
    return (m ? `${m}` : `HTTP ${res.status}`) + hint;
}

const instance = new CloudAccount();

/**
 * Routes. All behind requireAuthed (local, or a remote device that already
 * holds the pairing token and unlock): only someone already inside can bind
 * this desktop to an account, and binding it gives them nothing they lack.
 */
function mount(app, requireAuthed, { account = instance } = {}) {
    // Public by design, like /api/ping. A first-time device can reach the
    // sign-in screen without copying project settings or pairing beforehand.
    app.get('/m/cloud-config.js', (req, res) => {
        res.set('Cache-Control', 'no-store').type('application/javascript')
            .send(`export default ${JSON.stringify(account.publicConfig())};\n`);
    });
    app.get('/api/cloud/status', requireAuthed, (req, res) => {
        res.json({ ok: true, ...account.status() });
    });
    app.post('/api/cloud/config', requireAuthed, (req, res) => {
        const body = req.body || {};
        if (account.status().source === 'env') {
            return res.status(400).json({ ok: false, error: 'project is set by SOA_CLOUD_URL / SOA_CLOUD_ANON_KEY in the environment' });
        }
        if (body.clear === true) return res.json(account.clearProject());
        const r = account.setProject({ url: body.url, anonKey: body.anonKey });
        res.status(r.ok ? 200 : 400).json(r);
    });
    app.post('/api/cloud/signin', requireAuthed, async (req, res) => {
        const body = req.body || {};
        const r = await account.signIn({ email: body.email, password: body.password, signup: body.signup === true });
        res.status(r.ok ? 200 : 400).json(r);
    });
    app.post('/api/cloud/signout', requireAuthed, async (req, res) => {
        res.json(await account.signOut());
    });
    app.post('/api/cloud/settings', requireAuthed, (req, res) => {
        const body = req.body || {};
        if (typeof body.publishToken === 'boolean') account.setPublishToken(body.publishToken);
        res.json({ ok: true, ...account.status() });
    });
    app.post('/api/cloud/publish', requireAuthed, async (req, res) => {
        const r = await account.publishNow();
        res.json({ ok: true, ...r, ...account.status() });
    });
}

module.exports = { CloudAccount, instance, mount, project, installId, TABLE, POLL_MS, HEARTBEAT_MS };
