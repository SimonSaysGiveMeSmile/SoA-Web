// Phone ⋯ → Computers (web/public/m/computers.js): validation, the saved list,
// the fallback choice, and how a switch is made — above all that a token only
// ever appears in a URL on its own computer, and only in the fragment.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../../web/public/m/computers.js'), 'utf8');
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

const MAC = 'https://mac-tunnel.example.test';
const VM = 'https://vm-tunnel.example.test';
const MAC_TOKEN = 'fake_mac_token_0123456789';
const VM_TOKEN = 'fake-vm-token-abcdefghij';

function memStore() {
    const m = new Map();
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), m };
}

test('validOrigin: https only, http just for loopback/LAN on a loopback page', async () => {
    const c = await modulePromise;
    assert.equal(c.validOrigin('https://x.example.test/m/?a=1'), 'https://x.example.test');
    assert.equal(c.validOrigin('http://x.example.test'), null);
    assert.equal(c.validOrigin('http://127.0.0.1:4010'), null);
    assert.equal(c.validOrigin('http://127.0.0.1:4010', 'http://localhost:4010'), 'http://127.0.0.1:4010');
    assert.equal(c.validOrigin('http://192.168.1.5:4010', 'http://127.0.0.1:4010'), 'http://192.168.1.5:4010');
    assert.equal(c.validOrigin('http://evil.example.test', 'http://127.0.0.1:4010'), null);
    assert.equal(c.validOrigin('javascript:alert(1)'), null);
    assert.equal(c.validOrigin('https://user:pw@x.example.test'), null);
    assert.equal(c.validOrigin(42), null);
});

test('validToken and sanitizeEntry reject malformed fields', async () => {
    const c = await modulePromise;
    assert.ok(c.validToken(VM_TOKEN));
    assert.ok(!c.validToken('short'));
    assert.ok(!c.validToken('has space in it 0123456789'));
    assert.ok(!c.validToken('x'.repeat(129)));
    assert.equal(c.sanitizeEntry({ kind: 'vm', backend: VM, token: 'bad token!' }), null);
    assert.equal(c.sanitizeEntry({ kind: 'pc', backend: VM, token: VM_TOKEN }), null);
    assert.equal(c.sanitizeEntry({ kind: 'vm', backend: 'http://vm.example.test', token: VM_TOKEN }), null);
    const e = c.sanitizeEntry({ kind: 'vm', backend: VM + '/x', token: VM_TOKEN, name: '  box\u0007 ', learnedAt: -5, lastOkAt: 'x' });
    assert.deepEqual(e, { id: 'vm:' + VM, name: 'box', kind: 'vm', backend: VM, token: VM_TOKEN, learnedAt: 0, lastOkAt: 0 });
    assert.equal(c.sanitizeEntry({ kind: 'mac', backend: MAC }).token, null, 'a token-less back entry is allowed');
});

test('readComputers drops invalid and duplicate rows; corrupt storage reads as empty', async () => {
    const c = await modulePromise;
    const s = memStore();
    s.setItem(c.KEY, '{not json');
    assert.deepEqual(c.readComputers(s), []);
    s.setItem(c.KEY, JSON.stringify({ v: 1, list: [
        { kind: 'vm', backend: VM, token: VM_TOKEN },
        { kind: 'vm', backend: VM, token: VM_TOKEN },
        { kind: 'mac', backend: 'ftp://nope', token: MAC_TOKEN },
        null,
    ] }));
    assert.equal(c.readComputers(s).length, 1);
});

