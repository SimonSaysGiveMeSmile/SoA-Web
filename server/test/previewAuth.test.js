const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('ws');

function listen(server) {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function wsAttempt(url, headers = {}) {
    return new Promise(resolve => {
        const ws = new WebSocket(url, { headers, handshakeTimeout: 2500 });
        let done = false;
        const finish = value => { if (!done) { done = true; resolve(value); } };
        ws.once('unexpected-response', (_req, response) => {
            response.resume();
            finish({ status: response.statusCode });
        });
        ws.once('open', () => ws.once('message', raw => {
            finish({ status: 101, data: JSON.parse(String(raw)) });
            ws.close();
        }));
        ws.once('error', err => finish({ error: err.message }));
    });
}

test('preview HTTP and WS reject unpaired callers and strip SoA credentials', { timeout: 20000 }, async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-preview-auth-'));
    const upstream = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ path: req.url, cookie: req.headers.cookie || '', authorization: req.headers.authorization || '' }));
    });
    const upstreamWs = new WebSocket.Server({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => upstreamWs.handleUpgrade(req, socket, head, ws => {
        ws.send(JSON.stringify({ path: req.url, cookie: req.headers.cookie || '', authorization: req.headers.authorization || '' }));
    }));
    const targetPort = await listen(upstream);
    const probe = net.createServer();
    const daemonPort = await listen(probe);
    await new Promise(resolve => probe.close(resolve));
    const env = { ...process.env, SOA_WEB_STATE_DIR: state, SOA_WEB_PORT: String(daemonPort), SOA_WEB_HOST: '127.0.0.1',
        SOA_WEB_AUTOPAIR: '0', SOA_WEB_OPEN_TUNNEL: '0', SOA_WEB_NO_AUTO_RESUME: '1',
        SOA_WEB_BOOT_RESUME_DELAY_MS: '60000', SOA_WEB_DEV: '1' };
    delete env.SOA_WEB_SESSION_TOKEN;
    delete env.SOA_CLOUD_URL;
    delete env.SOA_CLOUD_ANON_KEY;
    const child = spawn(process.execPath, ['server/src/index.js'], { cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', b => { output += b; });
    child.stderr.on('data', b => { output += b; });
    const base = `http://127.0.0.1:${daemonPort}`;
    const wsBase = `ws://127.0.0.1:${daemonPort}`;
    const remote = { 'X-Forwarded-For': '203.0.113.55' };
    try {
        let ready = false;
        for (let n = 0; n < 80 && child.exitCode === null; n++) {
            try { ready = (await fetch(base + '/api/ping', { signal: AbortSignal.timeout(500) })).ok; } catch (_) {}
            if (ready) break;
            await new Promise(r => setTimeout(r, 100));
        }
        assert.ok(ready, 'isolated daemon did not start: ' + output.slice(-1000));

        assert.equal((await fetch(`${base}/preview/${targetPort}/`, { headers: remote })).status, 401);
        assert.equal((await wsAttempt(`${wsBase}/preview/${targetPort}/ws`, remote)).status, 401);

        const local = await fetch(base + '/api/me');
        assert.equal(local.status, 200);
        const cookie = local.headers.get('set-cookie').split(';')[0];
        const headers = { ...remote, Cookie: cookie + '; app_session=keep', Authorization: 'Bearer proxy-test-only' };
        const viaHttp = await fetch(`${base}/preview/${targetPort}/path?t=proxy-test-only&u=unlock-test&ok=1`, { headers });
        assert.equal(viaHttp.status, 200);
        assert.deepEqual(await viaHttp.json(), { path: '/path?ok=1', cookie: 'app_session=keep', authorization: '' });
        const viaWs = await wsAttempt(`${wsBase}/preview/${targetPort}/ws?t=proxy-test-only&u=unlock-test&ok=1`, headers);
        assert.equal(viaWs.status, 101);
        assert.deepEqual(viaWs.data, { path: '/ws?ok=1', cookie: 'app_session=keep', authorization: '' });
        assert.equal((await fetch(`${base}/preview/${targetPort}/`, { headers: { ...headers, Origin: 'https://attacker.example' } })).status, 403);
        assert.equal((await wsAttempt(`${wsBase}/preview/${targetPort}/ws`, { ...headers, Origin: 'https://attacker.example' })).status, 403);
    } finally {
        child.kill('SIGTERM');
        const hardStop = setTimeout(() => child.kill('SIGKILL'), 6000);
        if (child.exitCode === null) await once(child, 'exit');
        clearTimeout(hardStop);
        upstreamWs.close();
        await new Promise(resolve => upstream.close(resolve));
        fs.rmSync(state, { recursive: true, force: true });
    }
});
