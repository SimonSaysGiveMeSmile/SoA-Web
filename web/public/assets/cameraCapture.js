// Camera → terminal. The top bar's camera button opens this overlay: a live
// preview from the device camera (getUserMedia, back camera preferred), with
// CAPTURE / RETAKE / SEND / CANCEL and a CHOOSE FILE fallback. Send hands a
// JPEG blob to the caller, which uploads it through the same /api/paste-image
// path a pasted clipboard image takes and bracketed-pastes the stored path into
// the active terminal, so the agent attaches it like a dropped file.
//
// Loaded lazily on the first click (app.js). Nothing here runs at import time,
// so the pure helpers below can be imported by node:test without a DOM.
//
// The camera is held only while the live preview is on screen: every way out
// (Cancel, Esc, the backdrop, a successful Send, Capture, the page going
// hidden) stops the tracks, so the camera light never stays on behind you.

const VER = 'camera-20261220d';

// Long edge of the image sent to the agent. Big enough to read a whiteboard or
// a screen photo, small enough to upload quickly over the tunnel and not to
// waste the model's image budget (it downsizes beyond this anyway).
export const MAX_EDGE = 2000;
export const JPEG_QUALITY = 0.88;

// Scale (w × h) so the long edge is at most maxEdge. Never upscales; keeps
// the aspect ratio; always returns whole pixels of at least 1.
export function fitWithin(width, height, maxEdge = MAX_EDGE) {
    const w = Math.floor(Number(width));
    const h = Math.floor(Number(height));
    if (!(w > 0) || !(h > 0)) return { width: 0, height: 0, scale: 0 };
    const edge = Math.floor(Number(maxEdge));
    const long = Math.max(w, h);
    if (!(edge > 0) || long <= edge) return { width: w, height: h, scale: 1 };
    const scale = edge / long;
    return {
        width: Math.max(1, w >= h ? edge : Math.round(w * scale)),
        height: Math.max(1, h > w ? edge : Math.round(h * scale)),
        scale,
    };
}

// Can this page open a live camera? getUserMedia exists only in a secure
// context (https, or localhost), so a dashboard opened over plain http on the
// LAN has no navigator.mediaDevices at all.
export function cameraSupport(env) {
    const e = env || {};
    if (e.isSecureContext === false) return 'insecure';
    const md = e.navigator && e.navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') return 'unsupported';
    return 'ok';
}

// A getUserMedia rejection → one sentence a person can act on.
export function describeCameraError(err) {
    const name = (err && err.name) || '';
    switch (name) {
        case 'NotAllowedError':
        case 'PermissionDeniedError':
        case 'SecurityError':
            return 'Camera permission was denied. Allow the camera for this site in the browser settings, or use CHOOSE FILE.';
        case 'NotFoundError':
        case 'DevicesNotFoundError':
        case 'OverconstrainedError':
            return 'No camera was found on this device. Use CHOOSE FILE instead.';
        case 'NotReadableError':
        case 'TrackStartError':
        case 'AbortError':
            return 'The camera is busy (another app may be using it). Close that app and TRY AGAIN, or use CHOOSE FILE.';
        case 'insecure':
            return 'The live camera needs a secure page (https or localhost). Use CHOOSE FILE instead.';
        case 'unsupported':
            return 'This browser has no camera access. Use CHOOSE FILE instead.';
        default:
            return 'Could not start the camera' + (err && err.message ? ` (${err.message})` : '') + '. Use CHOOSE FILE instead.';
    }
}

// The constraints to try, in order: the preferred facing camera, then any.
export function cameraConstraints(facing) {
    const video = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    return [
        { audio: false, video: { ...video, facingMode: { ideal: facing || 'environment' } } },
        { audio: false, video: true },
    ];
}

// ── DOM ────────────────────────────────────────────────────────────────────

function h(tag, attrs, kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v == null || v === false) continue;
        if (k === 'text') n.textContent = v;
        else if (k === 'class') n.className = v;
        else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids || []) if (c) n.appendChild(c);
    return n;
}

