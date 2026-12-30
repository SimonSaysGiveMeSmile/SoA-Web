import { choosePdf } from './pdfPreview.js?v=pdf-1';

const assets = new URL('/assets/vendor/pdfjs-6.5.438/', location.origin).href;
const maxBytes = 32 * 1024 * 1024;
const errors = {
    401: 'Pair or unlock this device to view host files.',
    403: 'The host does not allow access to this path.',
    404: 'File not found. Check the path on the host.',
    409: 'The PDF changed while opening. Try again.',
    413: 'This PDF exceeds the 32 MB preview limit.',
    415: 'This file is not a PDF.',
};
const unavailable = 'Cannot reach PDF preview on the host.';

async function read(source, endpoint, signal) {
    if (source instanceof File) {
        if (source.size > maxBytes) throw new Error(errors[413]);
        return source.arrayBuffer();
    }
    // The paired proxy accepts JSON bodies as text/plain. Keep the path out
    // of URLs, and never put a credentialled URL in a frame or PDF.js.
    const response = await fetch(endpoint, {
        method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', signal,
        headers: { 'content-type': 'text/plain;charset=utf-8', 'x-soa-code': '1', 'ngrok-skip-browser-warning': 'true' },
        body: JSON.stringify({ path: source }),
    }).catch(() => { throw new Error(unavailable); });
    if (!response.ok) throw new Error(errors[response.status] || unavailable);
    if (!/^application\/pdf\b/i.test(response.headers.get('content-type'))) throw new Error(unavailable);
    if (+response.headers.get('content-length') > maxBytes) throw new Error(errors[413]);
    return response.arrayBuffer();
}

let active;
export function openReader(source, endpoint) {
    active?.close();
    const dialog = active = document.createElement('dialog');
    dialog.className = 'soa-pdf';
    dialog.setAttribute('aria-label', 'PDF preview');
    dialog.innerHTML = `
        <header>
          <strong></strong>
          <nav aria-label="Pages">
            <button data-prev aria-label="Previous page" title="Previous page">‹</button>
            <output aria-label="Page"></output>
            <button data-next aria-label="Next page" title="Next page">›</button>
          </nav>
          <nav aria-label="Zoom">
            <button data-minus aria-label="Zoom out" title="Zoom out">−</button>
            <button data-fit aria-label="Fit width" title="Fit width">Fit</button>
            <button data-plus aria-label="Zoom in" title="Zoom in">+</button>
          </nav>
          <button data-close aria-label="Close PDF" title="Close PDF (Esc)" autofocus>×</button>
        </header>
        <div class="pdf-scroll" tabindex="0" role="region" aria-label="Document pages"></div>
        <div class="pdf-message" role="status">Opening PDF…</div>`;
    const q = selector => dialog.querySelector(selector);
    const name = q('strong'), scroll = q('.pdf-scroll'), message = q('.pdf-message');
    name.textContent = source instanceof File ? source.name : source.split('/').pop();
    name.title = name.textContent;
    const controller = new AbortController();
    const { signal } = controller;
    let loading, cleanup;
    dialog.addEventListener('close', () => {
        controller.abort();
        cleanup?.();
        loading?.destroy().catch(() => {});
        dialog.remove();
        if (active === dialog) active = null;
    }, { once: true });
    q('[data-close]').onclick = () => dialog.close();
    // A disabled Next/Previous button can drop focus to the body. Keep
    // document shortcuts out of the terminal even in that case.
    window.addEventListener('keydown', event => {
        if (dialog.open) event.stopPropagation();
    }, { signal, capture: true });
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    document.body.appendChild(dialog);
    dialog.showModal();

    async function start() {
        const bytes = await read(source, endpoint, signal);
        if (signal.aborted) return;
        if (bytes.byteLength > maxBytes) throw new Error(errors[413]);
        const pdf = await import(assets + 'pdf.min.mjs');
        if (signal.aborted) return;
        pdf.GlobalWorkerOptions.workerSrc = assets + 'pdf.worker.min.mjs';
        loading = pdf.getDocument({
            data: new Uint8Array(bytes), isEvalSupported: false, enableXfa: false,
            standardFontDataUrl: assets + 'standard_fonts/', wasmUrl: assets + 'wasm/',
        });
        loading.onPassword = () => {
            if (signal.aborted) return;
            fail('This PDF requires a password. Open it in your device’s PDF app.');
            loading.destroy().catch(() => {});
        };
        const doc = await loading.promise;
        const first = await doc.getPage(1);
        if (signal.aborted) return;
        message.hidden = true;
        dialog.classList.add('ready');
        cleanup = pages(doc, first.getViewport({ scale: 1 }), scroll, q, dialog, signal);
    }
    function fail(reason) {
        if (signal.aborted) return;
        message.textContent = reason;
        const button = document.createElement('button');
        button.textContent = 'Choose from device';
        button.onclick = choosePdf;
        message.appendChild(button);
    }
    start().catch(e => {
        if (message.querySelector('button')) return;
        fail([unavailable, ...Object.values(errors)].includes(e.message) ? e.message : 'Could not display this PDF.');
    });
}

