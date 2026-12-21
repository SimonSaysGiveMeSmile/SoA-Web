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
const VM = 'https://soa-vm.tail0000.ts.net';   // a VM is tailnet only
const TN = 'tail0000.ts.net';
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
    assert.equal(c.sanitizeEntry({ kind: 'vm', tailnet: TN, backend: VM, token: 'bad token!' }), null);
    assert.equal(c.sanitizeEntry({ kind: 'pc', backend: VM, token: VM_TOKEN }), null);
    assert.equal(c.sanitizeEntry({ kind: 'vm', tailnet: TN, backend: 'http://vm.example.test', token: VM_TOKEN }), null);
    const e = c.sanitizeEntry({ kind: 'vm', tailnet: TN, backend: VM + '/x', token: VM_TOKEN, name: '  box\u0007 ', learnedAt: -5, lastOkAt: 'x' });
    assert.deepEqual(e, { id: 'vm:' + VM, name: 'box', kind: 'vm', tailnet: TN, backend: VM, token: VM_TOKEN, learnedAt: 0, lastOkAt: 0, tailnet: TN });
    assert.equal(c.sanitizeEntry({ kind: 'mac', backend: MAC }).token, null, 'a token-less back entry is allowed');
});

test('readComputers drops invalid and duplicate rows; corrupt storage reads as empty', async () => {
    const c = await modulePromise;
    const s = memStore();
    s.setItem(c.KEY, '{not json');
    assert.deepEqual(c.readComputers(s), []);
    s.setItem(c.KEY, JSON.stringify({ v: 1, list: [
        { kind: 'vm', tailnet: TN, backend: VM, token: VM_TOKEN },
        { kind: 'vm', tailnet: TN, backend: VM, token: VM_TOKEN },
        { kind: 'mac', backend: 'ftp://nope', token: MAC_TOKEN },
        null,
    ] }));
    assert.equal(c.readComputers(s).length, 1);
});

test('upsertComputer refreshes in place, keeps a known token, and caps the list', async () => {
    const c = await modulePromise;
    let list = [];
    list = c.upsertComputer(list, { kind: 'vm', tailnet: TN, id: 'vm:box', name: 'box', backend: VM, token: VM_TOKEN }, { now: 100 });
    // The VM was renamed on the tailnet: same id, new backend — one row, not two.
    list = c.upsertComputer(list, { kind: 'vm', tailnet: TN, id: 'vm:box', name: 'box', backend: 'https://soa-vm2.tail0000.ts.net', token: VM_TOKEN }, { now: 200 });
    assert.equal(list.length, 1);
    assert.equal(list[0].backend, 'https://soa-vm2.tail0000.ts.net');
    assert.equal(list[0].learnedAt, 100);
    // A token-less write never erases the token.
    list = c.upsertComputer(list, { kind: 'vm', tailnet: TN, id: 'vm:box', backend: 'https://soa-vm2.tail0000.ts.net' }, { now: 300 });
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
    let list = c.upsertComputer([], { kind: 'vm', tailnet: TN, id: 'vm:box', name: 'box', backend: VM, token: VM_TOKEN }, { now: 1 });
    list = c.recordCurrent(list, { backend: VM, token: VM_TOKEN, now: 50 });
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].id, list[0].kind, list[0].name, list[0].lastOkAt], ['vm:box', 'vm', 'box', 50]);
    list = c.recordCurrent(list, { backend: MAC, token: MAC_TOKEN, now: 60 });
    assert.equal(list[0].kind, 'mac');
    assert.equal(list[0].name, 'mac-tunnel');
    assert.equal(c.recordCurrent(list, { backend: MAC, token: 'nope' }).length, 2, 'invalid token: unchanged');
});

test('chooseFallback: a reachable VM with a token, not the current one, most recent first', async () => {
    const c = await modulePromise;
    const list = [
        { id: 'mac:a', kind: 'mac', backend: MAC, token: MAC_TOKEN, lastOkAt: 900 },
        { id: 'vm:old', kind: 'vm', tailnet: TN, backend: 'https://old-vm.tail0000.ts.net', token: VM_TOKEN, lastOkAt: 100 },
        { id: 'vm:new', kind: 'vm', tailnet: TN, backend: VM, token: VM_TOKEN, lastOkAt: 500 },
        { id: 'vm:notoken', kind: 'vm', tailnet: TN, backend: 'https://nt-vm.tail0000.ts.net', token: null, lastOkAt: 999 },
    ];
    assert.equal(c.chooseFallback(list, { current: MAC }).id, 'vm:new');
    assert.equal(c.chooseFallback(list, { current: VM }).id, 'vm:old');
    assert.equal(c.chooseFallback(list, { current: MAC, reachable: new Map([['vm:old', true]]) }).id, 'vm:old');
    assert.equal(c.chooseFallback(list, { current: MAC, reachable: () => false }), null);
    assert.deepEqual(c.fallbackCandidates(list, MAC).map(x => x.id), ['vm:new', 'vm:old']);
});

