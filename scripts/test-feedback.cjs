// No daemon, accounts, network traffic or real emails. Serve the actual Settings
// module at the expected origin and intercept every request in the browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

for (const engine of [chromium, webkit]) test('Settings feedback in ' + engine.name(), async t => {
    const browser = await engine.launch(engine === chromium ? { executablePath: process.env.SOA_BROWSER_EXECUTABLE } : {});
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const posts = [];
    let ready = true;
    await page.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `
            <link rel="stylesheet" href="/assets/styles.css">
            <script type="module">
                import { openSettingsModal } from '/assets/settings.js';
                window.__SOA_WEB__ = { _resolvedToken: 'private-pairing-token' };
                window.openSettings = () => openSettingsModal({ tab: 'profile' });
                window.openSettings();
            </script>` });
        if (/^\/(assets|m)\/[\w.-]+\.(js|css)$/.test(url.pathname)) {
            return route.fulfill({ path: path.join(__dirname, '../web/public', url.pathname) });
        }
        if (url.pathname === '/api/feedback') {
            if (req.method() === 'GET') return route.fulfill({ json: { ready } });
            posts.push({ url: req.url(), data: req.postDataJSON(), headers: await req.allHeaders() });
            const ok = posts.length === 2;
            return route.fulfill({ status: ok ? 202 : 502, json: { ok } });
        }
        return route.fulfill({ json: { ok: false } });
    });
    await page.goto('https://www.s0a.app/?t=fixture');
    const tab = page.getByRole('button', { name: 'Feedback', exact: true });
    await tab.press('Enter');
    const input = page.getByLabel('Anonymous feedback');
    const send = page.getByRole('button', { name: 'Send anonymously' });
    assert.equal(await page.locator('.settings-actions .soa-modal-copy:visible').count(), 0);
    await input.fill('   ');
    assert.ok(await send.isDisabled());
    await input.fill('  More contrast please  ');
    await send.click();
    await page.getByText('Couldn’t confirm', { exact: false }).waitFor();
    assert.equal(await input.inputValue(), '  More contrast please  ');
    await send.click();
    await page.getByText('accepted for delivery', { exact: false }).waitFor();
    assert.equal(await input.inputValue(), '');
    assert.deepEqual(posts[0].data, { message: 'More contrast please' });
    assert.equal(posts[0].url, 'https://www.s0a.app/api/feedback');
    assert.equal(posts[0].headers.origin, 'https://www.s0a.app');
    for (const k of ['referer', 'authorization', 'cookie']) assert.equal(posts[0].headers[k], undefined);
    assert.ok(posts[0].headers['idempotency-key']);
    assert.equal(posts[0].headers['idempotency-key'], posts[1].headers['idempotency-key']);
    ready = false;
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.openSettings());
    await tab.click();
    await page.getByText('Sending is unavailable.', { exact: false }).waitFor();
    await input.fill('Draft');
    assert.ok(await send.isDisabled());
    await page.getByRole('button', { name: 'Copy message' }).waitFor();
    assert.equal(posts.length, 2);
});
