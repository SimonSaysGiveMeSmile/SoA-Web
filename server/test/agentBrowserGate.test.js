// /api/agent-browser drives a real browser on this machine, and that browser
// can load the daemon as a LOCAL caller. It used to be mounted with no auth at
// all, so anyone holding the public tunnel URL could reach it. These pin the
// gate: true local callers (soa-browser, no cookie) pass without minting a
// session; every other caller goes through requireAuthed; and with no
// isLocal predicate the gate fails closed.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const agentBrowser = require('../src/agentBrowser');
const { isLocalRequest } = require('../src/sessionManager');

// Stand-in for index.js's requireAuthed: only a request with the right token
// passes. Counts calls, so a test can prove local callers never reach it.
function fakeAuth() {
    const fn = (req, res, next) => {
        fn.calls++;
        if (req.headers.authorization === 'Bearer good') return next();
        res.status(401).json({ ok: false, error: 'pairing required' });
    };
    fn.calls = 0;
    return fn;
}

async function serve(mountOpts) {
    const app = express();
    const auth = fakeAuth();
    agentBrowser.mount(app, auth, { sessions: new Map() }, mountOpts);
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const call = (headers = {}) => new Promise((resolve, reject) => {
        const body = JSON.stringify({ action: 'list' });
        const req = http.request({
            host: '127.0.0.1', port, path: '/api/agent-browser', method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers },
        }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
        req.on('error', reject);
        req.end(body);
    });
    return { auth, call, close: () => new Promise(r => server.close(r)) };
}

test('a true local caller passes without touching requireAuthed', async () => {
    const s = await serve({ isLocal: isLocalRequest });
    try {
        const r = await s.call();
        assert.equal(r.status, 200);
        assert.equal(JSON.parse(r.body).ok, true);
        assert.equal(s.auth.calls, 0, 'local CLI calls must not mint a session');
    } finally { await s.close(); }
});

test('a tunnel caller with no credentials is refused', async () => {
    const s = await serve({ isLocal: isLocalRequest });
    try {
        // cloudflared dials loopback, so the socket looks local; the forwarding
        // header is what marks it as an internet caller.
        for (const h of [{ 'cf-connecting-ip': '203.0.113.9' }, { 'x-forwarded-for': '203.0.113.9' }, { forwarded: 'for=203.0.113.9' }]) {
            const r = await s.call(h);
            assert.equal(r.status, 401, JSON.stringify(h));
        }
        assert.equal(s.auth.calls, 3);
    } finally { await s.close(); }
});

test('a tunnel caller that is authenticated passes', async () => {
    const s = await serve({ isLocal: isLocalRequest });
    try {
        const r = await s.call({ 'cf-connecting-ip': '203.0.113.9', authorization: 'Bearer good' });
        assert.equal(r.status, 200);
    } finally { await s.close(); }
});

test('without an isLocal predicate the gate fails closed', async () => {
    const s = await serve(undefined);
    try {
        assert.equal((await s.call()).status, 401);
        assert.equal((await s.call({ authorization: 'Bearer good' })).status, 200);
    } finally { await s.close(); }
});

test('a throwing isLocal predicate counts as not local', async () => {
    const s = await serve({ isLocal: () => { throw new Error('boom'); } });
    try {
        assert.equal((await s.call()).status, 401);
    } finally { await s.close(); }
});
