const test = require('node:test');
const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { createService } = require('../src/chatService');

async function fixture(t) {
    const seen = [];
    class Browser extends EventEmitter {
        constructor(dir, options) { super(); this.dir = dir; this.mute = options.mute; }
        close() { this.emit('closed'); }
    }
    class Page {
        constructor(browser, url, notify) {
            this.browser = browser; this.url = url; this.notify = notify;
            seen.push(this);
        }
        async setView(view) {
            if (view && !this.view) this.notify({ host: 'chatgpt.com' });
            this.view = view;
        }
        async input(event) { this.notify({ host: event.type }); }
        close() { this.closed = true; }
    }
    const service = createService({ Browser, Page, root: '/test', origins: ['https://www.s0a.app'] });
    const server = service.server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => service.close());
    const base = 'http://127.0.0.1:' + server.address().port;
    const origin = 'https://www.s0a.app';
    const ticket = async (site = origin, extra = { 'x-soa-chat': '1' }) => fetch(base + '/ticket', {
        method: 'POST', headers: { origin: site, ...extra },
    });
    async function connect(token) {
        const ws = new WebSocket(base.replace('http:', 'ws:') + '/view', { origin });
        await once(ws, 'open');
        const auth = token || (await (await ticket()).json()).ticket;
        return { ws, start: (changes = {}) => ws.send(JSON.stringify({
            ticket: auth, profile: 'a'.repeat(64), tab: 'b'.repeat(64),
            url: 'https://chatgpt.com/', type: 'start', width: 940, height: 600, ...changes,
        })) };
    }
    return { ticket, connect, seen };
}

test('chat service requires the dashboard origin, a custom header and a single-use ticket', async t => {
    const {ticket, connect, seen} = await fixture(t);
    assert.equal((await ticket('https://evil.invalid')).status, 403);
    assert.equal((await ticket(undefined, {})).status, 403);
    const key = (await (await ticket()).json()).ticket;
    const first = await connect(key);
    first.start();
    await once(first.ws, 'message');
    const second = await connect(key);
    second.start();
    assert.equal((await once(second.ws, 'close'))[0], 1008);
    assert.equal(seen.length, 1);
});

test('YouTube browsing is isolated and muted even when a chat uses the same profile key', async t => {
    const {connect, seen} = await fixture(t);
    const first = await connect(); first.start(); await once(first.ws, 'message');
    const second = await connect(); second.start({ url: 'https://www.youtube.com/' }); await once(second.ws, 'message');
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0].browser.dir, seen[1].browser.dir);
    assert.equal(seen[0].browser.mute, false);
    assert.equal(seen[1].browser.mute, true);
    assert.equal(seen[0].closed, undefined);
});

test('chat tabs reject arbitrary pages and invalid profiles before browser startup', async t => {
    const {connect, seen} = await fixture(t);
    for (const payload of [{ url: 'http://localhost:4010/' }, { profile: '../state' }, { tab: '' }]) {
        const c = await connect(); c.start(payload);
        assert.equal((await once(c.ws, 'close'))[0], 1008);
    }
    assert.equal(seen.length, 0);
});

test('a connection interruption preserves the tab, a different profile cannot join, and explicit close disposes it', async t => {
    const {connect, seen} = await fixture(t);
    const first = await connect(); first.start(); await once(first.ws, 'message');
    first.ws.close(); await once(first.ws, 'close');
    const same = await connect(); same.start(); await once(same.ws, 'message');
    assert.equal(seen.length, 1);
    const other = await connect(); other.start({ profile: 'f'.repeat(64) }); await once(other.ws, 'message');
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0].browser.dir, seen[1].browser.dir);
    same.ws.send(JSON.stringify({type:'close'}));
    await once(same.ws, 'close');
    assert.equal(seen[0].closed, true);
    assert.ok(!seen[1].closed);
});

test('a new socket receives a fresh frame even when the old socket is still open', { timeout: 5000 }, async t => {
    const {connect, seen} = await fixture(t);
    const first = await connect();
    first.start();
    await once(first.ws, 'message');
    const replacement = await connect();
    const closed = once(first.ws, 'close');
    replacement.start();
    await Promise.all([closed, once(replacement.ws, 'message')]);
    assert.equal(seen.length, 1);
    assert.ok(!seen[0].closed);
});
