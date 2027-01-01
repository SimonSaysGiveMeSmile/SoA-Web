// Exercise real xterm and the dashboard against an isolated socket.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { WebSocketServer } = require('ws');
const { chromium, webkit } = require('playwright');

async function fixture(t) {
    const app = express(), keys = [], requests = [];
    const sessions = [{ id: 1, agent: 'codex' }, { id: 2, agent: 'claude' }];
    app.get('/api/ping', (_, res) => res.json({ ok: true, tokenRequired: false, passwordRequired: false }));
    app.get('/api/logs', (_, res) => res.type('text/event-stream').write(': ready\n\n'));
    app.get('/api/fleet/status', (_, res) => res.json({ ok: true, sessions }));
    app.get('/api/agent-history', (req, res) => {
        const { tab, before } = req.query;
        requests.push([tab, before]);
        const agent = sessions[Number(tab) - 1].agent;
        const messages = Array.from({ length: 40 }, (_, i) => ({
            role: i % 2 ? 'assistant' : 'user',
            text: 'Saved line ' + (before ? i : i + 40) + '\n    <b>plain text</b>',
        }));
        res.json({ ok: true, agent, messages, sessionId: 'session-' + tab,
            hasMore: !before, nextBefore: before ? null : 2048 });
    });
    app.use('/api', (_, res) => res.json({ ok: true, sessions: [], items: [], replies: [], tabs: [] }));
    app.use(express.static(path.join(__dirname, '../web/public')));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const ws = new WebSocketServer({ server });
    t.after(() => {
        for (const c of ws.clients) c.terminate();
        ws.close();
        server.close();
        server.closeAllConnections();
    });
    ws.on('connection', c => {
        const tabs = sessions.map(s => ({ ...s, title: s.agent, cols: 80, rows: 24 }));
        c.send(JSON.stringify({ t: 'hello', v: 1, d: { tabs, activeId: 1, replay: [
            { id: 1, data: '› Live prompt\r\ngpt-5 medium · ~/work' }, { id: 2, data: '❯ ' },
        ] } }));
        c.on('message', raw => {
            const { t, d } = JSON.parse(raw);
            if (t === 'input' && d.kind === 'term-keys') keys.push(d.text);
        });
    });
    return { url: 'http://127.0.0.1:' + server.address().port, keys, requests, ws };
}

// Chrome can reuse even a must-revalidate response on Back. Keep the HTTP
// cache enabled here (Playwright routing disables it) and simulate a release.
test('Back after a deployment picks up the current terminal UI and runtime config', async t => {
    const { headers } = require('../vercel.json');
    const app = express();
    let build = 'old';
    app.get('/away', (_, res) => res.send('Another page'));
    app.get(['/', '/_config.js'], (req, res) => {
        const rule = headers.find(h => h.source === req.path);
        const policy = rule?.headers.find(h => h.key.toLowerCase() === 'cache-control');
        res.set('Cache-Control', policy?.value || 'public, max-age=0, must-revalidate');
        if (req.path === '/_config.js') return res.type('js').send(`window.configBuild = "${build}";`);
        res.send(`<script src="/_config.js"></script><main>${build}</main>`);
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.SOA_BROWSER_EXECUTABLE });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const versions = () => page.evaluate(() => [document.querySelector('main').textContent, window.configBuild]);
    await page.goto(origin);
    assert.deepEqual(await versions(), ['old', 'old']);
    await page.goto(origin + '/away');
    build = 'current';
    await page.goBack();
    assert.deepEqual(await versions(), ['current', 'current']);
});

