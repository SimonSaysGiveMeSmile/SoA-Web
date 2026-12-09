// Long dictation on the phone ran off the right edge instead of wrapping.
//
// The companion never declared a viewport. It adopted the desktop's grid
// (~95 columns) and shrank its font to fit, but never below a 12px floor,
// which on a phone is ~50 columns. Claude's prompt box wraps at the PTY's
// width, so a long dictated sentence wrapped at 95 and every row ran ~45
// columns past the phone's right edge. These tests rebuild that path: the
// phone (web/public/m/sizeClaim.js), the daemon's sizing rule
// (termGeometry.js), and the wrap the agent does at the PTY's width.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const termGeometry = require('../src/termGeometry');

const root = path.resolve(__dirname, '../../web/public/m');
const asModule = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const claimModule = import(asModule(fs.readFileSync(path.join(root, 'sizeClaim.js'), 'utf8')));

const TAB = 3;
const DESKTOP = { cols: 95, rows: 40 };
const PHONE_COLS = 50;   // 362 px of text at 12px Menlo (0.6 em advance)
const DICTATION = 'so I was thinking that we should probably refactor the whole mobile '
    + 'keyboard strip because when I dictate for a really long time the text never '
    + 'wraps onto a new line and it keeps going further and further to the right';

// A tiny daemon: sockets carry `_viewport`, a term-resize sets it, and the
// tab's grid is whatever termGeometry agrees on (index.js syncTabGeometry).
function rig(claimOpts = {}) {
    const desktop = { readyState: 1, _viewport: { ...DESKTOP, hidden: false } };
    const phone = { readyState: 1, _viewport: null };
    let grid = { ...DESKTOP };
    const sent = [];
    let clock = 0;
    const sync = () => {
        const size = termGeometry.agreedSize(termGeometry.liveViewports([desktop, phone]));
        if (size) grid = size;
        return grid;
    };
    return claimModule.then(({ PhoneSizeClaim }) => {
        const claim = new PhoneSizeClaim({
            now: () => clock,
            send: d => {
                sent.push(d);
                const vp = termGeometry.normalizeViewport(d.cols, d.rows, d.hidden === true);
                if (vp) phone._viewport = vp;
                const g = sync();
                claim.observe(d.id, g.cols, g.rows);   // the term-size echo
            },
            ...claimOpts,
        });
        claim.observe(TAB, grid.cols, grid.rows);      // the snapshot
        return {
            claim, desktop, phone, sent,
            grid: () => grid,
            sync,
            advance: ms => { clock += ms; },
        };
    });
}

// What the agent draws at `cols`: its prompt box breaks the line every `cols`
// characters, which is all a terminal can do with a row that is too long.
async function render(cols, text) {
    const line = '> ' + text;
    const rows = [];
    for (let i = 0; i < line.length; i += cols) rows.push(line.slice(i, i + cols));
    return rows;
}
const widest = rows => Math.max(...rows.map(r => r.length));

test('reproduces the bug: a phone that never claims draws past its right edge', async () => {
    const r = await rig();
    // Dictation goes in, but the old companion declared nothing.
    const rows = await render(r.grid().cols, DICTATION);
    assert.equal(r.grid().cols, DESKTOP.cols);
    assert.ok(widest(rows) > PHONE_COLS,
        `rows run to ${widest(rows)} columns on a ${PHONE_COLS}-column phone`);
});

test('typing on the phone narrows the grid, so the dictation wraps on screen', async () => {
    const r = await rig();
    for (const word of DICTATION.split(' ')) r.claim.activity(TAB, PHONE_COLS);
    assert.deepEqual(r.grid(), { cols: PHONE_COLS, rows: DESKTOP.rows });
    assert.equal(r.sent.length, 1, 'one claim, not one per dictated word');
    const rows = await render(r.grid().cols, DICTATION);
    assert.ok(rows.length > 3, 'the sentence moved down onto new lines');
    assert.ok(widest(rows) <= PHONE_COLS, `widest row ${widest(rows)} fits ${PHONE_COLS}`);
});