function ensureCss() {
    if (document.querySelector('link[data-camera-capture]')) return;
    document.head.appendChild(h('link', {
        rel: 'stylesheet', 'data-camera-capture': '1',
        href: new URL(`./cameraCapture.css?v=${VER}`, import.meta.url).href,
    }));
}

// "Photo sent": the .soa-toast chrome in the .soa-toast--restore placement
// (bottom), one at a time. Errors are not toasted here: while the overlay is
// open they show inline, and a load failure uses the top .soa-toast (app.js).
export function showToast(text) {
    ensureCss();
    const old = document.getElementById('soa-camera-toast');
    if (old) old.remove();
    const toast = h('div', {
        id: 'soa-camera-toast',
        class: 'soa-toast soa-toast--restore soa-toast--camera',
        role: 'status', 'aria-live': 'polite',
    }, [
        h('div', { class: 'soa-toast-icon', 'aria-hidden': 'true', text: '✓' }),
        h('div', { class: 'soa-toast-body' }, [h('p', { class: 'soa-toast-title', text })]),
    ]);
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.setAttribute('data-show', '1'));
    setTimeout(() => {
        toast.removeAttribute('data-show');
        setTimeout(() => toast.remove(), 320);
    }, 3200);
}

function canvasToBlob(canvas, type) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error('could not encode the image'))),
            type, type === 'image/jpeg' ? JPEG_QUALITY : undefined);
    });
}
const canvasToJpeg = (canvas) => canvasToBlob(canvas, 'image/jpeg');

// Image types the server stores under an honest extension (EXT in
// server/src/pasteImage.js). Anything else (HEIC, say) would land as .png.
export const SENDABLE_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff'];
// Sources that may carry transparency or crisp text: kept lossless (PNG).
const LOSSLESS_TYPES = ['image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff'];

// What to do with a picked file, given its type and decoded size:
//   'original' — send the file as it is (lossless and already small enough)
//   'png' / 'jpeg' — re-encode at ≤ MAX_EDGE in that format
//   'refuse' — the browser cannot decode it and the server cannot name it
export function pickPlan(type, width, height) {
    const t = String(type || '').toLowerCase();
    if (!(width > 0) || !(height > 0)) return SENDABLE_TYPES.includes(t) ? 'original' : 'refuse';
    const lossless = LOSSLESS_TYPES.includes(t);
    const fits = Math.max(width, height) <= MAX_EDGE;
    if (lossless && fits && t !== 'image/bmp' && t !== 'image/tiff') return 'original';
    return lossless ? 'png' : 'jpeg';
}

// Draw a source (video frame / decoded image) into a canvas, long edge ≤ MAX_EDGE.
// opaque: paint white first, because JPEG has no alpha and a transparent pixel
// would otherwise come out black (dark text on a clear PNG → black on black).
function drawScaled(source, sw, sh, opaque = true) {
    const fit = fitWithin(sw, sh);
    if (!fit.width) throw new Error('the image has no size');
    const canvas = document.createElement('canvas');
    canvas.width = fit.width;
    canvas.height = fit.height;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (opaque) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, fit.width, fit.height); }
    ctx.drawImage(source, 0, 0, fit.width, fit.height);
    return canvas;
}

