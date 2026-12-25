const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { createLoginService } = require('../src/chatLogin');

async function setup(t, autoQuit = true) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-login-'));
    const origins = ['https://www.s0a.app', 'http://127.0.0.1:4010'];
    const children = [];
    const server = createLoginService({
        root, origins, waitMs: 30,
        open(dir, site) {
            const child = Object.assign(new EventEmitter(), { dir, site, quits: 0 });
            children.push(child);
            return child;
        },
        requestQuit(child) {
            child.quits++;
            if (autoQuit) setImmediate(() => child.emit('close', 0));
        },
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.close();
        server.closeAllConnections();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const origin = origins[0];
    const call = async (action, data = {}, headers = {}) => {
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/' + action, {
            method: 'POST', headers: { origin, 'x-soa-chat': '1', ...headers },
            body: JSON.stringify({ site: 'chatgpt.com', id: 'a'.repeat(64), ...data }),
        });
        assert.equal(res.headers.get('cache-control'), 'no-store');
        return { status: res.status, ...await res.json() };
    };
    return { root, children, call, origin };
}

test('native sign-in only accepts trusted local dashboard requests and fixed providers', async t => {
    const { call, children } = await setup(t);
    for (const headers of [{ origin: 'https://example.com' }, { 'x-soa-chat': '0' },
        { 'x-forwarded-for': '127.0.0.1' }, { 'cf-connecting-ip': '1.2.3.4' }, { forwarded: 'for=abc' }]) {
        assert.equal((await call('start', {}, headers)).status, 403);
    }
    for (const data of [{ site: 'https://chatgpt.com' }, { site: 'chatgpt.com.attacker.com' },
        { site: '__proto__' }, { id: '../unsafe' }]) assert.equal((await call('start', data)).status, 400);
    assert.equal((await call('start?site=example.com')).status, 403);
    assert.equal((await call('start', { extra: 'x'.repeat(800) })).status, 413);
    assert.equal(children.length, 0);
});

test('only a completed native session can become a chat profile, scoped to the dashboard and provider', async t => {
    const { call, root, origin, children } = await setup(t);
    assert.deepEqual(await call('start'), { status: 200, opened: true });
    assert.equal((await call('start')).status, 200);
    assert.equal((await call('start', { id: 'b'.repeat(64) })).status, 409);
    assert.equal(children.length, 1);
    assert.equal((await call('use', {}, { origin: 'http://127.0.0.1:4010' })).status, 404);
    assert.equal((await call('use', { site: 'claude.ai' })).status, 404);
    assert.equal((await call('use', { id: 'b'.repeat(64) })).status, 404);
    assert.equal(children[0].quits, 0);
    const result = await call('use');
    assert.equal(result.status, 200);
    assert.match(result.profile, /^[a-f0-9]{64}$/);
    assert.equal(children[0].dir, path.join(root, createHash('sha256').update(origin + '/' + result.profile).digest('hex')));
    assert.deepEqual(await call('use'), result);
    assert.equal((await call('cancel')).status, 409);
    assert.equal(children[0].quits, 1);
    assert.ok(fs.existsSync(children[0].dir));
});

test('a stuck, cancelled or crashed browser never hands out a profile', async t => {
    const { call, children } = await setup(t, false);
    await call('start');
    assert.deepEqual(await call('use'), { status: 423 });
    children[0].emit('close', 0);
    assert.deepEqual(await call('cancel'), { status: 200 });
    assert.deepEqual(await call('use'), { status: 404 });
    await call('start', { site: 'gemini.google.com' });
    children[1].emit('close', 1);
    assert.deepEqual(await call('use', { site: 'gemini.google.com' }), { status: 410 });
});

test('YouTube handoff targets only its isolated streaming profile', async t => {
    const { call, root, origin, children } = await setup(t);
    const site = 'www.youtube.com';
    assert.equal((await call('start', { site: 'accounts.google.com' })).status, 400);
    assert.equal((await call('start', { site: site + '/watch?v=anything' })).status, 400);
    assert.equal((await call('start', { site })).status, 200);
    assert.equal(children[0].site, site);
    assert.equal((await call('use', { site: 'chatgpt.com' })).status, 404);
    const result = await call('use', { site });
    assert.equal(result.status, 200);
    const key = createHash('sha256').update(origin + '/' + result.profile + '/youtube').digest('hex');
    assert.equal(children[0].dir, path.join(root, key));
});
