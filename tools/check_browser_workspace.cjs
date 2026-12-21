#!/usr/bin/env node
// Isolated browser exercise: no production daemon, tunnels or real accounts.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '../web/public');
const output = process.env.SOA_BROWSER_QA_DIR || path.join(require('node:os').tmpdir(), 'soa-browser-workspace-qa');
const seen = [];
const fixture = `<!doctype html><html data-ui="minimal" data-theme="dark"><head><meta charset="utf-8">
<link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/sidebar.css">
<link rel="stylesheet" href="/assets/minimal.css"><link rel="stylesheet" href="/assets/desktop-packs.css">
<style>body{margin:0;display:block}.stage{height:calc(100vh - 44px);grid-template-columns:1fr;grid-template-areas:'terms'}
header{height:44px;display:flex;gap:12px;align-items:center;padding:0 16px;background:var(--soa-bg-panel)}
.qa-terminal{padding:24px;font:14px/1.7 monospace;color:var(--soa-fg)}</style></head><body>
<header><button id="toggle-web" aria-expanded="false">WEB</button><button id="terminal-switch">SoA-Codex</button>
<button id="open-preview">Preview compatibility entry</button></header>
<main class="stage no-sidebar no-context"><div id="terms" class="terms"><div class="qa-terminal">SoA · Terminal<br>❯ Build the next iteration<br><br>codex · working<br>claude · ready</div></div></main>
<script type="module">
import { workspace, installBrowserWorkspace } from '/assets/browserWorkspace.js';
import { openPreviewModal } from '/assets/previewPanel.js';
window.__SOA_WEB__={_resolvedBackend:location.origin,_resolvedToken:'qa-pair',_resolvedUnlock:'qa-unlock'};
window.app={termsEl:document.getElementById('terms'),activeId:1,tabs:new Map()};
installBrowserWorkspace(app); window.qa=workspace(app);
document.getElementById('terminal-switch').onclick=()=>{app.activeId=app.activeId===1?2:1};
document.getElementById('open-preview').onclick=()=>openPreviewModal(app,'5173');
window.addEventListener('keydown',()=>window.terminalKeys=(window.terminalKeys||0)+1);
</script></body></html>`;
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') { res.setHeader('content-type', 'text/html'); res.end(fixture); return; }
    if (url.pathname.startsWith('/preview/')) {
        seen.push(url);
        if (url.pathname === '/preview/5999/') { res.setHeader('content-type', 'application/json'); res.end('{}'); return; }
        if (url.searchParams.get('t') !== 'qa-pair' || url.searchParams.get('u') !== 'qa-unlock') {
            res.statusCode = 401; res.end('Needs pairing and password'); return;
        }
        res.setHeader('content-type', 'text/html');
        res.end('<!doctype html><body><h1>Local app</h1><input aria-label="Draft" placeholder="Draft"><script>window.instanceId=Math.random()</script></body>');
        return;
    }
    const file = path.resolve(root, '.' + url.pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.statusCode = 404; res.end(); return;
    }
    const ext = path.extname(file);
    res.setHeader('content-type', ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
});