for (const engine of [chromium, webkit]) test('Codex scrolls in the terminal in ' + engine.name(), async t => {
    const { url, keys, requests, ws } = await fixture(t);
    const browser = await engine.launch(engine === chromium ? { executablePath: process.env.SOA_BROWSER_EXECUTABLE } : {});
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1450, height: 870 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
        const src = route.request().url();
        return src.startsWith(url + '/') || src.startsWith('https://cdn.jsdelivr.net/npm/xterm')
            ? route.continue() : route.abort();
    });
    await page.addInitScript(() => {
        localStorage.setItem('soa-web:layout', 'full');
        localStorage.setItem('soa_web_welcomed', '1');
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const term = page.locator('.term.active');
    await term.locator('.xterm-screen').waitFor();
    await page.waitForFunction(() => window.__SOA_WEB__._shell.tabs.get(1)?._agent === 'codex');
    const grid = term.locator('.xterm');
    const before = await grid.boundingBox();
    const wheel = deltaY => term.dispatchEvent('wheel', { deltaY, bubbles: true, cancelable: true });
    const rows = term.locator('.term-saved-lines > div');
    const noChat = async () => {
        assert.equal(await page.locator('dialog[open], .devhist-item, .term-scrollback').count(), 0);
        assert.equal(await page.evaluate(() => window.__SOA_WEB__._shell.viewMode), 'tabs');
    };
    // A fixed screen has no native rows above it. Scrolling past the
    // boundary must never request a transcript, even on repeated flicks.
    await grid.locator('.xterm-screen').click();
    await page.mouse.wheel(0, -115);
    await wheel(-300);
    await page.keyboard.press('Shift+PageUp');
    assert.equal(await page.evaluate(() => !!window.__SOA_WEB__._shell.tabs.get(1)._reader), false);
    assert.deepEqual(requests, []);
    const history = term.getByRole('button', { name: 'Codex history' });
    const corner = await history.boundingBox();
    const box = await term.boundingBox();
    assert.ok(corner && corner.x >= box.x && corner.x < box.x + 16 && corner.y >= box.y && corner.y < box.y + 16);
    assert.ok(corner.y + corner.height <= before.y, 'History clears the first terminal row');
    await history.click();
    await rows.nth(39).waitFor();
    assert.equal(await history.isVisible(), false);
    await noChat();
    const after = await grid.boundingBox();
    assert.equal(after.height, before.height);
    assert.ok(after.y > before.y + before.height - 2);
    assert.equal(await rows.first().textContent(), '› Saved line 40\n    <b>plain text</b>');
    assert.equal(await rows.locator('b').count(), 0);
    await wheel(-4000);
    await rows.nth(79).waitFor();
    assert.match(await rows.first().textContent(), /^› Saved line 0\n/);
    assert.deepEqual(requests, [['1', undefined], ['1', '2048']]);
    await wheel(50000);
    assert.equal(await rows.count(), 0);
    assert.deepEqual(await grid.boundingBox(), before);

    await page.evaluate(() => window.__SOA_WEB__._shell.contextPanel.openConversation(1));
    await rows.first().waitFor();
    await noChat();
    await page.keyboard.press('Escape');
    assert.equal(await rows.count(), 0);
    await page.keyboard.press('Shift+PageUp');
    assert.equal(await history.isVisible(), true);
    assert.equal(await rows.count(), 0);
    await history.click();
    await rows.first().waitFor();
    await term.locator('.term-live').click();
    assert.equal(await rows.count(), 0);
    assert.equal(await history.isVisible(), true);

    // With real scrollback the dedicated History control also stays inline.
    for (const client of ws.clients) client.send(JSON.stringify({
        t: 'term-data', v: 1, d: { id: 1, data: '\r\nterminal line'.repeat(130) },
    }));
    await page.waitForFunction(() => document.querySelector('.term.active .xterm-viewport').scrollTop > 100);
    await term.locator('.xterm-screen').hover();
    const count = requests.length;
    await page.mouse.wheel(0, -6000);
    await page.waitForFunction(() => document.querySelector('.term.active .xterm-viewport').scrollTop <= 1);
    await wheel(-180);
    assert.equal(await page.evaluate(() => !!window.__SOA_WEB__._shell.tabs.get(1)._reader), false);
    assert.equal(requests.length, count);
    assert.deepEqual(await history.boundingBox(), corner);
    await history.click();
    await rows.first().waitFor();
    await noChat();
    assert.deepEqual(keys, []);
    await page.keyboard.type('test');
    assert.equal(await rows.count(), 0);
    await page.locator('.tab[data-tab-id="2"]').first().click();
    assert.equal(await history.isVisible(), false);
    await page.evaluate(() => window.__SOA_WEB__._shell.contextPanel.openConversation(2));
    await page.locator('#soa-conversation[open] .devhist-item').first().waitFor();
    assert.equal(keys.join(''), 'test');
    assert.deepEqual(errors, []);
});
