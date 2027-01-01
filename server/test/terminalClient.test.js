const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the shipped browser class without booting Shell, a browser, or PTYs.
// These fakes control only DOM geometry, xterm's asynchronous write boundary,
// and its option-change contract; all queueing and fitting is production code.
const source = fs.readFileSync(path.join(__dirname, '../../web/public/assets/app.js'), 'utf8');
const start = source.indexOf('class TabRuntime {');
const end = source.indexOf('class Shell {', start);
assert.ok(start >= 0 && end > start, 'locate the actual TabRuntime class');
const classSource = source.slice(start, end);

function harness({ width = 1000, height = 500, cell = { width: 10, height: 20 }, scrollable = false } = {}) {
    const frames = new Map();
    const timers = new Map();
    let nextTask = 1;
    let canvasMeasurements = 0;
    let fontCell = null;

    class Element {
        constructor() {
            this.clientWidth = width;
            this.clientHeight = height;
            this.children = [];
            this.style = { setProperty(key, value) { this[key] = value; } };
            this.dataset = {};
            this.listeners = {};
            this.parts = null;
        }
        appendChild(child) { this.children.push(child); }
        getBoundingClientRect() { return { width: this.clientWidth, height: this.clientHeight }; }
        querySelector(sel) { return (this.parts && this.parts[sel]) || null; }
        addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); }
        emit(type, ev) { for (const fn of this.listeners[type] || []) fn(ev || {}); }
        remove() {}
    }

    class Terminal {
        constructor(options) {
            this.cols = 80;
            this.rows = 24;
            this.writes = []; // Writes accepted by xterm, still awaiting its parser.
            this.resizes = [];
            this.optionChanges = [];
            this.openCount = 0;
            this.resetCount = 0;
            this._core = { _renderService: { dimensions: { css: { cell } } } };
            this._buf = { viewportY: 0, baseY: 0, length: 24, getLine: () => null };
            this.scrollToBottomCount = 0;
            this.options = new Proxy({ ...options }, {
                set: (target, key, value) => {
                    // xterm 5.3 does not dispatch an event for a same-value set.
                    if (target[key] === value) return true;
                    target[key] = value;
                    this.optionChanges.push({ key, value });
                    if (key === 'fontFamily' && fontCell) this.setCell(fontCell);
                    return true;
                },
            });
        }
        loadAddon() {}
        open(container) { this.element = container; this.openCount++; }
        onRender(fn) { this.renderListener = fn; }
        render() { if (this.renderListener) this.renderListener(); }
        onScroll() {}
        // xterm's own viewport bookkeeping, reduced to the two numbers this
        // file reasons about: where the buffer ends and where you are looking.
        get buffer() { return { active: this._buf }; }
        scrollLines(n) { this._buf.viewportY = Math.max(0, Math.min(this._buf.baseY, this._buf.viewportY + n)); }
        scrollToTop() { this._buf.viewportY = 0; }
        scrollToBottom() { this._buf.viewportY = this._buf.baseY; this.scrollToBottomCount++; }
        onData() {}
        onResize(listener) { this.resizeListener = listener; }
        onTitleChange() {}
        write(data, done) { if (data) this.writes.push(data); if (done) done(); }
        reset() { this.resetCount++; }
        resize(cols, rows) {
            this.cols = cols;
            this.rows = rows;
            this.resizes.push({ cols, rows });
            if (this.resizeListener) this.resizeListener({ cols, rows });
        }
        setCell(next) { this._core._renderService.dimensions.css.cell = next; }
    }

    const context = {
        IOS: false,
        Terminal,
        FitAddon: { FitAddon: class {} },
        WebLinksAddon: { WebLinksAddon: class {} },
        el: () => new Element(),
        getSettings: () => ({ termFontSize: 14, cursorBlink: false, theme: 'dark' }),
        resolveTheme: value => value,
        xtermTheme: () => ({}),
        tr: () => 'terminal',
        maybeFocus: () => {},
        PERF: { on: false },
        LoadGuard: { high: false, frameMs: () => 16 },
        prender: () => {},
        ptime: () => {},
        window: {},
        performance: { now: () => 1000 },
        getComputedStyle: () => ({ paddingLeft: '0', paddingRight: '0', paddingTop: '0', paddingBottom: '0' }),
        // Deliberately different from renderer cell width: a glyph measurement
        // misses letter spacing and device-pixel rounding in the painted grid.
        document: { createElement: () => ({ getContext: () => ({
            measureText: () => { canvasMeasurements++; return { width: 7.5 }; },
        }) }) },
        requestAnimationFrame: fn => { const id = nextTask++; frames.set(id, fn); return id; },
        cancelAnimationFrame: id => frames.delete(id),
        setTimeout: fn => { const id = nextTask++; timers.set(id, fn); return id; },
        clearTimeout: id => timers.delete(id),
    };
    const Runtime = vm.runInNewContext(classSource + '\nTabRuntime;', context);
    const rt = new Runtime(1, 'test');
    let viewport = null;
    if (scrollable) {
        viewport = new Element();
        viewport.scrollTop = 0;
        viewport.scrollHeight = 1000;
        viewport.clientHeight = height;
        rt.gridEl.parts = { '.xterm-viewport': viewport, '.xterm-screen': new Element() };
    }
    return {
        rt,
        Runtime,
        context,
        viewport,
        get canvasMeasurements() { return canvasMeasurements; },
        get scheduledCount() { return frames.size + timers.size; },
        setFontCell: next => { fontCell = next; },
        show: (w = width, h = height) => { rt.container.clientWidth = w; rt.container.clientHeight = h; },
        drain() {
            // Run callbacks in registration order, respecting cancellations.
            for (let turns = 0; frames.size || timers.size; turns++) {
                assert.ok(turns < 20, 'bounded browser callback schedule');
                const id = Math.min(...frames.keys(), ...timers.keys());
                const queue = frames.has(id) ? frames : timers;
                const callback = queue.get(id);
                queue.delete(id);
                callback();
            }
        },
    };
}

