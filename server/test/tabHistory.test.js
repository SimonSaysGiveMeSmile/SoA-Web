// Rendered history: a reload must replay what the user could scroll back to,
// not the last few seconds of a TUI's repaint churn.
//
// The properties that matter: history survives far more repaint bytes than
// any ring would hold; the snapshot is exact even while xterm is still
// parsing (unparsed bytes ride along, once, in order); colours and wrapped
// rows round-trip; modes the TUI armed are re-emitted; and off means off.

const test = require('node:test');
const assert = require('node:assert/strict');
const { TabHistory, serialize, available } = require('../src/tabHistory');
const { Terminal } = require('@xterm/headless');

const flush = (h) => new Promise(r => h.term.write('', r));
const flushTerm = (t) => new Promise(r => t.write('', r));

// Replay a snapshot into a fresh emulator and read its rows back.
async function rowsAfterReplay(snapshot, { cols = 40, rows = 6, scrollback = 5000 } = {}) {
    const t = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
    t.write('\x1bc' + snapshot);
    await flushTerm(t);
    const b = t.buffer.active;
    const out = [];
    for (let y = 0; y < b.length; y++) out.push(b.getLine(y).translateToString(true));
    return { rows: out, term: t };
}

test('the headless emulator is available in this install', () => {
    assert.equal(available, true);
});

test('history survives repaint churn that would flush any byte ring', async () => {
    const h = TabHistory.create({ cols: 40, rows: 6, lines: 5000 });
    for (let i = 1; i <= 300; i++) h.feed(`line ${i}\r\n`);
    // A TUI redrawing a 5-row panel 4,000 times: ~1 MB of cursor-up + rewrite.
    for (let k = 0; k < 9000; k++) {
        h.feed('\x1b[5A' + [1, 2, 3, 4, 5].map(n => `\x1b[2Kpanel ${n} frame ${k}`).join('\r\n') + '\r\n');
    }
    await flush(h);
    assert.ok(h.bytes > 1_000_000, `fed ${h.bytes} bytes`);
    const snap = h.snapshot();
    assert.ok(snap.length < 40_000, `snapshot is ${snap.length} bytes — rendered, not raw`);
    const { rows } = await rowsAfterReplay(snap);
    assert.equal(rows[0], 'line 1');
    // The panel's 5 cursor-ups overwrote rows 296–300, exactly as on screen.
    assert.equal(rows[294], 'line 295');
    assert.ok(rows.some(r => r === 'panel 5 frame 8999'));
    assert.ok(!rows.some(r => /frame 8998/.test(r)), 'intermediate frames are not history');
    h.dispose();
});

test('bytes xterm has not parsed yet are appended exactly once, in order', async () => {
    const h = TabHistory.create({ cols: 40, rows: 6, lines: 100 });
    h.feed('alpha\r\n');
    await flush(h);
    h.feed('beta\r\n');          // still queued: xterm parses on a later tick
    h.feed('gam');
    assert.equal(h._unparsed.length, 2);
    const snap = h.snapshot();
    assert.ok(snap.endsWith('beta\r\ngam'), 'unparsed tail rides after the serialised screen');
    const { rows } = await rowsAfterReplay(snap);
    assert.deepEqual(rows.slice(0, 3), ['alpha', 'beta', 'gam']);
    await flush(h);
    assert.equal(h._unparsed.length, 0);
    assert.ok(!h.snapshot().endsWith('beta\r\ngam'), 'once parsed, the tail is part of the screen');
    h.dispose();
});

