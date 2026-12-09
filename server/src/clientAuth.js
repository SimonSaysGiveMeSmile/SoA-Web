/**
 * clientAuth.js — an optional pairing password for REMOTE clients.
 *
 * The pairing token in the QR is a bearer capability: whoever holds the URL
 * holds the shell. That is fine while the URL only ever lives on the user's own
 * phone, but the URL outlives the scan — it sits in a screenshot, a chat
 * message, a browser history entry, a bookmark on a phone that later gets
 * handed to someone else. This module adds a second factor the URL cannot
 * carry: a password set on THIS desktop instance, which a remote client must
 * enter once per device before its token is honoured.
 *
 * Deliberate properties:
 *
 *   - OFF until a password is set. With no password file the daemon behaves
 *     exactly as it did before — this can never lock anyone out by existing.
 *   - LOCAL IS ALWAYS EXEMPT. The desktop on this machine is already inside the
 *     trust boundary (it owns the state dir and could just delete the file), so
 *     gating it would only mean locking the owner out of their own dashboard.
 *   - The unlock is a SIGNED TOKEN, not a stored session: an HMAC over the
 *     password's generation id, verified statelessly. Changing or clearing the
 *     password rotates the generation, which invalidates every device's unlock
 *     at once — that is the "revoke a phone I lost" story.
 *   - The password is stored as PBKDF2-SHA256 (not plaintext, not a bare hash),
 *     so the state dir leaking does not hand over the password itself.
 *   - LOGIN MODE (opt-in, `login: true` in the file, off by default): a correct
 *     password is then also enough to be HANDED the pairing token, so a phone or
 *     tablet whose token was evicted (or whose QR is out of reach) gets back in
 *     with the desktop's link + the password alone. That trades the second
 *     factor for a way back in without a re-scan — the owner's explicit choice,
 *     made on the desktop (MOBILE LINK → "password can replace the QR"). The
 *     throttle and the hashing above are what make a lone password defensible.
 */

const crypto = require('crypto');
const fs = require('fs');
const auth = require('./auth');
const { stateFile } = require('./stateDir');

const FILE = stateFile('pair-password.json');
const COOKIE_NAME = 'soa_web_unlock';
// An unlocked device stays unlocked for 30 days. Long enough that the phone is
// not re-prompted every week; short enough that a device nobody re-uses ages
// out on its own even if the password is never rotated.
const UNLOCK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const ITERATIONS = 210000;   // OWASP 2023 guidance for PBKDF2-SHA256
const KEYLEN = 32;

// Brute-force damping. The tunnel is on the public internet, so an unlock
// endpoint with no throttle is a free password oracle. Per-IP, in memory:
// deliberately not persisted (a restart clearing it is not worth a disk write
// per guess), and the lockout is short enough to never strand the real user.
const MAX_FAILS = 8;
const LOCKOUT_MS = 5 * 60 * 1000;
const _fails = new Map();    // ip → { n, until }

function _readFile() {
    try {
        const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        if (!j || !j.hash || !j.salt) return null;
        return j;
    } catch (_) { return null; }
}

/** Is a password configured on this instance? */
function enabled() { return !!_readFile(); }

/** Public status for the sidebar widget (never leaks the hash). */
function status() {
    const rec = _readFile();
    return {
        enabled: !!rec,
        updatedAt: rec ? rec.updatedAt || null : null,
        login: !!(rec && rec.login),
    };
}

/** Login mode: may a correct password alone fetch the pairing token? */
function loginEnabled() {
    const rec = _readFile();
    return !!(rec && rec.login);
}

function _hash(password, salt, iterations = ITERATIONS) {
    return crypto.pbkdf2Sync(String(password), salt, iterations, KEYLEN, 'sha256').toString('base64url');
}

/**
 * The generation id bound into every unlock token. Derived from the stored
 * hash, so setting a new password (or clearing it) changes the generation and
 * every previously issued unlock stops verifying — no revocation list needed.
 */
function _generation(rec) {
    return crypto.createHash('sha256').update(rec.hash).digest('base64url').slice(0, 16);
}

/**
 * Set (or replace) the password. Returns { ok } or { ok:false, error }.
 * An empty password is a mistake, not a way to disable — use clear().
 */
function setPassword(password, { login } = {}) {
    const pw = String(password == null ? '' : password);
    if (pw.length < 4) return { ok: false, error: 'password must be at least 4 characters' };
    if (pw.length > 256) return { ok: false, error: 'password is too long' };
    const salt = crypto.randomBytes(16).toString('base64url');
    // A rotated password keeps its login setting unless the caller says otherwise.
    const prev = _readFile();
    const rec = {
        algo: 'pbkdf2-sha256',
        iterations: ITERATIONS,
        salt,
        hash: _hash(pw, salt),
        updatedAt: Date.now(),
        login: login != null ? !!login : !!(prev && prev.login),
    };
    try {
        fs.writeFileSync(FILE, JSON.stringify(rec, null, 2), { mode: 0o600 });
    } catch (err) {
        return { ok: false, error: 'could not save the password: ' + (err && err.message) };
    }
    _fails.clear();
    return { ok: true };
}