// Check mode recovery with the real parser, not the DOM/geometry fake above.
async function parsedModes(rt) {
    const { Terminal } = await import('../../web/public/m/vendor/xterm-headless.mjs');
    const term = new Terminal({ allowProposedApi: true });
    try {
        await new Promise(resolve => term.write(rt.term.writes.join(''), resolve));
        return { mouse: term.modes.mouseTrackingMode, paste: term.modes.bracketedPasteMode, buffer: term.buffer.active.type };
    } finally { term.dispose(); }
}
const MOUSE_REPLAY = '\x1b[?1049h\x1b[?2004h\x1b[?1003h\x1b[?1006hSaved screen';

test('terminal client: Codex reconnect does not revive stale mouse tracking', async () => {
    const h = harness();
    h.rt.setAgent('codex');
    h.rt.fitNow();
    h.rt.resetReplay(MOUSE_REPLAY);
    h.drain();
    assert.deepEqual(await parsedModes(h.rt), { mouse: 'none', paste: true, buffer: 'alternate' });
    assert.ok(h.rt.term.writes.join('').includes('Saved screen'), 'history stays intact');
});

test('terminal client: late Codex metadata clears replayed mouse modes in a hidden tab', async () => {
    const h = harness({ width: 0, height: 0 });
    h.rt.adoptGrid(100, 30);
    h.rt.resetReplay(MOUSE_REPLAY);
    h.rt.setAgent('codex');
    h.drain();
    assert.equal((await parsedModes(h.rt)).mouse, 'none');
    assert.equal(h.rt.term.openCount, 0, 'recovery does not need a hidden renderer');
});

test('terminal client: Claude and generic terminal replay preserve mouse controls', async () => {
    for (const agent of ['claude', null]) {
        const h = harness();
        h.rt.setAgent(agent);
        h.rt.fitNow();
        h.rt.resetReplay(MOUSE_REPLAY);
        h.drain();
        assert.equal((await parsedModes(h.rt)).mouse, 'any');
    }
});

test('terminal client: a fresh live mouse request works after Codex replay recovery', async () => {
    const h = harness();
    h.rt.setAgent('codex');
    h.rt.fitNow();
    h.rt.resetReplay(MOUSE_REPLAY);
    h.rt.write('\x1b[?1002h\x1b[?1006h');
    h.drain();
    assert.equal((await parsedModes(h.rt)).mouse, 'drag');
    h.rt.setAgent('codex'); // A routine status poll must not undo a live request.
    h.drain();
    assert.equal((await parsedModes(h.rt)).mouse, 'drag');
    h.rt.setAgent('claude');
    h.rt.write('\x1b[?1003h');
    h.drain();
    assert.equal((await parsedModes(h.rt)).mouse, 'any');
});