// A picked file → the image to send (see pickPlan): small PNG / GIF / WebP go
// as they are, larger lossless sources become a downscaled PNG, photos a
// downscaled JPEG. A file the browser cannot decode is sent unchanged only if
// the server knows its type; otherwise (HEIC on Chrome / Firefox) it throws
// a message the overlay shows, rather than handing the agent a broken ".png".
export const UNSENDABLE_MSG = "This image format can't be sent (HEIC?). Export it as JPEG or PNG and choose it again.";
async function prepareFile(file) {
    let src = null, w = 0, hgt = 0, done = () => {};
    try {
        if (typeof createImageBitmap === 'function') {
            try {
                src = await createImageBitmap(file, { imageOrientation: 'from-image' });
                w = src.width; hgt = src.height;
                done = () => { if (src.close) src.close(); };
            } catch (_) { src = null; }
        }
        if (!src) {
            const url = URL.createObjectURL(file);
            done = () => URL.revokeObjectURL(url);
            try {
                src = await new Promise((resolve, reject) => {
                    const i = new Image();
                    i.onload = () => resolve(i);
                    i.onerror = () => reject(new Error('decode failed'));
                    i.src = url;
                });
                w = src.naturalWidth; hgt = src.naturalHeight;
            } catch (_) { src = null; }
        }
        const plan = pickPlan(file.type, src ? w : 0, src ? hgt : 0);
        if (plan === 'refuse') throw new Error(UNSENDABLE_MSG);
        if (plan === 'original') return file;
        try {
            return plan === 'png'
                ? await canvasToBlob(drawScaled(src, w, hgt, false), 'image/png')
                : await canvasToJpeg(drawScaled(src, w, hgt, true));
        } catch (_) {
            if (SENDABLE_TYPES.includes(String(file.type).toLowerCase())) return file;
            throw new Error(UNSENDABLE_MSG);
        }
    } finally { done(); }
}

let current = null;   // the open overlay's API, so a second click just focuses it

/**
 * Open the capture overlay.
 *   send(blob)    → Promise; resolves once the image is in the terminal
 *                   (reject with an Error whose message is shown to the user)
 *   targetLabel() → optional; names the tab the photo will go to
 *   onClose()     → optional; called once after the overlay is gone
 */
