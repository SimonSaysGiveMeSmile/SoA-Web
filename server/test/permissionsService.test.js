'use strict';
// scripts/soa-permissions: the read-only permissions service. Pure parsers,
// the secret redaction (nothing sensitive may reach the payload), status
// derivation, and the HTTP guard. Nothing here reads the real machine:
// buildPayload runs against a fake fs, a fake exec and a fake HTTP client.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');

const os = require('node:os');
const fs = require('node:fs');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'soa-permissions');
// Refusals are logged; keep them out of the real state dir.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-perms-test-'));
process.env.SOA_PERMS_LOG = path.join(TMP, 'permissions.log');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const P = require(SCRIPT);

const HOME = '/home/u';
const STATE = '/state';
const UID = 501;

// ── fakes ──
function fakeFs(files) {
    return {
        readFile(p) { if (Object.prototype.hasOwnProperty.call(files, p)) return files[p]; throw Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' }); },
        exists(p) { return Object.prototype.hasOwnProperty.call(files, p); },
    };
}
const PRINT_RUNNING = (label, pid = 4242, exit = 0) => `gui/${UID}/${label} = {
\tactive count = 1
\tpath = ${HOME}/Library/LaunchAgents/${label}.plist
\ttype = LaunchAgent
\tstate = running

\tprogram = /bin/sh
\tenvironment = {
\t\tSOA_NOTIFY_TOPIC => secret-topic-in-env-dump
\t}

\truns = 3
\tpid = ${pid}
\tlast exit code = ${exit}

\tendpoints = {
\t\t"x" = {
\t\t\tstate = active
\t\t}
\t}
}
`;
const PRINT_IDLE = (label, exit = 0) => `gui/${UID}/${label} = {
\tstate = not running
\truns = 71
\tlast exit code = ${exit}
\t\tstate = active
}
`;
const NOT_FOUND = (label) => `Could not find service "${label}" in domain for user gui: ${UID}\n`;
const DISABLED = `disabled services = {
\t\t"com.soa-web.watchdog" => disabled
\t\t"com.soa-web.heartbeat" => disabled
\t\t"com.soa-web.fleet-loop" => enabled
\t}
login item associations = {
\t}
`;
function fakeExec({ print = {}, env = {}, disabledOut = DISABLED } = {}) {
    const calls = [];
    const fn = async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'launchctl' && args[0] === 'print-disabled') return { code: 0, stdout: disabledOut };
        if (cmd === 'launchctl' && args[0] === 'print') {
            const label = args[1].split('/').pop();
            if (print[label]) return { code: 0, stdout: print[label] };
            return { code: 113, stdout: NOT_FOUND(label) };
        }
        if (cmd === 'plutil') {
            const label = path.basename(args[args.length - 1], '.plist');
            if (env[label]) return { code: 0, stdout: JSON.stringify(env[label]) };
            return { code: 1, stdout: 'Could not extract value' };
        }
        throw new Error('unexpected exec ' + cmd);
    };
    fn.calls = calls;
    return fn;
}
function fakeHttp(up = {}) {
    return async (url) => {
        const port = Number(new URL(url).port);
        if (!(port in up)) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        return { status: 200, json: up[port] };
    };
}
const plist = (label) => `${HOME}/Library/LaunchAgents/${label}.plist`;
function build(files = {}, execOpts = {}, up = {}, extra = {}) {
    return P.buildPayload(fakeFs(files), fakeExec(execOpts), Object.assign({ home: HOME, stateDir: STATE, uid: UID, httpGet: fakeHttp(up), envTopic: '', now: 1 }, extra));
}