test('terminal client: reconnect drops obsolete app queues and orders RIS after accepted xterm writes', () => {
    const h = harness();
    const { rt } = h;
    rt.fitNow();
    rt.write('already accepted by xterm');
    rt._flushWrites();
    rt.write('obsolete pending frame');
    rt.queueReplay('obsolete hidden history');
    assert.ok(h.scheduledCount > 0);

    rt.resetReplay('replacement snapshot');
    assert.equal(h.scheduledCount, 1, 'only the new snapshot drain remains scheduled');
    assert.equal(rt.term.resetCount, 0, 'never reset synchronously ahead of queued xterm parsing');
    assert.deepEqual(rt.term.writes, ['already accepted by xterm']);
    assert.equal(rt.flushPendingReplay(), true);
    rt.write('live after snapshot');
    h.drain();

    assert.deepEqual(rt.term.writes, [
        'already accepted by xterm',
        '\x18\x1bcreplacement snapshot',
        'live after snapshot',
    ]);
    assert.equal(rt.flushPendingReplay(), false, 'replacement reset is emitted only once');
});

test('terminal client: an empty reconnect snapshot still clears the previous screen in order', () => {
    const { rt } = harness();
    rt.fitNow();
    rt.resetReplay();
    assert.equal(rt.flushPendingReplay(), true);
    assert.deepEqual(rt.term.writes, ['\x18\x1bc']);
    assert.equal(rt.flushPendingReplay(), false);
});

test('terminal client: oversized replay is drained without discarding its beginning', () => {
    const { rt, Runtime } = harness();
    rt.fitNow();
    const data = 'FIRST MESSAGE\r\n' + 'x'.repeat(Runtime.REPLAY_CAP + 20) + '\x1b[32mlast\x1b[0m';
    rt.queueReplay(data);
    assert.equal(rt._replayLen, 0);
    assert.equal(rt.term.writes.join(''), data);
});

test('terminal client: ANSI split at the former eviction boundary is preserved', () => {
    const { rt, Runtime } = harness();
    rt.fitNow();
    const chunks = ['x'.repeat(Runtime.REPLAY_CAP - 20) + '\x1b[', '31mRED\n' + '\x1b[34mkept\x1b[0m' + 'z'.repeat(32)];
    chunks.forEach(data => rt.queueReplay(data));
    rt.flushPendingReplay();
    assert.equal(rt.term.writes.join(''), chunks.join(''));
});

test('terminal client: a never-opened tab parses in the authoritative server grid', () => {
    const h = harness({ width: 0, height: 0 });
    h.rt.adoptGrid(129, 53);
    h.rt.resetReplay('old message\r\n');
    h.rt.queueReplay('new message');
    h.drain();
    assert.equal(h.rt.term.openCount, 0);
    assert.equal(h.rt.term.cols, 129);
    assert.equal(h.rt.term.writes.join(''), '\x18\x1bcold message\r\nnew message');
});

test('terminal client: intact ANSI sequences split across small chunks are preserved byte-for-byte', () => {
    const { rt } = harness();
    rt.fitNow();
    const chunks = ['before\x1b[', '31mred\x1b[0', 'm\r\nafter'];
    chunks.forEach(chunk => rt.queueReplay(chunk));
    rt.flushPendingReplay();
    assert.deepEqual(rt.term.writes, [chunks.join('')]);
});

test('terminal client: missing renderer metrics keep replay and live output queued until fitting succeeds', () => {
    for (const cell of [null, { width: 0, height: 20 }, { width: 10, height: NaN }]) {
        const { rt } = harness({ cell });
        rt.queueReplay('history');
        rt.fitNow();
        assert.equal(rt._everFit, false);
        assert.equal(rt.flushPendingReplay(), false);
        rt.write('live');
        assert.deepEqual(rt.term.writes, []);
        assert.deepEqual(rt.term.resizes, []);

        rt.term.setCell({ width: 10, height: 20 });
        assert.equal(rt.flushPendingReplay(), true);
        assert.equal(rt._everFit, true);
        assert.deepEqual(rt.term.writes, ['historylive']);
    }
});

test('terminal client: hidden containers do not open, claim a fit, or consume replay', () => {
    const h = harness({ width: 0, height: 0 });
    const { rt } = h;
    rt.queueReplay('history');
    rt.fitNow();
    rt.write('live');
    assert.equal(rt._everFit, false);
    assert.equal(rt.term.openCount, 0);
    assert.deepEqual(rt.term.writes, []);
    assert.equal(rt.flushPendingReplay(), false);

    h.show(1000, 500);
    assert.equal(rt.flushPendingReplay(), true);
    assert.equal(rt.term.openCount, 1);
    assert.deepEqual(rt.term.writes, ['historylive']);
});

