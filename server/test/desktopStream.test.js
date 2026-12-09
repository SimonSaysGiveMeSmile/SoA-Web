const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopStream } = require('../src/desktopStream');

function socket() {
    return { readyState: 1, bufferedAmount: 0, sent: [], send(raw) { this.sent.push(JSON.parse(raw)); } };
}

function fixture(platform = 'darwin', statePath = null) {
    const children = [];
    const stream = new DesktopStream({
        platform,
        statePath,
        spawnProcess(_cmd, args) {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.args = args;
            child.kill = signal => { child.killed = signal; };
            children.push(child);
            return child;
        },
    });
    const owner = socket(), viewer = socket(), stranger = socket();
    const session = { id: 'test-session', sockets: new Set([owner, viewer]) };
    return { stream, children, owner, viewer, stranger, session };
}

test('desktop stream waits for a viewer and relays complete JPEGs only to subscribers', () => {
    const f = fixture();
    f.stream.start(f.session, f.owner);
    assert.equal(f.children.length, 0);
    f.stream.subscribe(f.session, f.viewer);
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].args.includes('Capture screen 0:none'), true);
    const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    f.children[0].stdout.emit('data', jpeg.subarray(0, 4));
    assert.equal(f.viewer.sent.filter(x => x.t === 'desktop-frame').length, 0);
    f.children[0].stdout.emit('data', jpeg.subarray(4));
    const frames = f.viewer.sent.filter(x => x.t === 'desktop-frame');
    assert.equal(frames.length, 1);
    assert.deepEqual(Buffer.from(frames[0].d.data, 'base64'), jpeg);
    assert.equal(f.owner.sent.filter(x => x.t === 'desktop-frame').length, 0);
    assert.equal(f.stranger.sent.length, 0);
});

test('desktop stream drops slow frames, releases idle capture, and survives desktop disconnect', () => {
    const f = fixture();
    f.stream.start(f.session, f.owner);
    f.stream.subscribe(f.session, f.viewer);
    f.viewer.bufferedAmount = 600_000;
    f.children[0].stdout.emit('data', Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]));
    assert.equal(f.viewer.sent.filter(x => x.t === 'desktop-frame').length, 0);
    f.stream.disconnect(f.session, f.owner);
    assert.equal(f.children[0].killed, undefined);
    assert.equal(f.stream.enabled, true);
    f.stream.unsubscribe(f.viewer);
    assert.equal(f.children[0].killed, 'SIGKILL');
    assert.equal(f.stream.enabled, true);
    f.stream.subscribe(f.session, f.viewer);
    assert.equal(f.children.length, 2);
    f.stream.stop(f.session);
    assert.equal(f.children[1].killed, 'SIGKILL');
    assert.equal(f.stream.enabled, false);
    assert.equal(f.viewer.sent.at(-1).d.state, 'off');
});

test('desktop stream rejects other sessions and unsupported hosts', () => {
    const f = fixture();
    f.stream.start(f.session, f.owner);
    const other = { id: 'other-session', sockets: new Set([f.stranger]) };
    f.stream.subscribe(other, f.stranger);
    assert.equal(f.stranger.sent.at(-1).d.state, 'off');
    const linux = fixture('linux');
    linux.stream.start(linux.session, linux.owner);
    assert.equal(linux.owner.sent.at(-1).d.state, 'error');
    assert.equal(linux.children.length, 0);
});

test('desktop stream restores local consent after daemon restart and reconnects a viewer', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-desktop-stream-'));
    const statePath = path.join(dir, 'desktop-share.json');
    try {
        const before = fixture('darwin', statePath);
        before.stream.start(before.session, before.owner);
        assert.equal(JSON.parse(fs.readFileSync(statePath)).enabled, true);
        const after = fixture('darwin', statePath);
        assert.equal(after.stream.enabled, true);
        after.stream.subscribe(after.session, after.viewer);
        assert.equal(after.children.length, 1);
        after.stream.disconnect(after.session, after.owner);
        assert.equal(after.children[0].killed, undefined);
        after.stream.restart(after.session, after.viewer);
        assert.equal(after.children[0].killed, 'SIGKILL');
        assert.equal(after.children.length, 2);
        after.stream.stop(after.session);
        assert.equal(JSON.parse(fs.readFileSync(statePath)).enabled, false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('desktop stream follows a restored primary session ID', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-desktop-rebind-'));
    const statePath = path.join(dir, 'desktop-share.json');
    try {
        const f = fixture('darwin', statePath);
        f.stream.start(f.session, f.owner);
        const restored = { id: 'restored-primary', sockets: new Set([f.viewer]) };
        f.stream.rebindToRestoredSession(restored);
        assert.equal(JSON.parse(fs.readFileSync(statePath)).sessionId, restored.id);
        f.stream.subscribe(f.session, f.owner);
        assert.equal(f.owner.sent.at(-1).d.state, 'off');
        f.stream.subscribe(restored, f.viewer);
        assert.equal(f.children.length, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
