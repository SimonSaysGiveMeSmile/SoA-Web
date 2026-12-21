// scripts/soa-vms: the loopback service behind the sidebar's VM panel. Each run
// spawns the script on a free port with its state dir and ssh config inside a
// temp directory, and points it at fake vmdash agents on 127.0.0.1 (allowed
// through SOA_VMS_ALLOW_HOSTS), so no real VM, tailnet or network is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'soa-vms');

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.on('error', reject);
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

async function startService(env) {
    const port = await freePort();
    const child = spawn(process.execPath, [SCRIPT], {
        env: { ...process.env, ...env, SOA_VMS_PORT: String(port) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('soa-vms did not start: ' + out)), 5000);
        child.stdout.on('data', d => { out += d; if (out.includes('soa-vms on')) { clearTimeout(t); resolve(); } });
        child.stderr.on('data', d => { out += d; });
        child.on('exit', code => { clearTimeout(t); reject(new Error(`exited ${code}: ${out}`)); });
    });
    child.removeAllListeners('exit');
    child.logs = () => out;
    child.stdout.on('data', d => { out += d; });
    return { port, child };
}

function request(port, method, p, { body, headers = {}, host } = {}) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
        const hdrs = {
                host: host || `127.0.0.1:${port}`,
                'x-soa-vms': '1',
                ...(method === 'POST' ? { origin: 'http://127.0.0.1:4010' } : {}),
                ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
                ...headers,
        };
        for (const k of Object.keys(hdrs)) if (hdrs[k] === null) delete hdrs[k];   // null = omit
        const req = http.request({
            host: '127.0.0.1', port, method, path: p, headers: hdrs,
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null; try { json = JSON.parse(text); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, json });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

// What vmdash.py's status() returns (mem in kB from /proc/meminfo, disk in bytes).
function realisticStatus(over = {}) {
    const now = Math.floor(Date.now() / 1000);
    const hist = [];
    for (let i = 0; i < 70; i++) hist.push({ t: now - (70 - i) * 5, cpu: 12.5 + (i % 5), mem: 41.2, rx: 1200 + i, tx: 800 + i });
    const unit = (u, active = 'active', sub = 'running') => ({
        unit: u, kind: u.split('.').pop(), active, sub, restarts: '0', result: 'success',
        since: 'Mon 2026-12-07 09:00:00 UTC', last: '', next: '', desc: u,
    });
    return {
        now, host: 'soa-vm', kernel: '6.8.0-49-generic', os: 'Ubuntu 24.04.1 LTS',
        uptime: 86400.5, load: [0.42, 0.37, 0.3], cpus: 2,
        mem: { total: 4000000, avail: 2400000, swapTotal: 0, swapFree: 0 },
        disk: { total: 80e9, free: 52e9 },
        rebootRequired: false, born: now - 30 * 86400,
        plan: { provider: 'hetzner', type: 'cx22', monthly: 4.59 },
        hist,
        soa: { ping: true, tabs: 3 },
        units: [
            unit('app.s0a.web.local.service'),
            unit('com.soa-web.watchdog-4010.timer', 'active', 'waiting'),
            unit('com.soa-web.watchdog-4010.service', 'inactive', 'dead'),
        ],
        agents: [{ pid: 4242, kind: 'claude', rss: 312e6, cwd: '/home/soa/proj' }],
        tailscale: {
            state: 'Running', ip: '100.101.102.103', name: 'soa-vm',
            peers: [{ name: 'mac', os: 'macOS', online: true, ip: '100.90.1.2', lastSeen: '' }],
        },
        security: { updates: 3, security: 0, ufw: 'active', ufwRules: [], sshPassword: 'no', sshRoot: 'no' },
        ...over,
    };
}

// A fake vmdash: GET /api/status, POST /api/action/{logs,restart} gated on x-vmdash: 1.
async function startAgent(statusFn) {
    const seen = [];
    const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            seen.push({ method: req.method, url: req.url, headers: req.headers, body });
            const reply = (code, obj) => {
                const b = Buffer.from(JSON.stringify(obj));
                res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length });
                res.end(b);
            };
            if (req.method === 'GET' && req.url === '/api/status') return reply(200, statusFn());
            if (req.method === 'POST') {
                if (req.headers['x-vmdash'] !== '1') return reply(403, { error: 'forbidden' });
                const m = /^\/api\/action\/(logs|restart)$/.exec(req.url);
                if (!m) return reply(404, { error: 'not found' });
                let unit; try { unit = JSON.parse(body).unit; } catch (_) { return reply(400, { error: 'bad json' }); }
                return reply(200, { exit: 0, output: `${m[1]} ${unit}\n-- journal begins --\nok\n` });
            }
            reply(404, { error: 'not found' });
        });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    return { srv, port: srv.address().port, seen };
}

const SSH_CONFIG = `
Host *
    User soa
    ServerAliveInterval 30

Host vm-one vm1
    HostName 100.101.102.103
    User ubuntu

Host lan-box
    HostName 192.168.1.5

Host magic
    HostName box.tail1234.ts.net

Host *.example
    HostName 100.64.0.9

Host !neg
    HostName 100.64.0.10

Host edge-two
    HostName 100.127.255.254

Host off-by-one
    HostName 100.128.0.1
`;