test('upsertComputer refreshes in place, keeps a known token, and caps the list', async () => {
    const c = await modulePromise;
    let list = [];
    list = c.upsertComputer(list, { kind: 'vm', id: 'vm:box', name: 'box', backend: VM, token: VM_TOKEN }, { now: 100 });
    // The VM's quick tunnel rotated: same id, new backend — one row, not two.
    list = c.upsertComputer(list, { kind: 'vm', id: 'vm:box', name: 'box', backend: 'https://vm2.example.test', token: VM_TOKEN }, { now: 200 });
    assert.equal(list.length, 1);
    assert.equal(list[0].backend, 'https://vm2.example.test');
    assert.equal(list[0].learnedAt, 100);
    // A token-less write never erases the token.
    list = c.upsertComputer(list, { kind: 'vm', id: 'vm:box', backend: 'https://vm2.example.test' }, { now: 300 });
    assert.equal(list[0].token, VM_TOKEN);
    for (let i = 0; i < 12; i++)
        list = c.upsertComputer(list, { kind: 'mac', backend: `https://m${i}.example.test`, token: MAC_TOKEN, lastOkAt: 1000 + i }, { now: 1000 + i });
    assert.equal(list.length, c.MAX);
    assert.equal(list[0].backend, 'https://m11.example.test', 'the one just written is first');
    assert.ok(!list.some(x => x.id === 'vm:box'), 'the least recently seen went');
    assert.equal(c.forgetComputer(list, list[0].id).length, c.MAX - 1);
});

test('recordCurrent keeps a learned VM a VM; an unknown computer is a Mac', async () => {
    const c = await modulePromise;
    let list = c.upsertComputer([], { kind: 'vm', id: 'vm:box', name: 'box', backend: VM, token: VM_TOKEN }, { now: 1 });
    list = c.recordCurrent(list, { backend: VM, token: VM_TOKEN, now: 50 });
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].id, list[0].kind, list[0].name, list[0].lastOkAt], ['vm:box', 'vm', 'box', 50]);
    list = c.recordCurrent(list, { backend: MAC, token: MAC_TOKEN, now: 60 });
    assert.equal(list[0].kind, 'mac');
    assert.equal(list[0].name, 'mac-tunnel');
    assert.equal(c.recordCurrent(list, { backend: MAC, token: 'nope' }).length, 2, 'invalid token: unchanged');
});

test('vmEntryFromPair needs a valid url AND token', async () => {
    const c = await modulePromise;
    const vm = { id: 'soa-vm', name: 'SoA VM', status: { reachable: true } };
    assert.equal(c.vmEntryFromPair(vm, { ok: true, url: VM, token: 'x' }), null);
    assert.equal(c.vmEntryFromPair(vm, { ok: true, url: 'http://vm.example.test', token: VM_TOKEN }), null);
    assert.equal(c.vmEntryFromPair({ id: '../x' }, { ok: true, url: VM, token: VM_TOKEN }), null);
    assert.equal(c.vmEntryFromPair(vm, { ok: false, url: VM, token: VM_TOKEN }), null);
    const e = c.vmEntryFromPair(vm, { ok: true, url: VM + '/', token: VM_TOKEN, password: true, state: 'running' }, { now: 7 });
    assert.deepEqual(e, { id: 'vm:soa-vm', name: 'SoA VM', kind: 'vm', backend: VM, token: VM_TOKEN, learnedAt: 7, lastOkAt: 7 });
});

test('chooseFallback: a reachable VM with a token, not the current one, most recent first', async () => {
    const c = await modulePromise;
    const list = [
        { id: 'mac:a', kind: 'mac', backend: MAC, token: MAC_TOKEN, lastOkAt: 900 },
        { id: 'vm:old', kind: 'vm', backend: 'https://old.example.test', token: VM_TOKEN, lastOkAt: 100 },
        { id: 'vm:new', kind: 'vm', backend: VM, token: VM_TOKEN, lastOkAt: 500 },
        { id: 'vm:notoken', kind: 'vm', backend: 'https://nt.example.test', token: null, lastOkAt: 999 },
    ];
    assert.equal(c.chooseFallback(list, { current: MAC }).id, 'vm:new');
    assert.equal(c.chooseFallback(list, { current: VM }).id, 'vm:old');
    assert.equal(c.chooseFallback(list, { current: MAC, reachable: new Map([['vm:old', true]]) }).id, 'vm:old');
    assert.equal(c.chooseFallback(list, { current: MAC, reachable: () => false }), null);
    assert.deepEqual(c.fallbackCandidates(list, MAC).map(x => x.id), ['vm:new', 'vm:old']);
});

