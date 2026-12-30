// Isolated dashboard with a fake Codex PTY. No user sessions or files.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { WebSocketServer } = require('ws');
const { webkit, chromium, devices } = require('playwright');

// A two-page PDF with different shapes. Build the xref here to avoid a binary fixture.
function sample() {
    const stream = x => {
        const data = '0.1 0.35 0.6 rg ' + x + ' 40 85 250 re f\n';
        return '<< /Length ' + data.length + ' >>\nstream\n' + data + 'endstream';
    };
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
        ...[5, 6].map(i => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 330] /Resources << >> /Contents ' + i + ' 0 R >>'),
        stream(20), stream(135),
    ];
    let bytes = '%PDF-1.4\n', xref = 'xref\n0 7\n0000000000 65535 f \n';
    objects.forEach((obj, i) => {
        xref += String(bytes.length).padStart(10, '0') + ' 00000 n \n';
        bytes += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
    });
    return Buffer.from(bytes + xref + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + bytes.length + '\n%%EOF\n');
}

const file = '/fixtures/project/downloads/review/Two pages.pdf';
const screen = ['codex    │ docs.pdf', '         │', 'work     │ No preview available for this file',
    '         │', '         │ Two pages.pdf', '         │ in /fixtures/project/', '         │ downloads/review/', '         │']
    .join('\r\n');

async function fixture(t) {
    const app = express(), reads = [], keys = [];
    app.get('/release-notes.json', (_, res) => res.json({ notes: [] }));
    app.get('/api/ping', (_, res) => res.json({ ok: true, tokenRequired: false, passwordRequired: false }));
    app.get('/api/logs', (_, res) => res.type('text/event-stream').write(': ok\n\n'));
    app.use('/api', (_, res) => res.json({ ok: true, items: [], sessions: [], tabs: [], replies: [] }));
    app.get('/preview/6083/api/health', (_, res) => res.json({ ok: true, roots: ['/fixtures'], pdfOnly: true }));
    app.post('/preview/6083/api/pdf', express.text(), (req, res) => {
        reads.push([req.get('x-soa-code'), JSON.parse(req.body).path]);
        if (reads.length === 2) return res.sendStatus(403);
        res.type('application/pdf').send(sample());
    });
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
        const tabs = [{ id: 1, title: 'Codex', cols: 47, rows: 24 }];
        c.send(JSON.stringify({ t: 'hello', v: 1, d: { tabs, activeId: 1, replay: [{ id: 1, data: screen }] } }));
        c.on('message', raw => {
            const { t, d } = JSON.parse(raw);
            if (t === 'input' && d.kind === 'term-keys') keys.push(d.text);
        });
    });
    return { url: 'http://127.0.0.1:' + server.address().port, reads, keys, ws };
}

for (const phone of [false, true]) test('PDF preview in ' + (phone ? 'phone WebKit' : 'desktop Chromium'), async t => {
    const { url, reads, keys, ws } = await fixture(t);
    const browser = phone ? await webkit.launch() : await chromium.launch({ executablePath: process.env.SOA_BROWSER_EXECUTABLE });
    t.after(() => browser.close());
    const page = await browser.newPage({ ...(phone ? devices['iPhone 15'] : { viewport: { width: 1460, height: 910 } }),
        serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    await page.route('**/*', route => {
        const src = route.request().url();
        return src.startsWith(url + '/') || src.startsWith('https://cdn.jsdelivr.net/npm/xterm')
            ? route.continue() : route.abort();
    });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
        localStorage.setItem('soa-web:layout', 'full');
        localStorage.setItem('soa_web_welcomed', '1');
    });
    await page.goto(url + (phone ? '/m/' : '/'), { waitUntil: 'domcontentloaded' });
    const action = page.locator('.soa-pdf-action');
    await action.waitFor();
    assert.deepEqual(reads, []);
    assert.equal(await action.getAttribute('title'), file);
    await action.click();
    const dialog = page.locator('dialog.soa-pdf');
    const paper = dialog.locator('[data-page="1"] canvas');
    await paper.waitFor();
    assert.deepEqual(reads, [['1', file]]);
    assert.equal(await dialog.locator('output').textContent(), '1 / 2');
    assert.ok(await paper.evaluate(el => el.getContext('2d').getImageData(el.width / 4, el.height / 2, 1, 1).data[0] < 100));
    const w = await paper.evaluate(el => el.clientWidth);
    await dialog.locator('[data-plus]').click();
    assert.ok(await paper.evaluate(el => el.clientWidth) > w);
    await dialog.locator('[data-fit]').click();
    await dialog.locator('[data-next]').click();
    await dialog.locator('[data-page="2"] canvas').waitFor();
    assert.equal(await dialog.locator('output').textContent(), '2 / 2');
    assert.ok(await dialog.locator('.pdf-scroll').evaluate(el => el.scrollTop > 0));
    await page.keyboard.press('ArrowLeft');
    assert.equal(await dialog.locator('output').textContent(), '1 / 2');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await action.click();
    await dialog.locator('.pdf-message button').waitFor();
    assert.match(await dialog.innerText(), /does not allow access/);
    const chooser = page.waitForEvent('filechooser');
    await dialog.locator('.pdf-message button').click();
    await (await chooser).setFiles({ name: 'Local.pdf', mimeType: 'application/pdf', buffer: sample() });
    await paper.waitFor();
    assert.equal(await dialog.locator('strong').textContent(), 'Local.pdf');
    assert.equal(reads.length, 2);
    await dialog.locator('[data-close]').click();
    for (const c of ws.clients) c.send(JSON.stringify({ t: 'term-data', v: 1, d: { id: 1, data: '\x1b[2J\x1b[HOther tab' } }));
    await action.waitFor({ state: 'detached' });
    if (!phone) {
        await page.locator('.ctx-view-btn', { hasText: 'Code' }).click();
        const form = page.locator('.soa-pdf-form');
        await form.locator('input').fill(file);
        await form.locator('button[type=submit]').click();
        await paper.waitFor();
        assert.equal(reads[2][1], file);
        await dialog.locator('[data-close]').click();
    }
    assert.deepEqual(keys, []);
    assert.deepEqual(errors, []);
});
