const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The desktop dashboard's camera → terminal overlay. Only its pure helpers run
// here (no DOM, no camera); the module does nothing at import time.
const root = path.join(__dirname, '../../web/public');
const source = fs.readFileSync(path.join(root, 'assets/cameraCapture.js'), 'utf8');
const mod = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

test('fitWithin caps the long edge at 2000 and keeps the aspect ratio', async () => {
    const { fitWithin, MAX_EDGE } = await mod;
    assert.equal(MAX_EDGE, 2000);
    assert.deepEqual(fitWithin(4032, 3024), { width: 2000, height: 1500, scale: 2000 / 4032 });
    assert.deepEqual(fitWithin(3024, 4032), { width: 1500, height: 2000, scale: 2000 / 4032 });
    const sq = fitWithin(4000, 4000);
    assert.equal(sq.width, 2000);
    assert.equal(sq.height, 2000);
    // 1920×1080 webcam frames are already small enough.
    assert.deepEqual(fitWithin(1920, 1080), { width: 1920, height: 1080, scale: 1 });
    assert.deepEqual(fitWithin(2000, 10), { width: 2000, height: 10, scale: 1 });
});

test('fitWithin never upscales, rounds to whole pixels and keeps at least 1px', async () => {
    const { fitWithin } = await mod;
    assert.deepEqual(fitWithin(640, 480, 2000), { width: 640, height: 480, scale: 1 });
    const thin = fitWithin(10000, 3, 2000);
    assert.equal(thin.width, 2000);
    assert.equal(thin.height, 1);
    const odd = fitWithin(3001, 1999, 1000);
    assert.equal(odd.width, 1000);
    assert.equal(odd.height, Math.round(1999 * 1000 / 3001));
    assert.ok(Number.isInteger(odd.width) && Number.isInteger(odd.height));
});

test('fitWithin rejects an image with no size', async () => {
    const { fitWithin } = await mod;
    for (const [w, h] of [[0, 100], [100, 0], [NaN, 5], [-4, 5], [undefined, undefined]]) {
        assert.deepEqual(fitWithin(w, h), { width: 0, height: 0, scale: 0 });
    }
});

test('cameraSupport tells an insecure page from a browser without a camera API', async () => {
    const { cameraSupport } = await mod;
    const md = { getUserMedia() {} };
    assert.equal(cameraSupport({ isSecureContext: true, navigator: { mediaDevices: md } }), 'ok');
    assert.equal(cameraSupport({ isSecureContext: false, navigator: { mediaDevices: md } }), 'insecure');
    assert.equal(cameraSupport({ isSecureContext: true, navigator: {} }), 'unsupported');
    assert.equal(cameraSupport({ isSecureContext: true, navigator: { mediaDevices: {} } }), 'unsupported');
    assert.equal(cameraSupport(undefined), 'unsupported');
});

test('camera errors read as an instruction, always pointing at the file fallback', async () => {
    const { describeCameraError } = await mod;
    assert.match(describeCameraError({ name: 'NotAllowedError' }), /permission was denied/i);
    assert.match(describeCameraError({ name: 'NotFoundError' }), /No camera/);
    assert.match(describeCameraError({ name: 'NotReadableError' }), /busy/);
    assert.match(describeCameraError({ name: 'insecure' }), /https or localhost/);
    for (const name of ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'insecure', 'unsupported', 'Weird']) {
        assert.match(describeCameraError({ name, message: 'x' }), /file/i, name);
    }
    assert.match(describeCameraError(null), /Could not start the camera/);
});

test('cameraConstraints prefers the requested facing camera, then any camera', async () => {
    const { cameraConstraints } = await mod;
    const [first, second] = cameraConstraints();
    assert.deepEqual(first.video.facingMode, { ideal: 'environment' });
    assert.equal(first.audio, false);
    assert.deepEqual(second, { audio: false, video: true });
    assert.deepEqual(cameraConstraints('user')[0].video.facingMode, { ideal: 'user' });
});

