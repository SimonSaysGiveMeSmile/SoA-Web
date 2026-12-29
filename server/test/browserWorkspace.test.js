const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../web/public/assets/browserWorkspace.js'), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
function api(saved = null, cfg = {}) {
    let record;
    const context = { URL, URLSearchParams, AbortController, window: { __SOA_WEB__: cfg }, location: { origin: 'https://dashboard.example' },
        localStorage: { getItem: () => saved, setItem: (key, value) => { record = { key, value }; } } };
    const result = vm.runInNewContext(source + '\n({ resolveTarget, savedTarget, previewUrl, BrowserWorkspace });', context);
    return { ...result, record: () => record };
}

test('web workspace routes localhost paths and query strings through the connected computer', () => {
    const { resolveTarget, previewUrl } = api();
    const local = resolveTarget('localhost:5173/editor?q=a%20b#readme');
    assert.equal(local.path, '/preview/5173/editor?q=a%20b#readme');
    const url = new URL(previewUrl(local.path, {
        _resolvedBackend: 'https://private-vm.example.ts.net', _resolvedToken: 'test-pair', _resolvedUnlock: 'test-unlock',
    }, 'https://dashboard.example'));
    assert.equal(url.origin, 'https://private-vm.example.ts.net');
    assert.equal(url.pathname, '/preview/5173/editor');
    assert.equal(url.searchParams.get('t'), 'test-pair');
    assert.equal(url.searchParams.get('u'), 'test-unlock');
    assert.equal(url.searchParams.get('q'), 'a b');
    assert.equal(url.hash, '#readme');
    assert.equal(resolveTarget('5173').path, '/preview/5173/');
});

test('web workspace rejects executable URLs, invalid ports and credentials in addresses', () => {
    const { resolveTarget } = api();
    for (const value of ['javascript:alert(1)', 'data:text/html,test', 'file:///tmp/test', 'ftp://example.com',
        'https://name:password@example.com', '0', '65536', 'http://localhost:99999', '']) {
        assert.throws(() => resolveTarget(value), undefined, value);
    }
});

test('agent sites select the in-tab browser only for trusted HTTPS hosts', () => {
    const { resolveTarget } = api();
    for (const url of ['https://chatgpt.com/c/test', 'https://claude.ai/chat/test', 'https://gemini.google.com/app']) {
        assert.equal(resolveTarget(url).agent, true);
    }
    for (const other of ['https://chatgpt.com.evil.example/', 'https://unrelated.chatgpt.com/', 'https://chatgpt.com:444/']) {
        assert.equal(resolveTarget(other).agent, false);
    }
    assert.equal(resolveTarget('http://chatgpt.com/').target, 'https://chatgpt.com/');
    assert.doesNotMatch(source, /requires its own browser window|if \(this.navigate\(site.url\)\) this.openWindow/);
    assert.equal(resolveTarget('example.com').target, 'https://example.com/');
});

test('saved bookmarks drop pairing and login secrets but preserve normal page state', () => {
    const { savedTarget } = api();
    const url = new URL(savedTarget('https://example.com/editor?q=keep&t=pair&u=unlock&backend=vm&code=oauth&access_token=secret#token=secret'));
    assert.equal(url.search, '?q=keep');
    assert.equal(url.hash, '');
});

test('chat callbacks are never reopened as bookmarks with expired or missing sign-in state', () => {
    const { resolveTarget, savedTarget } = api();
    for (const [raw, home] of [
        ['https://chatgpt.com/api/auth/callback/openai?code=used&state=old', 'https://chatgpt.com/'],
        ['https://chat.openai.com/auth/callback?error=expired', 'https://chatgpt.com/'],
        ['https://claude.ai/oauth/callback?code=old', 'https://claude.ai/'],
        ['https://gemini.google.com/auth/callback', 'https://gemini.google.com/'],
    ]) {
        assert.equal(resolveTarget(raw).target, home);
        assert.equal(savedTarget(raw), home);
    }
    assert.equal(savedTarget('https://example.com/auth/callback?welcome=1'), 'https://example.com/auth/callback?welcome=1');
    assert.equal(savedTarget('https://claude.ai/chat/thread#auth'), 'https://claude.ai/chat/thread#auth');
});