/**
 * Flip login mode without touching the password (so no device is logged out:
 * the generation is derived from the hash, which this does not change).
 */
function setLogin(on) {
    const rec = _readFile();
    if (!rec) return { ok: false, error: 'no password is set on this instance' };
    rec.login = !!on;
    try {
        fs.writeFileSync(FILE, JSON.stringify(rec, null, 2), { mode: 0o600 });
    } catch (err) {
        return { ok: false, error: 'could not save the setting: ' + (err && err.message) };
    }
    return { ok: true, login: rec.login };
}

/** Remove the password entirely — the daemon goes back to token-only pairing. */
function clear() {
    try { fs.unlinkSync(FILE); } catch (_) { /* already gone */ }
    _fails.clear();
    return { ok: true };
}

function _throttled(ip) {
    const rec = _fails.get(ip);
    if (!rec) return 0;
    if (rec.until && rec.until > Date.now()) return Math.ceil((rec.until - Date.now()) / 1000);
    if (rec.until && rec.until <= Date.now()) _fails.delete(ip);
    return 0;
}

/**
 * Check a password attempt and, on success, mint an unlock token.
 * → { ok:true, token } · { ok:false, error, retryAfter? }
 */
function attempt(password, { ip = 'unknown', signKey } = {}) {
    const rec = _readFile();
    if (!rec) return { ok: false, error: 'no password is set on this instance' };

    const wait = _throttled(ip);
    if (wait) return { ok: false, error: `too many attempts — try again in ${wait}s`, retryAfter: wait };

    const candidate = _hash(password, rec.salt, rec.iterations || ITERATIONS);
    let match = false;
    try {
        match = crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(rec.hash));
    } catch (_) { match = false; }

    if (!match) {
        const f = _fails.get(ip) || { n: 0, until: 0 };
        f.n += 1;
        if (f.n >= MAX_FAILS) { f.until = Date.now() + LOCKOUT_MS; f.n = 0; }
        _fails.set(ip, f);
        return { ok: false, error: 'wrong password' };
    }

    _fails.delete(ip);
    return { ok: true, token: auth.issue('unlock:' + _generation(rec), signKey) };
}

/** Does this signed token unlock the CURRENT password generation? */
function verifyToken(token, signKey) {
    const rec = _readFile();
    if (!rec) return true;               // no password → nothing to verify
    if (!token) return false;
    const decoded = auth.verify(token, signKey);
    if (!decoded) return false;
    try {
        const payload = JSON.parse(Buffer.from(decoded, 'base64url').toString('utf8'));
        if (payload.sub !== 'unlock:' + _generation(rec)) return false;
        if (!Number.isFinite(payload.iat)) return false;
        return Date.now() - payload.iat < UNLOCK_MAX_AGE_MS;
    } catch (_) { return false; }
}

/**
 * The one question every gate asks: may this request through?
 *
 * `isLocal` callers are always allowed (see the header note). Everyone else
 * needs an unlock token, presented as the cookie or as `?u=` (the query form
 * exists because an iOS home-screen PWA talking to a tunnel origin is exactly
 * the context where a browser is most likely to have evicted the cookie).
 */
function isUnlocked(req, { isLocal = false, signKey } = {}) {
    if (!enabled()) return true;
    if (isLocal) return true;
    const presented = presentedUnlock(req);
    return verifyToken(presented, signKey);
}

/** Pull an unlock token off a request: ?u=, the header, or the cookie. */
function presentedUnlock(req) {
    try {
        const url = new URL((req && req.url) || '/', 'http://localhost');
        const q = url.searchParams.get('u');
        if (q) return q;
    } catch (_) { /* malformed URL — fall through to the header/cookie */ }
    const h = req && req.headers && req.headers['x-soa-unlock'];
    if (h) return String(h);
    return auth.readCookie((req && req.headers && req.headers.cookie) || '', COOKIE_NAME) || '';
}

// Its own cookie builder rather than auth.makeCookie(), which hardcodes the
// auth cookie's name and 7-day Max-Age. Same attribute rules (HttpOnly, and
// SameSite=None+Secure when the SPA is cross-site), different lifetime.
function makeCookie(token, { secure, crossSite } = {}) {
    const attrs = [
        `${COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        `SameSite=${crossSite ? 'None' : 'Lax'}`,
        `Max-Age=${Math.floor(UNLOCK_MAX_AGE_MS / 1000)}`,
    ];
    if (secure || crossSite) attrs.push('Secure');
    return attrs.join('; ');
}

function clearCookie({ secure, crossSite } = {}) {
    const attrs = [
        `${COOKIE_NAME}=`,
        'Path=/',
        'HttpOnly',
        `SameSite=${crossSite ? 'None' : 'Lax'}`,
        'Max-Age=0',
    ];
    if (secure || crossSite) attrs.push('Secure');
    return attrs.join('; ');
}

module.exports = {
    COOKIE_NAME, UNLOCK_MAX_AGE_MS, FILE,
    enabled, status, loginEnabled, setPassword, setLogin, clear, attempt, verifyToken, isUnlocked, presentedUnlock, makeCookie, clearCookie,
};