test('terminal client: dirty fonts trigger real option events once the terminal is visible', () => {
    const h = harness();
    const { rt } = h;
    rt.fitNow();
    const family = rt.term.options.fontFamily;
    rt.term.options.fontFamily = family;
    assert.equal(rt.term.optionChanges.length, 0, 'fake models xterm ignoring equal assignments');

    h.setFontCell({ width: 12.5, height: 20 });
    h.show(0, 0);
    rt.invalidateFontMetrics();
    rt.fitNow();
    assert.equal(rt.term.optionChanges.length, 0, 'defer measurement while hidden');
    assert.equal(rt._fontMetricsDirty, true);

    h.show();
    rt.fitNow();
    assert.equal(rt.term.optionChanges.length, 2, 'change the option then restore the original');
    assert.ok(rt.term.optionChanges.every(change => change.key === 'fontFamily'));
    assert.notEqual(rt.term.optionChanges[0].value, family);
    assert.equal(rt.term.options.fontFamily, family);
    assert.equal(rt.term.cols, 80, 'fit uses the refreshed 12.5px cell');
    assert.equal(rt._fontMetricsDirty, false);
    const resizeCount = rt.term.resizes.length;
    rt.fitNow();
    assert.equal(rt.term.optionChanges.length, 2, 'stable fonts do not churn option events');
    assert.equal(rt.term.resizes.length, resizeCount);
});

test('terminal client: fit uses painted cells including spacing and repeated stable fits do not resize', () => {
    const h = harness({ cell: { width: 10.5, height: 20 } });
    const { rt } = h;
    rt.term.options.letterSpacing = 3;
    const size = rt.fitNow();
    assert.equal(size.cols, 95); // floor(1000 / 10.5), not floor(1000 / 7.5 glyph width)
    assert.equal(size.rows, 25);
    assert.equal(h.canvasMeasurements, 0);
    assert.deepEqual(rt.term.resizes, [{ cols: 95, rows: 25 }]);
    rt.fitNow();
    rt.fitNow();
    assert.equal(rt.term.resizes.length, 1);
    assert.equal(h.context.window.__soaGrid.cellW, 10.5);
});

test('terminal client: resizing A to B and back to A cancels the stale pending B notification', () => {
    const h = harness();
    const sent = [];
    h.rt.attach(() => {}, (cols, rows) => sent.push({ cols, rows }));
    h.rt.fitNow();
    h.drain();
    assert.deepEqual(sent, [{ cols: 100, rows: 25 }]);

    h.show(1200, 500);
    h.rt.fitNow();
    assert.ok(h.scheduledCount > 0, 'B is waiting in the resize debounce');
    h.show(1000, 500);
    h.rt.fitNow();
    h.drain();
    assert.deepEqual(sent, [{ cols: 100, rows: 25 }], 'server remains at the latest local size A');
    assert.equal(h.rt.term.cols, 100);
});

test('terminal client: a lone viewer still renders and reports its own measurement', () => {
    const h = harness({ width: 1000, height: 500, cell: { width: 10, height: 20 } });
    const { rt } = h;
    const reported = [];
    rt.attach(() => {}, (cols, rows) => reported.push({ cols, rows }));
    rt.fitNow();
    h.drain();
    assert.deepEqual({ cols: rt.term.cols, rows: rt.term.rows }, { cols: 100, rows: 25 });
    assert.deepEqual(reported, [{ cols: 100, rows: 25 }]);
});