test('restored web pages are bounded, validated and scoped to each connected computer', () => {
    const a = api(JSON.stringify({ pages: [{ target: 'javascript:bad' }, { target: 'https://claude.ai/chat/a' },
        { target: 'https://claude.ai/chat/a' }, { target: '5173' }], activeIndex: 1 }), { _resolvedBackend: 'https://one.ts.net' });
    const workspace = new a.BrowserWorkspace({});
    assert.equal(workspace.pages.length, 2);
    assert.equal(workspace.pages[1].id, workspace.active);
    workspace.save();
    assert.equal(a.record().key, 'soa_web_pages:v1:https://one.ts.net');
    const b = api(null, { _resolvedBackend: 'https://two.ts.net' });
    new b.BrowserWorkspace({}).save();
    assert.notEqual(a.record().key, b.record().key);
    const rows = Array.from({ length: 40 }, (_, i) => ({ target: `https://example.com/${i}` }));
    assert.equal(new (api(JSON.stringify({ pages: rows })).BrowserWorkspace)({}).pages.length, 16);
});

test('a second chat opens and restores independently even with the same launch address', () => {
    for (const target of ['https://chatgpt.com/', 'https://chatgpt.com/c/test', 'https://claude.ai/', 'https://gemini.google.com/']) {
        const a = api();
        const web = new a.BrowserWorkspace({ _syncTabsUI() {} });
        web.select = id => { web.active = id; };
        web.show(target);
        const first = web.current;
        first.customTitle = 'Planning';
        web.show();
        const blank = web.current;
        web.navigate(target);
        assert.equal(web.current, blank, target + ' should open in the new Web tab');
        assert.notEqual(web.current.id, first.id);
        web.current.customTitle = 'Review';
        web.show(target);
        assert.equal(web.pages.length, 3);
        web.close(web.current.id);
        web.save();
        const saved = JSON.parse(a.record().value);
        saved.pages.push({ ...saved.pages[0], target: 'https://chatgpt.com/c/duplicate-id' });
        const restored = new (api(JSON.stringify(saved)).BrowserWorkspace)({});
        assert.equal(restored.pages.length, 2);
        assert.equal(restored.pages[0].customTitle, 'Planning');
        assert.equal(restored.current.id, blank.id);
        assert.equal(restored.current.customTitle, 'Review');
    }
});

test('ordinary web addresses and previews still reuse tabs and chat tabs respect the workspace limit', () => {
    const web = new (api().BrowserWorkspace)({ _syncTabsUI() {} });
    web.select = id => { web.active = id; };
    let message;
    web.message = text => { message = text; };
    for (const target of ['5173', 'https://example.com/', 'https://www.youtube.com/']) {
        web.show(target);
        const original = web.current;
        web.show();
        web.navigate(target);
        assert.equal(web.current, original);
        web.show(target);
        assert.equal(web.current, original);
    }
    assert.equal(web.pages.length, 3);
    for (let i = 0; i < 14; i++) web.show('https://chatgpt.com/');
    assert.equal(web.pages.length, 16);
    assert.match(message, /16 open/);
});

test('focusing a companion window preserves its current conversation and removes opener access', () => {
    const { BrowserWorkspace } = api();
    const workspace = new BrowserWorkspace({});
    const page = { id: 'web-test-1234', target: 'https://claude.ai/' };
    let opens = 0, focuses = 0;
    const handle = { closed: false, opener: {}, location: { href: 'about:blank' }, focus() { focuses++; } };
    const ctx = vm.runInNewContext(source + '\n({ BrowserWorkspace });', {
        URL, window: { open() { opens++; return handle; } }, location: { origin: 'https://dashboard.example' },
    });
    workspace.message = () => {};
    ctx.BrowserWorkspace.prototype.openWindow.call(workspace, page);
    assert.equal(handle.opener, null);
    assert.equal(handle.location.href, 'https://claude.ai/');
    handle.location.href = 'https://claude.ai/chat/in-progress';
    ctx.BrowserWorkspace.prototype.openWindow.call(workspace, page);
    assert.equal(handle.location.href, 'https://claude.ai/chat/in-progress');
    assert.equal(opens, 1);
    assert.equal(focuses, 2);
});

test('a blocked popup reports an actionable error', () => {
    const { BrowserWorkspace } = api();
    const workspace = new BrowserWorkspace({});
    let message;
    workspace.message = text => { message = text; };
    const ctx = vm.runInNewContext(source + '\n({ BrowserWorkspace });', {
        URL, window: { open() { return null; } }, location: { origin: 'https://dashboard.example' },
    });
    ctx.BrowserWorkspace.prototype.openWindow.call(workspace, { id: 'web-test-1234', target: 'https://chatgpt.com/' });
    assert.match(message, /Allow pop-ups/);
});