// ── parsers ──
test('launchctl print: a running job, an idle one and a missing one', () => {
    const r = P.parseLaunchctlPrint(PRINT_RUNNING('com.soa-web.health', 57830, 0));
    assert.deepEqual(r, { found: true, loaded: true, running: true, pid: 57830, lastExit: 0 });
    const i = P.parseLaunchctlPrint(PRINT_IDLE('com.soa-web.heartbeat', 1));
    assert.deepEqual(i, { found: true, loaded: true, running: false, pid: null, lastExit: 1 });   // nested "state = active" is not the job's state
    const m = P.parseLaunchctlPrint(NOT_FOUND('com.soa-web.selfupdate'), 113);
    assert.equal(m.found, false); assert.equal(m.loaded, false);
    assert.equal(P.parseLaunchctlPrint('', 0).loaded, false);
    assert.equal(P.parseLaunchctlPrint('gui/501/x = {\n\tstate = not running\n\tlast exit code = (never exited)\n}\n').lastExit, null);
    assert.equal(P.parseLaunchctlPrint('gui/501/x = {\n\tlast exit code = 78: EX_CONFIG\n}\n').lastExit, 78);
});
test('launchctl print-disabled → label map', () => {
    const m = P.parsePrintDisabled(DISABLED);
    assert.equal(m.get('com.soa-web.watchdog'), true);
    assert.equal(m.get('com.soa-web.heartbeat'), true);
    assert.equal(m.get('com.soa-web.fleet-loop'), false);
    assert.equal(m.has('com.soa-web.channels'), false);
    assert.equal(P.parsePrintDisabled('"a" => true\n"b" => false').get('a'), true);
});
test('plist flags: only the whitelist, only safe short values', () => {
    const f = P.pickFlags({ ANTHROPIC_API_KEY: 'sk-ant-abcdefabcdef', SOA_UPDATE_ENABLE: '0', PATH: '/usr/bin', SOA_QUOTA_OAUTH: '1; rm -rf /', SOA_FLEETLOOP_COMPACT: 'x'.repeat(17) });
    assert.deepEqual(f, { SOA_UPDATE_ENABLE: '0' });
    assert.deepEqual(P.pickFlags(null), {});
    assert.deepEqual(P.pickFlags(['SOA_UPDATE_ENABLE']), {});
});
test('claude settings: counts and mode only', () => {
    const c = P.parseClaudeSettings(JSON.stringify({ permissions: { allow: ['Bash(curl secret)', 'Read'], deny: ['x'], defaultMode: 'bypassPermissions' }, skipDangerousModePermissionPrompt: true, env: { K: 'v' } }));
    assert.deepEqual(c, { mode: 'bypassPermissions', allow: 2, deny: 1, ask: 0, skipDangerousPrompt: true });
    assert.equal(P.parseClaudeSettings('{}').mode, 'default');
    assert.equal(P.parseClaudeSettings(JSON.stringify({ permissions: { defaultMode: '<img onerror=x>' } })).mode, 'other');
    assert.throws(() => P.parseClaudeSettings('{nope'));
});
test('codex config: top-level keys only', () => {
    const t = '# c\nmodel = "gpt"\napproval_policy = "on-request"\nsandbox_mode = \'workspace-write\'\n[profiles.x]\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n';
    assert.deepEqual(P.parseCodexConfig(t), { approvalPolicy: 'on-request', sandboxMode: 'workspace-write' });
    assert.deepEqual(P.parseCodexConfig('[profiles.x]\napproval_policy = "never"\n'), { approvalPolicy: null, sandboxMode: null });
    assert.deepEqual(P.parseCodexConfig(''), { approvalPolicy: null, sandboxMode: null });
});
test('notify: configured / provider / host, never the topic', () => {
    const n = P.parseNotify(JSON.stringify({ provider: 'ntfy', server: 'https://ntfy.example.com:8443/', topic: 'secret-topic-xyz' }));
    assert.deepEqual(n, { configured: true, provider: 'ntfy', serverHost: 'ntfy.example.com:8443' });
    assert.ok(!JSON.stringify(n).includes('secret-topic-xyz'));
    assert.deepEqual(P.parseNotify(null), { configured: false, provider: null, serverHost: null });
    assert.deepEqual(P.parseNotify(null, 'env-topic'), { configured: true, provider: 'ntfy', serverHost: 'ntfy.sh' });
    assert.equal(P.parseNotify(JSON.stringify({ topic: 't', server: 'javascript:alert(1)' })).serverHost, null);
});
test('tunnel door: provider and fixed only', () => {
    assert.deepEqual(P.parseTunnelDoor(JSON.stringify({ provider: 'ngrok', domain: 'me.ngrok-free.app', authtoken: 'tok' }), null), { fixed: true, provider: 'ngrok', source: 'tunnel-config' });
    assert.deepEqual(P.parseTunnelDoor(JSON.stringify({ provider: 'ngrok', domain: 'me.ngrok-free.app', enabled: false }), null), { fixed: false, provider: 'ngrok', source: 'tunnel-config' });
    assert.deepEqual(P.parseTunnelDoor(null, 'tunnel: abc\ningress:\n  - hostname: m.example.com\n    service: http://localhost:4010\n'), { fixed: true, provider: 'cloudflare', source: 'cloudflared' });
    assert.deepEqual(P.parseTunnelDoor(null, null), { fixed: false, provider: null, source: null });
    assert.equal(P.parseTunnelDoor(JSON.stringify({ provider: '<x>', domain: 'a' }), null).provider, null);
});
test('sibling bodies keep only the named fields', () => {
    const r = P.remoteFrom({ input: { path: 'sarea', reason: 'not-permitted', dispatchMs: {} }, capturing: true, frames: 812, screen: { width: 1 }, video: { error: 'e'.repeat(300) } });
    assert.deepEqual(Object.keys(r).sort(), ['captureError', 'capturing', 'frames', 'input']);
    assert.equal(r.input.reason, 'not-permitted'); assert.equal(r.frames, 1); assert.equal(r.captureError.length, 120);
    assert.deepEqual(P.healthFrom({ ok: true, enabled: true, mode: 'auto', lastSampleAt: 5 }), { enabled: true, mode: 'auto' });
    assert.equal(P.healthFrom({ mode: 'weird' }).mode, null);
});