let svc, fx, healthy, failing, reboot;
test.before(async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soa-vms-')));
    const state = path.join(tmp, 'state');
    fs.mkdirSync(state, { recursive: true });
    const sshConfig = path.join(tmp, 'ssh_config');
    fs.writeFileSync(sshConfig, SSH_CONFIG);
    fs.writeFileSync(path.join(state, 'tunnel.json'), JSON.stringify({ url: 'https://bright-otter.trycloudflare.com' }));
    fx = { tmp, state, sshConfig };
    healthy = await startAgent(() => realisticStatus());
    failing = await startAgent(() => {
        const st = realisticStatus();
        st.units[0] = { ...st.units[0], active: 'failed', sub: 'failed', result: 'exit-code' };
        return st;
    });
    reboot = await startAgent(() => realisticStatus({ rebootRequired: true }));
    svc = await startService({
        HOME: tmp,
        SOA_WEB_STATE_DIR: state,
        SOA_VMS_SSH_CONFIG: sshConfig,
        SOA_VMS_ALLOW_HOSTS: '127.0.0.1',
        SOA_VMS_TAILNET_SUFFIX: 'tail0000.ts.net',
        SOA_VMS_TIMEOUT_MS: '1500',
        SOA_VMS_CACHE_MS: '1',
        SOA_VMS_ORIGINS: '',
        SOA_WEB_ALLOWED_ORIGINS: '',
    });
});
test.after(() => {
    if (svc) svc.child.kill('SIGTERM');
    for (const a of [healthy, failing, reboot]) if (a) a.srv.close();
    if (fx) fs.rmSync(fx.tmp, { recursive: true, force: true });
});

const add = body => request(svc.port, 'POST', '/api/vms', { body });

test('health answers with the version and port', async () => {
    const r = await request(svc.port, 'GET', '/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.port, svc.port);
    assert.ok(r.json.version);
    assert.equal(Object.keys(r.headers).some(h => h.startsWith('access-control-')), false);
});

test('a foreign Host header is refused (DNS rebinding)', async () => {
    const r = await request(svc.port, 'GET', '/api/health', { host: `evil.example:${svc.port}` });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'BAD_HOST');
    assert.equal((await request(svc.port, 'GET', '/api/health', { host: '127.0.0.1:1' })).json.code, 'BAD_HOST');
    assert.equal((await request(svc.port, 'GET', '/api/health', { host: `localhost:${svc.port}` })).status, 200);
});

