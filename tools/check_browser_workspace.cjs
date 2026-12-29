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
const logins = [];
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const header = index.slice(index.indexOf('<header class="topbar">'), index.indexOf('</header>', index.indexOf('<header class="topbar">')) + 9);
const fixture = `<!doctype html><html data-ui="minimal" data-theme="dark"><head><meta charset="utf-8">
<link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/sidebar.css">
<link rel="stylesheet" href="/assets/design-packs.css"><link rel="stylesheet" href="/assets/minimal.css"><link rel="stylesheet" href="/assets/desktop-packs.css">
<link rel="stylesheet" href="/assets/browserWorkspace.css"><link rel="stylesheet" href="/assets/voice-control.css">
<style>.qa-terminal{padding:24px;font:14px/1.7 monospace;color:var(--soa-fg)}</style></head>
<body><div class="shell" id="shell">${header}
<main class="stage no-sidebar no-context"><div id="terms" class="terms"><div class="qa-terminal">SoA · Terminal<br>❯ Build the next iteration<br><br>codex · working<br>claude · ready<br>
<button id="open-preview">Preview compatibility entry</button></div></div></main></div>
<script type="module">
import { workspace } from '/assets/browserWorkspace.js';
import { openNewTabChooser, paintThemeAction, wireMoreMenu } from '/assets/desktopControls.js';
import { openPreviewModal } from '/assets/previewPanel.js';
window.__SOA_WEB__={_resolvedBackend:location.origin,_resolvedToken:'qa-pair',_resolvedUnlock:'qa-unlock'};
const el=(tag,props,children=[])=>{
    const node=document.createElement(tag);
    for(const [key,value] of Object.entries(props)){
        if(key==='text')node.textContent=value;
        else if(key.startsWith('on'))node.addEventListener(key.slice(2),value);
        else node.setAttribute(key,value);
    }
    node.append(...children);return node;
};
window.app={termsEl:document.getElementById('terms'),activeId:1,tabs:new Map(),_syncTabsUI(){
    const terminals=['SoA-Claude','SoA-Codex'].map((text,i)=>el('button',{
        class:'tab'+(!qa.visible && app.activeId===i+1?' active':''),text,
        onclick:()=>{app.activeId=i+1;qa.hide();app._syncTabsUI();}
    }));
    document.getElementById('tabs').replaceChildren(...terminals,...qa.tabNodes());
}};
window.qa=workspace(app);app._syncTabsUI();
wireMoreMenu({play(){}});paintThemeAction('dark');
document.getElementById('new-tab').onclick=()=>openNewTabChooser(el,kind=>{if(kind==='webpage')qa.show()});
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
        if (url.pathname.startsWith('/preview/6092/') && req.method === 'POST' && req.headers['x-soa-chat'] === '1') {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                const action = url.pathname.split('/').pop();
                logins.push({ action, ...JSON.parse(body) });
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify(action === 'use' ? { profile: 'b'.repeat(64) } : { opened: true }));
            });
            return;
        }
        if (url.pathname === '/preview/6091/ticket' && req.method === 'POST' && req.headers['x-soa-chat'] === '1') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ ticket: 'd'.repeat(64) })); return;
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

const events = [];
const sockets = new (require('ws').WebSocketServer)({ server, path: '/preview/6091/view' });
sockets.on('connection', socket => {
    socket.on('message', raw => {
        const data = JSON.parse(raw);
        events.push(data);
        if (data.type === 'start') {
            if (data.frameAck) socket.send(JSON.stringify({ frameAck: true }));
            socket.send(JSON.stringify({ host: new URL(data.url).hostname }));
            socket.send(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
        }
    });
});

(async () => {
    fs.mkdirSync(output, { recursive: true });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    let browser, page;
    try {
        browser = await chromium.launch({ headless: true, executablePath: process.env.SOA_BROWSER_EXECUTABLE || undefined });
        page = await browser.newPage({ viewport: { width: 1440, height: 950 }, deviceScaleFactor: 2 });
        page.setDefaultTimeout(20000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(base);
        await page.waitForFunction(() => !!window.qa);
        const newWeb = async () => {
            await page.locator('#new-tab').click();
            await page.locator('.newtab-opt').filter({ hasText: 'Web' }).click();
            assert.equal(await page.locator('#tabs .active').count(), 1);
            assert.ok(await page.locator('#terms').evaluate(el => el.inert));
        };
        const select = title => page.locator('#tabs .bw-select').getByText(title, { exact: true }).click();
        await page.getByRole('button', { name: 'Preview compatibility entry' }).click();
        const draft = page.frameLocator('.bw-page:not([hidden]) iframe').getByRole('textbox', { name: 'Draft' });
        await draft.fill('Keep this unsent draft');
        const firstInstance = await page.locator('.bw-frame').evaluate(frame => frame.contentWindow.instanceId);
        await newWeb();
        await page.getByRole('textbox', { name: 'Web address' }).fill('5174');
        await page.getByRole('button', { name: 'Go', exact: true }).click();
        await page.frameLocator('.bw-page:not([hidden]) iframe').getByRole('textbox', { name: 'Draft' }).fill('Second tab');
        await select(':5173');
        assert.equal(await draft.inputValue(), 'Keep this unsent draft');
        assert.equal(await page.locator('.bw-page:not([hidden]) iframe').evaluate(frame => frame.contentWindow.instanceId), firstInstance);
        await page.getByRole('button', { name: 'SoA-Codex', exact: true }).click();
        assert.ok(await page.locator('#terms').isVisible());
        await select(':5173');
        assert.equal(await draft.inputValue(), 'Keep this unsent draft');
        assert.equal(await page.evaluate(() => app.activeId), 2);
        assert.ok(seen.every(url => url.searchParams.get('t') === 'qa-pair' && url.searchParams.get('u') === 'qa-unlock'));
        console.log('PASS: authenticated local preview; draft survives web tab/session switching and hide/show.');

        await newWeb();
        await page.evaluate(() => { window.opens = 0; window.open = () => { window.opens++; return null; }; });
        await page.getByRole('button', { name: 'Open ChatGPT', exact: true }).click();
        const screen = page.locator('.bw-chat:not([hidden]) .bw-chat-screen[src]');
        await screen.waitFor();
        assert.equal(events[0].url, 'https://chatgpt.com/');
        assert.equal(events[0].dpr, 2);
        assert.equal(events[0].frameAck, true);
        assert.equal(await page.evaluate(() => opens), 0);
        assert.equal(await page.locator('.bw-page:not([hidden]) iframe').count(), 0);
        await screen.click();
        const size = await screen.evaluate(img => {
            const r = img.getBoundingClientRect();
            for (let i = 0; i < 4; i++) img.dispatchEvent(new WheelEvent('wheel', {
                clientX: r.left + 120, clientY: r.top + 80, deltaX: .5, deltaY: 4, cancelable: true,
            }));
            return [img.clientWidth, img.clientHeight];
        });
        assert.deepEqual([events[0].width, events[0].height], size);
        await page.keyboard.type('draft');
        await page.keyboard.insertText('美');
        await page.getByRole('button', { name: 'SoA-Codex', exact: true }).click();
        await select('ChatGPT');
        await page.waitForTimeout(180);
        assert.equal(events.filter(e => e.type === 'start').length, 1);
        assert.ok(events.some(e => e.type === 'frame' && e.seen === 1));
        assert.ok(events.some(e => e.type === 'pause'));
        assert.equal(events.at(-1).type, 'view');
        assert.equal(events.at(-1).dpr, 2);
        const wheels = events.filter(e => e.action === 'mouseWheel');
        assert.deepEqual(wheels.map(e => [e.x, e.y, e.dx, e.dy]), [[120, 80, 2, 16]]);
        assert.ok(events.indexOf(wheels[0]) < events.findIndex(e => e.type === 'key'));
        assert.equal(events.filter(e => e.type === 'key' && !e.up).map(e => e.key).join(''), 'draft');
        assert.ok(events.some(e => e.type === 'text' && e.text === '美'));
        assert.doesNotMatch(JSON.stringify(events), /qa-pair|qa-unlock/);
        const reportTitle = title => [...sockets.clients].at(-1).send(JSON.stringify({ title }));
        const titleTab = name => page.locator('#tabs .bw-select').getByText(name, { exact: true });
        const nameInput = page.getByRole('textbox', { name: 'Tab name' });
        const resetName = page.getByRole('button', { name: 'Use automatic name' });
        const initialTab = await page.evaluate(() => qa.selectedId);
        await screen.click();
        reportTitle('Budget for Montréal — ChatGPT');
        await titleTab('Budget for Montréal').waitFor({ timeout: 3000 });
        assert.ok(await page.locator('.bw-chat-key').evaluate(el => el === document.activeElement));
        assert.ok(await page.getByRole('button', { name: 'Close Budget for Montréal web tab' }).isVisible());
        await titleTab('Budget for Montréal').dblclick();
        assert.equal(await nameInput.inputValue(), 'Budget for Montréal');
        await nameInput.fill('  Project north  ');
        await nameInput.press('Enter');
        await titleTab('Project north').waitFor();
        await page.getByRole('button', { name: 'SoA-Codex', exact: true }).click();
        reportTitle('ChatGPT - Second chat');
        await page.waitForFunction(() => qa.current.autoTitle === 'Second chat');
        assert.equal(await page.evaluate(() => qa.selectedId), null);
        await titleTab('Project north').click({ button: 'right' });
        await nameInput.fill('Cancel me');
        await nameInput.press('Escape');
        await nameInput.waitFor({ state: 'hidden' });
        assert.ok(await titleTab('Project north').isVisible());
        await titleTab('Project north').press('F2');
        await resetName.click();
        await select('Second chat');
        assert.equal(await page.evaluate(() => qa.selectedId), initialTab);
        assert.equal(events.filter(e => e.type === 'start').length, 1);
        assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('Second chat'));
        const longTitle = 'Quarterly plan and team updates '.repeat(4).trim();
        reportTitle(longTitle + ' - ChatGPT');
        await titleTab(longTitle).waitFor();
        assert.ok(await titleTab(longTitle).evaluate(el => el.scrollWidth > el.clientWidth));
        await titleTab(longTitle).dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
        await nameInput.waitFor({ timeout: 3000 });
        assert.equal(await nameInput.inputValue(), longTitle);
        await page.setViewportSize({ width: 340, height: 500 });
        const renameBox = page.getByRole('dialog', { name: 'Rename web tab' });
        for (const ui of ['tron', 'liquid', 'brutalist', 'classic', 'dos', 'macos27', 'windows11', 'neumorphism', 'minimal']) {
            await page.evaluate(ui => { document.documentElement.dataset.ui = ui; }, ui);
            assert.ok(await renameBox.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetWidth <= innerWidth),
                'Rename fits on mobile in ' + ui);
        }
        await page.screenshot({ path: path.join(output, 'rename.png') });
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        await page.setViewportSize({ width: 1440, height: 950 });
        reportTitle('New chat');
        await titleTab('ChatGPT').waitFor();
        console.log('PASS: chat titles change in place, manual names win, F2 and reset work on background tabs.');

        const sign = page.getByRole('button', { name: 'Chrome sign-in on this Mac' });
        const open = page.getByRole('button', { name: 'Open Chrome', exact: true });
        const use = page.getByRole('button', { name: 'Use in SoA', exact: true });
        const original = events[0].profile;
        for (const ws of sockets.clients) ws.send(JSON.stringify({ host: 'accounts.google.com' }));
        const restart = page.getByRole('button', { name: 'Start again at ChatGPT' });
        await page.getByText('Start again', { exact: true }).waitFor({ timeout: 3500 });
        assert.equal(await page.locator('.bw-address').inputValue(), 'https://accounts.google.com/');
        assert.ok(await open.isVisible(), 'Offer Chrome as soon as Google sign-in opens');
        assert.ok(await page.locator('.bw-page:not([hidden]) .bw-chat-key').evaluate(el => el.inert));
        assert.equal(await page.evaluate(() => opens), 0);
        assert.ok(await screen.isVisible());
        assert.equal(logins.length, 0);
        const originalTab = await page.evaluate(() => qa.selectedId);
        const address = page.getByRole('textbox', { name: 'Web address' });
        await address.press('Enter');
        await address.fill('example.com');
        assert.ok(await page.getByRole('button', { name: 'Go', exact: true }).isVisible());
        await address.press('Escape');
        assert.equal(await address.inputValue(), 'https://accounts.google.com/');
        await page.setViewportSize({ width: 360, height: 520 });
        assert.ok(await address.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await page.screenshot({ path: path.join(output, 'narrow-origin.png') });
        await page.setViewportSize({ width: 1440, height: 950 });
        await page.getByRole('button', { name: 'SoA-Codex', exact: true }).click();
        await select('ChatGPT');
        assert.ok(await restart.isVisible());
        await restart.click();
        await screen.waitFor();
        const fresh = events.filter(e => e.type === 'start');
        assert.equal(fresh.length, 2);
        assert.notEqual(fresh[0].tab, fresh[1].tab);
        assert.equal(fresh[1].profile, original);
        assert.equal(fresh[1].url, 'https://chatgpt.com/');
        assert.equal(await page.evaluate(() => qa.selectedId), originalTab);
        assert.equal(await page.evaluate(() => opens), 0);
        assert.equal(await page.locator('.bw-address').inputValue(), 'https://chatgpt.com/');
        assert.equal(logins.length, 0);
        assert.ok(!await open.isVisible());
        console.log('PASS: Google sign-in offers Chrome and Start again returns to a clean homepage in the same Web tab.');
        await sign.click();
        await open.waitFor();
        await page.setViewportSize({ width: 390, height: 520 });
        for (const ui of ['tron', 'liquid', 'brutalist', 'classic', 'dos', 'macos27', 'windows11', 'neumorphism', 'minimal']) {
            await page.evaluate(ui => { document.documentElement.dataset.ui = ui; }, ui);
            const fits = await page.evaluate(() => ['.bw-navigation', '.bw-login:not([hidden])'].every(sel => {
                const el = document.querySelector(sel);
                return el.scrollWidth <= el.clientWidth + 1;
            }));
            assert.ok(fits, 'Sign-in fits the narrow tab in ' + ui);
        }
        await page.screenshot({ path: path.join(output, 'narrow-login.png') });
        await page.setViewportSize({ width: 1440, height: 950 });
        await open.click();
        await use.waitFor();
        assert.equal(logins[0].site, 'chatgpt.com');
        await page.getByRole('button', { name: 'Discard sign-in' }).click();
        await use.waitFor({ state: 'hidden' });
        assert.equal(events.filter(e => e.type === 'start').length, 2);
        const navigate = host => [...sockets.clients].at(-1).send(JSON.stringify({ host }));
        navigate('accounts.google.com.example.org');
        await page.waitForFunction(() => document.querySelector('.bw-address').value === 'https://accounts.google.com.example.org/');
        assert.ok(!await open.isVisible());
        navigate('accounts.google.ca');
        await open.waitFor();
        await page.getByRole('button', { name: 'Stay in tab' }).click();
        navigate('accounts.google.ca');
        // A follow-up event on the same stream proves the duplicate was processed.
        [...sockets.clients].at(-1).send(JSON.stringify({ notice: 'Still at Google' }));
        await page.getByText('Still at Google', { exact: true }).waitFor();
        assert.ok(!await open.isVisible());
        navigate('chatgpt.com');
        navigate('accounts.google.com');
        await open.waitFor();
        navigate('chatgpt.com');
        await open.waitFor({ state: 'hidden' });
        navigate('accounts.google.com');
        await open.click();
        await use.waitFor();
        navigate('chatgpt.com');
        await page.getByRole('button', { name: 'SoA-Codex', exact: true }).click();
        await select('ChatGPT');
        await use.click();
        await use.waitFor({ state: 'hidden' });
        await screen.waitFor();
        assert.deepEqual(logins.map(row => row.action), ['start', 'cancel', 'start', 'use']);
        assert.equal(logins[2].id, logins[3].id);
        assert.notEqual(logins[0].id, logins[2].id);
        assert.equal(events.filter(e => e.type === 'start').at(-1).profile, 'b'.repeat(64));
        assert.ok(seen.every(url => !url.href.includes(logins[2].id)));
        assert.ok(!(await page.evaluate(() => JSON.stringify(sessionStorage))).includes(logins[2].id));
        console.log('PASS: Chrome handoff requires an explicit choice, cancel keeps the page, and confirmation reopens only the chosen provider.');

        const starts = () => events.filter(e => e.type === 'start');
        const firstChat = starts().at(-1);
        const firstId = await page.evaluate(() => qa.active);
        reportTitle('Research - ChatGPT');
        await titleTab('Research').waitFor();
        await newWeb();
        const secondId = await page.evaluate(() => qa.active);
        await page.getByRole('button', { name: 'Open ChatGPT', exact: true }).click();
        assert.equal(await page.evaluate(() => qa.active), secondId, 'a new ChatGPT tab must stay selected');
        await titleTab('ChatGPT 2').waitFor();
        await screen.waitFor();
        const secondChat = starts().at(-1);
        assert.equal(secondChat.profile, firstChat.profile);
        assert.equal(secondChat.url, firstChat.url);
        assert.notEqual(secondChat.tab, firstChat.tab);
        reportTitle('Outline - ChatGPT');
        await titleTab('Outline').waitFor();
        const count = starts().length;
        await select('Research');
        assert.equal(await page.evaluate(() => qa.active), firstId);
        await select('Outline');
        await page.getByRole('button', { name: 'Close Research web tab' }).click();
        assert.equal(await page.evaluate(() => qa.active), secondId);
        assert.equal(await page.locator('.bw-chat').count(), 1);
        assert.equal(starts().length, count);
        console.log('PASS: repeated ChatGPT opens share sign-in, keep separate titles and close independently.');

        await page.getByRole('textbox', { name: 'Web address' }).fill('https://claude.ai/chat/qa-thread');
        await page.getByRole('button', { name: 'Go', exact: true }).click();
        await screen.waitFor();
        assert.equal(events.filter(e => e.type === 'start').at(-1).url, 'https://claude.ai/chat/qa-thread');
        assert.equal(events.filter(e => e.type === 'start').at(-1).profile, original);
        assert.equal(await page.evaluate(() => opens), 0);
        console.log('PASS: ChatGPT and Claude stay inline, keyboard input stays in the tab, and background streams pause.');

        await page.route('https://www.youtube-nocookie.com/**', route => route.fulfill({
            contentType: 'text/html', body: '<title>Fixture player</title>',
        }));
        await newWeb();
        await page.getByRole('button', { name: 'Open YouTube', exact: true }).click();
        await screen.waitFor();
        const youtubePage = await page.evaluate(() => qa.selectedId);
        assert.equal(await address.inputValue(), 'https://www.youtube.com/');
        assert.ok(await sign.isVisible());
        navigate('accounts.google.com');
        await open.click();
        await use.waitFor();
        assert.equal(logins.at(-1).site, 'www.youtube.com');
        await page.getByRole('button', { name: 'Discard sign-in' }).click();
        await use.waitFor({ state: 'hidden' });
        navigate('www.youtube.com');
        assert.equal(await page.locator('.bw-page:not([hidden]) iframe').count(), 0);
        for (const ws of sockets.clients) ws.send(JSON.stringify({ youtubeVideo: 'M7lc1UVf-VE' }));
        const player = page.locator('iframe.bw-player');
        await player.waitFor();
        assert.ok(!await sign.isVisible());
        assert.equal(await player.count(), 1);
        assert.equal(await player.getAttribute('src'), 'https://www.youtube-nocookie.com/embed/M7lc1UVf-VE');
        assert.ok(await player.evaluate(f => f.hasAttribute('credentialless') && f.allowFullscreen &&
            f.referrerPolicy === 'strict-origin-when-cross-origin'));
        assert.equal(await address.inputValue(), 'https://www.youtube.com/watch?v=M7lc1UVf-VE');
        await page.getByRole('button', { name: 'SoA-Codex', exact: true }).click();
        await select('YouTube');
        assert.equal(await page.evaluate(() => qa.selectedId), youtubePage);
        assert.ok(await player.isVisible());
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        await screen.waitFor();
        assert.equal(await player.count(), 0);
        await address.fill('youtu.be/M7lc1UVf-VE?t=42&si=ignore');
        await address.press('Enter');
        await player.waitFor();
        assert.equal(await player.getAttribute('src'), 'https://www.youtube-nocookie.com/embed/M7lc1UVf-VE?start=42');
        assert.equal(await page.evaluate(() => opens), 0);
        await page.getByRole('button', { name: 'Close YouTube web tab' }).click();
        await select('Claude');
        console.log('PASS: YouTube browser, player, Back, terminal switch and direct video stay in one tab.');

        const remote = await page.evaluate(async () => {
            const { mountLogin } = await import('/assets/chatLogin.js');
            const node = document.createElement('div');
            node.innerHTML = '<textarea class="bw-chat-key"></textarea>';
            const initial = window.open;
            const calls = [], endpoints = [];
            window.open = (...args) => calls.push(args);
            try {
                const login = mountLogin({
                    node, title: 'Claude', site: 'claude.ai', signal: new AbortController().signal,
                    endpoint(action) {
                        endpoints.push(action);
                        return 'https://remote.example/preview/6092/' + action + '?t=qa-pair';
                    },
                });
                login.onHost('accounts.google.com');
                const offer = node.querySelector('.bw-login');
                const before = calls.length;
                offer.querySelector('button').click();
                return { local: login.available, visible: !offer.hidden, before, calls, endpoints };
            } finally { window.open = initial; }
        });
        assert.deepEqual(remote, {
            local: false, visible: true, before: 0,
            calls: [['https://claude.ai/', '_blank', 'noopener,noreferrer']], endpoints: ['start'],
        });
        console.log('PASS: remote sign-in opens only the provider homepage on request and never calls the Mac helper.');

        await page.getByRole('textbox', { name: 'Web address' }).fill('javascript:alert(1)');
        await page.getByRole('button', { name: 'Go', exact: true }).click();
        assert.match(await page.locator('.bw-status').innerText(), /http or https/);
        await page.evaluate(() => { window.terminalKeys = 0; });
        await page.getByRole('textbox', { name: 'Web address' }).fill('5173');
        await page.getByRole('textbox', { name: 'Web address' }).press('a');
        assert.equal(await page.evaluate(() => window.terminalKeys), 0);
        assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('qa-pair'));
        assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('qa-unlock'));
        await select(':5173');
        await page.screenshot({ path: path.join(output, 'desktop-dark.png') });
        assert.equal(await page.locator('#tabs .bw-tab').count(), 3);
        assert.equal(await page.locator('#toggle-web').count(), 0);
        await page.setViewportSize({ width: 760, height: 480 });
        const terminal = await page.locator('#terms').boundingBox();
        const panel = await page.locator('.bw-panel').boundingBox();
        assert.deepEqual(panel, terminal);
        assert.ok(panel.width <= 760);
        await page.locator('#toggle-more').click();
        for (const id of ['toggle-camera', 'toggle-voice', 'toggle-theme']) {
            const row = page.locator('#more-menu #' + id);
            assert.ok(await row.isVisible());
            assert.equal(await row.evaluate(el => getComputedStyle(el, '::before').content), 'none');
            assert.ok(await row.locator('svg').isVisible());
        }
        const menu = await page.locator('#more-menu').boundingBox();
        assert.ok(menu.y + menu.height <= 480);
        await page.keyboard.press('Escape');
        assert.ok(!await page.locator('#more-menu').isVisible());
        await page.screenshot({ path: path.join(output, 'narrow-dark.png') });
        await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; document.documentElement.dataset.ui = 'macos27'; });
        await page.screenshot({ path: path.join(output, 'narrow-light-macos.png') });
        console.log('PASS: keyboard isolation, URL validation, credential-free bookmarks, shared strip, full tab layout and overflow menu.');

        await titleTab('Claude').dblclick();
        await nameInput.waitFor({ timeout: 2500 });
        await nameInput.fill('Design notes');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        assert.ok(await titleTab('Design notes').isVisible());
        await page.reload();
        await page.waitForFunction(() => !!window.qa);
        await titleTab('Design notes').click({ button: 'right' });
        assert.equal(await nameInput.inputValue(), 'Design notes');
        await nameInput.fill(' ');
        await nameInput.press('Enter');
        await titleTab('Claude').waitFor();
        console.log('PASS: manual names survive page reload and clearing restores automatic names.');
        assert.equal(await page.locator('.bw-frame').count(), 0);
        assert.ok(await page.locator('#terms').isVisible());
        await select(':5174');
        assert.equal(await page.locator('#tabs .bw-tab').count(), 3);
        await page.getByRole('button', { name: 'Close Claude web tab', exact: true }).click();
        assert.equal(await page.locator('#tabs .bw-tab').count(), 2);
        await page.getByRole('button', { name: 'Close :5173 web tab', exact: true }).click();
        await page.getByRole('button', { name: 'Close :5174 web tab', exact: true }).click();

        await newWeb();
        await page.getByRole('button', { name: 'Open ChatGPT', exact: true }).click();
        await screen.waitFor();
        await newWeb();
        await address.fill('chatgpt.com');
        await address.press('Enter');
        await screen.waitFor();
        await titleTab('ChatGPT 2').dblclick();
        await nameInput.fill('Writing');
        await nameInput.press('Enter');
        const savedIds = await page.evaluate(() => qa.pages.map(p => p.id));
        assert.equal(savedIds.length, 2);
        await page.reload();
        await page.waitForFunction(() => !!window.qa);
        assert.deepEqual(await page.evaluate(() => qa.pages.map(p => p.id)), savedIds);
        assert.equal(await page.evaluate(() => qa.active), savedIds[1]);
        await select('Writing');
        await screen.waitFor();
        await select('ChatGPT');
        await screen.waitFor();
        assert.equal(await page.locator('.bw-chat').count(), 2);
        await page.getByRole('button', { name: 'Close Writing web tab' }).click();
        await page.getByRole('button', { name: 'Close ChatGPT web tab' }).click();
        console.log('PASS: two ChatGPT tabs with the same URL restore with their own IDs and names.');

        await page.evaluate(() => {
            window.nativeEvents = [];
            window.webkit = { messageHandlers: { soaBrowser: { postMessage: msg => nativeEvents.push(msg) } } };
            qa.show('https://chatgpt.com/?token=discard');
        });
        await page.waitForFunction(() => nativeEvents.at(-1)?.action === 'place');
        const firstPage = await page.evaluate(() => nativeEvents[0]);
        assert.equal(firstPage.action, 'create');
        assert.equal(firstPage.url, 'https://chatgpt.com/');
        assert.equal(await page.locator('.bw-chat-screen, .bw-frame, .bw-signin:visible').count(), 0);
        await page.locator('#new-tab').click();
        await page.waitForFunction(() => nativeEvents.at(-1)?.action === 'hide');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => nativeEvents.at(-1)?.action === 'place');
        await page.evaluate(() => qa.show('https://claude.ai/'));
        await page.waitForFunction(id => nativeEvents.at(-1)?.action === 'place' && nativeEvents.at(-1).id !== id, firstPage.id);
        await select('ChatGPT');
        await page.waitForFunction(id => nativeEvents.filter(e => e.id === id).at(-1)?.action === 'place', firstPage.id);
        assert.equal(await page.evaluate(() => nativeEvents.filter(e => e.action === 'create').length), 2);
        await page.evaluate(id => window.dispatchEvent(new CustomEvent('soa-native-state', {
            detail: { id, address: 'https://auth.openai.com/', popup: true, back: true },
        })), firstPage.id);
        assert.equal(await page.locator('.bw-address').inputValue(), 'https://auth.openai.com/');
        await page.getByRole('button', { name: 'Close popup' }).click();
        assert.equal(await page.evaluate(() => nativeEvents.at(-1).action), 'dismiss');
        await page.evaluate(id => window.dispatchEvent(new CustomEvent('soa-native-state', {
            detail: { id, error: 'Bad Request (400) from auth.openai.com.', badRequest: true },
        })), firstPage.id);
        await page.getByRole('button', { name: 'Start again at https://chatgpt.com/' }).click();
        assert.equal(await page.evaluate(() => nativeEvents.filter(e => e.action === 'navigate').at(-1).url), 'https://chatgpt.com/');
        await page.getByRole('button', { name: 'Close ChatGPT web tab' }).click();
        await page.getByRole('button', { name: 'Close Claude web tab' }).click();
        assert.equal(await page.evaluate(() => nativeEvents.filter(e => e.action === 'close').length), 2);
        assert.doesNotMatch(await page.evaluate(() => JSON.stringify(nativeEvents)), /qa-pair|qa-unlock|discard/);
        console.log('PASS: native tabs use separate pages, return space to menus and never start a stream or frame.');
        assert.ok(await page.locator('#terms').isVisible());
        assert.equal(await page.locator('#tabs .bw-tab').count(), 0);
        assert.equal(await page.locator('#tabs .tab.active').innerText(), 'SoA-Claude');
        assert.deepEqual(errors, []);
        console.log('PASS: saved tabs restore, close independently, and return to the terminal; no page errors.');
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
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