// ── status derivation ──
test('supervisor status: off / attention / on', () => {
    const base = { label: 'com.soa-web.heartbeat', installed: true, loaded: true, disabled: false, lastExit: 0 };
    assert.equal(P.supervisorStatus(base).status, 'on');
    assert.deepEqual(P.supervisorStatus({ ...base, lastExit: 1 }), { status: 'attention', caption: 'last run failed' });
    assert.deepEqual(P.supervisorStatus({ ...base, label: 'com.soa-web.nudge-stale-4010' }), { status: 'attention', caption: 'decides for you' });
    assert.equal(P.supervisorStatus({ ...base, loaded: false }).status, 'off');
    assert.equal(P.supervisorStatus({ ...base, loaded: false, disabled: true }).caption, 'disabled');
    assert.equal(P.supervisorStatus({ ...base, loaded: false, installed: false }).caption, 'not installed');
    assert.equal(P.supervisorStatus({ ...base, installed: false }).status, 'on');   // loaded from elsewhere still counts
});
test('derived quota + self-update rows', () => {
    const q = (flags, installed = true) => ({ label: 'app.s0a.usage-quota', installed, loaded: true, flags });
    const su = (flags, loaded = true) => ({ label: 'com.soa-web.selfupdate', installed: true, loaded, disabled: false, flags });
    assert.equal(P.deriveStatus([q({})]).quota.oauthPoll, 'on');
    assert.equal(P.deriveStatus([q({ SOA_QUOTA_OAUTH: '0' })]).quota.oauthPoll, 'off');
    assert.equal(P.deriveStatus([q({}, false)]).quota.oauthPoll, 'unknown');
    assert.equal(P.deriveStatus([]).quota.oauthPoll, 'unknown');
    assert.equal(P.deriveStatus([su({})]).selfUpdate.enabled, true);
    assert.equal(P.deriveStatus([su({ SOA_UPDATE_ENABLE: '0' })]).selfUpdate.enabled, false);
    assert.equal(P.deriveStatus([su({}, false)]).selfUpdate.enabled, false);
});
test('supervisor labels mirror server/src/automations.js', () => {
    const A = require(path.join(__dirname, '..', 'src', 'automations.js'));
    assert.deepEqual(P.SUPERVISOR_LABELS, A.SUPERVISOR_LABELS);
    for (const r of P.RETIRED_LABELS) assert.ok(![...P.SUPERVISOR_LABELS, ...P.EXTRA_LABELS].includes(r), r);
});