test('requests without x-soa-vms are refused and never get CORS headers', async () => {
    for (const v of ['', '0', 'true']) {
        const r = await request(svc.port, 'GET', '/api/vms', { headers: { 'x-soa-vms': v } });
        assert.equal(r.status, 403);
        assert.equal(r.json.code, 'NO_HEADER');
    }
    const pre = await request(svc.port, 'OPTIONS', '/api/vms', {
        headers: { 'x-soa-vms': '', origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    assert.notEqual(pre.status, 200);
    assert.equal(Object.keys(pre.headers).some(h => h.startsWith('access-control-')), false);
});

test('Origin must be one the dashboard is served from', async () => {
    for (const o of ['https://evil.example', 'null', 'file:///x', 'https://s0a.app.evil.example']) {
        const r = await request(svc.port, 'GET', '/api/health', { headers: { origin: o } });
        assert.equal(r.status, 403, o);
        assert.equal(r.json.code, 'BAD_ORIGIN', o);
    }
    for (const o of ['http://127.0.0.1:4010', 'https://s0a.app', 'http://localhost:4010',
        'https://bright-otter.trycloudflare.com', 'capacitor://localhost']) {
        const r = await request(svc.port, 'GET', '/api/health', { headers: { origin: o } });
        assert.equal(r.status, 200, o);
    }
    assert.equal((await request(svc.port, 'GET', '/api/health', { headers: { origin: 'capacitor://evil' } })).json.code, 'BAD_ORIGIN');
});

test('first run seeds only Tailscale HostNames from the ssh config and skips wildcards', async () => {
    const reg = JSON.parse(fs.readFileSync(path.join(fx.state, 'vms.json'), 'utf8'));
    assert.deepEqual(reg.vms.map(v => [v.id, v.host, v.ssh, v.port]), [
        ['vm-one', '100.101.102.103', 'vm-one', 4020],
        ['edge-two', '100.127.255.254', 'edge-two', 4020],
    ]);
    // Forget them so the rest of the file never dials a real tailnet address.
    for (const v of reg.vms) {
        const r = await request(svc.port, 'POST', `/api/vms/${v.id}/remove`);
        assert.equal(r.status, 200);
    }
    const again = JSON.parse(fs.readFileSync(path.join(fx.state, 'vms.json'), 'utf8'));
    assert.deepEqual(again.vms, []);
    // An empty registry is not re-seeded.
    const list = await request(svc.port, 'GET', '/api/vms');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.vms, []);
});

test('add validates name, host, port and ssh', async () => {
    const base = { name: 'probe', host: '100.64.0.1', port: 4020 };
    const bad = [
        [{ ...base, name: '' }, 'BAD_NAME'],
        [{ ...base, name: '<img src=x>' }, 'BAD_NAME'],
        [{ ...base, name: 'x'.repeat(41) }, 'BAD_NAME'],
        [{ ...base, host: undefined }, 'BAD_HOST'],
        [{ ...base, host: 'http://100.64.0.1' }, 'BAD_HOST'],
        [{ ...base, host: '100.64.0.1/api' }, 'BAD_HOST'],
        [{ ...base, host: '100.64.0.1:4020' }, 'BAD_HOST'],
        [{ ...base, host: 'root@100.64.0.1' }, 'BAD_HOST'],
        [{ ...base, host: 'box.ts.net?x=1' }, 'BAD_HOST'],
        [{ ...base, port: 0 }, 'BAD_PORT'],
        [{ ...base, port: 65536 }, 'BAD_PORT'],
        [{ ...base, port: 'abc' }, 'BAD_PORT'],
        [{ ...base, port: 1.5 }, 'BAD_PORT'],
        [{ ...base, ssh: '-oProxyCommand=sh' }, 'BAD_SSH'],
        [{ ...base, ssh: '-v' }, 'BAD_SSH'],
        [{ ...base, ssh: 'vm;rm -rf ~' }, 'BAD_SSH'],
        [{ ...base, ssh: 'vm$(id)' }, 'BAD_SSH'],
        [{ ...base, ssh: 'vm`id`' }, 'BAD_SSH'],
        [{ ...base, ssh: 'vm|nc' }, 'BAD_SSH'],
        [{ ...base, ssh: 'vm && x' }, 'BAD_SSH'],
        [{ ...base, ssh: 'vm\nwhoami' }, 'BAD_SSH'],
        [{ ...base, ssh: '-l@host' }, 'BAD_SSH'],
        [{ ...base, monthly: -1 }, 'BAD_PRICE'],
    ];
    for (const [body, code] of bad) {
        const r = await add(body);
        assert.equal(r.status, 400, JSON.stringify(body));
        assert.equal(r.json.code, code, JSON.stringify(body));
    }
    assert.equal((await request(svc.port, 'POST', '/api/vms', { body: '{nope' })).json.code, 'BAD_JSON');
    const list = await request(svc.port, 'GET', '/api/vms');
    assert.deepEqual(list.json.vms, []);
});

let ids = {};
test('add accepts a clean VM, defaults the port, and refuses a duplicate', async () => {
    const r = await add({ name: 'Healthy box', host: '127.0.0.1', port: healthy.port, ssh: 'ubuntu@soa-vm', monthly: '4.5' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.vm, { id: 'healthy-box', name: 'Healthy box', host: '127.0.0.1', port: healthy.port, ssh: 'ubuntu@soa-vm', monthly: 4.5 });
    ids.healthy = r.json.vm.id;
    const dup = await add({ name: 'Other name', host: '127.0.0.1', port: healthy.port });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, 'DUPLICATE');
    const dflt = await add({ name: 'Healthy box', host: '100.64.0.1' });
    assert.equal(dflt.status, 200);
    assert.equal(dflt.json.vm.port, 4020);
    assert.equal(dflt.json.vm.ssh, null);
    assert.equal(dflt.json.vm.id, 'healthy-box-2');           // same name, distinct id
    assert.equal((await request(svc.port, 'POST', `/api/vms/${dflt.json.vm.id}/remove`)).status, 200);
    const fail = await add({ name: 'Failing', host: '127.0.0.1', port: failing.port });
    const rb = await add({ name: 'Reboot', host: '127.0.0.1', port: reboot.port });
    ids.failing = fail.json.vm.id; ids.reboot = rb.json.vm.id;
    const mode = fs.statSync(path.join(fx.state, 'vms.json')).mode & 0o777;
    assert.equal(mode, 0o600);
});

test('update is partial and validated; remove forgets; unknown ids are 404', async () => {
    const r = await request(svc.port, 'POST', `/api/vms/${ids.reboot}/update`, { body: { name: 'Reboot me', ssh: 'reboot-vm' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.vm.name, 'Reboot me');
    assert.equal(r.json.vm.host, '127.0.0.1');
    assert.equal(r.json.vm.port, reboot.port);
    assert.equal(r.json.vm.ssh, 'reboot-vm');
    for (const [body, code] of [[{ port: 70000 }, 'BAD_PORT'], [{ ssh: '-oX' }, 'BAD_SSH'], [{ host: 'https://x' }, 'BAD_HOST'], [{ name: '' }, 'BAD_NAME']]) {
        const u = await request(svc.port, 'POST', `/api/vms/${ids.reboot}/update`, { body });
        assert.equal(u.json.code, code, JSON.stringify(body));
    }
    const reg = JSON.parse(fs.readFileSync(path.join(fx.state, 'vms.json'), 'utf8'));
    assert.equal(reg.vms.find(v => v.id === ids.reboot).port, reboot.port);
    const clear = await request(svc.port, 'POST', `/api/vms/${ids.reboot}/update`, { body: { ssh: '' } });
    assert.equal(clear.json.vm.ssh, null);
    assert.equal((await request(svc.port, 'POST', '/api/vms/nope/update', { body: { name: 'x' } })).status, 404);
    assert.equal((await request(svc.port, 'POST', '/api/vms/nope/remove')).status, 404);
    assert.equal((await request(svc.port, 'GET', '/api/vms/..%2F..')).status, 404);
    assert.equal((await request(svc.port, 'GET', '/api/vms/nope')).json.code, 'NOT_FOUND');
    const tmp = await add({ name: 'temp', host: '100.64.0.2' });
    assert.equal((await request(svc.port, 'POST', `/api/vms/${tmp.json.vm.id}/remove`)).status, 200);
    assert.equal((await request(svc.port, 'POST', `/api/vms/${tmp.json.vm.id}/remove`)).status, 404);
    assert.equal((await request(svc.port, 'DELETE', `/api/vms/${ids.healthy}`)).json.code, 'BAD_METHOD');
});

test('addresses off the tailnet are refused before any connection is made', async () => {
    for (const host of ['8.8.8.8', '192.168.1.5', '100.128.0.1', '10.0.0.1']) {
        const r = await add({ name: 'off ' + host, host });
        assert.equal(r.status, 200, host);
        const id = r.json.vm.id;
        const one = await request(svc.port, 'GET', `/api/vms/${id}`);
        assert.equal(one.status, 403, host);
        assert.equal(one.json.code, 'NOT_TAILNET', host);
        const list = await request(svc.port, 'GET', '/api/vms');
        const row = list.json.vms.find(v => v.id === id);
        assert.equal(row.status.reachable, false);
        assert.equal(row.status.code, 'NOT_TAILNET');
        const act = await request(svc.port, 'POST', `/api/vms/${id}/action`, { body: { action: 'logs', unit: 'app.s0a.web.local.service' } });
        assert.equal(act.json.code, 'NOT_TAILNET');
        await request(svc.port, 'POST', `/api/vms/${id}/remove`);
    }
});

test('the list summarises each VM: ok, failed unit → bad, reboot → warn, unreachable → down', async () => {
    const closed = await freePort();
    const down = await add({ name: 'Gone', host: '127.0.0.1', port: closed });
    ids.down = down.json.vm.id;
    const r = await request(svc.port, 'GET', '/api/vms');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const by = Object.fromEntries(r.json.vms.map(v => [v.id, v]));

    const h = by[ids.healthy].status;
    assert.equal(h.reachable, true);
    assert.equal(h.level, 'ok');
    assert.deepEqual(h.issues, []);
    assert.equal(h.host, 'soa-vm');
    assert.equal(h.mem.total, 4000000);
    assert.equal(h.mem.pct, 40);
    assert.equal(h.disk.pct, 35);
    assert.equal(h.units.total, 3);
    assert.deepEqual(h.units.failed, []);
    assert.equal(h.spark.length, 60);
    assert.equal(h.plan.monthly, 4.5);                        // the registry's price wins over the agent's
    assert.equal(h.tailscale.ip, '100.101.102.103');
    assert.equal(h.agents[0].kind, 'claude');
    assert.equal(by[ids.healthy].ssh, 'ubuntu@soa-vm');

    const f = by[ids.failing].status;
    assert.equal(f.level, 'bad');
    assert.deepEqual(f.units.failed, ['app.s0a.web.local.service']);
    assert.ok(f.issues.includes('1 service failed'));
    assert.equal(f.plan.monthly, 4.59);

    const b = by[ids.reboot].status;
    assert.equal(b.level, 'warn');
    assert.deepEqual(b.issues, ['reboot needed for updates']);

    const d = by[ids.down].status;
    assert.equal(d.reachable, false);
    assert.equal(d.level, 'down');
    assert.equal(d.code, 'DOWN');
    assert.ok(by[ids.down].ms >= 0);

    // The agent only ever sees GETs of /api/status from the list.
    assert.ok(healthy.seen.every(s => s.method === 'GET' && s.url === '/api/status'));
    assert.equal(healthy.seen.at(-1).headers.host, `127.0.0.1:${healthy.port}`);
});

test('one VM returns its units, peers and security', async () => {
    const r = await request(svc.port, 'GET', `/api/vms/${ids.healthy}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.vm.id, ids.healthy);
    assert.equal(r.json.status.level, 'ok');
    assert.deepEqual(r.json.units.map(u => u.unit), ['app.s0a.web.local.service', 'com.soa-web.watchdog-4010.timer', 'com.soa-web.watchdog-4010.service']);
    assert.deepEqual(r.json.peers, [{ name: 'mac', os: 'macOS', online: true, ip: '100.90.1.2' }]);
    assert.equal(r.json.security.ufw, 'active');
    assert.equal(r.json.security.updates, 3);
    assert.equal(r.json.security.rebootRequired, false);
    const down = await request(svc.port, 'GET', `/api/vms/${ids.down}`);
    assert.equal(down.status, 502);
    assert.equal(down.json.code, 'DOWN');
});

test('actions are validated before anything reaches the agent', async () => {
    const before = healthy.seen.filter(s => s.method === 'POST').length;
    const url = `/api/vms/${ids.healthy}/action`;
    const bad = [
        [{ action: 'exec', unit: 'app.s0a.web.local.service' }, 'BAD_ACTION'],
        [{ action: 'stop', unit: 'app.s0a.web.local.service' }, 'BAD_ACTION'],
        [{ unit: 'app.s0a.web.local.service' }, 'BAD_ACTION'],
        [{ action: 'logs', unit: 'sshd.service' }, 'BAD_UNIT'],
        [{ action: 'logs', unit: 'com.soa-web.x.service; rm -rf /' }, 'BAD_UNIT'],
        [{ action: 'logs', unit: '../app.s0a.web.local.service' }, 'BAD_UNIT'],
        [{ action: 'logs', unit: 'com.soa-web.X.service' }, 'BAD_UNIT'],
        [{ action: 'logs', unit: 'com.soa-web.x.socket' }, 'BAD_UNIT'],
        [{ action: 'logs' }, 'BAD_UNIT'],
        [{ action: 'logs', unit: ['app.s0a.web.local.service'] }, 'BAD_UNIT'],
        [{ action: 'restart', unit: 'com.soa-web.watchdog-4010.timer' }, 'BAD_UNIT'],
    ];
    for (const [body, code] of bad) {
        const r = await request(svc.port, 'POST', url, { body });
        assert.equal(r.status, 400, JSON.stringify(body));
        assert.equal(r.json.code, code, JSON.stringify(body));
    }
    assert.equal((await request(svc.port, 'POST', '/api/vms/nope/action', { body: { action: 'logs', unit: 'app.s0a.web.local.service' } })).status, 404);
    assert.equal(healthy.seen.filter(s => s.method === 'POST').length, before);
});

test('a logs action is forwarded with x-vmdash and only {unit}', async () => {
    const r = await request(svc.port, 'POST', `/api/vms/${ids.healthy}/action`, {
        body: { action: 'logs', unit: 'com.soa-web.watchdog-4010.timer', extra: 'ignored' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.exit, 0);
    assert.match(r.json.output, /^logs com\.soa-web\.watchdog-4010\.timer\n/);
    const post = healthy.seen.filter(s => s.method === 'POST').at(-1);
    assert.equal(post.url, '/api/action/logs');
    assert.equal(post.headers['x-vmdash'], '1');
    assert.equal(post.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(post.body), { unit: 'com.soa-web.watchdog-4010.timer' });

    const rs = await request(svc.port, 'POST', `/api/vms/${ids.healthy}/action`, { body: { action: 'restart', unit: 'app.s0a.web.local.service' } });
    assert.equal(rs.status, 200);
    assert.equal(healthy.seen.filter(s => s.method === 'POST').at(-1).url, '/api/action/restart');

    const down = await request(svc.port, 'POST', `/api/vms/${ids.down}/action`, { body: { action: 'logs', unit: 'app.s0a.web.local.service' } });
    assert.equal(down.status, 502);
    assert.equal(down.json.code, 'DOWN');
});

// ── VM VIEW: the VM's own TAILNET pairing link, fetched on demand ─────────
// Tailnet only: a VM is never reachable from the internet, so a link the VM
// reports is accepted only on *.ts.net / a Tailscale IP, and the link + token
// are handed out only to this Mac's own screen (POST, loopback Origin, no
// tunnel forwarding headers).
const FAKE_TOKEN = 'FAKE_test-token_0123456789abcdef';
const TS = 'https://soa-vm.tail0000.ts.net';
const LOCAL = { origin: 'http://127.0.0.1:4010' };

async function startPairAgent() {
    const a = { reply: null, code: 200, seen: [] };
    a.srv = http.createServer((req, res) => {
        a.seen.push({ method: req.method, url: req.url });
        const send = (code, obj) => {
            const b = Buffer.from(JSON.stringify(obj));
            res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length });
            res.end(b);
        };
        if (req.method === 'GET' && req.url === '/api/status') {
            return send(200, realisticStatus({ soa: Object.assign({ ping: true, tabs: 2, passwordSet: true, secret: 'x' }, a.statusSoa || {}) }));
        }
        if (req.method === 'GET' && req.url === '/api/pair' && a.reply) return send(a.code, a.reply);
        send(404, { error: 'not found' });
    });
    await new Promise(r => a.srv.listen(0, '127.0.0.1', r));
    a.port = a.srv.address().port;
    return a;
}

const pair = (url, { body = {}, headers = LOCAL } = {}) => request(svc.port, 'POST', url, { body, headers });

test('pair: serves the VM\'s tailnet link, token, dashboard + phone links and a QR', async (t) => {
    const agent = await startPairAgent();
    t.after(() => agent.srv.close());
    const vm = (await add({ name: 'Pair VM', host: '127.0.0.1', port: agent.port })).json.vm;
    t.after(() => request(svc.port, 'POST', `/api/vms/${vm.id}/remove`));
    const url = `/api/vms/${vm.id}/pair`;

    // vmdash reports https://<dns>/m/ while tailscale serve is on.
    agent.reply = { ok: true, scope: 'tailnet', url: TS + '/m/', token: FAKE_TOKEN, password: true, state: 'online', funnel: false };
    const r = await pair(url);
    assert.equal(r.status, 200);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.json.url, TS);
    assert.equal(r.json.token, FAKE_TOKEN);
    assert.equal(r.json.passwordSet, true);
    assert.equal(r.json.state, 'online');
    assert.equal(r.json.funnel, false);
    const dash = new URL(r.json.dashUrl);
    assert.equal(dash.origin, TS);
    assert.equal(dash.searchParams.get('backend'), TS);
    assert.equal(dash.searchParams.get('t'), FAKE_TOKEN);
    assert.equal(r.json.phoneUrl, `${TS}/m/#t=${FAKE_TOKEN}&vm=1&tn=tail0000.ts.net`);
    assert.equal(r.json.tailnet, 'tail0000.ts.net');
    assert.equal(r.json.qr, undefined);                          // only on {qr: true}
    const q = await pair(url, { body: { qr: true } });
    assert.match(q.json.qr, /^<svg[\s>]/);
    assert.equal(agent.seen.filter(s => s.url === '/api/pair').length, 2);
    assert.ok(!svc.child.logs().includes(FAKE_TOKEN), 'the token is never logged');

    // A Tailscale IP literal is a tailnet link too.
    agent.reply = { ok: true, url: 'https://100.64.0.1', token: FAKE_TOKEN, password: true, state: 'online' };
    const ip = await pair(url);
    assert.equal(ip.status, 200);
    assert.equal(ip.json.url, 'https://100.64.0.1');
    assert.equal(ip.json.phoneUrl, `https://100.64.0.1/m/#t=${FAKE_TOKEN}&vm=1`);
    assert.equal(ip.json.tailnet, null);

    // Serve off: no link, no token, and the panel can explain why.
    agent.reply = { ok: true, url: null, token: FAKE_TOKEN, password: false, state: 'no-tailnet-serve', funnel: false };
    const none = await pair(url);
    assert.equal(none.status, 200);
    assert.equal(none.json.url, null);
    assert.equal(none.json.token, undefined);
    assert.equal(none.json.passwordSet, false);
    assert.equal(none.json.state, 'no-tailnet-serve');

    // Funnel on: vmdash withholds the link; the panel gets the flag to warn.
    agent.reply = { ok: true, url: null, token: null, password: true, state: 'funnel-on', funnel: true, error: 'Funnel is on' };
    const fun = await pair(url);
    assert.equal(fun.status, 200);
    assert.equal(fun.json.url, null);
    assert.equal(fun.json.funnel, true);
    assert.equal(fun.json.state, 'funnel-on');
});

test('pair: a public, non-https or look-alike link, or a malformed token, is refused', async (t) => {
    const agent = await startPairAgent();
    t.after(() => agent.srv.close());
    const vm = (await add({ name: 'Bad Pair', host: '127.0.0.1', port: agent.port })).json.vm;
    t.after(() => request(svc.port, 'POST', `/api/vms/${vm.id}/remove`));
    const url = `/api/vms/${vm.id}/pair`;
    const bad = [
        // public links: never on a QR, a button or a phone
        { url: 'https://calm-heron.trycloudflare.com', token: FAKE_TOKEN },
        { url: 'https://x.ngrok-free.app', token: FAKE_TOKEN },
        { url: 'https://soa-vm.ts.net.evil.example', token: FAKE_TOKEN },
        { url: 'https://soa-vm.tail0000.ts.net.evil.example', token: FAKE_TOKEN },
        { url: 'https://ts.net', token: FAKE_TOKEN },
        { url: 'https://evil.ts.net', token: FAKE_TOKEN },         // not <machine>.<tailnet>.ts.net
        { url: 'https://8.8.8.8', token: FAKE_TOKEN },
        { url: 'https://100.128.0.1', token: FAKE_TOKEN },        // just past 100.64.0.0/10
        { url: 'https://[2001:db8::1]', token: FAKE_TOKEN },
        { url: 'https://www.s0a.app', token: FAKE_TOKEN },
        // another tailnet, or a non-default port: not this VM's serve link
        { url: 'https://soa-vm.tail9999.ts.net', token: FAKE_TOKEN },
        { url: 'https://evil.tail0000.ts.net.tail9999.ts.net', token: FAKE_TOKEN },
        { url: 'https://soa-vm.tail0000.ts.net:8443', token: FAKE_TOKEN },
        // shape
        { url: 'http://soa-vm.tail0000.ts.net', token: FAKE_TOKEN },
        { url: 'javascript:alert(1)', token: FAKE_TOKEN },
        { url: 'https://user:pw@soa-vm.tail0000.ts.net', token: FAKE_TOKEN },
        { url: 'not a url', token: FAKE_TOKEN },
        { url: TS, token: 'short' },
        { url: TS, token: 'FAKE token with spaces 0123456789' },
        { url: TS, token: 'FAKE&t=0123456789abcdef#x' },
        { url: TS, token: 'x'.repeat(129) },
        { url: TS, token: 12345678901234567 },
        { url: TS, token: '' },
    ];
    for (const reply of bad) {
        agent.reply = Object.assign({ ok: true, state: 'online' }, reply);
        const r = await pair(url, { body: { qr: true } });
        assert.equal(r.status, 502, JSON.stringify(reply));
        assert.equal(r.json.code, 'BAD_PAIR', JSON.stringify(reply));
        assert.equal(r.json.token, undefined);
        assert.equal(r.json.qr, undefined);
    }
    // A link but no session token (vmdash state 'no-session'): the link, no token.
    agent.reply = { ok: true, url: TS, token: null, password: false, state: 'no-session' };
    const nt = await pair(url, { body: { qr: true } });
    assert.equal(nt.status, 200);
    assert.equal(nt.json.url, TS);
    assert.equal(nt.json.token, undefined);
    assert.equal(nt.json.dashUrl, undefined);
    assert.equal(nt.json.qr, undefined);
    assert.ok(nt.json.reason);
    assert.equal(nt.json.passwordSet, null, 'no-session: the password state is unknown, not false');
    // The daemon behind vmdash is down: vmdash answers 502 {ok:false}.
    agent.code = 502; agent.reply = { ok: false, error: 'SoA daemon not answering' };
    const dd = await pair(url);
    assert.equal(dd.status, 502);
    assert.equal(dd.json.error, 'SoA daemon not answering');
    agent.code = 200;
    // An agent without /api/pair (older vmdash) says so instead of failing vaguely.
    agent.reply = null;
    const old = await pair(url);
    assert.equal(old.status, 501);
    assert.equal(old.json.code, 'NO_PAIR');
    assert.equal((await pair('/api/vms/nope/pair')).status, 404);
});

test('pair: only this Mac\'s own screen gets the link (LOCAL_ONLY); GET is gone', async (t) => {
    const agent = await startPairAgent();
    t.after(() => agent.srv.close());
    const vm = (await add({ name: 'Local Pair', host: '127.0.0.1', port: agent.port })).json.vm;
    t.after(() => request(svc.port, 'POST', `/api/vms/${vm.id}/remove`));
    const url = `/api/vms/${vm.id}/pair`;
    agent.reply = { ok: true, url: TS, token: FAKE_TOKEN, password: true, state: 'online' };
    const before = agent.seen.length;
    const tunnel = 'https://bright-otter.trycloudflare.com';      // the Mac's tunnel (tunnel.json): an allowed Origin
    const refused = [
        { origin: 'http://127.0.0.1:4010', 'x-forwarded-for': '203.0.113.9' },
        { origin: 'http://127.0.0.1:4010', 'cf-connecting-ip': '203.0.113.9' },
        { origin: 'http://127.0.0.1:4010', forwarded: 'for=203.0.113.9' },
        { origin: 'http://127.0.0.1:4010', 'x-forwarded-host': 'bright-otter.trycloudflare.com' },
        { origin: 'http://127.0.0.1:4010', 'cf-ray': 'abc' },
        { origin: tunnel },
        { origin: null },                                           // no Origin at all
        { origin: 'http://127.0.0.1:4010', referer: tunnel + '/' },
    ];
    for (const headers of refused) {
        const r = await pair(url, { body: { qr: true }, headers });
        assert.equal(r.status, 403, JSON.stringify(headers));
        assert.equal(r.json.code, 'LOCAL_ONLY', JSON.stringify(headers));
        assert.equal(r.json.token, undefined);
        assert.equal(r.json.qr, undefined);
    }
    assert.equal(agent.seen.length, before, 'a refused request never reaches the VM');
    // Loopback in any form is this Mac.
    for (const origin of ['http://localhost:4010', 'http://[::1]:4010', 'http://127.0.0.1:7332']) {
        const r = await pair(url, { headers: { origin, referer: origin + '/' } });
        assert.equal(r.status, 200, origin);
        assert.equal(r.json.token, FAKE_TOKEN);
    }
    // The old GET (which any paired device could call, Origin-less) is gone.
    const g = await request(svc.port, 'GET', url + '?qr=1', { headers: LOCAL });
    assert.equal(g.status, 405);
    assert.equal(g.json.token, undefined);
    // /api/health tells the panel whether to ask at all (advisory).
    assert.equal((await request(svc.port, 'GET', '/api/health', { headers: { referer: 'http://127.0.0.1:4010/' } })).json.local, true);
    assert.equal((await request(svc.port, 'GET', '/api/health', { headers: { 'x-forwarded-for': '203.0.113.9' } })).json.local, false);
    assert.equal((await request(svc.port, 'GET', '/api/health', { headers: { referer: tunnel + '/' } })).json.local, false);
});

test('status passes through only the SoA fields the panel uses; only a tailnet link survives', async (t) => {
    const agent = await startPairAgent();
    t.after(() => agent.srv.close());
    const vm = (await add({ name: 'Status VM', host: '127.0.0.1', port: agent.port })).json.vm;
    t.after(() => request(svc.port, 'POST', `/api/vms/${vm.id}/remove`));
    agent.statusSoa = { tailnetUrl: TS + '/m/', funnel: false, publicUrl: 'https://calm-heron.trycloudflare.com' };
    let r = await request(svc.port, 'GET', `/api/vms/${vm.id}`);
    assert.deepEqual(r.json.status.soa, { ping: true, tabs: 2, tailnetUrl: TS, funnel: false, passwordSet: true });
    agent.statusSoa = { tailnetUrl: 'https://calm-heron.trycloudflare.com', funnel: true };
    r = await request(svc.port, 'GET', `/api/vms/${vm.id}`);
    assert.equal(r.json.status.soa.tailnetUrl, null);
    assert.equal(r.json.status.soa.funnel, true);
    assert.equal(r.json.status.soa.publicUrl, undefined);
});

test('every POST (add, update, remove, action) is LOCAL_ONLY; reads stay open', async (t) => {
    const agent = await startPairAgent();
    t.after(() => agent.srv.close());
    const vm = (await add({ name: 'Gate VM', host: '127.0.0.1', port: agent.port })).json.vm;
    t.after(() => request(svc.port, 'POST', `/api/vms/${vm.id}/remove`));
    const before = agent.seen.length;
    const remote = [
        { 'x-forwarded-for': '203.0.113.9' },
        { 'cf-connecting-ip': '203.0.113.9' },
        { origin: 'https://bright-otter.trycloudflare.com' },
        { origin: null },
        // A dashboard served from www.s0a.app is not provably this Mac: refused
        // unless that origin is opted in with SOA_VMS_LOCAL_ORIGINS.
        { origin: 'https://www.s0a.app' },
    ];
    const posts = [
        ['/api/vms', { name: 'Sneaky', host: '100.64.0.77' }],
        [`/api/vms/${vm.id}/update`, { name: 'Renamed' }],
        [`/api/vms/${vm.id}/action`, { action: 'restart', unit: 'app.s0a.web.local.service' }],
        [`/api/vms/${vm.id}/action`, { action: 'logs', unit: 'app.s0a.web.local.service' }],
        [`/api/vms/${vm.id}/remove`, {}],
    ];
    for (const headers of remote) {
        for (const [p, body] of posts) {
            const r = await request(svc.port, 'POST', p, { body, headers });
            assert.equal(r.status, 403, p + ' ' + JSON.stringify(headers));
            assert.equal(r.json.code, 'LOCAL_ONLY', p);
        }
    }
    assert.equal(agent.seen.length, before, 'a refused POST never reaches the VM');
    const list = await request(svc.port, 'GET', '/api/vms', { headers: { 'x-forwarded-for': '203.0.113.9' } });
    assert.equal(list.status, 200);
    assert.ok(list.json.vms.some(v => v.id === vm.id && v.name === 'Gate VM'), 'nothing was changed');
});

test('cleanTailnetUrl pins the tailnet; sameVm refuses a link to another machine', async () => {
    const mod = require(SCRIPT);
    assert.equal(mod.cleanTailnetUrl('https://soa-vm.tail0000.ts.net/m/', 'tail0000.ts.net'), 'https://soa-vm.tail0000.ts.net');
    assert.equal(mod.cleanTailnetUrl('https://SOA-VM.TAIL0000.TS.NET', 'tail0000.ts.net'), 'https://soa-vm.tail0000.ts.net');
    assert.equal(mod.cleanTailnetUrl('https://soa-vm.tail9999.ts.net', 'tail0000.ts.net'), null);
    assert.equal(mod.cleanTailnetUrl('https://soa-vm.tail0000.ts.net', null), null, 'no known tailnet: fail closed');
    assert.equal(mod.cleanTailnetUrl('https://soa-vm.tail0000.ts.net:8443', 'tail0000.ts.net'), null);
    assert.equal(mod.cleanTailnetUrl('https://100.64.0.1', null), 'https://100.64.0.1');
    assert.equal(mod.cleanSuffix('.Tailc845ea.ts.net.'), 'tailc845ea.ts.net');
    assert.equal(mod.cleanSuffix('evil.example'), null);
    assert.equal(await mod.tailscaleSuffix(['/nonexistent/tailscale']), null);

    const dnsp = require('node:dns').promises;
    const real = dnsp.lookup;
    try {
        const vm = { host: '100.64.0.5' };
        await mod.sameVm(vm, 'https://100.64.0.5');
        await assert.rejects(mod.sameVm(vm, 'https://100.64.0.6'), e => e.code === 'BAD_PAIR');
        dnsp.lookup = async (h, o) => (o && o.all ? [{ address: '100.64.0.9', family: 4 }] : { address: '100.64.0.9', family: 4 });
        await assert.rejects(mod.sameVm(vm, 'https://other.tail0000.ts.net'), e => e.code === 'BAD_PAIR');
        dnsp.lookup = async (h, o) => (o && o.all ? [{ address: '100.64.0.5', family: 4 }] : { address: '100.64.0.5', family: 4 });
        await mod.sameVm(vm, 'https://soa-vm.tail0000.ts.net');
        // A name this Mac cannot resolve is let through (MagicDNS-only names);
        // the tailnet pin above is what keeps a foreign name out.
        dnsp.lookup = async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); };
        await mod.sameVm(vm, 'https://soa-vm.tail0000.ts.net');
    } finally { dnsp.lookup = real; }
});
