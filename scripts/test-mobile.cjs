// npm run test:mobile after npx playwright install chromium webkit.
// Use an isolated loopback companion and fake PTY. Never attach a user's shell.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { WebSocketServer } = require('ws');
const { webkit, chromium, devices } = require('playwright');

async function fixture(t) {
    const app = express();
    const requests = [], writes = [];
    // The first-run notice sits above the terminal's upper-left corner.
    app.get('/release-notes.json', (_, res) => res.json({ notes: [] }));
    app.get('/api/ping', (_, res) => res.json({ ok: true, tokenRequired: false, passwordRequired: false }));
    app.get('/api/agent-history', (req, res) => {
        requests.push(req.query);
        const sessionId = req.query.session;
        if (!sessionId) return res.json({ ok: true, agent: 'codex', chooseConversation: true,
            conversations: ['one', 'two'].map(id => ({ id, updatedAt: 1000 })) });
        const older = req.query.before != null;
        res.json({ ok: true, agent: 'codex', sessionId, hasMore: !older, nextBefore: older ? null : 1000,
            messages: Array.from({ length: 25 }, (_, i) => ({ role: 'assistant', text: sessionId + ' message ' + (i + (older ? 1 : 26)) })) });
    });
    app.use('/api', (_, res) => res.json({ ok: true, items: [], sessions: [], replies: [], tabs: [] }));
    // Reproduce the hosted clean URL, including the installed app's start URL.
    // Express static alone would redirect /m in the opposite direction.
    const root = path.join(__dirname, '../web/public');
    app.use((req, res, next) => {
        if (['/m/', '/m/index.html', '/m/index'].includes(req.path)) {
            return res.redirect(308, '/m' + req.url.slice(req.path.length));
        }
        if (req.path === '/m') return res.sendFile(path.join(root, 'm/index.html'));
        next();
    });
    app.use(express.static(root));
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
        const tabs = ['Codex', 'Shell'].map((title, i) => ({ id: i + 1, title, cols: 47, rows: 24 }));
        c.send(JSON.stringify({ t: 'hello', v: 1, d: { tabs, activeId: 1, replay: [
            { id: 1, data: 'OpenAI Codex\x1b[24;1H› Type a message' },
            { id: 2, data: Array.from({ length: 145 }, (_, i) => 'Shell row ' + i).join('\r\n') },
        ] } }));
        c.on('message', raw => {
            const { t, d } = JSON.parse(raw);
            if (t === 'input' && d.kind === 'term-keys') writes.push(d.text);
        });
    });
    return { url: 'http://127.0.0.1:' + server.address().port + '/m/', requests, writes };
}