test('an empty web tab is temporary and cannot overwrite existing saved pages', () => {
    const a = api(JSON.stringify({ pages: [{ target: '5173' }], expanded: true }));
    const web = new a.BrowserWorkspace({});
    web.pages.push({ id: 'web-new-00001', target: '' });
    web.active = web.pages[1].id;
    web.save();
    const record = JSON.parse(a.record().value);
    assert.deepEqual(record.pages, [{ id: web.pages[0].id, target: '5173' }]);
    assert.equal(record.activeIndex, 0);
    assert.equal(web.selectedId, null);
    web.visible = true;
    assert.equal(web.selectedId, web.active);
});

test('closing an inactive web page leaves the CLI or current web page selected', () => {
    const a = api(JSON.stringify({ pages: [{ target: '5173' }, { target: '5174' }, { target: '5175' }] }));
    let updates = 0;
    const web = new a.BrowserWorkspace({ _syncTabsUI() { updates++; } });
    web.close(web.pages[2].id);
    assert.equal(web.selectedId, null);
    web.visible = true;
    const first = web.active;
    web.close(web.pages[1].id);
    assert.equal(web.selectedId, first);
    assert.equal(updates, 2);
});

test('bare YouTube names, saved broken hosts and searches use YouTube browsing', () => {
    const { resolveTarget, BrowserWorkspace } = api(JSON.stringify({ pages: [{ target: 'https://youtube/' }] }));
    for (const name of ['YouTube', 'youtube.com', 'YT', 'https://youtube/', 'http://m.youtube.com/']) {
        const info = resolveTarget(name);
        assert.equal(info.target, 'https://www.youtube.com/');
        assert.equal(info.youtube, true);
        assert.equal(info.agent, false);
    }
    assert.equal(new BrowserWorkspace({}).current.target, 'https://www.youtube.com/');
    const query = new URL(resolveTarget('youtube café & jazz').target);
    assert.equal(query.pathname, '/results');
    assert.equal(query.searchParams.get('search_query'), 'café & jazz');
    for (const other of ['youtube.example.com', 'www.youtube.com.evil.example', 'youtube.com:444', 'youtube.com:8443']) {
        assert.ok(!resolveTarget('https://' + other).youtube);
    }
});

test('YouTube links use validated player IDs, preserve timestamps and discard tracking or login data', () => {
    const { resolveTarget, savedTarget } = api();
    for (const url of ['youtu.be/M7lc1UVf-VE?t=1m15s&si=abc', 'youtube.com/watch?v=M7lc1UVf-VE&t=75&u=drop',
        'm.youtube.com/shorts/M7lc1UVf-VE#t=75s', 'www.youtube.com/live/M7lc1UVf-VE?start=75',
        'https://www.youtube-nocookie.com/embed/M7lc1UVf-VE?start=75&token=discard']) {
        const info = resolveTarget(url);
        assert.equal(info.player, 'https://www.youtube-nocookie.com/embed/M7lc1UVf-VE?start=75');
        assert.equal(resolveTarget(savedTarget(url)).player, info.player);
        assert.doesNotMatch(info.target, /drop|abc|discard/);
    }
    for (const url of ['youtube.com/watch?v=broken', 'youtube.com/embed/evil%2Fexample', 'https://example.com/watch?v=M7lc1UVf-VE']) {
        assert.ok(!resolveTarget(url).player);
    }
    assert.throws(() => resolveTarget('https://user@youtube.com/watch?v=M7lc1UVf-VE'));
});

test('only explicit web names are saved, cleaned, and restored with each tab', () => {
    const api1 = api(JSON.stringify({ pages: [
        { target: 'https://chatgpt.com/c/example', customTitle: '  Plan\n\u202Eone ' },
        { target: 'https://chatgpt.com/c/other', customTitle: { invalid: true } },
        { target: '5173', customTitle: 'A'.repeat(500) },
    ] }));
    const workspace = new api1.BrowserWorkspace({});
    const [one, two, local] = workspace.pages;
    assert.equal(one.customTitle, 'Plan one');
    assert.equal(local.customTitle.length, 64);
    one.autoTitle = 'Private chat';
    two.autoTitle = 'Second private chat';
    assert.equal(workspace.finderItem(one).title, 'Plan one');
    assert.match(workspace.finderItem(one).extra, /ChatGPT Private chat/);
    assert.equal(workspace.finderItem(two).title, 'Second private chat');
    workspace.save();
    const saved = JSON.parse(api1.record().value);
    assert.equal(saved.pages[0].customTitle, 'Plan one');
    assert.equal('customTitle' in saved.pages[1], false);
    assert.doesNotMatch(api1.record().value, /private chat/i);
});
