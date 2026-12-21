// The desktop VM VIEW (web/public/assets/vmPanel.js) checks a VM's link again
// before it reaches a button or a QR: tailnet only, the same rule as the
// phone's computers.js and soa-vms. And it asks for the link + token only by
// POST (the LOCAL_ONLY-gated route), never the old GET.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = rel => {
    const src = fs.readFileSync(path.join(__dirname, '../../web/public', rel), 'utf8');
    return { src, mod: import('data:text/javascript;base64,' + Buffer.from(src).toString('base64')) };
};
const panel = load('assets/vmPanel.js');
const phone = load('m/computers.js');

const CASES = {
    'https://soa-vm.tailc845ea.ts.net': true, 'https://soa-vm.tailc845ea.ts.net/m/': true,
    'https://100.120.103.33': true, 'https://100.127.255.254': true, 'https://[fd7a:115c:a1e0::1]': true,
    'https://calm-heron.trycloudflare.com': false, 'https://x.ngrok-free.app': false, 'https://www.s0a.app': false,
    'https://soa-vm.ts.net.evil.example': false, 'https://a.b.ts.net.evil.example': false, 'https://evil.ts.net': false,
    'http://soa-vm.tailc845ea.ts.net': false, 'https://u:p@soa-vm.tailc845ea.ts.net': false,
    'https://soa-vm.tailc845ea.ts.net:8443': false, 'https://100.64.0.1:8443': false,
    'https://8.8.8.8': false, 'https://100.128.0.1': false, 'https://[2001:db8::1]': false, 'not a url': false,
};

test('vmPanel.isTailnetOrigin matches the phone\'s rule', async () => {
    const a = await panel.mod, b = await phone.mod;
    for (const [u, ok] of Object.entries(CASES)) {
        assert.equal(!!a.isTailnetOrigin(u), ok, 'panel ' + u);
        assert.equal(!!b.isTailnetOrigin(u), ok, 'phone ' + u);
        assert.equal(a.isTailnetOrigin(u), b.isTailnetOrigin(u), u);
    }
});

test('VM VIEW asks for the pair by POST only and drops the public-link copy', () => {
    const s = panel.src;
    assert.match(s, /\/pair`, \{ method: 'POST', body: \{ qr: true \} \}/);
    assert.ok(!/\/pair\$\{|pair\?qr=1/.test(s), 'no GET /pair?qr=1');
    assert.ok(!/public link/i.test(s.replace(/never a public link|never .*public tunnel/gi, '')), 'no "public link" copy');
    assert.ok(!/'PUB'/.test(s));
    assert.match(s, /tailnet-only\.sh/);
    assert.match(s, /LOCAL_ONLY/);
});
