const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const mobile = file => fs.readFileSync(path.join(__dirname, '../../web/public/m', file), 'utf8');

// Exercise the real input, key and composition listeners. No PTY or WebSocket.
function keyboard(ios = true) {
    const writes = [];
    class Element {
        constructor() { this.value = ''; this.listeners = {}; }
        addEventListener(name, cb) { this.listeners[name] = cb; }
        emit(name, data = {}) { this.listeners[name]?.({ preventDefault() {}, ...data }); }
        appendChild() {}
        setAttribute() {}
        querySelectorAll() { return []; }
        classList = { add() {}, remove() {}, toggle() {} };
    }
    const src = mobile('iosTerminal.js').replace(/^export /gm, '') + '\n' + mobile('keyboard.js').replace(/^import .*$/gm, '')
        .replace('export const keyboardMode = new KeyboardMode();', '')
        .replace('export class VirtualKeyboard', 'class VirtualKeyboard');
    const Keyboard = vm.runInNewContext(src + '\nVirtualKeyboard', {
        document: { createElement: () => new Element() }, keyboardMode: { subscribe() {} },
        setTimeout, clearTimeout, performance, Intl,
    });
    const vk = new Keyboard(new Element(), { ios, onInput: (type, d) => {
        assert.equal(type, 'term-keys');
        writes.push(d.text);
    } });
    const input = vk.input;
    const edit = (value, data, inputType = 'insertText', isComposing = false) => {
        input.value = value;
        input.emit('input', { data, inputType, isComposing });
    };
    const add = (data, type) => edit(input.value + data, data, type);
    return { writes, vk, input, add, edit };
}

test('iOS keeps provisional dictation out of the terminal and commits the corrected value once', () => {
    const { writes, input, edit } = keyboard();
    input.emit('compositionstart');
    for (const word of ['OK', 'OK, I', 'OK, I got some UI', 'OK, I got an issue'])
        edit(word, word, 'insertCompositionText', true);
    input.emit('keydown', { key: 'Enter', isComposing: true });
    assert.deepEqual(writes, []);
    input.emit('compositionend', { data: input.value });
    edit('OK, I got an issue', 'OK, I got an issue');
    input.emit('keydown', { key: 'Enter' });
    assert.deepEqual(writes, ['OK, I got an issue', '\r']);
});

test('iOS growing dictation fragments arrive as a single phrase, even without composition events', () => {
    const { writes, input, add } = keyboard();
    for (const text of ['OK', 'OK, I', 'OK, I got some', 'OK, I got some UI']) add(text);
    assert.equal(input.value, 'OK, I got some UI');
    assert.equal(writes.join(''), input.value);
    input.emit('keydown', { key: 'Enter' });
    assert.equal(writes.join(''), 'OK, I got some UI\r');
});

test('a final unmarked edit releases iOS input if compositionend is missing', () => {
    const { input, edit, writes, add } = keyboard();
    edit('hel', 'hel', 'insertCompositionText', true);
    edit('hello', 'hello');
    add('!');
    input.emit('keydown', { key: 'Enter' });
    assert.deepEqual(writes, ['hello', '!', '\r']);
});

test('the iOS backspace button removes a complete emoji from the preview', () => {
    const { input, add, vk, writes } = keyboard();
    add('hi 👋🏾');
    vk._handleMod({ kind: 'special', text: '\x7f' }, input);
    assert.equal(input.value, 'hi ');
    add('!');
    assert.equal(writes.join(''), 'hi 👋🏾\x7f!');
});

test('ordinary iOS input preserves intentional repeats, paste, backspace, and identical events', () => {
    const { writes, input, add, edit } = keyboard();
    for (const ch of 'hello hello') add(ch);
    edit('hello hello', 'o');
    add(' hello', 'insertFromPaste');
    add(' hello again', 'insertFromPaste');
    edit(input.value.slice(0,-1), null, 'deleteContentBackward');
    assert.equal(writes.join(''), 'hello hello hello hello again\x7f');
});

test('iOS composing with the modifier bar and cancelling do not duplicate input', () => {
    const { writes, vk, input, edit, add } = keyboard();
    add('a');
    input.emit('compositionstart');
    edit('aに', 'に', 'insertCompositionText', true);
    edit('a', '', 'deleteCompositionText', true);
    input.emit('compositionend');
    assert.deepEqual(writes, ['a']);
    input.emit('compositionstart');
    edit('a日本', '日本', 'insertCompositionText', true);
    vk._handleMod({ kind: 'hotkey', combo: 'enter' }, input);
    input.emit('compositionend');
    assert.deepEqual(writes, ['a', '日本', '\r']);
    assert.equal(input.value, '');
});

test('Android keeps streaming edits with no iOS dictation handling', () => {
    const { writes, input, edit, add } = keyboard(false);
    input.emit('compositionstart');
    edit('go', 'go', 'insertCompositionText', true);
    assert.deepEqual(writes, ['go']);
    input.emit('compositionend');
    add('go again');
    assert.equal(writes.join(''), 'gogo again');
});

const load = file => import('data:text/javascript;base64,' + Buffer.from(mobile(file)).toString('base64'));