test('More owns camera, voice and theme while + remains available with the tray collapsed', () => {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(root, 'assets/app.js'), 'utf8');
    const actions = html.slice(html.indexOf('id="topbar-actions"'), html.indexOf('id="user-chip"'));
    const menu = actions.slice(actions.indexOf('id="more-menu"'), actions.indexOf('id="toggle-more"'));
    for (const id of ['toggle-camera', 'toggle-voice', 'toggle-theme']) {
        assert.match(menu, new RegExp(`id="${id}"[^>]+role="menuitem"`));
        assert.equal(actions.split(`id="${id}"`).length, 2);
    }
    assert.ok(actions.slice(0, actions.indexOf('id="actions-tray"')).includes('id="new-tab"'));
    assert.ok(!actions.includes('id="toggle-web"'));
    // Lazily loaded on first click, with a cache-busted URL.
    assert.match(app, /import\('\/assets\/cameraCapture\.js\?v=[\w-]+'\)/);
    // Send goes through the same upload + bracketed paste as a pasted image.
    const cam = app.slice(app.indexOf('async _openCamera()'));
    const body = cam.slice(0, cam.indexOf('\n    }\n'));
    assert.match(body, /this\._uploadPastedImage\(blob\)/);
    assert.match(body, /this\._pasteImagePath\(id, p\)/);
    assert.match(app, /_pasteImagePath\(id, p\) \{\n\s+this\.bridge\.input\(INPUT_KIND\.TERM_KEYS, \{ id, text: '\\x1b\[200~' \+ this\._shellQuote\(p\) \+ '\\x1b\[201~' \}\)/);
});

test('pickPlan keeps small lossless images, PNGs large ones, refuses what the server cannot name', async () => {
    const { pickPlan, SENDABLE_TYPES } = await mod;
    // A screenshot / diagram that already fits goes as it is (no JPEG, no lost alpha).
    assert.equal(pickPlan('image/png', 1600, 900), 'original');
    assert.equal(pickPlan('image/webp', 800, 800), 'original');
    // A large PNG is downscaled but stays lossless.
    assert.equal(pickPlan('image/png', 4000, 3000), 'png');
    // Photos are re-encoded as JPEG (EXIF orientation baked in).
    assert.equal(pickPlan('image/jpeg', 1200, 900), 'jpeg');
    assert.equal(pickPlan('image/heic', 4032, 3024), 'jpeg');   // decoded (Safari) → JPEG
    assert.equal(pickPlan('', 4032, 3024), 'jpeg');
    // Not decodable: send it only if the server has an honest extension for it.
    assert.equal(pickPlan('image/jpeg', 0, 0), 'original');
    assert.equal(pickPlan('image/heic', 0, 0), 'refuse');
    assert.equal(pickPlan('', 0, 0), 'refuse');
    // Every sendable type is one server/src/pasteImage.js maps to an extension.
    const pi = fs.readFileSync(path.join(__dirname, '../src/pasteImage.js'), 'utf8');
    for (const t of SENDABLE_TYPES) assert.ok(pi.includes(`'${t}'`), t);
});

test('the overlay cannot leave the camera on behind a still, nor cancel a sent photo', () => {
    // showStill stops the camera first (bumps the generation, so a pending
    // getUserMedia is discarded) and the resume-on-visible skips a still.
    const still = source.slice(source.indexOf('const showStill'));
    assert.match(still.slice(0, still.indexOf('};')), /stopCamera\(\);/);
    assert.match(source, /resumeLive && !closed && !preparing && mode !== 'still'/);
    // Esc and Cancel do nothing while the upload is in flight.
    assert.match(source, /bCancel\.disabled = sending/);
    assert.match(source, /if \(!sending\) close\(\)/);
    // JPEG has no alpha: the canvas is painted white before the draw.
    assert.match(source, /fillStyle = '#fff'/);
});
