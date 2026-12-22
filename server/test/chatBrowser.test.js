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