test('terminal client: the daemon\'s grid is what gets rendered, and is never echoed back', () => {
    const h = harness({ width: 1000, height: 500, cell: { width: 10, height: 20 } });
    const { rt } = h;
    const reported = [];
    rt.attach(() => {}, (cols, rows) => reported.push({ cols, rows }));
    rt.fitNow();
    h.drain();
    reported.length = 0;

    // Another, narrower window attaches: the PTY is now 84x20 for everyone.
    // Rendering at our own 100 columns is the left-hand corruption bug — the
    // agent's 84-column lines would be drawn into a 100-column grid, and on the
    // way back every line longer than 84 would wrap onto the row below.
    assert.equal(rt.adoptGrid(84, 20), true);
    h.drain();
    assert.deepEqual({ cols: rt.term.cols, rows: rt.term.rows }, { cols: 84, rows: 20 });
    assert.deepEqual(reported, [], 'an adopted grid is an answer, not a request');

    // Re-fitting must not fight the adopted grid back to 100. The request is
    // unchanged, so nothing new is sent — but the request on record is still
    // 100x25, not the 84x20 we are drawing at, which is what stops the reported
    // size ratcheting down to the minimum a little more every round.
    rt.fitNow();
    h.drain();
    assert.deepEqual({ cols: rt.term.cols, rows: rt.term.rows }, { cols: 84, rows: 20 });
    assert.deepEqual(reported, [], 'an unchanged request is not re-sent');

    // A genuine change to OUR window is still reported, at our size.
    h.show(1200, 500);
    rt.fitNow();
    h.drain();
    assert.deepEqual({ cols: rt.term.cols, rows: rt.term.rows }, { cols: 84, rows: 20 });
    assert.deepEqual(reported, [{ cols: 120, rows: 25 }]);

    // The narrow window leaves; the daemon reopens the grid.
    assert.equal(rt.adoptGrid(100, 25), true);
    h.drain();
    assert.deepEqual({ cols: rt.term.cols, rows: rt.term.rows }, { cols: 100, rows: 25 });
});

test('terminal client: adopting the grid already on screen changes nothing', () => {
    const h = harness({ width: 1000, height: 500, cell: { width: 10, height: 20 } });
    const { rt } = h;
    rt.attach(() => {}, () => {});
    rt.fitNow();
    h.drain();
    const before = rt.term.resizes.length;
    assert.equal(rt.adoptGrid(100, 25), false);
    assert.equal(rt.term.resizes.length, before, 'no redundant SIGWINCH-inducing resize');
});

// ── One repaint in, one repaint out ─────────────────────────────────────
// Claude Code brackets a screen update with CSI ?25l … ?25h and codex with the
// synchronized-update pair CSI ?2026h … ?2026l. A PTY read does not respect
// those brackets, so without this the emulator is periodically handed half a
// repaint and paints it — half the old screen, half the new.

test('terminal client: a write that ends mid-repaint is cut at the last complete one', () => {
    const { rt } = harness();
    rt.fitNow();
    rt.write('\x1b[?25lFIRST\x1b[?25h\x1b[?25lhalf of the next');
    rt._flushWrites();               // one flush, the way a frame callback would
    assert.deepEqual(rt.term.writes, ['\x1b[?25lFIRST\x1b[?25h'], 'only the complete repaint goes');
    assert.equal(rt._wq.join(''), '\x1b[?25lhalf of the next', 'the rest is carried, not dropped');
});

test('terminal client: a carried remainder is always written on the very next flush', () => {
    const { rt, drain } = harness();
    rt.fitNow();
    rt.write('\x1b[?25lA\x1b[?25h\x1b[?25lB-partial');
    drain();
    rt.write('-more');
    drain();
    assert.deepEqual(rt.term.writes.join(''), '\x1b[?25lA\x1b[?25h\x1b[?25lB-partial-more',
        'every byte arrives, in order, within two flushes');
    assert.equal(rt._wq.length, 0);
});

test('terminal client: codex synchronized-update brackets are honoured too', () => {
    const { rt } = harness();
    rt.fitNow();
    rt.write('\x1b[?2026hFRAME\x1b[?2026l\x1b[?2026hnext frame so far');
    rt._flushWrites();
    assert.deepEqual(rt.term.writes, ['\x1b[?2026hFRAME\x1b[?2026l']);
    assert.equal(rt._wq.join(''), '\x1b[?2026hnext frame so far');
});

test('terminal client: output with no repaint brackets is never held back', () => {
    const { rt, drain } = harness();
    rt.fitNow();
    rt.write('plain shell output with no brackets at all\r\n');
    drain();
    assert.deepEqual(rt.term.writes, ['plain shell output with no brackets at all\r\n']);
    assert.equal(rt._wq.length, 0, 'a shell must never wait for a frame marker it will never send');
});

test('terminal client: a chunk that opens a repaint and never closes one is written whole', () => {
    const { rt, drain } = harness();
    rt.fitNow();
    rt.write('\x1b[?25lonly ever the opening half');
    drain();
    assert.deepEqual(rt.term.writes, ['\x1b[?25lonly ever the opening half'],
        'nothing complete to keep means nothing to hold');
});