(async () => {
    fs.mkdirSync(output, { recursive: true });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    let browser, page;
    try {
        browser = await chromium.launch({ headless: true, executablePath: process.env.SOA_BROWSER_EXECUTABLE || undefined });
        page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
        page.setDefaultTimeout(10000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(base);
        await page.waitForFunction(() => !!window.qa);
        await page.getByRole('button', { name: 'Preview compatibility entry' }).click();
        const draft = page.frameLocator('.bw-page:not([hidden]) iframe').getByRole('textbox', { name: 'Draft' });
        await draft.fill('Keep this unsent draft');
        const firstInstance = await page.locator('.bw-frame').evaluate(frame => frame.contentWindow.instanceId);
        await page.getByRole('textbox', { name: 'Web address' }).fill('5174');
        await page.getByRole('button', { name: 'Go', exact: true }).click();
        await page.frameLocator('.bw-page:not([hidden]) iframe').getByRole('textbox', { name: 'Draft' }).fill('Second tab');
        await page.getByRole('tab', { name: ':5173', exact: true }).click();
        assert.equal(await draft.inputValue(), 'Keep this unsent draft');
        assert.equal(await page.locator('.bw-page:not([hidden]) iframe').evaluate(frame => frame.contentWindow.instanceId), firstInstance);
        await page.getByRole('button', { name: 'Hide web workspace', exact: true }).click();
        await page.getByRole('button', { name: 'SoA-Codex', exact: true }).click();
        await page.getByRole('button', { name: 'WEB', exact: true }).click();
        assert.equal(await draft.inputValue(), 'Keep this unsent draft');
        assert.equal(await page.evaluate(() => app.activeId), 2);
        assert.ok(seen.every(url => url.searchParams.get('t') === 'qa-pair' && url.searchParams.get('u') === 'qa-unlock'));
        console.log('PASS: authenticated local preview; draft survives web tab/session switching and hide/show.');

        await page.getByRole('textbox', { name: 'Web address' }).fill('https://claude.ai/chat/qa-thread');
        await page.getByRole('button', { name: 'Go', exact: true }).click();
        assert.equal(await page.locator('.bw-page:not([hidden]) iframe').count(), 0);
        assert.equal(await page.getByRole('button', { name: 'Open or focus Claude', exact: true }).count(), 1);
        await page.evaluate(() => {
            window.opens = [];
            window.popup = { closed: false, location: { href: 'about:blank' }, focus() { this.focusCount = (this.focusCount || 0) + 1; } };
            window.open = (url, name) => { window.opens.push({ url, name }); return window.popup; };
        });
        await page.getByRole('button', { name: 'Open or focus Claude', exact: true }).click();
        await page.evaluate(() => { popup.location.href = 'https://claude.ai/chat/unsent'; });
        await page.getByRole('button', { name: 'Open or focus Claude', exact: true }).click();
        assert.equal(await page.evaluate(() => opens.length), 1);
        assert.equal(await page.evaluate(() => popup.location.href), 'https://claude.ai/chat/unsent');
        assert.equal(await page.evaluate(() => popup.opener), null);
        console.log('PASS: agent sites use a reusable browser companion without resetting a conversation.');

        await page.getByRole('textbox', { name: 'Web address' }).fill('javascript:alert(1)');
        await page.getByRole('button', { name: 'Go', exact: true }).click();
        assert.match(await page.getByRole('status').innerText(), /http or https/);
        await page.evaluate(() => { window.terminalKeys = 0; });
        await page.getByRole('textbox', { name: 'Web address' }).fill('5173');
        await page.getByRole('textbox', { name: 'Web address' }).press('a');
        assert.equal(await page.evaluate(() => window.terminalKeys), 0);
        assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('qa-pair'));
        assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('qa-unlock'));
        await page.getByRole('tab', { name: ':5173', exact: true }).click();
        await page.screenshot({ path: path.join(output, 'desktop-dark.png') });
        await page.getByRole('button', { name: 'Expand web workspace' }).click();
        assert.equal((await page.locator('#terms').boundingBox()).width, 0);
        await page.getByRole('button', { name: 'Show terminal beside web page' }).click();
        await page.setViewportSize({ width: 760, height: 1000 });
        const terminal = await page.locator('#terms').boundingBox();
        const panel = await page.locator('.bw-panel').boundingBox();
        assert.ok(panel.y >= terminal.y + terminal.height - 1);
        assert.ok(panel.width <= 760);
        await page.screenshot({ path: path.join(output, 'narrow-dark.png') });
        await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; document.documentElement.dataset.ui = 'macos27'; });
        await page.screenshot({ path: path.join(output, 'narrow-light-macos.png') });
        console.log('PASS: keyboard isolation, URL validation, credential-free bookmarks, expand/split, narrow layout.');

        await page.reload();
        await page.waitForFunction(() => !!window.qa);
        await page.getByRole('button', { name: 'WEB', exact: true }).click();
        assert.equal(await page.getByRole('tab').count(), 3);
        await page.getByRole('button', { name: 'Close Claude web tab', exact: true }).click();
        assert.equal(await page.getByRole('tab').count(), 2);
        await page.getByRole('button', { name: 'Close :5173 web tab', exact: true }).click();
        await page.getByRole('button', { name: 'Close :5174 web tab', exact: true }).click();
        assert.equal(await page.getByText('Your web workspace', { exact: true }).count(), 1);
        assert.deepEqual(errors, []);
        console.log('PASS: saved tabs restore, close independently, and return to the empty state; no page errors.');
        console.log('Screenshots:', output);
    } catch (error) {
        if (page && !page.isClosed()) {
            await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
            console.error('Failure layout:', await page.evaluate(() => {
                const button = document.querySelector('[aria-label="Close Claude web tab"]');
                if (!button) return 'close button missing';
                const r = button.getBoundingClientRect();
                return { rect: r.toJSON(), hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.outerHTML.slice(0, 200),
                    ancestors: [...function* () { for (let e = button; e; e = e.parentElement) yield e; }()].map(e => ({
                        tag: e.tagName, class: e.className, rect: e.getBoundingClientRect().toJSON(), pointerEvents: getComputedStyle(e).pointerEvents,
                    })) };
            }).catch(() => null));
        }
        throw error;
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