test('colours, attributes and wrapped rows round-trip', async () => {
    const h = TabHistory.create({ cols: 10, rows: 4, lines: 100 });
    h.feed('\x1b[1;31mred\x1b[0m \x1b[48;5;27mbg\x1b[0m\r\n');
    h.feed('0123456789ABCDEF\r\n');            // wraps at 10 → two rows, one logical line
    h.feed('\x1b[38;2;1;2;3mrgb\x1b[0m\r\n');
    await flush(h);
    const snap = h.snapshot();
    assert.match(snap, /\x1b\[1;31mred/);
    assert.match(snap, /\x1b\[48;5;27mbg/);
    assert.match(snap, /\x1b\[38;2;1;2;3mrgb/);
    const { rows, term } = await rowsAfterReplay(snap, { cols: 10, rows: 4 });
    assert.equal(rows[0], 'red bg');
    assert.equal(rows[1], '0123456789');
    assert.equal(rows[2], 'ABCDEF');
    assert.equal(term.buffer.active.getLine(2).isWrapped, true, 'the continuation row is still a wrap, so it reflows');
    assert.equal(rows[3], 'rgb');
    const c = term.buffer.active.getLine(0).getCell(0);
    assert.ok(c.isBold());
    assert.equal(c.getFgColor(), 1);
    h.dispose();
});

test('the cursor, hidden cursor and armed modes are restored', async () => {
    const h = TabHistory.create({ cols: 20, rows: 4, lines: 100 });
    h.feed('prompt> \x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h');
    await flush(h);
    const snap = h.snapshot();
    assert.ok(snap.endsWith('\x1b[?1000h\x1b[?1006h\x1b[?25l') || /\x1b\[\?25l$/.test(snap));
    assert.match(snap, /\x1b\[1;9H/);           // cursor after "prompt> "
    assert.match(snap, /\x1b\[\?2004h/);
    h.feed('\x1b[?25h\x1b[?1000l\x1b[?1006l');
    await flush(h);
    const snap2 = h.snapshot();
    assert.doesNotMatch(snap2, /\x1b\[\?25l/);
    assert.doesNotMatch(snap2, /\x1b\[\?1000h/);
    h.dispose();
});

test('the alternate screen is serialised on top of the normal history', async () => {
    const h = TabHistory.create({ cols: 20, rows: 3, lines: 100 });
    h.feed('before\r\n\x1b[?1049h\x1b[Hfull-screen app');
    await flush(h);
    const snap = h.snapshot();
    assert.match(snap, /before[\s\S]*\x1b\[\?1049h[\s\S]*full-screen app/);
    const { rows, term } = await rowsAfterReplay(snap, { cols: 20, rows: 3 });
    assert.equal(term.buffer.active.type, 'alternate');
    assert.equal(rows[0], 'full-screen app');
    h.dispose();
});

test('caps: maxLines keeps the newest rows, maxBytes trims whole leading rows', async () => {
    const h = TabHistory.create({ cols: 20, rows: 3, lines: 1000 });
    for (let i = 1; i <= 200; i++) h.feed(`row ${i}\r\n`);
    await flush(h);
    const { rows } = await rowsAfterReplay(h.snapshot({ maxLines: 10 }), { cols: 20, rows: 3 });
    assert.match(rows[0], /^row 19\d$/, 'only the newest rows survive maxLines');
    assert.ok(rows.includes('row 200'));
    const small = h.snapshot({ maxBytes: 200 });
    assert.ok(small.length <= 200 + 32, `${small.length} bytes`);
    assert.doesNotMatch(small, /row 1\r/);
    assert.match(small, /row 200/);
    h.dispose();
});

test('resize reflows and disabled history is null', async () => {
    const h = TabHistory.create({ cols: 10, rows: 3, lines: 100 });
    h.feed('0123456789ABCDEF\r\n');
    await flush(h);
    h.resize(20, 3);
    await flush(h);
    const { rows } = await rowsAfterReplay(h.snapshot(), { cols: 20, rows: 3 });
    assert.equal(rows[0], '0123456789ABCDEF');
    h.dispose();
    assert.equal(h.snapshot(), '');
    assert.equal(TabHistory.create({ cols: 10, rows: 3, lines: 0 }), null);
});

test('an empty terminal is an empty snapshot, and blank rows below the prompt are not emitted', async () => {
    const t = new Terminal({ cols: 5, rows: 2, allowProposedApi: true });
    const s = serialize(t, { maxLines: Infinity, cursorHidden: false, sgrMouse: false });
    assert.match(s, /\x1b\[1;1H$/);
    assert.doesNotMatch(s, /\r\n/);
    const h = TabHistory.create({ cols: 20, rows: 24, lines: 100 });
    assert.equal(h.snapshot(), '', 'never written → nothing to replay (no REPLAY frame for an idle tab)');
    h.feed('$ ');
    await flush(h);
    assert.doesNotMatch(h.snapshot(), /\r\n/, 'one prompt row, not 24');
    h.dispose();
});
