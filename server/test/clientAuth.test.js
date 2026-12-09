// The pairing password: an optional second factor for REMOTE clients.
//
// The properties worth pinning down are the ones that decide whether this can
// lock the owner out of their own machine (it must not) and whether it is worth
// having at all (an unlock must not survive a password change).
//
// STATE_DIR resolves at require() time, so it is redirected to a throwaway dir
// before requiring the module. `node --test` runs each file in its own process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = path.join(os.tmpdir(), `soa-web-clientauth-test-${process.pid}`);
process.env.SOA_WEB_STATE_DIR = TMP;

const clientAuth = require('../src/clientAuth');

const KEY = 'test-sign-key-0123456789abcdef';
const remote = (extra = {}) => ({ url: '/api/tabs', headers: {}, ...extra });
const opts = (isLocal = false) => ({ isLocal, signKey: KEY });

test.beforeEach(() => clientAuth.clear());
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

test('with no password set, nothing is gated', () => {
    assert.equal(clientAuth.enabled(), false);
    assert.equal(clientAuth.status().enabled, false);
    // The no-password daemon must behave exactly as it did before this existed.
    assert.equal(clientAuth.isUnlocked(remote(), opts(false)), true);
});

test('a set password gates remote callers but never the local desktop', () => {
    assert.equal(clientAuth.setPassword('hunter22').ok, true);
    assert.equal(clientAuth.isUnlocked(remote(), opts(false)), false);
    // Locking the owner out of the machine that owns the state dir would be a
    // lockout with no recovery path in the UI — local is always exempt.
    assert.equal(clientAuth.isUnlocked(remote(), opts(true)), true);
});

test('too-short and over-long passwords are refused, and refusal does not enable', () => {
    assert.equal(clientAuth.setPassword('abc').ok, false);
    assert.equal(clientAuth.setPassword('x'.repeat(257)).ok, false);
    assert.equal(clientAuth.enabled(), false);
});

test('the right password unlocks; the wrong one does not', () => {
    clientAuth.setPassword('hunter22');
    assert.equal(clientAuth.attempt('nope', { ip: 'a', signKey: KEY }).ok, false);
    const r = clientAuth.attempt('hunter22', { ip: 'a', signKey: KEY });
    assert.equal(r.ok, true);
    assert.ok(r.token);
    assert.equal(clientAuth.verifyToken(r.token, KEY), true);
});

test('an unlock rides on ?u=, the header, or the cookie', () => {
    clientAuth.setPassword('hunter22');
    const { token } = clientAuth.attempt('hunter22', { ip: 'a', signKey: KEY });
    const enc = encodeURIComponent(token);
    assert.equal(clientAuth.isUnlocked(remote({ url: '/api/tabs?u=' + enc }), opts()), true);
    assert.equal(clientAuth.isUnlocked(remote({ headers: { 'x-soa-unlock': token } }), opts()), true);
    assert.equal(clientAuth.isUnlocked(remote({ headers: { cookie: `soa_web_unlock=${enc}` } }), opts()), true);
});

test('a forged or foreign-key unlock is rejected', () => {
    clientAuth.setPassword('hunter22');
    const { token } = clientAuth.attempt('hunter22', { ip: 'a', signKey: KEY });
    assert.equal(clientAuth.verifyToken(token, 'a-different-sign-key-entirely'), false);
    assert.equal(clientAuth.verifyToken(token.slice(0, -2) + 'xx', KEY), false);
    assert.equal(clientAuth.verifyToken('', KEY), false);
});

test('changing the password revokes every existing unlock', () => {
    clientAuth.setPassword('hunter22');
    const { token } = clientAuth.attempt('hunter22', { ip: 'a', signKey: KEY });
    assert.equal(clientAuth.verifyToken(token, KEY), true);
    // This is the "revoke the phone I lost" story: rotate, and every device
    // that unlocked under the old password has to enter the new one.
    clientAuth.setPassword('rotated99');
    assert.equal(clientAuth.verifyToken(token, KEY), false);
});

test('clearing the password re-opens the door for everyone', () => {
    clientAuth.setPassword('hunter22');
    clientAuth.clear();
    assert.equal(clientAuth.enabled(), false);
    assert.equal(clientAuth.isUnlocked(remote(), opts(false)), true);
});

test('repeated wrong guesses lock that IP out for a while', () => {
    clientAuth.setPassword('hunter22');
    let last;
    for (let i = 0; i < 9; i++) last = clientAuth.attempt('wrong' + i, { ip: '9.9.9.9', signKey: KEY });
    assert.equal(last.ok, false);
    assert.ok(last.retryAfter > 0, 'the tunnel is public — an unthrottled unlock is a password oracle');
    // Even the CORRECT password waits out the lockout...
    assert.equal(clientAuth.attempt('hunter22', { ip: '9.9.9.9', signKey: KEY }).ok, false);
    // ...but the throttle is per-IP, so one attacker cannot lock the owner out.
    assert.equal(clientAuth.attempt('hunter22', { ip: '10.0.0.1', signKey: KEY }).ok, true);
});

test('the password is not stored in the clear', () => {
    clientAuth.setPassword('hunter22');
    const raw = fs.readFileSync(clientAuth.FILE, 'utf8');
    assert.ok(!raw.includes('hunter22'));
    const rec = JSON.parse(raw);
    assert.equal(rec.algo, 'pbkdf2-sha256');
    assert.ok(rec.salt && rec.hash && rec.iterations >= 100000);
});

test('the unlock cookie is HttpOnly, and cross-site when the SPA is', () => {
    clientAuth.setPassword('hunter22');
    const { token } = clientAuth.attempt('hunter22', { ip: 'a', signKey: KEY });
    const c = clientAuth.makeCookie(token, { crossSite: true });
    assert.match(c, /^soa_web_unlock=/);
    assert.match(c, /HttpOnly/);
    assert.match(c, /SameSite=None/);
    assert.match(c, /Secure/);       // browsers drop SameSite=None without it
    assert.match(clientAuth.clearCookie({}), /Max-Age=0/);
});

test('login mode is off by default and cannot be enabled without a password', () => {
    assert.equal(clientAuth.loginEnabled(), false);
    assert.equal(clientAuth.setLogin(true).ok, false);
    assert.equal(clientAuth.status().login, false);
});

test('login mode toggles without logging anyone out, and survives a rotation unless overridden', () => {
    assert.equal(clientAuth.setPassword('open-sesame').ok, true);
    const before = clientAuth.attempt('open-sesame', { ip: '10.0.0.9', signKey: KEY });
    assert.equal(before.ok, true);
    assert.equal(clientAuth.setLogin(true).ok, true);
    assert.equal(clientAuth.loginEnabled(), true);
    assert.equal(clientAuth.status().login, true);
    assert.equal(clientAuth.verifyToken(before.token, KEY), true);
    assert.equal(clientAuth.setPassword('new-password').ok, true);
    assert.equal(clientAuth.loginEnabled(), true);
    assert.equal(clientAuth.setPassword('another-one', { login: false }).ok, true);
    assert.equal(clientAuth.loginEnabled(), false);
    assert.equal(clientAuth.setLogin(true).ok, true);
    clientAuth.clear();
    assert.equal(clientAuth.loginEnabled(), false);
});
