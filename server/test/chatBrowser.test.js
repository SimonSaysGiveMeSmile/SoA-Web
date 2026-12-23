const test = require('node:test');
const assert = require('node:assert/strict');
const { chatSite, canVisit, inputCommand } = require('../src/chatBrowser');

test('only HTTPS chat sites can start a browser, with separate sign-in navigation', () => {
    assert.equal(chatSite('https://chatgpt.com/c/123'), 'chatgpt.com');
    assert.equal(chatSite('https://chat.openai.com/'), 'chatgpt.com');
    for (const url of ['https://auth.openai.com/', 'file:///etc/passwd', 'http://chatgpt.com',
        'https://name@chatgpt.com', 'https://chatgpt.com:8443', 'https://chatgpt.com.evil.com',
        'https://127.0.0.1', 'javascript:void(0)', null]) assert.equal(chatSite(url), null);
    assert.ok(canVisit('chatgpt.com', 'https://auth.openai.com/log-in'));
    assert.ok(canVisit('claude.ai', 'https://accounts.google.com/'));
    assert.ok(canVisit('gemini.google.com', 'https://gemini.google.com/app'));
    for (const url of ['https://127.0.0.1', 'https://claude.ai', 'https://accounts.google.com.attacker.example',
        'file:///tmp/example', 'chrome://settings', 'http://auth.openai.com']) assert.equal(canVisit('chatgpt.com', url), false);
});

test('only bounded keyboard, paste and pointer events can reach the page', () => {
    assert.equal(inputCommand({ type: 'text', text: '京都 🌙' })[0], 'Input.insertText');
    assert.equal(inputCommand({ type: 'pointer', action: 'mousePressed', x: 1, y: 12, button: 'left' })[1].clickCount, 1);
    assert.equal(inputCommand({ type: 'key', key: 'Enter', code: 'Enter', keyCode: 13 })[1].text, '\r');
    for (const value of [null, {type:'Runtime.evaluate'}, {type:'text',text:'x'.repeat(65537)},
        {type:'pointer',action:'mousePressed',x:-5,y:0}, {type:'key',key:'v',modifiers:4},
        {type:'key',key:'x',commands:['paste'],modifiers:2}]) assert.equal(inputCommand(value), null);
});

test('paired YouTube browsing only accepts YouTube and Google sign-in hosts', () => {
    assert.equal(chatSite('https://www.youtube.com/results?search_query=music'), 'www.youtube.com');
    assert.ok(canVisit('www.youtube.com', 'https://consent.youtube.com/'));
    assert.ok(canVisit('www.youtube.com', 'https://accounts.google.com/'));
    for (const url of ['https://youtube.com.evil.example/', 'https://127.0.0.1/', 'https://www.youtube.com:1234/',
        'https://appleid.apple.com/', 'https://chatgpt.com/', 'http://youtube.com/']) {
        assert.equal(canVisit('www.youtube.com', url), false);
    }
    assert.equal(canVisit('chatgpt.com', 'https://www.youtube.com/'), false);
});

test('YouTube full and in-page navigations hand off only the selected video to the dashboard player', async () => {
    const { ChatPage } = require('../src/chatBrowser');
    const events = [], commands = [];
    const page = Object.assign(Object.create(ChatPage.prototype), {
        main: 'main', site: 'www.youtube.com', host: 'www.youtube.com', notify: value => events.push(value),
        send: async (method, params) => {
            commands.push([method, params]);
            if (method === 'Page.getNavigationHistory') return { currentIndex: 1,
                entries: [{ id: 22, url: 'https://www.youtube.com/results?search_query=qa' }] };
        },
    });
    const url = 'https://www.youtube.com/watch?v=M7lc1UVf-VE&token=secret';
    await page.onEvent('Page.navigatedWithinDocument', { frameId: 'child', url });
    await page.onEvent('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://other.example/watch?v=M7lc1UVf-VE' });
    await page.onEvent('Page.navigatedWithinDocument', { frameId: 'main', url });
    assert.deepEqual(events, [{ youtubeVideo: 'M7lc1UVf-VE' }]);
    assert.ok(commands.some(([key, args]) => key === 'Page.navigateToHistoryEntry' && args.entryId === 22));
    await page.onEvent('Fetch.requestPaused', { frameId: 'main', requestId: 'next',
        request: { url: 'https://www.youtube.com/shorts/abcdefghijk' } });
    assert.deepEqual(events.at(-1), { youtubeVideo: 'abcdefghijk' });
    assert.equal(commands.at(-1)[0], 'Fetch.failRequest');
});
