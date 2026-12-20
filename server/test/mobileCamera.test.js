// Phone camera → terminal (web/public/m/camera.js + its top-bar wiring).
//
// A full-size phone photo (48 MP, 10+ MB) is shrunk on the phone before the
// upload; small screenshots go up untouched. These pin the pure planning half
// and that the top bar really carries a one-tap camera.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../../web/public/m');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const asModule = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const cam = import(asModule(read('camera.js')));
const MB = 1024 * 1024;

test('fitWithin caps the long edge and keeps the aspect, never upscaling', async () => {
    const { fitWithin } = await cam;
    assert.deepEqual(fitWithin(8064, 6048, 2000), { width: 2000, height: 1500, scaled: true });
    assert.deepEqual(fitWithin(3024, 4032, 2000), { width: 1500, height: 2000, scaled: true });
    assert.deepEqual(fitWithin(1170, 2532, 2000), { width: 924, height: 2000, scaled: true });
    assert.deepEqual(fitWithin(1600, 1200, 2000), { width: 1600, height: 1200, scaled: false });
    assert.deepEqual(fitWithin(2000, 10, 2000), { width: 2000, height: 10, scaled: false });
    assert.deepEqual(fitWithin(40000, 1, 2000), { width: 2000, height: 1, scaled: true });
    assert.deepEqual(fitWithin(0, 0), { width: 0, height: 0, scaled: false });
    assert.deepEqual(fitWithin(NaN, 5), { width: 0, height: 5, scaled: false });
});

test('a large camera JPEG is redrawn at 2000 px as JPEG 0.85', async () => {
    const { planPhoto } = await cam;
    assert.deepEqual(planPhoto({ type: 'image/jpeg', size: 12 * MB, width: 8064, height: 6048 }),
        { action: 'encode', width: 2000, height: 1500, mime: 'image/jpeg', quality: 0.85 });
    // HEIC/WebP etc. come out as JPEG too (the server and Claude both take JPEG).
    assert.equal(planPhoto({ type: 'image/heic', size: 3 * MB, width: 4032, height: 3024 }).mime, 'image/jpeg');
});

test('a correctly sized but heavy JPEG is re-encoded at its own size', async () => {
    const { planPhoto } = await cam;
    assert.deepEqual(planPhoto({ type: 'image/jpeg', size: 4 * MB, width: 1900, height: 1400 }),
        { action: 'encode', width: 1900, height: 1400, mime: 'image/jpeg', quality: 0.85 });
});

test('small images, screenshots and GIFs go up untouched', async () => {
    const { planPhoto } = await cam;
    assert.deepEqual(planPhoto({ type: 'image/jpeg', size: 400 * 1024, width: 1600, height: 1200 }), { action: 'keep' });
    // A PNG screenshot within 2000 px is kept, even when heavy (JPEG would smear the text).
    assert.deepEqual(planPhoto({ type: 'image/png', size: 900 * 1024, width: 1179, height: 1900 }), { action: 'keep' });
    assert.deepEqual(planPhoto({ type: 'image/png', size: 5 * MB, width: 1800, height: 1800 }), { action: 'keep' });
    assert.deepEqual(planPhoto({ type: 'image/gif', size: 20 * MB, width: 4000, height: 4000 }), { action: 'keep' });
    // Could not measure it → send as-is rather than guess.
    assert.deepEqual(planPhoto({ type: 'image/jpeg', size: 9 * MB }), { action: 'keep' });
});

test('an oversized PNG is resized but stays PNG', async () => {
    const { planPhoto } = await cam;
    const plan = planPhoto({ type: 'image/png', size: 6 * MB, width: 2880, height: 1800 });
    assert.equal(plan.action, 'encode');
    assert.equal(plan.mime, 'image/png');
    assert.deepEqual([plan.width, plan.height], [2000, 1250]);
});

test('a PNG over the caller\'s hard cap goes JPEG (chat drafts take 10 MB)', async () => {
    const { planPhoto } = await cam;
    // Heavy but within 2000 px: kept without a cap, re-encoded as JPEG under one.
    assert.deepEqual(planPhoto({ type: 'image/png', size: 12 * MB, width: 1800, height: 1800 }), { action: 'keep' });
    assert.deepEqual(planPhoto({ type: 'image/png', size: 12 * MB, width: 1800, height: 1800 }, { maxBytes: 8 * MB }),
        { action: 'encode', width: 1800, height: 1800, mime: 'image/jpeg', quality: 0.85 });
    // Under the cap the PNG stays lossless.
    assert.deepEqual(planPhoto({ type: 'image/png', size: 5 * MB, width: 1800, height: 1800 }, { maxBytes: 8 * MB }), { action: 'keep' });
    assert.equal(planPhoto({ type: 'image/png', size: 6 * MB, width: 2880, height: 1800 }, { maxBytes: 8 * MB }).mime, 'image/png');
});

test('decoding falls back when imageOrientation is rejected', () => {
    const src = read('camera.js');
    assert.match(src, /imageOrientation: 'from-image'/);
    assert.match(src, /\[\{ imageOrientation: 'from-image' \}\], \[\]\]/);
    assert.match(src, /loadImage\(file\)/);
});

test('the camera upload has a timeout and the chat path reports why it cannot attach', () => {
    const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
    assert.match(app, /_uploadImage\(img, \{ timeoutMs: \d+ \}\)/);
    assert.match(app, /AbortController/);
    assert.match(app, /_chatAttachments\.busy \? 'Wait for the current send/);
});

test('photoBlocker says why instead of failing silently', async () => {
    const { photoBlocker } = await cam;
    assert.match(photoBlocker({ connected: false, tabId: 3 }), /Not connected/);
    assert.match(photoBlocker({ connected: true, tabId: null }), /No terminal/);
    assert.equal(photoBlocker({ connected: true, tabId: 0 }), '');
});

test('toast labels are short and re-encoded files keep a sensible name', async () => {
    const { shortTitle, photoName } = await cam;
    assert.equal(shortTitle('api'), 'api');
    assert.equal(shortTitle(''), 'terminal');
    assert.equal(shortTitle('a-very-long-project-name-for-the-toast', 10), 'a-very-lo…');
    assert.equal(photoName('IMG_0001.HEIC', 'image/jpeg'), 'IMG_0001.jpg');
    assert.equal(photoName('shot.png', 'image/png'), 'shot.png');
    assert.equal(photoName('', 'image/jpeg'), 'photo.jpg');
});

test('the top bar carries a one-tap camera and a library option', () => {
    const html = read('index.html');
    const topbar = html.slice(html.indexOf('<header id="topbar">'), html.indexOf('</header>'));
    assert.match(topbar, /id="btn-topcam"/, 'camera button lives in the top bar');
    assert.ok(topbar.indexOf('btn-topcam') < topbar.indexOf('btn-mic'), 'camera sits next to the mic');
    assert.match(html, /<input id="camera-input"[^>]*capture="environment"/, 'one tap opens the camera');
    assert.match(html, /<input id="photo-input"(?![^>]*capture)[^>]*>/, 'library input has no capture');
    assert.match(html, /data-pick="library"/);
    const sw = read('sw.js');
    assert.match(sw, /'\/camera\.js'/, 'camera.js is precached for offline launch');
    assert.match(read('app.js'), /from '\.\/camera\.js'/);
});