test('terminal client: echo is never held for a frame boundary', () => {
    const h = harness();
    const { rt } = h;
    rt.fitNow();
    h.context.window.__soaLastKey = h.context.performance.now();
    rt.write('\x1b[?25lx\x1b[?25h\x1b[?25lpartial');
    assert.deepEqual(rt.term.writes, ['\x1b[?25lx\x1b[?25h\x1b[?25lpartial'],
        'the character under your cursor goes now, torn or not');
});

// ── Following the tail ──────────────────────────────────────────────────

test('terminal client: a repaint re-asserts the tail when the emulator has fallen behind', () => {
    const { rt } = harness({ scrollable: true });
    rt.fitNow();
    rt.term._buf.baseY = 40;
    rt.term._buf.viewportY = 39;     // one row short — xterm now believes you are reading history
    rt.term.render();
    assert.equal(rt.term._buf.viewportY, 40, 'snapped back to the live screen');
    assert.ok(rt.term.scrollToBottomCount > 0);
});

test('terminal client: scrolling away stops the follow, and output no longer yanks the view', () => {
    const h = harness({ scrollable: true });
    const { rt, viewport } = h;
    rt.fitNow();
    viewport.scrollTop = 0;          // you scrolled to the top
    viewport.emit('scroll');
    assert.equal(rt._follow, false);
    assert.equal(rt._liveBtn.hidden, false, 'the way back is offered');

    rt.term._buf.baseY = 40;
    rt.term._buf.viewportY = 5;
    rt.term.render();
    assert.equal(rt.term._buf.viewportY, 5, 'reading history is left alone');
});

test('terminal client: scrolling back to the end re-arms the follow', () => {
    const h = harness({ scrollable: true });
    const { rt, viewport } = h;
    rt.fitNow();
    viewport.scrollTop = 0;
    viewport.emit('scroll');
    assert.equal(rt._follow, false);

    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
    viewport.emit('scroll');
    assert.equal(rt._follow, true, 'back at the end means following again');
    assert.equal(rt._liveBtn.hidden, true);
});

test('terminal client: a viewport a fraction of a pixel short of the end still counts as the end', () => {
    const h = harness({ scrollable: true });
    const { rt, viewport } = h;
    rt.fitNow();
    // cell height is 20 in the harness; rounding routinely leaves a few px.
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - 6;
    viewport.emit('scroll');
    assert.equal(rt._follow, true, 'rounding is not an intention to scroll away');
});

test('terminal client: a wheel upward stops the follow before the scroll event lands', () => {
    const h = harness({ scrollable: true });
    const { rt } = h;
    rt.fitNow();
    rt.container.emit('wheel', { deltaY: -120 });
    assert.equal(rt._follow, false, 'under load the scroll event can be several frames late');
});

function readingTab() {
    const h = harness({ scrollable: true });
    const { rt, viewport } = h;
    rt.fitNow();
    rt.setAgent('codex');
    rt.term.modes = { mouseTrackingMode: 'any' };
    Object.assign(rt.term._buf, { type: 'normal', baseY: 25, viewportY: 25 });
    viewport.scrollTop = 500;
    return h;
}

test('terminal client: a mouse-reporting Codex prompt scrolls locally in pixels, lines and pages', () => {
    for (const [deltaMode, deltaY, top] of [[0, -50, 450], [1, -2, 460], [2, -1, 0]]) {
        const { rt, viewport } = readingTab();
        let stopped = false, cancelled = false;
        rt.container.emit('wheel', { deltaMode, deltaY, cancelable: true,
            preventDefault() { cancelled = true; }, stopPropagation() { stopped = true; } });
        assert.equal(viewport.scrollTop, top);
        assert.ok(stopped && cancelled, 'no PTY mouse report or second native scroll');
        assert.equal(rt._follow, false);
        assert.equal(rt._historyBtn.hidden, false);
    }
});

test('terminal client: leave native scrolling, zoom, other agents and alternate-screen mouse input alone', () => {
    for (const variant of ['native', 'zoom', 'claude', 'alternate', 'synthetic']) {
        const { rt, viewport } = readingTab();
        if (variant === 'native') rt.term.modes.mouseTrackingMode = 'none';
        if (variant === 'claude') rt.setAgent('claude');
        if (variant === 'alternate') rt.term._buf.type = 'alternate';
        rt.container.emit('wheel', { deltaY: -60, ctrlKey: variant === 'zoom', __soaSynthetic: variant === 'synthetic',
            preventDefault: assert.fail, stopPropagation: assert.fail });
        assert.equal(viewport.scrollTop, 500);
        assert.equal(rt._follow, !['native', 'claude'].includes(variant));
    }
});