// ── buildPayload + redaction ──
const SECRET_FILES = {
    [`${STATE}/notify.json`]: JSON.stringify({ provider: 'ntfy', server: 'https://ntfy.sh', topic: 'secret-topic-xyz' }),
    [`${STATE}/tunnel-config.json`]: JSON.stringify({ provider: 'ngrok', domain: 'private-door.ngrok-free.app', authtoken: '2abcAuthTokenValue' }),
    [`${HOME}/.claude/settings.json`]: JSON.stringify({ permissions: { allow: ['Bash(curl secret)'], deny: [], defaultMode: 'acceptEdits' }, env: { ANTHROPIC_API_KEY: 'sk-ant-api03-zzzzzzzz' }, apiKeyHelper: '/bin/echo hunter2-helper' }),
    [`${HOME}/.codex/config.toml`]: 'approval_policy = "on-request"\n[profiles.x]\napproval_policy = "never"\n',
    [plist('com.soa-web.selfupdate')]: '<plist/>',
    [plist('com.soa-web.fleet-loop')]: '<plist/>',
    [plist('app.s0a.usage-quota')]: '<plist/>',
};
const SECRET_EXEC = {
    print: { 'com.soa-web.selfupdate': PRINT_IDLE('com.soa-web.selfupdate'), 'com.soa-web.fleet-loop': PRINT_RUNNING('com.soa-web.fleet-loop'),
        'app.s0a.usage-quota': PRINT_RUNNING('app.s0a.usage-quota'), 'com.soa-web.nudge-stale-4010': PRINT_IDLE('com.soa-web.nudge-stale-4010', 0),
        'com.soa-web.watchdog': PRINT_RUNNING('com.soa-web.watchdog') },
    env: { 'com.soa-web.selfupdate': { ANTHROPIC_API_KEY: 'sk-ant-api03-plistsecret', SOA_UPDATE_ENABLE: '0', SOA_NOTIFY_TOPIC: 'plist-topic-123' },
        'com.soa-web.fleet-loop': { SOA_FLEETLOOP_COMPACT: '1', GH_TOKEN: 'ghp_abcdefghijklmnop' }, 'app.s0a.usage-quota': { SOA_QUOTA_OAUTH: '0' } },
};
const SECRET_UP = { 6081: { input: { path: 'direct', reason: '' }, capturing: false, frames: 0, token: 'remote-view-token-1' }, 6084: { enabled: true, mode: 'auto', key: 'health-key' }, 4011: { claude: { oauth: 'quota-oauth-cred-9' } } };
const LEAKS = ['secret-topic-xyz', 'private-door', 'ngrok-free.app', '2abcAuthTokenValue', 'Bash(curl secret)', 'sk-ant', 'hunter2', 'plistsecret',
    'plist-topic-123', 'ghp_', 'remote-view-token-1', 'health-key', 'quota-oauth-cred-9', 'ANTHROPIC_API_KEY', 'GH_TOKEN', HOME, 'secret-topic-in-env-dump'];

