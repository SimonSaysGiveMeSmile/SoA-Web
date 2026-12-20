// Camera → terminal: shrink a phone photo before it leaves the phone.
//
// A 48 MP iPhone shot is 8000 px on its long edge and often 10+ MB; the agent
// gains nothing from that (Claude downsizes past ~1500 px anyway) and the
// upload crawls through the tunnel. Photos are redrawn on a canvas, capped at
// PHOTO_MAX_EDGE, and re-encoded as JPEG. Small PNGs (screenshots: sharp text
// that JPEG would smear) and GIFs (animation) go up untouched.
//
// The planning half is pure so node:test can pin it (server/test/mobileCamera.test.js);
// shrinkPhoto() is the browser half.

export const PHOTO_MAX_EDGE = 2000;
export const PHOTO_JPEG_QUALITY = 0.85;
// Below this a correctly sized image is cheaper to send as-is than to re-encode.
export const PHOTO_KEEP_BYTES = 1.5 * 1024 * 1024;

// Scale (w, h) to fit maxEdge on its long side, never upscaling.
export function fitWithin(width, height, maxEdge = PHOTO_MAX_EDGE) {
    const w = Math.max(0, Math.round(Number(width) || 0));
    const h = Math.max(0, Math.round(Number(height) || 0));
    const long = Math.max(w, h);
    if (!long || !(maxEdge > 0) || long <= maxEdge) return { width: w, height: h, scaled: false };
    const k = maxEdge / long;
    return {
        width: Math.max(1, Math.round(w * k)),
        height: Math.max(1, Math.round(h * k)),
        scaled: true,
    };
}

// What to do with a picked image, given its type, byte size and pixel size.
//   { action: 'keep' }                              send the file unchanged
//   { action: 'encode', width, height, mime, quality }  redraw + re-encode
// opts.maxBytes: a hard cap the result must fit (the chat draft tray takes
// 10 MB per image); a PNG over it gives up losslessness and goes JPEG.
export function planPhoto({ type, size, width, height } = {}, opts = {}) {
    const maxEdge = opts.maxEdge || PHOTO_MAX_EDGE;
    const keepBytes = opts.keepBytes ?? PHOTO_KEEP_BYTES;
    const quality = opts.quality || PHOTO_JPEG_QUALITY;
    const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : Infinity;
    const mime = String(type || '').toLowerCase();
    if (mime === 'image/gif' || mime === 'image/svg+xml') return { action: 'keep' };
    const fit = fitWithin(width, height, maxEdge);
    if (!fit.width || !fit.height) return { action: 'keep' };     // could not measure
    const bytes = Number(size) || 0;
    if (!fit.scaled && bytes <= keepBytes) return { action: 'keep' };
    // A PNG only needs resizing, keep it lossless; an oversized-but-short PNG
    // is a heavy screenshot and is still kept (JPEG would blur its text) —
    // unless it is over the caller's hard cap.
    if (mime === 'image/png' && bytes <= maxBytes) {
        return fit.scaled ? { action: 'encode', width: fit.width, height: fit.height, mime: 'image/png' } : { action: 'keep' };
    }
    return { action: 'encode', width: fit.width, height: fit.height, mime: 'image/jpeg', quality };
}

// Why a photo cannot go to a terminal right now, or '' when it can. `short`
// is the one-line toast form (#agent-toast fits ~32 characters): outcome first.
export function photoBlocker({ connected, tabId, short = false } = {}) {
    if (!connected) return short ? 'Photo not sent: offline' : 'Not connected to the desktop. Photo not sent.';
    if (tabId == null) return short ? 'Photo not sent: no tab open' : 'No terminal open. Open a tab first.';
    return '';
}

// A short label for the toast: the toast is a single line.
export function shortTitle(title, max = 24) {
    const t = String(title || '').trim() || 'terminal';
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// Browser half: decode, plan, redraw. Resolves with the blob to upload (the
// original file when nothing needs doing, or when the browser can't decode it —
// the server still accepts it).
export async function shrinkPhoto(file, opts = {}) {
    const decoded = await decodePhoto(file);
    if (!decoded) return file;
    const { source, close } = decoded;
    try {
        const w = source.width || source.naturalWidth;
        const h = source.height || source.naturalHeight;
        const plan = planPhoto({ type: file.type, size: file.size, width: w, height: h }, opts);
        if (plan.action !== 'encode') return file;
        const canvas = document.createElement('canvas');
        canvas.width = plan.width;
        canvas.height = plan.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return file;
        if (plan.mime === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, plan.width, plan.height); }
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(source, 0, 0, plan.width, plan.height);
        const encode = (mime, quality) => new Promise(resolve => canvas.toBlob(resolve, mime, quality));
        let blob = await encode(plan.mime, plan.quality);
        let mime = plan.mime;
        // A resized PNG can still be over the caller's cap: fall back to JPEG.
        if (blob && mime === 'image/png' && opts.maxBytes > 0 && blob.size > opts.maxBytes) {
            ctx.globalCompositeOperation = 'destination-over';
            ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, plan.width, plan.height);
            const jpeg = await encode('image/jpeg', opts.quality || PHOTO_JPEG_QUALITY);
            if (jpeg) { blob = jpeg; mime = 'image/jpeg'; }
        }
        // Never trade a file for a bigger one.
        if (!blob || (blob.size >= file.size && !fitWithin(w, h, opts.maxEdge || PHOTO_MAX_EDGE).scaled)) return file;
        return asFile(blob, file.name, mime);
    } catch (_) {
        return file;
    } finally {
        close();
    }
}

// Keep a name: the chat tray labels drafts by file name.
export function photoName(name, mime) {
    const ext = mime === 'image/png' ? 'png' : 'jpg';
    const base = String(name || '').replace(/\.[^./\\]*$/, '') || 'photo';
    return base + '.' + ext;
}

function asFile(blob, name, mime) {
    try { return new File([blob], photoName(name, mime), { type: mime, lastModified: Date.now() }); }
    catch (_) { return blob; }
}

// Decode with EXIF rotation applied. Some browsers reject the
// imageOrientation option (older Chrome took only 'none'/'flipY'), so fall
// back to a plain bitmap, then to an <img>; null only when all three fail.
async function decodePhoto(file) {
    if (typeof createImageBitmap === 'function') {
        for (const args of [[{ imageOrientation: 'from-image' }], []]) {
            try {
                const bmp = await createImageBitmap(file, ...args);
                return { source: bmp, close: () => { try { bmp.close(); } catch (_) {} } };
            } catch (_) {}
        }
    }
    try {
        const img = await loadImage(file);
        return { source: img, close: () => URL.revokeObjectURL(img.src) };
    } catch (_) {
        return null;
    }
}

function loadImage(file) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => { URL.revokeObjectURL(img.src); reject(new Error('decode failed')); };
        img.src = URL.createObjectURL(file);
    });
}