test('terminal client: first drag past the tap threshold scrolls and pauses follow immediately', () => {
    const { rt, viewport } = readingTab();
    const at = clientY => ({ touches: [{ clientY }] });
    rt.container.emit('touchstart', at(100));
    rt.container.emit('touchmove', at(103));
    assert.equal(viewport.scrollTop, 500);
    assert.equal(rt._follow, true);
    rt.container.emit('touchmove', at(170));
    assert.equal(viewport.scrollTop, 430);
    assert.equal(rt.term._buf.viewportY, 22, 'row changes before a deferred viewport sync can overwrite the drag');
    assert.equal(rt._follow, false);
});

test('terminal client: a delayed Live callback cannot undo a new reading gesture or tab return', () => {
    const h = readingTab();
    const { rt } = h;
    let parsed;
    rt.term.write = (_, callback) => { if (callback) parsed = callback; };
    rt.scrollToBottom();
    rt.container.emit('keydown', { key: 'PageUp', shiftKey: true });
    rt.term._buf.viewportY = 4;
    parsed();
    h.drain();
    rt.followOnShow();
    rt.term.render();
    assert.equal(rt.term._buf.viewportY, 4);
    assert.equal(rt._liveBtn.hidden, false);
    rt.scrollToBottom();
    assert.equal(rt.term._buf.viewportY, 25);
    assert.equal(rt._historyBtn.hidden, false, 'History stays available at the live prompt');
});

test('terminal client: Codex offers saved messages when the terminal has no older rows', () => {
    const { rt, viewport } = readingTab();
    rt.term._buf.baseY = rt.term._buf.viewportY = 0;
    viewport.scrollHeight = viewport.clientHeight;
    viewport.scrollTop = 0;
    rt.container.emit('wheel', { deltaY: -45, preventDefault() {}, stopPropagation() {} });
    assert.equal(rt._historyBtn.hidden, false);
    assert.equal(rt._liveBtn.hidden, true, 'already at the tail');
    rt.setAgent('claude');
    assert.equal(rt._historyBtn.hidden, true);
});

test('Codex redraws with no scrollback only page saved output after an explicit open', () => {
    const { rt, viewport } = readingTab();
    rt.term._buf.baseY = rt.term._buf.viewportY = viewport.scrollTop = 0;
    viewport.scrollHeight = viewport.clientHeight;
    rt.term.modes.mouseTrackingMode = 'none';
    const deltas = [];
    let opened = 0, closed = 0, prevented = 0, stopped = 0;
    rt.onReadback = dy => {
        opened++;
        deltas.push(dy);
        return { scroll: dy => deltas.push(dy), dispose: () => closed++ };
    };
    const wheel = (deltaY, extra = {}) => rt.container.emit('wheel', {
        deltaY, cancelable: true, preventDefault() { prevented++; }, stopPropagation() { stopped++; }, ...extra,
    });
    assert.equal(rt._historyBtn.hidden, false);
    wheel(100);
    wheel(-100, { ctrlKey: true });
    wheel(-100, { __soaSynthetic: true });
    assert.equal(opened, 0);
    wheel(-35);
    wheel(-3, { deltaMode: 1 });
    assert.equal(opened, 0);
    assert.equal(rt._follow, true);
    rt.readHistory();
    rt.readHistory();
    wheel(-35);
    wheel(-3, { deltaMode: 1 });
    assert.deepEqual(deltas, [-rt.flowEl.clientHeight, -35, -60]);
    assert.equal(opened, 1);
    assert.equal(prevented, 2);
    assert.equal(stopped, 2);
    rt.term.render();
    rt.followOnShow();
    assert.equal(closed, 0);
    rt.scrollToBottom();
    assert.equal(closed, 1);
    assert.equal(rt._follow, true);
    assert.equal(rt._historyBtn.hidden, false);
});

test('Codex overscroll stops at row zero until History is requested', () => {
    const { rt, viewport } = readingTab();
    const deltas = [];
    rt.onReadback = dy => { deltas.push(dy); return { dispose() {} }; };
    rt.container.emit('wheel', { deltaY: -530, stopPropagation() {} });
    assert.deepEqual(deltas, []);
    assert.equal(rt.term._buf.viewportY, 0);
    assert.equal(rt._liveBtn.hidden, false);
    assert.equal(rt._historyBtn.hidden, false);
    rt.readHistory();
    assert.deepEqual(deltas, [-rt.flowEl.clientHeight]);
    assert.equal(rt._historyBtn.hidden, true);
    viewport.scrollTop = 0; // The DOM clamps scrollTop at zero.
    rt._resumeGrid(80);
    assert.equal(viewport.scrollTop, 80);
    assert.equal(rt.term._buf.viewportY, 4);
    assert.equal(rt._follow, false);
    assert.equal(rt._historyBtn.hidden, false);
});

