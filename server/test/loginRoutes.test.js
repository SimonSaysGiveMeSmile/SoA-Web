/** Exercise the actual middleware stack, isolated from the user's daemon. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

test('password login opens the token gate and account management stays protected', { timeout: 20000 }, async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-login-routes-'));
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const env = { ...process.env, SOA_WEB_STATE_DIR: state, SOA_WEB_PORT: String(port), SOA_WEB_HOST: '127.0.0.1',
        SOA_WEB_SESSION_TOKEN: 'route-test-only', SOA_WEB_AUTOPAIR: '0', SOA_WEB_OPEN_TUNNEL: '0',
        SOA_WEB_NO_AUTO_RESUME: '1', SOA_WEB_BOOT_RESUME_DELAY_MS: '60000', SOA_WEB_DEV: '1' };
    delete env.SOA_CLOUD_URL; delete env.SOA_CLOUD_ANON_KEY;
    delete env.SOA_WEB_SIGN_KEY;
    const child = spawn(process.execPath, ['server/src/index.js'], { cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
    const origin = `http://127.0.0.1:${port}`;
    const request = (route, body, authenticated = true) => fetch(origin + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...(authenticated ? { authorization: 'Bearer route-test-only' } : {}), 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(2500),
    });
    try {
        let ready = false;
        for (let n = 0; n < 80 && child.exitCode === null; n++) {
            try { ready = (await request('/api/ping', undefined, false)).ok; } catch (_) {}
            if (ready) break;
            await new Promise(r => setTimeout(r, 100));
        }
        assert.ok(ready, 'isolated daemon did not start: ' + output.slice(-3000));
        assert.equal((await request('/api/cloud/status', undefined, false)).status, 401);
        const status = await (await request('/api/cloud/status')).json();
        assert.equal(status.configured, false);
        const publicConfig = await request('/m/cloud-config.js', undefined, false);
        assert.equal(publicConfig.status, 200);
        assert.equal(await publicConfig.text(), 'export default null;\n');
        const configure = await request('/api/pair/password', { password: 'test-login-password', login: true });
        assert.equal(configure.status, 200);
        const wrong = await request('/api/pair/unlock', { password: 'incorrect' }, false);
        assert.equal(wrong.status, 401);
        const accepted = await request('/api/pair/unlock', { password: 'test-login-password' }, false);
        assert.equal(accepted.status, 200);
        const login = await accepted.json();
        assert.equal(login.pairToken, 'route-test-only');
        assert.ok(login.unlockToken);
        assert.equal((await request('/api/cloud/status', undefined, false)).status, 401);
        assert.equal((await request('/api/cloud/status')).status, 200);
    } finally {
        child.kill('SIGTERM');
        const hardStop = setTimeout(() => child.kill('SIGKILL'), 6000);
        if (child.exitCode === null) await once(child, 'exit');
        clearTimeout(hardStop);
        fs.rmSync(state, { recursive: true, force: true });
    }
});
