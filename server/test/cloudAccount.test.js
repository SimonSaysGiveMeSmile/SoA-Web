// The optional account layer: "find my desktop" when QR + tunnel are gone.
//
// What matters: it is a no-op until configured AND signed in (an existing
// install must not change), the row it publishes carries exactly the doors
// and never the password, a dead refresh token signs the desktop out instead
// of looping, and the daemon never sees an exception from it.
//
// STATE_DIR resolves at require() time, so it is redirected first. Supabase is
// replaced by a scripted fetch: every call is recorded, replies are queued.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = path.join(os.tmpdir(), `soa-web-cloud-test-${process.pid}`);
process.env.SOA_WEB_STATE_DIR = TMP;
delete process.env.SOA_CLOUD_URL;
delete process.env.SOA_CLOUD_ANON_KEY;

const { CloudAccount, TABLE, HEARTBEAT_MS } = require('../src/cloudAccount');
const FILE = path.join(TMP, 'cloud-account.json');
const URL_ = 'https://abc.supabase.co';
const KEY = 'anon-key-0123456789abcdefghij';

function scripted(replies) {
    const fn = async (url, init) => {
        fn.calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : undefined });
        const r = replies.shift() || { status: 200, json: null };
        return { ok: r.status < 400, status: r.status, text: async () => (r.json === undefined ? '' : JSON.stringify(r.json)) };
    };
    fn.calls = [];
    return fn;
}
const session = (n = 1) => ({ status: 200, json: { access_token: `acc${n}`, refresh_token: `ref${n}`, expires_in: 3600, user: { id: 'u-1', email: 'me@x.io' } } });
const readFile = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const snap = (o = {}) => ({ publicUrl: 'https://door.trycloudflare.com', lanUrls: ['http://10.0.0.2:4010'], pairToken: 'tok-1', passwordRequired: true, ...o });

let clock;
function make(replies) {
    clock = Date.now();
    const fetch = scripted(replies);
    const acct = new CloudAccount({ fetch, now: () => clock, log: () => {}, hostname: () => 'mac.local', version: '1.2.3' });
    return { acct, fetch };
}

