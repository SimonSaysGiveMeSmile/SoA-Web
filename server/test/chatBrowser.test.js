const test = require('node:test');
const assert = require('node:assert/strict');
const { chatSite, canVisit, inputCommand, ChatPage } = require('../src/chatBrowser');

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

function stream(site = 'chatgpt.com') {
    const commands = [];
    const page = Object.assign(Object.create(ChatPage.prototype), {
        started: true, site, host: site, notify() {},
        send: async (method, params) => { commands.push([method, params]); },
    });
    const calls = method => commands.filter(([name]) => name === method).map(([, params]) => params);
    return { page, calls };
}

test('Retina refinement leaves layout and input in CSS pixels and scroll switches back to smaller frames', async () => {
    const { page, calls } = stream();
    const view = { width: 1400, height: 830, dpr: 2 };
    await page.setView(view);
    await page.setView(view);
    const casts = () => calls('Page.startScreencast');
    assert.equal(casts().length, 1);
    assert.equal(casts()[0].maxWidth, 1440);
    await page.onEvent('Page.screencastFrame', { sessionId: 1, data: 'AQ==' });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(casts().at(-1).maxWidth, 2800);
    assert.equal(casts().at(-1).maxHeight, 1660);
    assert.ok(casts().at(-1).quality > casts()[0].quality);
    await page.input({ type: 'pointer', action: 'mouseWheel', x: 124, y: 319, dy: 12 });
    await page.switching;
    assert.deepEqual(casts().at(-1), casts()[0]);
    assert.equal(calls('Input.dispatchMouseEvent')[0].y, 319);
    assert.deepEqual(calls('Emulation.setDeviceMetricsOverride'), [
        { width: 1400, height: 830, deviceScaleFactor: 2, mobile: false },
    ]);
    // Even a scroll at the edge of the page (no repaint) must settle.
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(casts().at(-1).maxWidth, 2800);
    await page.setView(null);
});

test('density changes are bounded and a paused or closed page cannot restart its stream', async () => {
    const { page, calls } = stream();
    await page.setView({ width: 900, height: 600 });
    await page.setView({ width: 900, height: 600, dpr: 2 });
    await page.setView({ width: 90000, height: 60000, dpr: 1e9 });
    const metrics = calls('Emulation.setDeviceMetricsOverride');
    assert.deepEqual(metrics.slice(0, 2).map(m => m.deviceScaleFactor), [1, 2]);
    const { width, height, deviceScaleFactor } = metrics[2];
    assert.ok(width * height * deviceScaleFactor ** 2 <= 5_000_001);
    page.frameActivity();
    await page.setView(null);
    page.changeQuality(true);
    assert.equal(calls('Page.startScreencast').length, 3);
    await page.setView({ width: 700, height: 500, dpr: 3 });
    page.frameActivity();
    page.close();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls('Page.startScreencast').length, 4);
});

test('YouTube results freeze behind playback and resume for Back, chat and sign-in remain live', async () => {
    for (const [site, host, expected] of [
        ['www.youtube.com', 'www.youtube.com', ['frozen', 'active']],
        ['www.youtube.com', 'accounts.google.com', []],
        ['chatgpt.com', 'chatgpt.com', []],
    ]) {
        const { page, calls } = stream(site);
        page.host = host;
        await page.setView({ width: 1280, height: 720 });
        await page.setView(null);
        await page.setView({ width: 1280, height: 720 });
        assert.deepEqual(calls('Page.setWebLifecycleState').map(m => m.state), expected);
        assert.equal(page.casting, true);
    }
});

test('identical frames are acknowledged but only sent once, including a fresh frame after resume', async () => {
    const { page, calls } = stream();
    const images = [];
    page.notify = data => { if (Buffer.isBuffer(data)) images.push(data[0]); };
    const frame = () => page.onEvent('Page.screencastFrame', { sessionId: 9, data: 'AQ==' });
    const view = { width: 720, height: 480, dpr: 1 };
    await page.setView(view);
    await frame();
    await frame();
    await page.setView(null);
    await frame();
    await page.setView(view);
    await frame();
    assert.deepEqual(images, [1, 1]);
    assert.equal(calls('Page.screencastFrameAck').length, 4);
    page.close();
});

test('chat names come from the current top-level provider context and replay on resume', async () => {
    const { EventEmitter } = require('node:events');
    const worlds = [];
    const browser = Object.assign(new EventEmitter(), {
        async send(method, params) {
            if (method === 'Target.createTarget') return { targetId: 'ours' };
            if (method === 'Target.attachToTarget') return { sessionId: 'session' };
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: worlds.push(params) };
            return {};
        },
    });
    const events = [];
    const url = 'https://chatgpt.com/c/test';
    const page = new ChatPage(browser, url, event => events.push(event));
    const view = { width: 1100, height: 800 };
    await page.setView(view);
    const navigate = url => page.onEvent('Page.frameNavigated', { frame: { id: 'main', url } });
    const update = (payload, executionContextId = 1, name = 'soaTabTitle') =>
        page.onEvent('Runtime.bindingCalled', { name, payload, executionContextId });
    const titles = () => events.filter(m => 'title' in m).map(m => m.title);
    await page.onEvent('Page.frameNavigated', { frame: { id: 'child', parentId: 'main', url } });
    await navigate('https://accounts.google.com/');
    await navigate('https://chatgpt.com/api/auth/callback/google?code=secret');
    await update('Sign in');
    assert.deepEqual(worlds, []);
    await navigate(url);
    assert.deepEqual(worlds, [{ frameId: 'main', worldName: 'soa-title' }]);
    await update('Other frame', 42);
    await update('Wrong binding', 1, 'other');
    await update('A'.repeat(9000));
    assert.deepEqual(titles(), []);
    await update('ChatGPT');
    await update('Build  plan\nfor \u202EFriday');
    await update('Build plan for Friday');
    assert.deepEqual(titles(), ['ChatGPT', 'Build plan for Friday']);
    await page.setView(null);
    await update('Final title');
    events.length = 0;
    await page.setView(view);
    assert.deepEqual(titles(), ['Final title']);
    await update('https://chatgpt.com/c/test?token=secret');
    await update('Callback?code=secret&state=private');
    assert.doesNotMatch(JSON.stringify(events), /secret|private/);
    await update('A'.repeat(400));
    assert.equal(titles().at(-1).length, 160);
    await navigate('https://accounts.google.com/');
    events.length = 0;
    await update('Old chat');
    assert.deepEqual(titles(), []);
    await navigate(url);
    await update('Old context');
    await update('New chat', 2);
    assert.deepEqual(titles(), ['New chat']);
    page.close();
    await update('Closed', 2);
    assert.deepEqual(titles(), ['New chat']);
});

test('unsupported title observers leave the stream usable', async () => {
    const { page } = stream();
    const events = [];
    page.notify = event => events.push(event);
    page.send = async () => { throw new Error('unsupported'); };
    await page.onEvent('Page.frameNavigated', { frame: { id: 'main', url: 'https://chatgpt.com/' } });
    assert.deepEqual(events, [{ host: 'chatgpt.com' }]);
    assert.ok(!page.closed);
});