test('switchPlan: in place from a page every daemon accepts', async () => {
    const c = await modulePromise;
    const vm = { id: 'vm:box', kind: 'vm', tailnet: TN, backend: VM, token: VM_TOKEN };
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
    const vm = { id: 'vm:box', kind: 'vm', tailnet: TN, backend: VM, token: VM_TOKEN };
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
    assert.equal(c.switchPlan({ kind: 'vm', tailnet: TN, backend: 'http://vm.example.test', token: VM_TOKEN }, { pageOrigin: MAC }), null);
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
    list = c.upsertComputer(list, { id: 'vm:box', kind: 'vm', tailnet: TN, name: 'box', backend: VM, token: VM_TOKEN }, { now: 2 });
    assert.deepEqual(c.forgetLinked(list, { token: MAC_TOKEN }).map(x => x.backend), [VM]);
    assert.deepEqual(c.forgetLinked(list, { backend: MAC }).map(x => x.backend), [VM]);
    assert.equal(c.forgetLinked(list, {}).length, 2);
});

// ── tailnet only: a VM is never reachable from the internet ──────────────
test('isTailnetOrigin: https MagicDNS names and Tailscale IPs only', async () => {
    const c = await modulePromise;
    assert.equal(c.isTailnetOrigin('https://soa-vm.tailc845ea.ts.net/m/#t=x'), 'https://soa-vm.tailc845ea.ts.net');
    assert.equal(c.isTailnetOrigin('https://100.120.103.33'), 'https://100.120.103.33');
    assert.equal(c.isTailnetOrigin('https://100.64.0.1:8443'), null, 'serve answers on 443 only');
    assert.equal(c.isTailnetOrigin('https://soa-vm.tailc845ea.ts.net:8443'), null);
    assert.equal(c.isTailnetOrigin('https://[fd7a:115c:a1e0::4501:67f6]'), 'https://[fd7a:115c:a1e0::4501:67f6]');
    for (const bad of [
        'https://calm-heron.trycloudflare.com', 'https://x.ngrok-free.app', 'https://www.s0a.app',
        'https://soa-vm.ts.net.evil.example', 'https://soa-vm.tailc845ea.ts.net.evil.example', 'https://evil.ts.net', 'https://ts.net',
        'http://soa-vm.tailc845ea.ts.net', 'https://user:pw@soa-vm.tailc845ea.ts.net',
        'https://8.8.8.8', 'https://100.128.0.1', 'https://100.63.255.255', 'https://[2001:db8::1]',
        'javascript:alert(1)', '', null, 42,
    ]) assert.equal(c.isTailnetOrigin(bad), null, String(bad));
});

test('a VM entry off the tailnet is never kept, opened or offered', async () => {
    const c = await modulePromise;
    const pub = 'https://calm-heron.trycloudflare.com';
    assert.equal(c.sanitizeEntry({ kind: 'vm', tailnet: TN, backend: pub, token: VM_TOKEN }), null);
    assert.equal(c.sanitizeEntry({ kind: 'vm', tailnet: TN, backend: 'https://8.8.8.8', token: VM_TOKEN }), null);
    assert.equal(c.sanitizeEntry({ kind: 'mac', backend: pub, token: MAC_TOKEN }).kind, 'mac', 'a Mac may still use its tunnel');
    assert.deepEqual(c.upsertComputer([], { kind: 'vm', tailnet: TN, backend: pub, token: VM_TOKEN }), []);
    assert.equal(c.switchPlan({ kind: 'vm', tailnet: TN, backend: pub, token: VM_TOKEN }, { pageOrigin: 'https://www.s0a.app' }), null);
    assert.equal(c.chooseFallback([{ id: 'vm:pub', kind: 'vm', tailnet: TN, backend: pub, token: VM_TOKEN, lastOkAt: 9 }].map(e => c.sanitizeEntry(e)).filter(Boolean), { current: MAC }), null);
});