test('switchPlan: in place from a page every daemon accepts', async () => {
    const c = await modulePromise;
    const vm = { id: 'vm:box', kind: 'vm', backend: VM, token: VM_TOKEN };
    for (const page of ['https://www.s0a.app', 'https://s0a.app', 'capacitor://localhost', 'ionic://localhost', 'http://localhost']) {
        const p = c.switchPlan(vm, { pageOrigin: page, currentBackend: MAC, now: 5 });
        assert.equal(p.mode, 'in-place', page);
        assert.deepEqual(p.record, { token: VM_TOKEN, origin: page, backend: VM, altOrigin: null, ts: 5 });
    }
    // Switching to the computer that served the page: same-origin, no backend.
    const self = c.switchPlan(vm, { pageOrigin: VM, currentBackend: MAC, now: 5 });
    assert.deepEqual(self, { mode: 'in-place', record: { token: VM_TOKEN, origin: VM, backend: null, altOrigin: null, ts: 5 } });
});

test('switchPlan: from a tunnel page it navigates, token in the fragment, never the Mac token', async () => {
    const c = await modulePromise;
    const vm = { id: 'vm:box', kind: 'vm', backend: VM, token: VM_TOKEN };
    const p = c.switchPlan(vm, { pageOrigin: MAC, currentBackend: MAC });
    assert.equal(p.mode, 'navigate');
    const u = new URL(p.url);
    assert.equal(u.origin, VM);
    assert.equal(u.pathname, '/m/');
    assert.equal(u.search, '', 'nothing in the query (it would reach the server)');
    const frag = new URLSearchParams(u.hash.slice(1));
    assert.equal(frag.get('t'), VM_TOKEN);
    assert.equal(frag.get('from'), MAC);
    assert.ok(!p.url.includes(MAC_TOKEN), 'the Mac token never leaves for the VM');
    // A token-less way back just opens that computer's own /m/.
    const back = c.switchPlan({ kind: 'mac', backend: MAC, token: null }, { pageOrigin: VM, currentBackend: VM });
    assert.deepEqual(back, { mode: 'navigate', url: MAC + '/m/' });
    // Even from an in-place origin a token-less entry navigates (nothing to write).
    assert.equal(c.switchPlan({ kind: 'mac', backend: MAC }, { pageOrigin: 'https://www.s0a.app' }).mode, 'navigate');
    assert.equal(c.switchPlan({ kind: 'vm', backend: 'http://vm.example.test', token: VM_TOKEN }, { pageOrigin: MAC }), null);
});

test('rememberBack stores a token-less way back, once, and never the page itself', async () => {
    const c = await modulePromise;
    const s = memStore();
    c.rememberBack(s, MAC, VM, 10);
    c.rememberBack(s, VM, VM, 10);
    c.rememberBack(s, 'not a url', VM, 10);
    const list = c.readComputers(s, VM);
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].kind, list[0].backend, list[0].token], ['mac', MAC, null]);
    c.rememberBack(s, MAC, VM, 20);
    assert.equal(c.readComputers(s, VM).length, 1);
});