test('a phone that is only watching never narrows the desktop', async () => {
    const r = await rig();
    r.advance(10 * 60 * 1000);
    r.claim.tick();
    assert.equal(r.sent.length, 0);
    assert.equal(r.phone._viewport, null);
    assert.deepEqual(r.sync(), DESKTOP);
});

test('after 90 s without input the phone hands the width back', async () => {
    const r = await rig();
    r.claim.activity(TAB, PHONE_COLS);
    r.advance(60 * 1000); r.claim.tick();
    assert.equal(r.grid().cols, PHONE_COLS, 'still typing range');
    r.advance(31 * 1000); r.claim.tick();
    assert.equal(r.claim.claiming, false);
    assert.deepEqual(r.grid(), DESKTOP);
    assert.equal(r.phone._viewport.hidden, true);
});

test('released with the desktop idle too, the grid returns to the desktop width', async () => {
    // Everyone hidden → the daemon counts every viewport again. The phone must
    // have handed back the old grid, not left its own width behind.
    const r = await rig();
    r.claim.activity(TAB, PHONE_COLS);
    r.desktop._viewport.hidden = true;
    r.claim.release();
    assert.deepEqual(r.sync(), DESKTOP);
});

test('the page going to the background releases at once', async () => {
    const r = await rig();
    r.claim.activity(TAB, PHONE_COLS);
    r.claim.release();
    assert.deepEqual(r.grid(), DESKTOP);
    assert.equal(r.sent.at(-1).hidden, true);
});

test('a claim never widens a grid that already fits the phone', async () => {
    const r = await rig();
    r.desktop._viewport = { cols: 44, rows: 30, hidden: false };
    r.sync(); r.claim.observe(TAB, 44, 30);
    assert.equal(r.claim.activity(TAB, PHONE_COLS), false);
    assert.equal(r.sent.length, 0);
});

test('a reconnect forgets the claim, and the next keystroke makes it again', async () => {
    const r = await rig();
    r.claim.activity(TAB, PHONE_COLS);
    r.claim.reset();                    // new socket: the daemon has no viewport for it
    r.phone._viewport = null; r.sync(); r.claim.observe(TAB, DESKTOP.cols, DESKTOP.rows);
    assert.equal(r.claim.activity(TAB, PHONE_COLS), true);
    assert.equal(r.grid().cols, PHONE_COLS);
});

test('switching tabs while typing claims the new tab too, and release frees both', async () => {
    const r = await rig();
    r.claim.observe(7, DESKTOP.cols, DESKTOP.rows);
    r.claim.activity(TAB, PHONE_COLS);
    r.claim.activity(7, PHONE_COLS);
    assert.deepEqual(r.sent.map(d => [d.id, d.cols, d.hidden]), [[TAB, 50, false], [7, 50, false]]);
    r.claim.release();
    assert.deepEqual(r.sent.slice(2).map(d => [d.id, d.cols, d.hidden]), [[TAB, 95, true], [7, 95, true]]);
});

test('colsThatFit: readable columns for the phone width', async () => {
    const { colsThatFit, MIN_CLAIM_COLS } = await claimModule;
    assert.equal(colsThatFit(362, 0.6, 12), 50);
    assert.equal(colsThatFit(100, 0.6, 12), MIN_CLAIM_COLS, 'never absurdly narrow');
    assert.equal(colsThatFit(0, 0.6, 12), 0);
});

test('the companion claims on keyboard input and on chat send', () => {
    const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
    assert.match(app, /import \{ PhoneSizeClaim, colsThatFit \} from '\.\/sizeClaim\.js'/);
    const kbd = app.slice(app.indexOf('this.kbd = new VirtualKeyboard'), app.indexOf('this.kbd = new VirtualKeyboard') + 600);
    assert.match(kbd, /this\._claimSize\(\)/, 'keyboard / dictation input claims');
    const chat = app.slice(app.search(/_sendChat\(\) \{/), app.search(/_sendChat\(\) \{/) + 1600);
    assert.match(chat, /this\._claimSize\(\)/, 'chat send claims before typing into the PTY');
    assert.match(app, /case 'hello':\s+this\._sizeClaim\.reset\(\)/);
    assert.match(app, /this\._sizeClaim\.observe\(msg\.d\.id, msg\.d\.cols, msg\.d\.rows\)/);
});