test('purgeComputers rewrites storage without old public-link VMs (and their tokens)', async () => {
    const c = await modulePromise;
    const s = memStore();
    const PUB_TOKEN = 'fake_public_vm_token_0123';
    s.setItem(c.KEY, JSON.stringify({ v: 1, list: [
        { id: 'vm:soa-vm', kind: 'vm', tailnet: TN, name: 'SoA VM', backend: 'https://calm-heron.trycloudflare.com', token: PUB_TOKEN },
        { kind: 'mac', backend: MAC, token: MAC_TOKEN },
        { id: 'vm:ts', kind: 'vm', tailnet: TN, name: 'soa-vm', backend: VM, token: VM_TOKEN },
    ] }));
    assert.equal(c.purgeComputers(s), 1);
    const raw = s.getItem(c.KEY);
    assert.ok(!raw.includes(PUB_TOKEN), 'the public VM\'s token left localStorage');
    assert.ok(!raw.includes('trycloudflare'));
    assert.deepEqual(c.readComputers(s).map(x => x.backend), [MAC, VM]);
    assert.equal(c.purgeComputers(s), 0, 'nothing more to drop');
    assert.equal(c.purgeComputers(memStore()), 0, 'empty storage is left alone');
});

test('recordCurrent: the page a VM VIEW QR opened (vm=1&tn=) is kept as a VM', async () => {
    const c = await modulePromise;
    const hint = { origin: VM, tailnet: TN };
    const list = c.recordCurrent([], { backend: VM + '/m/', token: VM_TOKEN, vm: hint, now: 5, pageOrigin: VM });
    assert.equal(list[0].tailnet, TN);
    assert.deepEqual([list[0].kind, list[0].name, list[0].backend, list[0].id], ['vm', 'soa-vm', VM, 'vm:' + VM]);
    // ... and is the VM offered when the Mac's link is down.
    const both = c.recordCurrent(list, { backend: MAC, token: MAC_TOKEN, now: 6 });
    assert.equal(c.chooseFallback(both, { current: MAC }).backend, VM);
    const plan = c.switchPlan(c.chooseFallback(both, { current: MAC }), { pageOrigin: MAC, currentBackend: MAC });
    assert.equal(new URL(plan.url).origin, VM);
});

test('a *.ts.net page without the QR\'s hint is a Mac, and a hint for another tailnet records nothing', async () => {
    const c = await modulePromise;
    // A Mac behind its own tailscale serve: never labelled a VM by its name.
    const mac = c.recordCurrent([], { backend: VM, token: VM_TOKEN, now: 1, pageOrigin: VM });
    assert.equal(mac[0].kind, 'mac');
    // A hint for a different page does not apply.
    assert.equal(c.recordCurrent([], { backend: VM, token: VM_TOKEN, vm: { origin: 'https://other.tail0000.ts.net', tailnet: TN } })[0].kind, 'mac');
    // A hint naming another tailnet: the VM is not kept at all.
    assert.deepEqual(c.recordCurrent([], { backend: VM, token: VM_TOKEN, vm: { origin: VM, tailnet: 'tail9999.ts.net' } }), []);
    // A stored VM with no or a foreign tailnet is dropped (a Funnel'd or foreign name).
    assert.equal(c.sanitizeEntry({ kind: 'vm', backend: VM, token: VM_TOKEN }), null);
    assert.equal(c.sanitizeEntry({ kind: 'vm', backend: VM, token: VM_TOKEN, tailnet: 'tail9999.ts.net' }), null);
    assert.equal(c.sanitizeEntry({ kind: 'vm', backend: 'https://100.64.0.1', token: VM_TOKEN }).kind, 'vm', 'an IP needs no tailnet');
});

test('rememberVmHint / readVmHint keep only vm=1 and a clean tailnet', async () => {
    const c = await modulePromise;
    const s = memStore();
    c.rememberVmHint(s, new URLSearchParams('t=x&tn=tail0000.ts.net'), VM);
    assert.equal(c.readVmHint(s), null, 'no vm=1: no hint');
    c.rememberVmHint(s, new URLSearchParams('t=x&vm=1&tn=Evil.Example'), VM);
    assert.deepEqual(c.readVmHint(s), { origin: VM, tailnet: null });
    c.rememberVmHint(s, new URLSearchParams('t=x&vm=1&tn=tail0000.ts.net'), VM);
    assert.deepEqual(c.readVmHint(s), { origin: VM, tailnet: TN });
});