test('Codex alternate screen without mouse tracking consumes both wheel directions instead of sending arrow keys', () => {
    const { rt } = readingTab();
    Object.assign(rt.term._buf, { type: 'alternate', baseY: 0, viewportY: 0 });
    rt.term.modes.mouseTrackingMode = 'none';
    let opened = 0, prevented = 0, stopped = 0;
    rt.onReadback = () => { opened++; return { dispose() {} }; };
    const wheel = deltaY => rt.container.emit('wheel', { deltaY, cancelable: true,
        preventDefault() { prevented++; }, stopPropagation() { stopped++; } });
    wheel(-120);
    assert.equal(opened, 0);
    rt.scrollToBottom();
    wheel(85);
    assert.equal(prevented, 2);
    assert.equal(stopped, 2);
    assert.equal(opened, 0);
    rt.setAgent('claude');
    wheel(-120);
    assert.equal(stopped, 2, 'Claude input was not intercepted');
});

test('Shift+PageUp never opens Codex history and provider switches close it', () => {
    const { rt } = readingTab();
    let opens = 0, disposed = 0;
    rt.onReadback = () => { opens++; return { dispose: () => disposed++ }; };
    const up = () => rt.container.emit('keydown', { key: 'PageUp', shiftKey: true,
        preventDefault() {}, stopPropagation() {} });
    up();
    rt.term._buf.viewportY = 0;
    rt.term._buf.type = 'alternate';
    up();
    rt.term._buf.type = 'normal';
    rt.setAgent('claude');
    up();
    rt.readHistory();
    assert.equal(opens, 0);
    rt.setAgent('codex');
    up();
    assert.equal(opens, 0);
    rt.readHistory();
    assert.equal(opens, 1);
    rt.setAgent('claude');
    assert.equal(disposed, 1);
    rt.setAgent('codex');
    up();
    assert.equal(opens, 1);
    rt.readHistory();
    rt.resetReplay();
    assert.equal(disposed, 2);
    rt.dispose();
    assert.equal(disposed, 2, 'no stale reader or duplicate cleanup after reconnect');
});

test('terminal client: a repaint that never closes still cannot defer output twice', () => {
    const { rt } = harness();
    rt.fitNow();
    // An app that hides the cursor and then streams for a long time before
    // showing it again — ?25l is not only a frame marker, and output must
    // never wait on a bracket that is not coming.
    rt.write('\x1b[?25lA\x1b[?25h\x1b[?25l' + 'streaming ');
    rt._flushWrites();
    assert.equal(rt._carried, 1);
    rt.write('and streaming ');
    rt._flushWrites();
    assert.equal(rt._carried, 0, 'the second flush always goes out whole');
    assert.equal(rt.term.writes.join(''), '\x1b[?25lA\x1b[?25h\x1b[?25lstreaming and streaming ');
    assert.equal(rt._wq.length, 0);
});

test('iOS terminal drags only page Codex history after an explicit open', () => {
    const { context, rt, viewport } = readingTab();
    context.IOS = true;
    rt.term.modes.mouseTrackingMode = 'none';
    rt.term._buf.baseY = rt.term._buf.viewportY = viewport.scrollTop = 0;
    const moves = [];
    rt.onReadback = dy => { moves.push(dy); return { scroll: n => moves.push(n) }; };
    const drag = (x, y) => ({ touches: [{ clientY: y, clientX: x }], stopPropagation() {} });
    rt.container.emit('touchstart', drag(20, 10));
    rt.container.emit('touchmove', drag(130, 45));
    assert.deepEqual(moves, []);
    rt.container.emit('touchstart', drag(20, 10));
    rt.container.emit('touchmove', drag(20, 54));
    rt.container.emit('touchmove', drag(20, 60));
    assert.deepEqual(moves, []);
    rt.readHistory();
    rt.container.emit('touchstart', drag(20, 10));
    rt.container.emit('touchmove', drag(20, 54));
    assert.deepEqual(moves, [-rt.flowEl.clientHeight, -44]);
});
