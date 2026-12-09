/** Isolated browser smoke test: real account routes + deterministic Auth transport. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
let chromium;
try { ({ chromium } = require('playwright')); }
catch (e) { if (!process.env.SOA_PLAYWRIGHT_MODULE) throw e; ({ chromium } = require(process.env.SOA_PLAYWRIGHT_MODULE)); }
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = process.env.SOA_TEST_PUBLIC_DIR || path.join(ROOT, 'web/public');
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-account-browser-'));
process.env.SOA_WEB_STATE_DIR = state;
delete process.env.SOA_CLOUD_URL; delete process.env.SOA_CLOUD_ANON_KEY;
const { CloudAccount, mount } = require('../server/src/cloudAccount');
const CFG = { url: 'https://account.example.test', anonKey: 'sb_publishable_test_key_0123456789' };
const session = n => ({ access_token: `test-access-${n}`, refresh_token: `test-refresh-${n}`, expires_in: 3600, user: { id: 'user1', email: 'test@example.test' } });
let rows = [], serial = 0, signupPending = false, browserCalls = [];
let origin, server, browser;
const fake = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    let status = 200, json = {};
    if (url.includes('/token?grant_type=password') || url.includes('/signup')) {
        await new Promise(r => setTimeout(r, 160));
        if (body.password === 'wrong1') { status = 400; json = { message: 'Invalid email or password.' }; }
        else if (signupPending && url.includes('/signup')) json = { id: 'user1' };
        else json = session(++serial);
    } else if (url.includes('/token?grant_type=refresh_token')) json = session(++serial);
    else if (url.includes('/rest/')) {
        if (init.method === 'POST') rows = [body];
        else if (init.method === 'DELETE') rows = [];
        else json = rows;
    }
    return { ok: status < 400, status, text: async () => JSON.stringify(json) };
};
const account = new CloudAccount({ fetch: fake, log: () => {}, hostname: () => 'Test desktop' });
const app = express();
app.use(express.json());
mount(app, (req, res, next) => req.query.t === 'test-owner' ? next() : res.status(401).json({ ok: false }), { account });
app.get('/api/ping', (_, res) => res.json({ ok: true, tokenRequired: true, cloud: account.publicConfig() }));
app.get('/widget-test', (_, res) => res.type('html').send(`<!doctype html><html data-ui="minimal" data-theme="dark"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/sidebar.css"><link rel="stylesheet" href="/assets/minimal.css"><body style="margin:32px"><main id="test" style="max-width:340px"></main><script>window.__SOA_WEB__={_resolvedToken:'test-owner'};</script><script type="module">import {CloudAccountWidget} from '/test-widget.js';window.widget=new CloudAccountWidget({parent:document.querySelector('#test')});widget.start();</script></body></html>`));
app.get('/test-widget.js', (_, res) => res.type('js').send(fs.readFileSync(path.join(PUBLIC_DIR, 'assets/widgets.js'), 'utf8') + '\nexport { CloudAccountWidget };'));
app.use(express.static(PUBLIC_DIR));
app.use('/api', (_, res) => res.json({ ok: true }));
const result = [];
const record = name => { result.push(name); console.log('PASS', name); };
(async () => {
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    origin = 'http://127.0.0.1:' + server.address().port;
    await account.start({ snapshot: () => ({ publicUrl: origin, pairToken: 'test-pair' }) });
    browser = await chromium.launch({ headless: true });
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await desktop.goto(origin + '/widget-test');
    await desktop.getByRole('button', { name: 'SET UP', exact: true }).click();
    await desktop.getByRole('textbox', { name: 'Project URL', exact: true }).fill(CFG.url);
    await desktop.getByRole('textbox', { name: 'Publishable or anon key' }).fill(CFG.anonKey);
    await desktop.getByRole('button', { name: 'SAVE', exact: true }).click();
    await desktop.getByRole('textbox', { name: 'Email', exact: true }).fill('test@example.test');
    await desktop.getByLabel('Password', { exact: true }).fill('wrong1');
    const beforeFocus = await desktop.getByLabel('Password', { exact: true }).evaluate(el => { el.focus(); el.setSelectionRange(2, 2); return el.selectionStart; });
    await desktop.evaluate(() => widget.tick());
    assert.equal(await desktop.getByLabel('Password', { exact: true }).inputValue(), 'wrong1');
    assert.equal(await desktop.getByLabel('Password', { exact: true }).evaluate(el => el.selectionStart), beforeFocus);
    assert.equal(await desktop.getByLabel('Password', { exact: true }).evaluate(el => el === document.activeElement), true);
    record('polling preserves typed credentials, focus and caret');
    await desktop.getByLabel('Password', { exact: true }).press('Enter');
    await desktop.getByText('Invalid email or password.', { exact: true }).waitFor();
    assert.equal(await desktop.getByRole('textbox', { name: 'Email', exact: true }).inputValue(), 'test@example.test');
    record('failed sign-in keeps email and offers a retry');
    await desktop.getByLabel('Password', { exact: true }).fill('secret1');
    await desktop.getByLabel('Password', { exact: true }).press('Enter');
    await desktop.getByText('SIGNED IN', { exact: true }).waitFor();
    assert.equal(rows.length, 1);
    await desktop.getByRole('switch').click();
    await desktop.waitForFunction(() => document.querySelector('[role=switch]')?.getAttribute('aria-checked') === 'false');
    await account.publishNow(); assert.equal(rows[0].pair_token, null);
    await desktop.getByRole('switch').click();
    await desktop.waitForFunction(() => document.querySelector('[role=switch]')?.getAttribute('aria-checked') === 'true');
    await account.publishNow();
    record('desktop sign-in publishes the desktop and sharing toggle is connected');
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    await mobile.route(CFG.url + '/**', async route => {
        const req = route.request(); browserCalls.push(req.url());
        const r = await fake(req.url(), { method: req.method(), body: req.postData() });
        await route.fulfill({ status: r.status, contentType: 'application/json', body: await r.text(), headers: { 'access-control-allow-origin': '*' } });
    });
    await mobile.addInitScript(() => localStorage.setItem('soa.m.autoscan', '1'));
    await mobile.goto(origin + '/m/?account=1');
    assert.equal(await mobile.locator('.qrscan-overlay').count(), 0);
    await mobile.getByRole('textbox', { name: 'Email', exact: true }).fill('test@example.test');
    await mobile.getByLabel('Password', { exact: true }).fill('wrong1');
    await mobile.getByLabel('Password', { exact: true }).press('Enter');
    await mobile.getByText('Invalid email or password.', { exact: true }).waitFor();
    await mobile.getByLabel('Password', { exact: true }).fill('secret1');
    await mobile.getByLabel('Password', { exact: true }).press('Enter');
    await mobile.getByRole('button', { name: /Test desktop/ }).waitFor();
    record('first-visit mobile sign-in discovers the desktop without copying project settings');
    // Verify the final handoff enters the existing pairing flow, without
    // creating a real terminal or sending input to a running user session.
    await mobile.evaluate(() => { _app._connectFromScan = value => { window.testPairing = value; return true; }; });
    await mobile.getByRole('button', { name: /Test desktop/ }).click();
    const pairing = await mobile.evaluate(() => window.testPairing);
    assert.equal(new URLSearchParams(new URL(pairing).hash.slice(1)).get('t'), 'test-pair');
    assert.equal(new URL(pairing).search, '');
    record('desktop selection hands the token to pairing in the URL fragment');
    await mobile.evaluate(() => _app._showCloudFinder());
    await mobile.getByRole('link', { name: 'sign out', exact: true }).click();
    await mobile.getByText('Signed out.', { exact: true }).waitFor();
    assert.ok(browserCalls.some(url => url.endsWith('/logout?scope=local')));
    assert.equal(account.status().signedIn, true);
    record('phone sign-out keeps the desktop signed in');
    await mobile.locator('.cloud-overlay .welcome-manual summary').click();
    await mobile.getByRole('button', { name: 'Change project', exact: true }).click();
    await mobile.getByRole('textbox', { name: 'Project URL', exact: true }).fill(CFG.url);
    await mobile.getByRole('textbox', { name: 'Publishable or anon key', exact: true }).fill(CFG.anonKey);
    await mobile.getByRole('button', { name: 'Save', exact: true }).click();
    await mobile.getByRole('textbox', { name: 'Email', exact: true }).fill('test@example.test');
    record('account project can be changed even when the site has a default project');
    signupPending = true;
    await mobile.getByRole('button', { name: 'Create account', exact: true }).click();
    await mobile.getByLabel('Password', { exact: true }).fill('secret1');
    await mobile.getByRole('button', { name: 'Create account', exact: true }).click();
    await mobile.getByText('Check your email to confirm your account, then sign in.', { exact: true }).waitFor();
    assert.equal(await mobile.getByRole('textbox', { name: 'Email', exact: true }).inputValue(), 'test@example.test');
    assert.equal(await mobile.getByLabel('Password', { exact: true }).inputValue(), '');
    record('signup confirmation returns to sign-in with email retained');
    for (const width of [320, 390, 768]) {
        await mobile.setViewportSize({ width, height: 844 });
        assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const clipped = await mobile.locator('.cloud-overlay input, .cloud-overlay button').evaluateAll(nodes => nodes.some(n => {
            const r = n.getBoundingClientRect(); return r.width && (r.left < 0 || r.right > innerWidth);
        }));
        assert.equal(clipped, false);
    }
    await mobile.setViewportSize({ width: 390, height: 844 });
    record('login controls fit phone and tablet widths');
    const screenshotDir = process.env.SOA_TEST_ARTIFACT_DIR;
    if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await mobile.screenshot({ path: path.join(screenshotDir, 'account-mobile.png') });
        await desktop.screenshot({ path: path.join(screenshotDir, 'account-desktop.png') });
    }
    await desktop.getByRole('button', { name: 'SIGN OUT', exact: true }).click();
    await desktop.getByRole('textbox', { name: 'Email', exact: true }).waitFor();
    assert.equal(rows.length, 0);
    record('desktop sign-out removes discovery row');
    assert.equal((await fetch(origin + '/api/cloud/status')).status, 401);
    record('unauthenticated clients cannot manage desktop account settings');
    const oldBackend = await browser.newPage();
    await oldBackend.route('**/api/cloud/status*', route => route.fulfill({ status: 404, body: '{}' }));
    await oldBackend.goto(origin + '/widget-test');
    await oldBackend.getByText('Update or restart your desktop backend to enable accounts.', { exact: true }).waitFor();
    await oldBackend.getByRole('button', { name: 'RETRY', exact: true }).waitFor();
    record('an older backend shows a recovery message instead of loading forever');
    console.log(`${result.length} browser checks passed`);
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
    account.stop();
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(state, { recursive: true, force: true });
});