test('saved Codex lines stop at the native grid without dropping repeated earlier prompts', async () => {
    const { TermHistory } = await load('termHistory.js');
    const rows = ['› repeat', '• first line', '  second line', '› Waiting'];
    const grid = { length: rows.length, getLine: i => ({ translateToString: () => rows[i] }) };
    const prompt = { role: 'user', text: 'repeat' };
    const pages = [
        { messages: [{ role: 'assistant', text: 'first line\nsecond line' }], hasMore: true, nextBefore: 222 },
        { messages: [prompt, prompt], hasMore: false },
    ];
    const reader = new TermHistory({ host: {}, getGrid: () => grid, notify: assert.fail,
        request: async () => ({ sessionId: 'one', agent: 'codex', ...pages.shift() }) });
    const seen = [];
    reader._prepend = messages => seen.push(...messages);
    await reader.earlier(1, 50);
    assert.deepEqual(seen, [prompt]);
    assert.equal(pages.length, 0);
});

test('a Codex-only history request cannot display Claude turns or a Claude chooser', async () => {
    const { TermHistory } = await load('termHistory.js');
    const notices = [];
    const reader = new TermHistory({ host: {}, requiredAgent: 'codex', notify: msg => notices.push(msg),
        request: async () => ({ agent: 'claude', chooseConversation: true, conversations: [{ id: 'another' }] }) });
    await reader.earlier(1, 50);
    assert.deepEqual(notices, ['No matching conversation for this tab.']);
    assert.equal(reader.session, undefined);
    assert.equal(reader.chooser, undefined);
});

test('full dashboard handles cumulative updates before xterm, including a correction and a paste', async () => {
    const { bindIOSInput } = await load('iosTerminal.js');
    const listeners = {}, parent = {};
    const el = { addEventListener(type, fn) { listeners[type] = fn; },
        parentElement: { addEventListener(type, fn, capture) { assert.ok(capture); parent[type] = fn; } } };
    let wire = '';
    function write(text) {
        for (const c of text) wire = c === '\x7f' ? wire.slice(0, -1) : wire + c;
    }
    bindIOSInput(el, write);
    const send = (data, inputType = 'insertText') => {
        let stopped = false;
        parent.input({ target: el, data, inputType, stopImmediatePropagation() { stopped = true; } });
        if (!stopped) write(data);
    };
    for (const text of ['OK','OK, I','OK, I got some','OK, I got some UI','OK, I got a layout issue']) send(text);
    assert.equal(wire, 'OK, I got a layout issue');
    send('OK, I got a layout issue again', 'insertFromPaste');
    assert.equal(wire, 'OK, I got a layout issueOK, I got a layout issue again');
    send('yes'); listeners.blur(); send('yes please');
    assert.ok(wire.endsWith('yesyes please'));
});

test('an iOS emoji replacement erases one grapheme and writes a complete character', async () => {
    const { terminalEdit } = await load('iosTerminal.js');
    assert.deepEqual(terminalEdit('hi 👏🏼', 'hi 👋🏾'), { erase: 1, insert: '👋🏾' });
});

test('terminal only loads messages on a deliberate downward drag past the oldest row', async () => {
    const { pullDistance } = await load('termHistory.js');
    const start = { x: 10, y: 200, top: 100 };
    const end = { clientX: 15, clientY: 357 };
    assert.equal(pullDistance(start, end, 0), 57);
    assert.equal(pullDistance(start, end, 33), 0);
    assert.equal(pullDistance(start, { ...end, clientX: 206 }, 0), 0);
    assert.equal(pullDistance(start, { ...end, clientY: 318 }, 0), 0);
    assert.equal(pullDistance(null, end, 0), 0);
});

test('mobile scrollback skips tool records, anchors one session and aborts when switching tabs', async () => {
    const { TermHistory } = await load('termHistory.js');
    const response = { sessionId: 'one', agent: 'codex', messages: [], nextBefore: 128, hasMore: true };
    const pages = [response, { ...response, messages: ['first'], nextBefore: 72 },
        { ...response, sessionId: 'other', messages: ['different session'] }];
    const paths = [], notices = [], added = [];
    const reader = new TermHistory({ host: {}, request: async path => { paths.push(path); return pages.shift(); },
        notify: text => notices.push(text) });
    reader._prepend = messages => { added.push(...messages); reader.node = { remove() {} }; };
    await reader.earlier(1, 50);
    await reader.earlier(1, 50);
    assert.deepEqual(added, ['first']);
    assert.deepEqual(paths, ['/api/agent-history?tab=1','/api/agent-history?tab=1&before=128','/api/agent-history?tab=1&before=72']);
    assert.equal(notices.length, 1);
    let resolve, pending;
    reader.request = (_, signal) => new Promise(done => { resolve = done; pending = signal; });
    const loading = reader.earlier(1, 81);
    reader.clear();
    assert.ok(pending.aborted);
    resolve({ ...response, messages: ['stale'] });
    await loading;
    assert.deepEqual(added, ['first']);
    assert.equal(reader.tab, null);
});
