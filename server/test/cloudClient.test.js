const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CFG = { url: 'https://account.example.test', anonKey: 'sb_publishable_example_0123456789' };
const source = fs.readFileSync(path.join(__dirname, '../../web/public/m/cloud-account.js'), 'utf8')
    .replace("import defaultCloud from './cloud-config.js';", 'const defaultCloud = null;');
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const originalFetch = global.fetch;
let mod, values, calls;
const session = (n = 1) => ({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 3600, user: { id: 'user1', email: 'me@example.test' } });
const response = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const delay = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function scripted(replies) {
    global.fetch = async (url, init) => { calls.push({ url, init, body: init.body && JSON.parse(init.body) }); const r = replies.shift(); return typeof r === 'function' ? r() : response(r); };
}
test.beforeEach(async () => {
    mod = await modulePromise;
    values = new Map(); calls = [];
    global.localStorage = { getItem: k => values.get(k) || null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
    mod.saveCloudConfig(CFG);
});
test.after(() => { global.fetch = originalFetch; delete global.localStorage; });

test('sign-in persists a project-bound refresh token, never the password or access token', async () => {
    scripted([session()]);
    const client = new mod.CloudClient(CFG);
    assert.deepEqual(await client.signIn('Me@Example.Test', 'secret1'), { pending: false });
    assert.equal(calls[0].body.email, 'me@example.test');
    const stored = mod.readCloudSession();
    assert.equal(stored.project, CFG.url);
    assert.equal(stored.refreshToken, 'r1');
    assert.equal(JSON.stringify([...values]).includes('secret1'), false);
    assert.equal(stored.accessToken, undefined);
});

test('malformed login responses do not look like successful signup', async () => {
    scripted([{}, { access_token: 'a' }, { id: 'u1' }]);
    const client = new mod.CloudClient(CFG);
    await assert.rejects(client.signIn('me@example.test', 'secret1'), /invalid session/);
    await assert.rejects(client.signIn('me@example.test', 'secret1'), /invalid session/);
    assert.deepEqual(await client.signIn('me@example.test', 'secret1', true), { pending: true });
    assert.equal(mod.readCloudSession(), null);
});

test('sign-out revokes only this device and clears its saved session', async () => {
    scripted([session(), null]);
    const client = new mod.CloudClient(CFG);
    await client.signIn('me@example.test', 'secret1');
    await client.signOut();
    assert.match(calls[1].url, /logout\?scope=local$/);
    assert.equal(mod.readCloudSession(), null);
    await assert.rejects(client.token(), /Sign in/);
});

test('duplicate token requests serialize one refresh', async () => {
    scripted([session(), session(2)]);
    const client = new mod.CloudClient(CFG);
    await client.signIn('me@example.test', 'secret1');
    client._access.exp = 0;
    assert.deepEqual(await Promise.all([client.token(), client.token()]), ['a2', 'a2']);
    assert.equal(calls.length, 2);
    assert.equal(mod.readCloudSession().refreshToken, 'r2');
});

test('late sign-in cannot store a session after the project is changed', async () => {
    const gate = delay(); scripted([() => gate.promise]);
    const client = new mod.CloudClient(CFG);
    const loggingIn = client.signIn('me@example.test', 'secret1');
    await new Promise(r => setImmediate(r));
    mod.saveCloudConfig({ ...CFG, url: 'https://other.example.test' });
    gate.resolve(response(session()));
    await assert.rejects(loggingIn, /project changed/);
    assert.equal(mod.readCloudSession(), null);
});

test('legacy or foreign-project refresh tokens are never sent', async () => {
    scripted([]);
    const client = new mod.CloudClient(CFG);
    for (const project of [undefined, 'https://other.example.test']) {
        values.set('soa.m.cloud.session', JSON.stringify({ refreshToken: 'legacy', project }));
        await assert.rejects(client.token(), /Sign in/);
    }
    assert.equal(calls.length, 0);
});

test('expired sessions return to sign-in without retry loops', async () => {
    scripted([session(), () => response({ message: 'Invalid refresh token' }, 400)]);
    const client = new mod.CloudClient(CFG);
    await client.signIn('me@example.test', 'secret1');
    client._access.exp = 0;
    await assert.rejects(client.token(), e => e.signedOut === true);
    assert.equal(mod.readCloudSession(), null);
    await assert.rejects(client.token(), /Sign in/);
    assert.equal(calls.length, 2);
});

test('a stale access token retries desktop lookup after one refresh', async () => {
    scripted([session(), () => response({ message: 'expired' }, 401), session(2), [{ install_id: 'desktop1' }]]);
    const client = new mod.CloudClient(CFG);
    await client.signIn('me@example.test', 'secret1');
    assert.deepEqual(await client.instances(), [{ install_id: 'desktop1' }]);
    assert.equal(calls[3].init.headers.authorization, 'Bearer a2');
});

test('setup rejects URLs containing credentials and private keys', () => {
    for (const url of [CFG.url + '?x=1', CFG.url + '#x', 'https://user:pass@account.example.test', CFG.url + '/rest']) {
        assert.equal(mod.normalizeCloudConfig({ ...CFG, url }), null);
    }
    const serviceKey = 'header.' + Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url') + '.signature';
    for (const anonKey of [serviceKey, 'sb_secret_01234567890123456789']) {
        assert.equal(mod.normalizeCloudConfig({ ...CFG, anonKey }), null);
    }
});

test('login works with blocked storage and without secure-context randomUUID', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(global, 'crypto');
    const getRandomValues = global.crypto.getRandomValues.bind(global.crypto);
    Object.defineProperty(global, 'crypto', { configurable: true, value: { getRandomValues } });
    global.localStorage = {
        getItem() { throw new Error('storage blocked'); },
        setItem() { throw new Error('storage blocked'); },
        removeItem() { throw new Error('storage blocked'); },
    };
    try {
        mod.saveCloudConfig(CFG);
        scripted([session(), null]);
        const client = new mod.CloudClient(CFG);
        await client.signIn('me@example.test', 'secret1');
        assert.equal(await client.token(), 'a1');
        await client.signOut();
        assert.equal(mod.readCloudSession(), null);
    } finally { Object.defineProperty(global, 'crypto', descriptor); }
});
