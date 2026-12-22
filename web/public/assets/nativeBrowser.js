// SoA Desktop puts a real WKWebView over this empty cell. Only the local
// dashboard has a bridge. Guest pages never receive scripts or SoA credentials.
export function nativeBrowserAvailable() {
    return location.hostname === '127.0.0.1' && window.top === window &&
        typeof window.webkit?.messageHandlers?.soaBrowser?.postMessage === 'function';
}

export function mountNativeBrowser({ node, url, signal, onState }) {
    const id = node.id;
    const bridge = window.webkit.messageHandlers.soaBrowser;
    const send = (action, params = {}) => bridge.postMessage({ action, id, ...params });
    let active = false, pending = 0, previous = '';
    const resize = new ResizeObserver(schedule);
    const overlays = new MutationObserver(changes => {
        // Avoid measuring on every hidden terminal repaint or clock tick.
        if (changes.some(change => change.target === document.body ||
            change.target.closest?.('[role="dialog"],[role="menu"],.soa-modal-backdrop,dialog,.topbar') ||
            change.attributeName === 'hidden' || change.attributeName === 'open')) schedule();
    });
    function schedule() {
        if (!pending && active) pending = setTimeout(place, 16);
    }
    function place() {
        pending = 0;
        if (!active) return;
        // Keep the context pull tab and status reveal strip accessible. They
        // overlap the cell by design and are not modal overlays.
        let { left, top, right, bottom } = node.getBoundingClientRect();
        const grip = document.querySelector('.ctx-pull')?.getBoundingClientRect();
        if (grip?.width && grip.right > left && grip.left < right) {
            if (grip.left < (left + right) / 2) left = grip.right;
            else right = grip.left;
        }
        for (const strip of document.querySelectorAll('.status-peek, .status-bar')) {
            const rect = strip.getBoundingClientRect();
            if (rect.height && rect.top > top) bottom = Math.min(bottom, rect.top);
        }
        const width = right - left, height = bottom - top;
        let covered = width < 2 || height < 2;
        // Native siblings always paint above HTML. Give the cell back while a
        // dashboard dialog, menu or popover covers it.
        for (const x of [left + 1, left + width / 2, left + width - 1]) {
            for (const y of [top + 1, top + height / 2, top + height - 1]) {
                if (!covered && !node.contains(document.elementFromPoint(x, y))) covered = true;
            }
        }
        const frame = { left, top, width, height, vw: innerWidth, vh: innerHeight };
        const key = covered ? 'hide' : JSON.stringify(frame);
        if (key === previous) return;
        previous = key;
        if (covered) send('hide');
        else send('place', frame);
    }
    function setActive(value) {
        if (active === value) return;
        active = value;
        previous = '';
        if (value) {
            resize.observe(node);
            overlays.observe(document.body, { attributes: true, childList: true, subtree: true,
                attributeFilter: ['hidden', 'open', 'class', 'style', 'aria-expanded'] });
            place();
        } else {
            resize.disconnect();
            overlays.disconnect();
            clearTimeout(pending);
            pending = 0;
            send('hide');
        }
    }
    window.addEventListener('resize', schedule, { signal });
    document.addEventListener('scroll', schedule, { capture: true, signal });
    document.addEventListener('visibilitychange', schedule, { signal });
    document.addEventListener('transitionend', schedule, { signal });
    window.addEventListener('soa-native-state', event => {
        if (event.detail?.id === id) onState(event.detail);
    }, { signal });
    signal.addEventListener('abort', () => { setActive(false); send('close'); }, { once: true });
    send('create', { url });
    return {
        setActive,
        navigate: url => send('navigate', { url }),
        back: () => send('back'),
        forward: () => send('forward'),
        reload: () => send('reload'),
        dismiss: () => send('dismiss'),
        external: () => send('external'),
    };
}