test.beforeEach(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

test('unconfigured: every call is a no-op and nothing is fetched', async () => {
    const { acct, fetch } = make([]);
    assert.equal(acct.configured(), false);
    assert.equal(acct.publicConfig(), null);
    assert.equal(acct.status().signedIn, false);
    assert.deepEqual(await acct.publish(snap()), { published: false, reason: 'not configured' });
    assert.equal((await acct.signIn({ email: 'me@x.io', password: 'secret1' })).ok, false);
    assert.equal(fetch.calls.length, 0);
});

test('project config is validated, the env pair wins over the file, and the anon key is public', () => {
    const { acct } = make([]);
    assert.equal(acct.setProject({ url: 'http://abc.supabase.co', anonKey: KEY }).ok, false);   // https only
    assert.equal(acct.setProject({ url: URL_ + '/rest/v1', anonKey: KEY }).ok, false);      // no path
    assert.equal(acct.setProject({ url: URL_, anonKey: 'short' }).ok, false);
    assert.equal(acct.setProject({ url: URL_ + '/', anonKey: KEY }).ok, true);
    assert.deepEqual(acct.publicConfig(), { url: URL_, anonKey: KEY });
    assert.equal(acct.status().source, 'file');
    assert.match(acct.status().installId, /^[0-9a-f-]{36}$/);

    process.env.SOA_CLOUD_URL = 'https://env.supabase.co';
    process.env.SOA_CLOUD_ANON_KEY = KEY;
    try {
        assert.equal(acct.status().source, 'env');
        assert.equal(acct.publicConfig().url, 'https://env.supabase.co');
    } finally { delete process.env.SOA_CLOUD_URL; delete process.env.SOA_CLOUD_ANON_KEY; }
});

test('sign-in keeps only the refresh token on disk (0600) and publishes the doors, never the password', async () => {
    const { acct, fetch } = make([session(1), { status: 201, json: null }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    const r = await acct.signIn({ email: 'Me@X.io', password: 'secret1' });
    assert.equal(r.ok, true);
    assert.equal(r.signedIn, true);
    assert.equal(r.email, 'me@x.io');
    assert.equal(fetch.calls[0].url, URL_ + '/auth/v1/token?grant_type=password');
    assert.equal(fetch.calls[0].init.headers.apikey, KEY);
    const onDisk = readFile();
    assert.equal(onDisk.refreshToken, 'ref1');
    assert.equal(onDisk.accessToken, undefined);
    assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);

    const pub = await acct.publish(snap());
    assert.deepEqual(pub, { published: true, reason: 'changed' });
    const up = fetch.calls[1];
    assert.equal(up.url, `${URL_}/rest/v1/${TABLE}?on_conflict=install_id`);
    assert.equal(up.init.method, 'POST');
    assert.equal(up.init.headers.authorization, 'Bearer acc1');
    assert.equal(up.init.headers.prefer, 'resolution=merge-duplicates,return=minimal');
    assert.equal(up.body.user_id, 'u-1');
    assert.equal(up.body.install_id, acct.status().installId);
    assert.equal(up.body.public_url, 'https://door.trycloudflare.com');
    assert.deepEqual(up.body.lan_urls, ['http://10.0.0.2:4010']);
    assert.equal(up.body.pair_token, 'tok-1');
    assert.equal(up.body.password_required, true);
    assert.equal(up.body.host, 'mac.local');
    assert.equal(up.body.version, '1.2.3');
    // The one thing the row must never carry.
    assert.equal(JSON.stringify(up.body).includes('secret1'), false);
    assert.equal(acct.status().lastPublish.ok, true);
});

test('an unchanged row is not re-sent until the heartbeat is due; a changed door goes out at once', async () => {
    const { acct, fetch } = make([session(1), { status: 201 }, { status: 201 }, { status: 201 }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    assert.equal((await acct.publish(snap())).published, true);
    assert.deepEqual(await acct.publish(snap()), { published: false, reason: 'unchanged' });
    assert.equal(fetch.calls.length, 2);
    // The tunnel rotated: that is the whole reason this exists.
    assert.deepEqual(await acct.publish(snap({ publicUrl: 'https://new.trycloudflare.com' })), { published: true, reason: 'changed' });
    assert.equal(fetch.calls[2].body.public_url, 'https://new.trycloudflare.com');
    // Ten minutes later the same row goes out again so updated_at proves liveness.
    clock += HEARTBEAT_MS + 1;
    assert.deepEqual(await acct.publish(snap({ publicUrl: 'https://new.trycloudflare.com' })), { published: true, reason: 'heartbeat' });
    assert.equal(fetch.calls.length, 4);
});

test('publishToken off strips the pairing token from the row and republishes', async () => {
    const { acct, fetch } = make([session(1), { status: 201 }, { status: 201 }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    await acct.publish(snap());
    acct.setPublishToken(false);
    assert.equal(acct.status().publishToken, false);
    assert.equal((await acct.publish(snap())).published, true);
    assert.equal(fetch.calls[2].body.pair_token, null);
    assert.equal(fetch.calls[2].body.public_url, 'https://door.trycloudflare.com');
});

test('a 401 on upsert refreshes once (rotating the stored refresh token) and retries', async () => {
    const { acct, fetch } = make([session(1), { status: 401, json: { message: 'JWT expired' } }, session(2), { status: 201 }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    assert.equal((await acct.publish(snap())).published, true);
    assert.equal(fetch.calls[2].url, URL_ + '/auth/v1/token?grant_type=refresh_token');
    assert.deepEqual(fetch.calls[2].body, { refresh_token: 'ref1' });
    assert.equal(fetch.calls[3].init.headers.authorization, 'Bearer acc2');
    assert.equal(readFile().refreshToken, 'ref2');
});

test('a dead refresh token signs the desktop out instead of looping', async () => {
    const { acct, fetch } = make([session(1), { status: 401 }, { status: 400, json: { error_description: 'Invalid Refresh Token' } }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    const r = await acct.publish(snap());
    assert.equal(r.published, false);
    assert.match(r.reason, /sign in again/);
    assert.equal(acct.status().signedIn, false);
    assert.equal(readFile().refreshToken, undefined);
    assert.equal(fetch.calls.length, 3);
    // And it stays quiet from here on: no session → no request.
    assert.deepEqual(await acct.publish(snap()), { published: false, reason: 'not signed in' });
    assert.equal(fetch.calls.length, 3);
});

test('cloud errors are reported, never thrown, and a 404 points at the missing table', async () => {
    const { acct } = make([session(1), { status: 404, json: { message: 'relation "public.soa_instances" does not exist' } }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    const r = await acct.publish(snap());
    assert.equal(r.published, false);
    assert.match(r.reason, /soa_instances\.sql/);
    assert.equal(acct.status().lastPublish.ok, false);

    const { acct: acct2 } = make([session(1)]);
    acct2.setProject({ url: URL_, anonKey: KEY });
    await acct2.signIn({ email: 'me@x.io', password: 'secret1' });
    acct2._fetch = async () => { throw new Error('ENOTFOUND'); };
    const r2 = await acct2.publish(snap());
    assert.equal(r2.published, false);
    assert.match(r2.reason, /cloud unreachable/);
});

test('sign-up with email confirmation pending creates no session', async () => {
    const { acct } = make([{ status: 200, json: { id: 'u-1', email: 'me@x.io' } }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    const r = await acct.signIn({ email: 'me@x.io', password: 'secret1', signup: true });
    assert.equal(r.ok, true);
    assert.equal(r.pending, true);
    assert.equal(acct.status().signedIn, false);
});

test('sign-out deletes the row, revokes the session and clears the disk', async () => {
    const { acct, fetch } = make([session(1), { status: 204 }, { status: 204 }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    const r = await acct.signOut();
    assert.equal(r.signedIn, false);
    assert.equal(fetch.calls[1].init.method, 'DELETE');
    assert.match(fetch.calls[1].url, new RegExp(`/rest/v1/${TABLE}\\?install_id=eq\\.`));
    assert.equal(fetch.calls[2].url, URL_ + '/auth/v1/logout?scope=local');
    assert.equal(readFile().refreshToken, undefined);
    // The project + install id survive: signing back in is one step, and the
    // row keeps its primary key.
    assert.equal(acct.configured(), true);
    assert.equal(acct.status().installId, readFile().installId);
});

test('switching project drops the session; the loop tolerates a throwing snapshot', async () => {
    const { acct, fetch } = make([session(1), { status: 201 }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    acct.setProject({ url: 'https://other.supabase.co', anonKey: KEY });
    assert.equal(acct.status().signedIn, false);

    const { acct: a2, fetch: f2 } = make([session(1), { status: 201 }]);
    a2.setProject({ url: URL_, anonKey: KEY });
    await a2.signIn({ email: 'me@x.io', password: 'secret1' });
    const r = await a2.start({ snapshot: () => { throw new Error('boom'); }, intervalMs: 60_000 });
    a2.stop();
    assert.equal(r.published, true);
    assert.equal(f2.calls.length, 2);
});

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const reply = r => ({ ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.json ?? null) });

test('project URLs are origins and privileged keys are never advertised', () => {
    const { acct } = make([]);
    for (const url of [URL_ + '?key=x', URL_ + '#fragment', 'https://user:password@abc.supabase.co']) {
        assert.equal(acct.setProject({ url, anonKey: KEY }).ok, false);
    }
    const serviceKey = 'header.' + Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url') + '.signature';
    for (const anonKey of ['sb_secret_12345678901234567890', serviceKey]) {
        assert.equal(acct.setProject({ url: URL_, anonKey }).ok, false);
    }
    process.env.SOA_CLOUD_URL = URL_; process.env.SOA_CLOUD_ANON_KEY = serviceKey;
    try { assert.equal(acct.publicConfig(), null); }
    finally { delete process.env.SOA_CLOUD_URL; delete process.env.SOA_CLOUD_ANON_KEY; }
});

test('a malformed sign-in is an error, never a successful pending account', async () => {
    const { acct } = make([{ status: 200, json: {} }, { status: 200, json: { access_token: 'a', refresh_token: 'r' } }]);
    acct.setProject({ url: URL_, anonKey: KEY });
    for (let i = 0; i < 2; i++) assert.equal((await acct.signIn({ email: 'me@x.io', password: 'secret1' })).ok, false);
    assert.equal(acct.status().signedIn, false);
});

test('an environment project change never sends the old refresh token to the new project', async () => {
    const { acct, fetch } = make([session()]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    process.env.SOA_CLOUD_URL = 'https://new.supabase.co'; process.env.SOA_CLOUD_ANON_KEY = KEY;
    try {
        assert.equal(acct.status().signedIn, false);
        assert.deepEqual(await acct.publish(snap()), { published: false, reason: 'not signed in' });
        assert.equal(fetch.calls.length, 1);
    } finally { delete process.env.SOA_CLOUD_URL; delete process.env.SOA_CLOUD_ANON_KEY; }
});

test('a sign-in finishing after sign-out cannot restore the account', async () => {
    const { acct } = make([]);
    acct.setProject({ url: URL_, anonKey: KEY });
    const gate = deferred(); acct._fetch = () => gate.promise;
    const signin = acct.signIn({ email: 'me@x.io', password: 'secret1' });
    await acct.signOut();
    gate.resolve(reply(session()));
    assert.equal((await signin).ok, false);
    assert.equal(acct.status().signedIn, false);
    assert.equal(readFile().refreshToken, undefined);
});

test('concurrent refresh requests rotate the token only once', async () => {
    const { acct } = make([session()]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    clock += 3600000;
    const gate = deferred(); let calls = 0;
    acct._fetch = () => { calls++; return gate.promise; };
    const p = acct.publicConfig();
    const a = acct._accessToken(p); const b = acct._accessToken(p);
    gate.resolve(reply(session(2)));
    assert.deepEqual(await Promise.all([a, b]), ['acc2', 'acc2']);
    assert.equal(calls, 1);
    assert.equal(readFile().refreshToken, 'ref2');
});

test('a project change discards an in-flight refresh response', async () => {
    const { acct } = make([session()]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    clock += 3600000;
    const gate = deferred(); acct._fetch = () => gate.promise;
    const refresh = acct._accessToken(acct.publicConfig());
    acct.setProject({ url: 'https://other.supabase.co', anonKey: KEY });
    gate.resolve(reply(session(2)));
    await assert.rejects(refresh, /account changed/);
    assert.equal(acct.status().signedIn, false);
});

test('sign-out waits for a sent publish before deleting the desktop row', async () => {
    const { acct } = make([session()]);
    acct.setProject({ url: URL_, anonKey: KEY });
    await acct.signIn({ email: 'me@x.io', password: 'secret1' });
    const gate = deferred(); const calls = [];
    acct._fetch = async (url, init) => {
        calls.push({ url, method: init.method });
        if (init.method === 'POST' && url.includes('/rest/')) return gate.promise;
        return reply({ status: 204 });
    };
    const publishing = acct.publish(snap());
    await new Promise(r => setImmediate(r));
    const leaving = acct.signOut();
    assert.equal((await acct.publish(snap())).reason, 'sign-out in progress');
    gate.resolve(reply({ status: 201 }));
    await Promise.all([publishing, leaving]);
    assert.deepEqual(calls.map(c => c.method), ['POST', 'DELETE', 'POST']);
    assert.match(calls[2].url, /logout\?scope=local$/);
    assert.equal(acct.status().signedIn, false);
    assert.equal(acct.status().lastPublish, null);
});