export function openCameraCapture({ send, targetLabel, onClose } = {}) {
    if (current) { current.focus(); return current; }
    ensureCss();

    let stream = null;
    let facing = 'environment';
    let blob = null;          // the captured / picked image waiting to be sent
    let blobUrl = '';
    let starting = 0;         // generation counter: a stale start never wins
    let sending = false;
    let closed = false;
    const prevFocus = document.activeElement;

    const video = h('video', { class: 'cam-video', autoplay: true, playsinline: true, muted: true, 'aria-label': 'Camera preview' });
    video.muted = true;
    const still = h('img', { class: 'cam-still', alt: 'Captured photo', hidden: true });
    const msg = h('p', { class: 'cam-msg', role: 'status', 'aria-live': 'polite' });
    const stage = h('div', { class: 'cam-stage' }, [video, still, msg]);

    const fileIn = h('input', { type: 'file', accept: 'image/*', hidden: true, tabindex: '-1' });
    // capture= opens the phone's own camera app straight away; it needs no
    // secure context, so it is the phone's way in when the live camera is not.
    const shootIn = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true, tabindex: '-1' });

    // The shared modal buttons (.soa-modal-copy / .soa-modal-close); labels
    // in caps like every other SoA action, titles say what happens.
    const btn = (cls, text, title, base = 'soa-modal-copy') =>
        h('button', { type: 'button', class: base + ' cam-btn ' + cls, title, text });
    const bCapture = btn('cam-capture is-primary', 'CAPTURE', 'Take the photo (Space)');
    const bRetake = btn('cam-retake', 'RETAKE', 'Discard this photo and take another');
    const bSend = btn('cam-send is-primary', 'SEND', 'Send the photo to the terminal (Enter)');
    const bFlip = btn('cam-flip', 'FLIP', 'Switch between the front and back camera');
    const bFile = btn('cam-file', 'CHOOSE FILE', 'Send an image file instead');
    const bShoot = btn('cam-shoot', 'PHONE CAMERA', 'Take the photo with the device camera app');
    const bCancel = btn('cam-cancel', 'CANCEL', 'Close without sending (Esc)', 'soa-modal-close');

    // Title alone in the title bar (packs restyle it, e.g. classic's blue
    // bar); the destination is its own note line under it, one "→" only.
    const head = h('div', { class: 'soa-modal-title cam-title', id: 'cam-title', text: 'CAMERA' });
    const target = h('p', { class: 'soa-modal-note cam-target' });
    const bar = h('div', { class: 'cam-bar' }, [bFile, bShoot, bFlip, h('span', { class: 'cam-gap' }), bCancel, bRetake, bCapture, bSend]);
    const card = h('div', { class: 'soa-modal cam-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cam-title' },
        [head, target, stage, bar, fileIn, shootIn]);
    const root = h('div', { class: 'soa-modal-backdrop cam-overlay' }, [card]);

    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const support = cameraSupport(window);

    const setMsg = (text, isError) => {
        msg.textContent = text || '';
        msg.hidden = !text;
        msg.classList.toggle('is-error', !!isError);
    };
    const refreshTarget = () => {
        let label = '';
        try { label = targetLabel ? String(targetLabel() || '') : ''; } catch (_) {}
        target.textContent = label ? '→ ' + label : '';
    };

    // mode: 'live' (preview running) · 'still' (an image awaits Send) · 'none'
    let mode = 'none';
    let resumeLive = false;   // reopen the preview when the page is shown again
    let preparing = false;    // a picked file is being decoded: no camera now
    const render = () => {
        video.hidden = mode !== 'live';
        still.hidden = mode !== 'still';
        bCapture.hidden = mode !== 'live';
        // Flip only where there is usually a second camera (phones, tablets).
        bFlip.hidden = mode !== 'live' || !coarse;
        bSend.hidden = mode !== 'still';
        // Retake after a still; "Try again" after the camera failed to start.
        bRetake.hidden = mode === 'live' || support !== 'ok';
        bRetake.textContent = mode === 'still' ? 'RETAKE' : 'TRY AGAIN';
        bRetake.title = mode === 'still' ? 'Discard this photo and take another' : 'Start the camera again';
        video.classList.toggle('is-mirror', facing === 'user');
        bShoot.hidden = !(coarse && support !== 'ok');
        bSend.disabled = sending;
        bRetake.disabled = sending;
        bCancel.disabled = sending;   // an upload in flight cannot be called back
        bFile.disabled = sending;
        bShoot.disabled = sending;
        bSend.textContent = sending ? 'SENDING…' : 'SEND';
        root.classList.toggle('is-busy', sending);
    };

    const stopCamera = () => {
        starting++;
        if (stream) { for (const t of stream.getTracks()) { try { t.stop(); } catch (_) {} } }
        stream = null;
        try { video.pause(); } catch (_) {}
        video.srcObject = null;
    };

    const clearBlob = () => {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        blob = null; blobUrl = '';
        still.removeAttribute('src');
    };

    const startCamera = async () => {
        clearBlob();
        if (support !== 'ok') {
            mode = 'none';
            setMsg(describeCameraError({ name: support }), true);
            render();
            return;
        }
        stopCamera();
        const gen = ++starting;
        mode = 'live';
        setMsg('Starting the camera…');
        render();
        let s = null, lastErr = null;
        for (const c of cameraConstraints(facing)) {
            try { s = await navigator.mediaDevices.getUserMedia(c); break; }
            catch (err) {
                lastErr = err;
                // A denial will not change with looser constraints.
                if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) break;
            }
        }
        if (gen !== starting || closed) { if (s) s.getTracks().forEach(t => t.stop()); return; }
        if (!s) {
            mode = 'none';
            setMsg(describeCameraError(lastErr), true);
            render();
            bFile.focus();
            return;
        }
        stream = s;
        video.srcObject = s;
        try { await video.play(); } catch (_) {}
        if (gen !== starting || closed) return;
        setMsg('');
        render();
        bCapture.focus();
    };

    const showStill = (b) => {
        if (closed) return;
        // Discard any getUserMedia still pending (e.g. a resume started while a
        // picked file was being prepared), so no camera runs behind the still.
        stopCamera();
        resumeLive = false;
        clearBlob();
        blob = b;
        blobUrl = URL.createObjectURL(b);
        still.src = blobUrl;
        mode = 'still';
        setMsg('');
        render();
        bSend.focus();
    };

    const capture = async () => {
        if (mode !== 'live' || !video.videoWidth) { setMsg('The camera is not ready yet.', true); return; }
        try {
            const canvas = drawScaled(video, video.videoWidth, video.videoHeight);
            stopCamera();   // the camera is not needed while the still is reviewed
            showStill(await canvasToJpeg(canvas));
        } catch (err) {
            setMsg('Could not capture the photo: ' + (err && err.message || err), true);
        }
    };

    const pickFile = async (input) => {
        const f = input.files && input.files[0];
        input.value = '';
        if (!f) return;
        if (f.type && !/^image\//i.test(f.type)) { setMsg('That file is not an image.', true); return; }
        stopCamera();
        resumeLive = false;
        preparing = true;
        mode = 'none';
        setMsg('Preparing the image…');
        render();
        let out;
        try { out = await prepareFile(f); }
        catch (err) {
            if (closed) return;
            setMsg((err && err.message) || 'Could not read that image.', true);
            render();
            return;
        } finally { preparing = false; }
        if (closed) return;
        showStill(out);
    };

    const doSend = async () => {
        if (!blob || sending) return;
        if (typeof send !== 'function') { setMsg('Sending is not available here.', true); return; }
        sending = true;
        setMsg('Sending to the terminal…');
        render();
        try {
            await send(blob);
            sending = false;
            showToast(target.textContent ? 'Photo sent ' + target.textContent : 'Photo sent to the terminal');
            close();
        } catch (err) {
            sending = false;
            // One place for the error: inline, with the next step.
            const why = (err && err.message) || 'upload failed';
            setMsg('Could not send the photo (' + why + '). Check the connection and SEND again.', true);
            render();
        }
    };

    const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!sending) close(); return; }
        if (e.key === 'Tab') {   // keep focus inside the dialog
            const f = [...card.querySelectorAll('button')].filter(b => !b.hidden && !b.disabled);
            if (!f.length) return;
            const i = f.indexOf(document.activeElement);
            if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
            else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
            return;
        }
        const onBtn = e.target && e.target.tagName === 'BUTTON';
        if (e.key === 'Enter' && mode === 'still' && !onBtn) { e.preventDefault(); doSend(); }
        else if (e.key === ' ' && mode === 'live' && !onBtn) { e.preventDefault(); capture(); }
        // Keys stay in the dialog: the terminal under it must not see them.
        e.stopPropagation();
    };

    // Leaving the page (app switch, screen lock, tab change) releases the
    // camera; coming back to a live preview reopens it.
    const onVis = () => {
        if (document.hidden) {
            resumeLive = mode === 'live';
            stopCamera();
        } else if (resumeLive && !closed && !preparing && mode !== 'still') {
            resumeLive = false;
            startCamera();
        }
    };

    function close() {
        if (closed) return;
        closed = true;
        stopCamera();
        clearBlob();
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('visibilitychange', onVis);
        window.removeEventListener('pagehide', close);
        root.remove();
        current = null;
        try { if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus(); } catch (_) {}
        try { if (onClose) onClose(); } catch (_) {}
    }

    bCapture.addEventListener('click', capture);
    bRetake.addEventListener('click', startCamera);
    bSend.addEventListener('click', doSend);
    bCancel.addEventListener('click', close);
    bFlip.addEventListener('click', () => { facing = facing === 'environment' ? 'user' : 'environment'; startCamera(); });
    bFile.addEventListener('click', () => fileIn.click());
    bShoot.addEventListener('click', () => shootIn.click());
    fileIn.addEventListener('change', () => pickFile(fileIn));
    shootIn.addEventListener('change', () => pickFile(shootIn));
    root.addEventListener('click', (e) => { if (e.target === root && !sending) close(); });
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', close);

    document.body.appendChild(root);
    refreshTarget();
    render();
    startCamera();
    if (support !== 'ok') bFile.focus();

    current = { close, focus: () => { refreshTarget(); (mode === 'still' ? bSend : mode === 'live' ? bCapture : bFile).focus(); } };
    return current;
}
