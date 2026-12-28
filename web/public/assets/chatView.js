import { mountLogin } from '/assets/chatLogin.js?v=web-titles-20261228';

// A top-level Chrome page on the paired computer, shown in the web tab.
// The profile key belongs to this dashboard browser and backend. It never
// goes in a URL, a saved web tab, or a request to the chat provider.
function secret() {
    return [...crypto.getRandomValues(new Uint8Array(32))].map(n => n.toString(16).padStart(2, '0')).join('');
}
function profileKey(origin, site) {
    const key = 'soa_chat_profile:v1:' + origin;
    let id;
    try { id = localStorage.getItem(key + ':' + site) || localStorage.getItem(key); } catch (_) {}
    if (/^[a-f0-9]{64}$/.test(id)) return id;
    id = secret();
    try { localStorage.setItem(key, id); } catch (_) {}
    return id;
}

export function mountChat({ node, title, url, endpoint, loginEndpoint, signal, onHost, onTitle, onVideo }) {
    let tab = secret();
    const origin = new URL(endpoint('ticket')).origin;
    const host = new URL(url).hostname;
    const site = host === 'chat.openai.com' ? 'chatgpt.com' : host;
    let profile = profileKey(origin, site);
    const screen = document.createElement('img');
    screen.className = 'bw-chat-screen';
    screen.alt = title;
    screen.draggable = false;
    const input = document.createElement('textarea');
    input.className = 'bw-chat-key';
    input.setAttribute('aria-label', title + ' keyboard');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.spellcheck = false;
    const overlay = document.createElement('div');
    overlay.className = 'bw-chat-overlay';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const retry = document.createElement('button');
    retry.className = 'bw-btn';
    retry.type = 'button';
    retry.textContent = 'Reconnect';
    overlay.append(status, retry);
    node.classList.add('bw-chat');
    node.append(screen, input, overlay);

    let ws, active = false, visible = false, attempt = 0, generation = 0, loaded = false;
    let timer, resizeTimer, messageTimer, currentImage, copiedAt = 0;
    const login = loginEndpoint ? mountLogin({
        node, title, site, endpoint: loginEndpoint, signal, secret,
        switchProfile(next) {
            // Commit only after the separate Chrome has quit. Other live pages
            // keep their old profile and drafts until they are reopened.
            localStorage.setItem('soa_chat_profile:v1:' + origin + ':' + site, next);
            profile = next;
            reopen(url);
        },
    }) : null;
    const bounds = () => ({ width: node.clientWidth, height: node.clientHeight, dpr: window.devicePixelRatio || 1 });
    function write(data) {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
    }
    let wheel, wheelFrame;
    function flushWheel() {
        if (!wheel) return;
        cancelAnimationFrame(wheelFrame);
        write(wheel);
        wheel = null;
    }
    function send(data) {
        // A click, keystroke or pause must not overtake the last scroll.
        flushWheel();
        write(data);
    }
    function show(text = '', failed = false, notice = false) {
        clearTimeout(messageTimer);
        overlay.hidden = !text;
        overlay.classList.toggle('is-notice', notice);
        status.textContent = text;
        retry.hidden = !failed;
        if (notice) messageTimer = setTimeout(() => show(), 3900);
    }
    function disconnect() {
        ++generation;
        screen.onload = screen.onerror = null;
        cancelAnimationFrame(wheelFrame);
        wheel = null;
        clearTimeout(timer);
        ws?.close();
        ws = null;
        loaded = false;
    }
    function updateHost(hostname) {
        login?.onHost(hostname);
        onHost(hostname, url);
    }
    function reopen(nextUrl) {
        // A reconnect reattaches the old Chrome page for 90 seconds. Use a
        // fresh page ID here to leave the failed redirect, retaining login.
        send({ type: 'close' });
        disconnect();
        tab = secret();
        url = nextUrl;
        updateHost(new URL(url).hostname);
        onTitle?.('');
        screen.removeAttribute('src');
        if (currentImage) URL.revokeObjectURL(currentImage);
        currentImage = null;
        input.value = '';
        copiedAt = attempt = 0;
        if (visible) connect();
    }
    function failure(reason) {
        disconnect();
        if (!visible || signal.aborted) return;
        if (attempt++ < 2) {
            show('Connecting to ' + title + '…');
            timer = setTimeout(connect, attempt * 1000);
        } else show(reason, true);
    }
    async function connect() {
        disconnect();
        if (!visible || signal.aborted) return;
        const run = generation;
        const unavailable = onVideo
            ? 'YouTube browsing is unavailable on this computer. Paste a video link above to play it here.'
            : 'Chat browser unavailable on the connected computer.';
        show('Connecting to ' + title + '…');
        timer = setTimeout(() => failure(unavailable), 55000);
        try {
            const response = await fetch(endpoint('ticket'), {
                method: 'POST', headers: { 'x-soa-chat': '1', 'ngrok-skip-browser-warning': '1' },
                credentials: 'include', cache: 'no-store', signal,
            });
            if (run !== generation) return;
            if (response.status === 401 || response.status === 403) {
                disconnect();
                show('Reconnect to your computer to open this site.', true);
                return;
            }
            if (!response.ok) throw new Error();
            const { ticket } = await response.json();
            if (run !== generation) return;
            if (!/^[a-f0-9]{64}$/.test(ticket)) throw new Error();
            const socketUrl = new URL(endpoint('view'));
            socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
            let frameAck = false, received = 0;
            // Changing src may supersede an earlier image before load. The
            // cumulative receipt also retires skipped or undecodable images.
            const acknowledge = () => {
                if (frameAck && run === generation) write({ type: 'frame', seen: received });
            };
            screen.onload = screen.onerror = acknowledge;
            ws = new WebSocket(socketUrl);
            ws.onopen = () => {
                if (run === generation) send({ type: 'start', ticket, profile, tab, url, frameAck: true, ...bounds() });
            };
            ws.onclose = () => { if (run === generation) failure(unavailable); };
            ws.onmessage = event => {
                if (run !== generation) return;
                if (event.data instanceof Blob) {
                    received++;
                    if (!visible) { acknowledge(); return; }
                    clearTimeout(timer);
                    attempt = 0;
                    const previous = currentImage;
                    currentImage = URL.createObjectURL(event.data);
                    screen.src = currentImage;
                    if (previous) URL.revokeObjectURL(previous);
                    if (!loaded) { loaded = true; show(); }
                    return;
                }
                let m;
                try { m = JSON.parse(event.data); } catch (_) { return; }
                if (m.frameAck === true) frameAck = true;
                if (m.host) updateHost(m.host);
                if (typeof m.title === 'string') onTitle?.(m.title);
                if (m.youtubeVideo && visible) onVideo?.(m.youtubeVideo);
                if (m.notice) show(m.notice, false, true);
                if (m.error) { disconnect(); show(m.error, true); }
                if (m.selection && copiedAt && Date.now() - copiedAt < 3000) {
                    copiedAt = 0;
                    navigator.clipboard?.writeText(m.selection).catch(() => show('Clipboard access denied.', false, true));
                }
            };
        } catch (_) { if (run === generation) failure(unavailable); }
    }
    function sync() {
        const next = active && !document.hidden;
        if (visible === next) return;
        visible = next;
        if (!visible) {
            clearTimeout(timer);
            input.blur();
            if (ws?.readyState === WebSocket.OPEN) send({ type: 'pause' });
            else disconnect();
        } else if (ws?.readyState === WebSocket.OPEN) send({ type: 'view', ...bounds() });
        else { attempt = 0; connect(); }
    }
    retry.onclick = () => { attempt = 0; connect(); };
    document.addEventListener('visibilitychange', sync, { signal });
    function resized() {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => { if (visible) send({ type: 'view', ...bounds() }); }, 120);
    }
    // Moving to another screen can change pixel density without changing CSS size.
    window.addEventListener('resize', resized, { signal });
    const resize = new ResizeObserver(resized);
    resize.observe(node);
    signal.addEventListener('abort', () => {
        resize.disconnect();
        clearTimeout(resizeTimer);
        clearTimeout(messageTimer);
        send({ type: 'close' });
        disconnect();
        if (currentImage) URL.revokeObjectURL(currentImage);
    }, { once: true });

    // Map the displayed JPEG to Chrome CSS pixels (the JPEG may be Retina).
    function pointer(e, action, extra = {}) {
        const r = screen.getBoundingClientRect();
        const scale = (value, length, min, max) => Math.max(0, Math.min(1, value / length)) * Math.max(min, Math.min(max, length));
        const event = { type: 'pointer', action, x: scale(e.clientX - r.left, r.width, 320, 2200),
            y: scale(e.clientY - r.top, r.height, 200, 1600), ...extra };
        if (action !== 'mouseWheel') return send(event);
        // Trackpads can deliver several fractional deltas between paints. Keep
        // their sum, without crossing the per-command limit on the helper.
        const dx = extra.dx || 0, dy = extra.dy || 0;
        if (wheel && (Math.abs(wheel.dx + dx) > 3000 || Math.abs(wheel.dy + dy) > 3000)) flushWheel();
        if (!wheel) {
            wheel = { ...event, dx: 0, dy: 0 };
            wheelFrame = requestAnimationFrame(flushWheel);
        }
        wheel.dx += dx;
        wheel.dy += dy;
    }
    let touch, clicks = 0, lastClick, lastHover = 0;
    screen.onpointerdown = e => {
        if (e.button !== 0 || !loaded) return;
        e.preventDefault();
        screen.setPointerCapture(e.pointerId);
        if (e.pointerType === 'touch') { touch = { x: e.clientX, y: e.clientY }; return; }
        input.focus({ preventScroll: true });
        clicks = lastClick && e.timeStamp - lastClick.timeStamp < 400 &&
            Math.hypot(e.clientX - lastClick.clientX, e.clientY - lastClick.clientY) < 5 ? clicks % 3 + 1 : 1;
        lastClick = e;
        pointer(e, 'mousePressed', { button: 'left', buttons: 1, clicks });
    };
    screen.onpointermove = e => {
        if (touch) {
            const dy = touch.y - e.clientY;
            if (Math.abs(dy) > 3) {
                pointer(e, 'mouseWheel', { dy });
                touch.y = e.clientY;
                touch.scrolled = true;
            }
        } else if (e.pointerType !== 'touch') {
            if (e.timeStamp - lastHover < 32) return;
            lastHover = e.timeStamp;
            pointer(e, 'mouseMoved', { button: e.buttons === 1 ? 'left' : 'none', buttons: e.buttons });
        }
    };
    screen.onpointerup = e => {
        if (e.button !== 0) return;
        if (touch) {
            const tap = !touch.scrolled;
            touch = null;
            if (!tap) return;
            input.focus({ preventScroll: true });
            pointer(e, 'mousePressed', { button: 'left', buttons: 1 });
        }
        pointer(e, 'mouseReleased', { button: 'left', clicks });
    };
    screen.onpointercancel = () => { touch = null; };
    screen.addEventListener('wheel', e => {
        e.preventDefault();
        const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? node.clientHeight : 1;
        pointer(e, 'mouseWheel', { dx: e.deltaX * factor, dy: e.deltaY * factor });
    }, { passive: false });
    const text = value => { if (value) send({ type: 'text', text: value.slice(0, 65536) }); };
    input.onpaste = e => {
        e.stopPropagation(); e.preventDefault();
        text(e.clipboardData?.getData('text/plain'));
    };
    input.oninput = e => {
        if (!e.isComposing) { text(input.value); input.value = ''; }
    };
    input.oncompositionend = () => { text(input.value); input.value = ''; };
    input.onkeydown = input.onkeyup = e => {
        if (e.isComposing || ['Process', 'Dead', 'Unidentified'].includes(e.key)) return;
        const shortcut = e.ctrlKey || e.metaKey;
        if (shortcut && e.shiftKey) return; // SoA tab shortcuts
        if (shortcut && e.key.toLowerCase() === 'v') return; // native paste event
        if (shortcut && e.key.toLowerCase() === 'c') {
            e.preventDefault();
            if (e.type === 'keydown') { copiedAt = Date.now(); send({ type: 'copy' }); }
            return;
        }
        if (shortcut && !['a', 'z', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'backspace', 'enter'].includes(e.key.toLowerCase())) return;
        e.preventDefault();
        send({ type: 'key', key: e.key, code: e.code, keyCode: e.keyCode, up: e.type === 'keyup',
            modifiers: (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0) });
    };
    return {
        login,
        setActive(value) { active = value; sync(); },
        restart() { reopen('https://' + site + '/'); },
        back() { send({ type: 'back' }); },
        reload() { if (loaded) send({ type: 'reload' }); else retry.click(); },
    };
}