async function pull(page) {
    await page.locator('#term').evaluate(el => {
        el.scrollTop = 0;
        for (const type of ['touchstart', 'touchend']) {
            const start = type === 'touchstart';
            const pt = { clientX: 120, clientY: start ? 120 : 450 };
            const event = new Event(type, { bubbles: true });
            Object.defineProperties(event, { touches: { value: start ? [pt] : [] }, changedTouches: { value: [pt] } });
            el.dispatchEvent(event);
        }
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
}

async function mobilePage(t, device) {
    const ios = device === 'iPhone 15';
    const browser = ios ? await webkit.launch() : await chromium.launch({ executablePath: process.env.SOA_BROWSER_EXECUTABLE });
    t.after(() => browser.close());
    const page = await browser.newPage({ ...devices[device], serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    return page;
}

for (const device of ['Pixel 7', 'iPhone 15']) test(device + ' can select, persist and leave clear glass', async t => {
    const { url, writes } = await fixture(t);
    const page = await mobilePage(t, device);
    const root = page.locator('html');
    const openThemes = async () => {
        await page.tap('#btn-overflow');
        await page.tap('#btn-settings');
    };
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#term').textContent.includes('Type a message'));
    assert.equal(await root.getAttribute('data-theme'), 'mono');
    await openThemes();
    for (const [theme, scheme] of [['glass-day', 'light'], ['glass-night', 'dark']]) {
        await page.tap('.theme-swatch[data-theme="' + theme + '"]');
        assert.equal(await root.getAttribute('data-scheme'), scheme);
        assert.equal(await page.locator('.theme-swatch[aria-pressed="true"]').getAttribute('data-theme'), theme);
        assert.match(await page.locator('.settings-sheet').evaluate(el => getComputedStyle(el).backgroundColor), /^rgb\(/);
        for (const selector of ['#topbar', '#tabs .tab:not(.active)', '#chat-composer']) {
            const style = await page.locator(selector).first().evaluate(el => {
                const s = getComputedStyle(el);
                return [s.backgroundColor, s.backdropFilter || s.webkitBackdropFilter || 'none', s.boxShadow];
            });
            assert.match(style[0], /^rgba\(.*0\.0[68]\)$/);
            assert.equal(style[1], 'none');
            assert.doesNotMatch(style[2], /inset/);
        }
    }
    await page.reload();
    await page.waitForSelector('html[data-theme="glass-night"]');
    await page.emulateMedia({ contrast: 'more' });
    assert.equal(await page.locator('#app').evaluate(el => getComputedStyle(el).backgroundImage), 'none');
    assert.match(await page.locator('#topbar').evaluate(el => getComputedStyle(el).backgroundColor), /^rgb\(/);
    await openThemes();
    await page.tap('.theme-swatch[data-theme="mono"]');
    assert.equal(await root.getAttribute('data-theme'), 'mono');
    assert.deepEqual(writes, []);
});

for (const device of ['Pixel 7', 'iPhone 15']) test(device + ' types once and scrolls through terminal output', async t => {
    const { url, requests, writes } = await fixture(t);
    const ios = device === 'iPhone 15';
    const page = await mobilePage(t, device);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const documents = [];
    page.on('response', r => { if (r.request().isNavigationRequest() && r.ok()) documents.push(r.url()); });
    await page.goto(url + (ios ? 'index.html' : '') + '?from=test#fixture', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#term').textContent.includes('Type a message'));
    assert.equal(documents.length, 1);
    assert.equal(page.url(), url + '?from=test#fixture');
    assert.equal(await page.locator('link[rel="manifest"]').evaluate(el => el.href), url + 'manifest.webmanifest');
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('soa-ios')), ios);
    assert(await page.evaluate(() => Math.abs(document.querySelector('#app').getBoundingClientRect().bottom - visualViewport.height) < 2));
    const field = page.locator('.kbd-hidden-input');
    await field.focus();
    await page.keyboard.type('hello hello');
    await page.keyboard.press('Enter');
    if (ios) {
        await field.evaluate(el => {
            for (const data of ['OK', 'OK, I', 'OK, I got some', 'OK, I got some UI']) {
                el.value += data;
                el.dispatchEvent(new InputEvent('input', { data, inputType: 'insertText', bubbles: true }));
            }
        });
        await page.keyboard.press('Enter');
    }
    await field.blur();
    await pull(page);
    assert.equal(await page.evaluate(() => window._app._termHistory.tab == null), true);
    assert.deepEqual(requests, []);
    const history = page.locator('#terminal-view').getByRole('button', { name: 'Codex history' });
    const corner = await history.boundingBox();
    const box = await page.locator('#terminal-view').boundingBox();
    assert.ok(corner && corner.x >= box.x && corner.x < box.x + 16 && corner.y >= box.y && corner.y < box.y + 16);
    assert.ok(corner.y + corner.height <= (await page.locator('#term').boundingBox()).y);
    await history.tap();
    const chooser = page.locator('#term-history-choice select');
    await chooser.waitFor();
    assert.equal(await history.isVisible(), false);
    assert.equal(requests.length, 1);
    assert.equal(await field.evaluate(el => document.activeElement === el), false);
    await chooser.selectOption('two');
    await page.waitForSelector('#term-history > div:nth-child(25)');
    await pull(page);
    await page.waitForSelector('#term-history > div:nth-child(50)');
    assert.equal(await history.isVisible(), false);
    assert.deepEqual(requests.map(q => [q.session, q.before]), [[undefined, undefined], ['two', undefined], ['two', '1000']]);
    assert.equal(await page.locator('#term-history > div').first().textContent(), '• two message 1');
    assert.equal(await page.locator('#session-history, #term-history strong').count(), 0);
    assert.match(await page.locator('#term').textContent(), /Type a message/);
    assert.equal(await page.evaluate(() => window._app._currentView), 'terminal-view');
    await page.locator('#term-jump').tap();
    await history.waitFor();
    await pull(page);
    assert.equal(await page.evaluate(() => window._app._termHistory.tab == null), true);
    assert.equal(requests.length, 3);
    await page.locator('#chat-history').evaluate(el => el.click());
    await chooser.waitFor();
    await chooser.selectOption('two');
    await page.waitForSelector('#term-history > div:nth-child(25)');

    await page.evaluate(() => window._app._switchTabLocal(2));
    await page.waitForFunction(() => document.querySelector('#term').textContent.includes('Shell row 144'));
    assert.equal(await page.locator('#term-history').count(), 0);
    assert.equal(await history.isVisible(), false);
    const term = page.locator('#term');
    await term.evaluate(el => { el.scrollTop = 88; });
    await page.waitForSelector('#term-jump.visible');
    if (ios) {
        const before = await term.textContent();
        await page.evaluate(() => new Promise(resolve => {
            window._app._getTabState(2).term.write('\r\n' + 'output continues\r\n'.repeat(500) + 'last live line',
                () => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        }));
        assert.equal((await term.textContent()) === before, true, 'output moved while reading');
        await page.locator('#term-jump').click();
        await page.waitForFunction(() => document.querySelector('#term').textContent.includes('last live line'));
    }
    assert.equal(writes.join(''), ios ? 'hello hello\rOK, I got some UI\r' : 'hello hello\r');
    assert.deepEqual(errors, []);
});