test('pingComputer: ok only when SoA itself answered; an edge error page is down', async () => {
    const c = await modulePromise;
    const seen = [];
    const never = async () => { throw new Error('probe must not run'); };
    const ok = async (url, init) => { seen.push(init); return { ok: true, json: async () => ({ name: 'soa-web' }) }; };
    assert.equal(await c.pingComputer(VM, { fetchImpl: ok, probeImpl: never, pageOrigin: MAC }), 'ok');
    assert.equal(seen[0].headers['ngrok-skip-browser-warning'], '1');
    assert.equal(seen[0].credentials, 'omit');
    const other = async () => ({ ok: true, json: async () => ({ name: 'nginx' }) });
    assert.equal(await c.pingComputer(VM, { fetchImpl: other, probeImpl: never, pageOrigin: MAC }), 'down');
    // A dead/rotated quick tunnel: the edge answers 530 (readable or not).
    const edge = async () => ({ ok: false, status: 530, json: async () => null });
    assert.equal(await c.pingComputer(VM, { fetchImpl: edge, probeImpl: never, pageOrigin: MAC }), 'down');
    // CORS refusal: the cross-origin fetch throws, the image probe decides.
    const corsBlind = async () => { throw new TypeError('cors'); };
    const probed = [];
    const iconOk = async (b) => { probed.push(b); return true; };
    const iconFail = async () => false;
    assert.equal(await c.pingComputer(VM, { fetchImpl: corsBlind, probeImpl: iconOk, pageOrigin: MAC }), 'ok');
    assert.deepEqual(probed, [VM]);
    assert.equal(await c.pingComputer(VM, { fetchImpl: corsBlind, probeImpl: iconFail, pageOrigin: MAC }), 'down');
    // Same origin: a failed fetch is just down, no probe.
    assert.equal(await c.pingComputer(VM, { fetchImpl: corsBlind, probeImpl: never, pageOrigin: VM }), 'down');
    // No Image in node: the default probe fails closed.
    assert.equal(await c.imageProbe(VM, 50), false);
});

test('forgetLinked drops entries with the forgotten token or backend', async () => {
    const c = await modulePromise;
    let list = c.upsertComputer([], { kind: 'mac', backend: MAC, token: MAC_TOKEN }, { now: 1 });
    list = c.upsertComputer(list, { id: 'vm:box', kind: 'vm', name: 'box', backend: VM, token: VM_TOKEN }, { now: 2 });
    assert.deepEqual(c.forgetLinked(list, { token: MAC_TOKEN }).map(x => x.backend), [VM]);
    assert.deepEqual(c.forgetLinked(list, { backend: MAC }).map(x => x.backend), [VM]);
    assert.equal(c.forgetLinked(list, {}).length, 2);
});

test('learnVms learns reachable VMs with a valid pair; a computer without soa-vms is silent', async () => {
    const c = await modulePromise;
    const s = memStore();
    const urlFor = p => MAC + '/preview/6087' + p + '?t=' + 'fake_query_token_0123';
    const calls = [];
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        const p = new URL(url).pathname;
        if (p.endsWith('/api/vms')) return reply(200, { ok: true, vms: [
            { id: 'soa-vm', name: 'SoA VM', status: { reachable: true } },
            { id: 'down-vm', name: 'Down', status: { reachable: false } },
            { id: 'bad-vm', name: 'Bad', status: { reachable: true } },
        ] });
        if (p.endsWith('/api/vms/soa-vm/pair')) return reply(200, { ok: true, url: VM, token: VM_TOKEN, password: false, state: 'running' });
        if (p.endsWith('/api/vms/bad-vm/pair')) return reply(200, { ok: true, url: 'http://plain.example.test', token: VM_TOKEN });
        return reply(404, {});
    };
    const list = await c.learnVms({ urlFor, fetchImpl, storage: s, pageOrigin: 'https://www.s0a.app', now: 9 });
    assert.deepEqual(list.map(x => x.id), ['vm:soa-vm']);
    assert.ok(calls.every(x => x.init.headers['x-soa-vms'] === '1'));
    assert.ok(!calls.some(x => x.url.includes('down-vm')), 'unreachable VMs are not asked for a pair');
    assert.equal(c.readComputers(s).length, 1);

    for (const status of [401, 404, 502]) {
        const s2 = memStore();
        const none = await c.learnVms({ urlFor, fetchImpl: async () => reply(status, null), storage: s2, pageOrigin: MAC });
        assert.deepEqual(none, []);
        assert.equal(s2.getItem(c.KEY), null, 'nothing written');
    }
    const thrown = await c.learnVms({ urlFor, fetchImpl: async () => { throw new TypeError('down'); }, storage: memStore(), pageOrigin: MAC });
    assert.deepEqual(thrown, []);
});
