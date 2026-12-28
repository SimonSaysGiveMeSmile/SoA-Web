#!/usr/bin/env node
// Exercise the Chrome protocol and the actual page observer without an account.
// All document requests are fulfilled locally in a disposable Chrome profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { ChromePipe, ChatPage } = require('../server/src/chatBrowser');

class SampleChat extends ChatPage {
    async onEvent(method, params) {
        if (method !== 'Fetch.requestPaused') return super.onEvent(method, params);
        const html = '<!doctype html><title>ChatGPT</title><h1>Fixture</h1>';
        return this.send('Fetch.fulfillRequest', {
            requestId: params.requestId, responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
            body: Buffer.from(html).toString('base64'),
        });
    }
}

async function run() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-test-titles-'));
    const browser = new ChromePipe(dir);
    const events = new EventEmitter();
    const page = new SampleChat(browser, 'https://chatgpt.com/c/fixture', message => {
        if (message.title) events.emit('title', message.title);
    });
    const view = { width: 960, height: 640, dpr: 1 };
    async function expectTitle(expected, action) {
        const next = once(events, 'title', { signal: AbortSignal.timeout(12000) });
        const [[title]] = await Promise.all([next, action()]);
        assert.equal(title, expected);
    }
    const evaluate = expression => page.send('Runtime.evaluate', { expression });
    try {
        await expectTitle('ChatGPT', () => page.setView(view));
        const { result } = await evaluate('typeof window.soaTabTitle');
        assert.equal(result.value, 'undefined', 'the title binding must be private to the isolated world');
        await expectTitle('First chat', () => evaluate('document.title = "First chat"'));
        await expectTitle('Second chat', () => evaluate('history.pushState({}, "", "/c/second"); document.title = "Second chat"'));
        await page.setView(null);
        await expectTitle('Updated in background', () => evaluate('document.querySelector("title").firstChild.data = "Updated in background"'));
        await expectTitle('Updated in background', () => page.setView(view));
        console.log('PASS: real Chrome title changes, in-page navigation, background updates and resume.');
    } finally {
        page.close();
        if (!browser.closed) {
            const closed = once(browser, 'closed');
            browser.close();
            await closed;
        }
        fs.rmSync(dir, { recursive: true, maxRetries: 4 });
    }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