// Keep lightweight page placeholders for scrolling. Only render sheets close
// to the viewport and release their canvases when the reader moves away.
function pages(doc, first, scroll, q, dialog, signal) {
    const sheets = [], live = new Map();
    let current = 0, zoom = 1, frame, width, closed = false;
    const prev = q('[data-prev]'), next = q('[data-next]'), output = q('output');
    const plus = q('[data-plus]'), minus = q('[data-minus]'), fit = q('[data-fit]');
    const show = i => {
        current = i;
        output.textContent = `${i + 1} / ${doc.numPages}`;
        prev.disabled = !i;
        next.disabled = i === doc.numPages - 1;
    };
    function go(i) {
        if (!sheets[i]) return;
        scroll.scrollTop = sheets[i].offsetTop - sheets[0].offsetTop;
        show(i);
    }
    prev.onclick = () => go(current - 1);
    next.onclick = () => go(current + 1);
    window.addEventListener('keydown', e => {
        if (!dialog.open || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') go(current + (e.key === 'ArrowLeft' ? -1 : 1));
        else if (e.key === '+' || e.key === '=') plus.click();
        else if (e.key === '-') minus.click();
        else if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) {
            const amount = e.key.startsWith('Page') ? scroll.clientHeight * 0.85 : 48;
            scroll.scrollBy(0, e.key.endsWith('Up') ? -amount : amount);
        } else return;
        e.preventDefault();
        e.stopImmediatePropagation();
    }, { signal, capture: true });
    function track() {
        frame = null;
        const center = scroll.scrollTop + scroll.clientHeight * 0.5;
        let lo = 0, hi = sheets.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (sheets[mid].offsetTop <= center) lo = mid;
            else hi = mid - 1;
        }
        if (lo !== current) show(lo);
    }
    scroll.onscroll = () => { if (!frame) frame = requestAnimationFrame(track); };

    function drop(sheet) {
        const entry = live.get(sheet);
        if (!entry) return;
        live.delete(sheet);
        entry.task?.cancel();
        entry.page?.cleanup();
        if (entry.canvas) entry.canvas.width = entry.canvas.height = 0;
        sheet.replaceChildren();
    }
    async function render(sheet) {
        const entry = {};
        live.set(sheet, entry);
        try {
            const page = await doc.getPage(Number(sheet.dataset.page));
            if (live.get(sheet) !== entry) return;
            entry.page = page;
            const size = page.getViewport({ scale: 1 });
            sheet.style.aspectRatio = size.width + ' / ' + size.height;
            // Bound backing-store memory, including on high-DPI phones.
            const scale = Math.min(width * Math.min(devicePixelRatio || 1, 2) / size.width,
                Math.sqrt(5000000 / (size.width * size.height)), 8192 / Math.max(size.width, size.height));
            const viewport = page.getViewport({ scale });
            const canvas = entry.canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            entry.task = page.render({ canvas, viewport });
            await entry.task.promise;
            if (live.get(sheet) === entry) sheet.replaceChildren(canvas);
        } catch {
            if (live.get(sheet) === entry) sheet.textContent = 'Could not render page ' + sheet.dataset.page;
        }
    }
    const observer = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
            if (closed) return;
            if (!isIntersecting) drop(target);
            else if (!live.has(target)) render(target);
        }
    }, { root: scroll, rootMargin: '300px 0px' });
    for (let i = 1; i <= doc.numPages; i++) {
        const sheet = document.createElement('div');
        sheet.className = 'pdf-page';
        sheet.dataset.page = String(i);
        sheet.setAttribute('role', 'img');
        sheet.setAttribute('aria-label', 'Page ' + i);
        sheets.push(sheet);
        scroll.appendChild(sheet);
        observer.observe(sheet);
    }
    scroll.style.setProperty('--paper-ratio', first.width + ' / ' + first.height);
    function layout(z) {
        const w = Math.max(1, Math.round((scroll.clientWidth - 24) * z));
        if (width === w) return;
        const sheet = sheets[current];
        const offset = width ? (scroll.scrollTop - sheet.offsetTop) / sheet.offsetHeight : 0;
        const horizontal = width ? (scroll.scrollLeft + scroll.clientWidth / 2) / scroll.scrollWidth : 0.5;
        width = w;
        zoom = z;
        scroll.style.setProperty('--paper-width', w + 'px');
        if (offset) scroll.scrollTop = sheet.offsetTop + sheet.offsetHeight * offset;
        scroll.scrollLeft = scroll.scrollWidth * horizontal - scroll.clientWidth / 2;
        for (const page of [...live.keys()]) { drop(page); render(page); }
        plus.disabled = z >= 3;
        minus.disabled = z <= 0.5;
        fit.textContent = z === 1 ? 'Fit' : Math.round(z * 100) + '%';
    }
    plus.onclick = () => layout(zoom + 0.25);
    minus.onclick = () => layout(zoom - 0.25);
    fit.onclick = () => layout(1);
    layout(1);
    show(0);
    const resize = new ResizeObserver(() => layout(zoom));
    resize.observe(scroll);
    return () => {
        closed = true;
        resize.disconnect();
        observer.disconnect();
        cancelAnimationFrame(frame);
        for (const sheet of live.keys()) drop(sheet);
    };
}