test('buildPayload: no secret reaches the payload', async () => {
    const p = await build(SECRET_FILES, SECRET_EXEC, SECRET_UP);
    const j = JSON.stringify(p);
    for (const s of LEAKS) assert.ok(!j.includes(s), `leaked ${s}`);
    assert.equal(p.ok, true);
    assert.deepEqual(p.notify, { configured: true, provider: 'ntfy', serverHost: 'ntfy.sh' });
    assert.deepEqual(p.tunnelDoor, { fixed: true, provider: 'ngrok', source: 'tunnel-config' });
    assert.deepEqual(p.claude, { mode: 'acceptEdits', allow: 1, deny: 0, ask: 0, skipDangerousPrompt: false });
    assert.equal(p.codex.approvalPolicy, 'on-request');
    assert.deepEqual(p.health, { enabled: true, mode: 'auto' });
    const by = Object.fromEntries(p.supervisors.map((s) => [s.label, s]));
    assert.deepEqual(by['com.soa-web.selfupdate'].flags, { SOA_UPDATE_ENABLE: '0' });
    assert.deepEqual(by['com.soa-web.fleet-loop'].flags, { SOA_FLEETLOOP_COMPACT: '1' });
    assert.equal(by['com.soa-web.fleet-loop'].running, true);
    assert.equal(by['com.soa-web.nudge-stale-4010'].status, 'attention');
    assert.equal(by['com.soa-web.heartbeat'].loaded, false);
    assert.equal(by['com.soa-web.heartbeat'].disabled, true);
    assert.ok(!('com.soa-web.watchdog' in by), 'retired job listed');
    assert.equal(p.quota.oauthPoll, 'off');
    assert.equal(p.selfUpdate.enabled, false);
});
test('buildPayload: a down sibling is up:false plus an error, and the payload still builds', async () => {
    const p = await build({}, {}, { 6084: { enabled: false, mode: 'notify' } });
    assert.equal(p.ok, true);
    const s6081 = p.services.find((s) => s.port === 6081);
    assert.equal(s6081.up, false);
    assert.equal(p.services.find((s) => s.port === 6084).up, true);
    assert.ok(p.errors.some((e) => e.source === 'service:6081' && e.error === 'down'));
    assert.equal(p.remote, null);
    // missing files → null + named source, no path in the error
    assert.equal(p.claude, null); assert.equal(p.codex, null);
    assert.ok(p.errors.some((e) => e.source === 'claude' && e.error === 'ENOENT'));
    assert.ok(!JSON.stringify(p.errors).includes('/'), 'an error carried a path');
    assert.deepEqual(p.notify, { configured: false, provider: null, serverHost: null });
});
test('buildPayload: unreadable or corrupt sources fail alone', async () => {
    const files = { [`${HOME}/.claude/settings.json`]: '{broken' };
    const fsl = fakeFs(files);
    const orig = fsl.readFile;
    fsl.readFile = (p) => { if (p.endsWith('config.toml')) throw Object.assign(new Error('EACCES ' + p), { code: 'EACCES' }); return orig(p); };
    const ex = fakeExec({ disabledOut: '' });
    const slow = async (cmd, args) => (args[0] === 'print-disabled' ? new Promise(() => {}) : ex(cmd, args));
    const p = await P.buildPayload(fsl, slow, { home: HOME, stateDir: STATE, uid: UID, httpGet: fakeHttp({}), envTopic: '', timeoutMs: 50 });
    assert.equal(p.claude, null); assert.equal(p.codex, null);
    assert.ok(p.errors.some((e) => e.source === 'claude' && e.error === 'EBADJSON'));
    assert.ok(p.errors.some((e) => e.source === 'codex' && e.error === 'EACCES'));
    assert.ok(p.errors.some((e) => e.source === 'launchctl print-disabled' && e.error === 'ETIMEDOUT'));
    assert.ok(Array.isArray(p.supervisors));
});
test('redactPayload: unknown keys are dropped and seen secrets are scrubbed anywhere', () => {
    const r = P.redactPayload({ ok: true, extra: 'x', services: [{ port: 1, name: 'leak secret-abc here', label: null, up: true, body: { t: 1 } }],
        notify: { configured: true, provider: 'ntfy', serverHost: 'ntfy.sh', topic: 'secret-abc' },
        supervisors: [{ label: 'com.soa-web.server', installed: true }, { label: 'a', flags: { SOA_UPDATE_ENABLE: '0', OTHER: '1' }, status: 'on', caption: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0' }],
        errors: [{ source: 'x', error: 'sk-live-123456789', path: '/home' }] }, ['secret-abc']);
    const j = JSON.stringify(r);
    assert.ok(!j.includes('secret-abc')); assert.ok(!j.includes('"extra"')); assert.ok(!j.includes('"body"')); assert.ok(!j.includes('"topic"'));
    assert.ok(!j.includes('OTHER')); assert.ok(!j.includes('sk-live')); assert.ok(!j.includes('eyJ')); assert.ok(!j.includes('com.soa-web.server'));
    assert.equal(r.services[0].name, '[redacted]');
    assert.deepEqual(r.supervisors[0].flags, { SOA_UPDATE_ENABLE: '0' });
});
test('redactPayload: a short secret inside a fixed label does not blank the label', () => {
    const r = P.redactPayload({ ok: true, services: [{ port: 6084, name: 'System health', label: 'com.soa-web.health', up: true }],
        supervisors: [{ label: 'com.soa-web.heartbeat', status: 'off', caption: 'not installed' }],
        notify: { configured: true, provider: 'ntfy', serverHost: 'ntfy.sh' }, errors: [{ source: 'x', error: 'a soa-web b' }] }, ['soa-web', 'ntfy', 'installed']);
    assert.equal(r.services[0].label, 'com.soa-web.health');
    assert.deepEqual([r.supervisors[0].label, r.supervisors[0].caption], ['com.soa-web.heartbeat', 'not installed']);
    assert.deepEqual(r.notify, { configured: true, provider: 'ntfy', serverHost: 'ntfy.sh' });
    assert.equal(r.errors[0].error, '[redacted]');   // a non-constant string is still scrubbed
});

// ── HTTP guard ──
function fakeReq(headers, method = 'GET', ra = '127.0.0.1') { return { method, headers: Object.assign({ host: '127.0.0.1:6086' }, headers), socket: { remoteAddress: ra } }; }
test('guard: loopback peer, loopback Host, cross-site only via the public front end through a forwarding proxy', () => {
    const fwd = { 'x-forwarded-for': '203.0.113.9' };
    const xs = { 'sec-fetch-site': 'cross-site' };
    assert.equal(P.guardReason(fakeReq({}), 6086), null);
    assert.equal(P.guardReason(fakeReq({ host: 'localhost:6086' }), 6086), null);
    assert.equal(P.guardReason(fakeReq({}, 'GET', '::ffff:127.0.0.1'), 6086), null);
    assert.equal(P.guardReason(fakeReq({}, 'GET', '192.168.1.5'), 6086), 'non-loopback peer');
    assert.equal(P.guardReason(fakeReq({ host: 'evil:6086' }), 6086), 'bad host');
    assert.equal(P.guardReason(fakeReq({ host: '127.0.0.1:4010' }), 6086), 'bad host');
    assert.equal(P.guardReason(fakeReq({ ...xs, ...fwd, origin: 'https://www.s0a.app' }), 6086), null);
    assert.equal(P.guardReason(fakeReq({ ...xs, 'cf-connecting-ip': '1.2.3.4', origin: 'https://s0a.app' }), 6086), null);
    assert.equal(P.guardReason(fakeReq({ ...xs, origin: 'https://www.s0a.app' }), 6086), 'cross-site request');
    assert.equal(P.guardReason(fakeReq({ ...xs, ...fwd, origin: 'https://evil.example' }), 6086), 'cross-site request');
    assert.equal(P.guardReason(fakeReq({ ...xs, ...fwd, origin: 'https://www.s0a.app.evil.example' }), 6086), 'cross-site request');
    assert.equal(P.guardReason(fakeReq({ ...xs, ...fwd }), 6086), 'cross-site request');
    for (const k of ['via', 'cf-ray', 'x-forwarded-proto', 'x-forwarded-host', 'x-soa-local-key', 'true-client-ip', 'x-original-url']) {
        assert.equal(P.guardReason(fakeReq({ ...xs, [k]: '1', origin: 'https://www.s0a.app' }), 6086), 'cross-site request', k);
    }
    assert.equal(P.viewerProxied(fakeReq({ 'x-forwarded-for': '1.1.1.1' })), true);
    assert.equal(P.viewerProxied(fakeReq({ via: '1.1 x' })), false);
});

function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function req(port, method, p, headers = {}) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: Object.assign({ host: `127.0.0.1:${port}` }, headers) }, (res) => {
            let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, text: b, headers: res.headers }));
        });
        r.on('error', reject); r.end();
    });
}
test('server: GET/HEAD only, guarded, /health refuses a proxied caller, viewer.proxied is per request', async () => {
    const port = await freePort();
    // The module reads its port at load, so load a fresh copy for this port.
    delete require.cache[require.resolve(SCRIPT)];
    const old = process.env.SOA_PERMS_PORT; process.env.SOA_PERMS_PORT = String(port);
    const M = require(SCRIPT);
    if (old == null) delete process.env.SOA_PERMS_PORT; else process.env.SOA_PERMS_PORT = old;
    const payload = await build(SECRET_FILES, SECRET_EXEC, SECRET_UP);
    const srv = M.createServer(async () => payload);
    await new Promise((r) => srv.listen(port, '127.0.0.1', r));
    try {
        const ok = await req(port, 'GET', '/permissions');
        assert.equal(ok.status, 200);
        const body = JSON.parse(ok.text);
        assert.equal(body.viewer.proxied, false); assert.equal(body.ok, true);
        assert.ok(!ok.headers['access-control-allow-origin'], 'no CORS headers of its own');
        const viaProxy = await req(port, 'GET', '/permissions', { 'x-forwarded-for': '203.0.113.9' });
        assert.equal(JSON.parse(viaProxy.text).viewer.proxied, true);
        assert.equal((await req(port, 'HEAD', '/permissions')).status, 200);
        for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) assert.equal((await req(port, m, '/permissions')).status, 405, m);
        assert.equal((await req(port, 'GET', '/permissions', { host: `evil:${port}` })).status, 403);
        assert.equal((await req(port, 'GET', '/permissions', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })).status, 403);
        assert.equal((await req(port, 'GET', '/health')).status, 200);
        assert.equal((await req(port, 'GET', '/health', { 'x-forwarded-for': '203.0.113.9' })).status, 403);
        const page = await req(port, 'GET', '/');
        assert.equal(page.status, 200); assert.match(page.headers['content-type'], /text\/html/);
        for (const s of LEAKS) assert.ok(!page.text.includes(s), `page leaked ${s}`);
        assert.equal((await req(port, 'GET', '/nope')).status, 404);
    } finally { srv.close(); }
});
