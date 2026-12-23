'use strict';

// A private human-operated browser. Never register these pages with agentBrowser,
// its command API or the shared monitor. Chrome speaks only over inherited pipes.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { findChrome } = require('./agentBrowser');

const CHAT = new Map([
    ['chatgpt.com', 'chatgpt.com'], ['chat.openai.com', 'chatgpt.com'],
    ['claude.ai', 'claude.ai'], ['gemini.google.com', 'gemini.google.com'],
    ['www.youtube.com', 'www.youtube.com'], ['youtube.com', 'www.youtube.com'], ['m.youtube.com', 'www.youtube.com'],
]);
const LOGIN = new Set(['accounts.google.com', 'accounts.google.ca', 'appleid.apple.com', 'account.apple.com',
    'login.live.com', 'login.microsoftonline.com']);
function host(raw) {
    try {
        const url = new URL(raw);
        if (url.protocol === 'https:' && !url.port && !url.username && !url.password) return url.hostname;
    } catch (_) {}
    return null;
}
function chatSite(raw) { return CHAT.get(host(raw)) || null; }
function canVisit(site, raw) {
    const name = host(raw);
    if (site === 'www.youtube.com') return chatSite(raw) === site ||
        ['consent.youtube.com', 'consent.google.com', 'accounts.google.com', 'accounts.google.ca'].includes(name);
    return !!site && (chatSite(raw) === site || LOGIN.has(name) ||
        (site === 'chatgpt.com' && ['auth.openai.com', 'auth0.openai.com'].includes(name)) ||
        (site === 'claude.ai' && name === 'auth.anthropic.com'));
}

function youtubeVideo(raw) {
    if (chatSite(raw) !== 'www.youtube.com') return null;
    const url = new URL(raw);
    const id = url.pathname === '/watch' ? url.searchParams.get('v') :
        url.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)\/?$/)?.[1];
    return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
}

const clamp = (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n) || 0)));
function inputCommand(m) {
    if (!m || typeof m !== 'object') return null;
    if (m.type === 'text' && typeof m.text === 'string' && m.text.length <= 65536) {
        return ['Input.insertText', { text: m.text }];
    }
    if (m.type === 'pointer' && ['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'].includes(m.action)
        && Number.isFinite(m.x) && Number.isFinite(m.y) && m.x >= 0 && m.y >= 0 && m.x <= 2200 && m.y <= 1600) {
        const wheel = m.action === 'mouseWheel';
        const button = m.button === 'left' ? 'left' : 'none';
        const params = { type: m.action, x: m.x, y: m.y, button, buttons: m.buttons === 1 ? 1 : 0 };
        if (wheel) Object.assign(params, { deltaX: clamp(m.dx, -3000, 3000), deltaY: clamp(m.dy, -3000, 3000) });
        else if (m.action !== 'mouseMoved') params.clickCount = clamp(m.clicks, 1, 3);
        return ['Input.dispatchMouseEvent', params];
    }
    if (m.type !== 'key' || typeof m.key !== 'string' || m.key.length > 32) return null;
    const modifiers = clamp(m.modifiers, 0, 15);
    // Never dispatch host clipboard, file or browser shortcuts. Paste is explicit text.
    const params = { type: m.up ? 'keyUp' : 'keyDown', key: m.key,
        code: typeof m.code === 'string' ? m.code.slice(0, 32) : '',
        windowsVirtualKeyCode: clamp(m.keyCode, 0, 255), modifiers };
    if (modifiers & 6) {
        const key = m.key.toLowerCase();
        if (key === 'a' || key === 'z') {
            if (!m.up) params.commands = [key === 'a' ? 'selectAll' : (modifiers & 8 ? 'redo' : 'undo')];
        } else if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace', 'Enter'].includes(m.key)) return null;
    } else if (!m.up) {
        if (m.key === 'Enter') params.text = '\r';
        else if ([...m.key].length === 1) params.text = m.key;
    }
    return ['Input.dispatchKeyEvent', params];
}

class ChromePipe extends EventEmitter {
    constructor(profile, { mute = false } = {}) {
        super();
        const bin = findChrome();
        if (!bin) throw new Error('Chrome unavailable');
        fs.mkdirSync(profile, { mode: 0o700, recursive: true });
        this.proc = spawn(bin, [
            '--remote-debugging-pipe', '--no-startup-window', '--start-minimized',
            '--no-first-run', '--no-default-browser-check', '--disable-notifications',
            // The dashboard is foreground even though its backing window is minimized.
            '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
            ...(mute ? ['--mute-audio'] : []),
            '--user-data-dir=' + profile,
        ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
        this.pending = new Map();
        this.nextId = 0;
        this.writer = this.proc.stdio[3];
        this.writer.on('error', () => this.stop());
        const reader = this.proc.stdio[4];
        reader.on('error', () => this.stop());
        let buffer = '';
        reader.setEncoding('utf8').on('data', chunk => {
            buffer += chunk;
            let end;
            while ((end = buffer.indexOf('\0')) !== -1) {
                let msg;
                try { msg = JSON.parse(buffer.slice(0, end)); } catch (_) { this.stop(); return; }
                buffer = buffer.slice(end + 1);
                if (msg.id) this.pending.get(msg.id)?.(msg);
                else if (msg.sessionId) this.emit(msg.sessionId, msg.method, msg.params);
                else if (msg.method === 'Target.detachedFromTarget') this.emit(msg.params.sessionId, 'detached');
                else if (msg.method === 'Target.targetCreated' && msg.params.targetInfo.openerId) {
                    // A site cannot leave an unmanaged popup on the user's desktop.
                    this.send('Target.closeTarget', { targetId: msg.params.targetInfo.targetId }).catch(() => {});
                }
            }
        });
        this.proc.on('error', () => this.stop());
        this.proc.on('close', () => this.stop());
        this.ready = Promise.all([
            this.send('Target.setDiscoverTargets', { discover: true }),
            this.send('Browser.setDownloadBehavior', { behavior: 'deny' }),
        ]);
    }
    send(method, params = {}, sessionId) {
        return new Promise((resolve, reject) => {
            if (this.closed) return reject(new Error('Browser closed'));
            const id = ++this.nextId;
            const timeout = setTimeout(() => this.pending.get(id)?.({ error: true }), method === 'Browser.close' ? 5000 : 45000);
            this.pending.set(id, response => {
                clearTimeout(timeout);
                this.pending.delete(id);
                if (response.error) reject(new Error('Browser command failed: ' + method));
                else resolve(response.result);
            });
            this.writer.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
        });
    }
    stop() {
        if (this.closed) return;
        this.closed = true;
        for (const done of this.pending.values()) done({ error: true });
        if (this.proc.exitCode == null) this.proc.kill();
        this.emit('closed');
    }
    close() {
        this.send('Browser.close').catch(() => this.stop());
    }
}

class ChatPage {
    constructor(browser, url, notify) {
        this.browser = browser;
        this.url = url;
        this.site = chatSite(url);
        if (!this.site) throw new Error('Unknown site');
        this.notify = notify;
        this.event = (method, params) => this.onEvent(method, params).catch(() => this.fail());
        this.ready = this.open();
    }
    async open() {
        await this.browser.ready;
        if (this.closed) return;
        const { targetId } = await this.browser.send('Target.createTarget', {
            url: 'about:blank', newWindow: true, windowState: 'minimized', background: true,
        });
        this.target = targetId;
        if (this.closed) return this.removeTarget();
        const { sessionId } = await this.browser.send('Target.attachToTarget', { targetId, flatten: true });
        if (this.closed) return;
        this.session = sessionId;
        this.browser.on(sessionId, this.event);
        await this.send('Page.enable');
        const { frameTree } = await this.send('Page.getFrameTree');
        this.main = frameTree.frame.id;
        await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
        await this.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
    }
    send(method, params) {
        return this.browser.send(method, params, this.session);
    }
    navigate(url) {
        this.send('Page.navigate', { url }).then(r => {
            if (r.errorText && r.errorText !== 'net::ERR_ABORTED') this.notify({ error: 'Could not load the site. Try reloading.' });
        }).catch(() => this.fail());
    }
    async back(fromVideo = false) {
        const { currentIndex, entries } = await this.send('Page.getNavigationHistory');
        const previous = entries[currentIndex - 1];
        const canReturn = previous && canVisit(this.site, previous.url) &&
            (!fromVideo || (chatSite(previous.url) === this.site && !youtubeVideo(previous.url)));
        if (canReturn) {
            await this.send('Page.navigateToHistoryEntry', { entryId: previous.id });
        } else if (fromVideo) this.navigate('https://www.youtube.com/');
    }
    async onEvent(method, p) {
        if (this.closed) return;
        if (method === 'Page.screencastFrame') {
            if (this.casting && this.host) this.notify(Buffer.from(p.data, 'base64'));
            await this.send('Page.screencastFrameAck', { sessionId: p.sessionId });
        } else if (method === 'Fetch.requestPaused') {
            const top = p.frameId === this.main;
            const video = top && this.site === 'www.youtube.com' && youtubeVideo(p.request.url);
            if (video) {
                await this.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' });
                this.notify({ youtubeVideo: video });
                return;
            }
            const allow = top ? canVisit(this.site, p.request.url) : !!host(p.request.url);
            if (allow) await this.send('Fetch.continueRequest', { requestId: p.requestId });
            else {
                await this.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' });
                if (top) this.notify({ notice: 'Use ↗ to open links outside this site.' });
            }
        } else if (method === 'Page.navigatedWithinDocument' && p.frameId === this.main && this.site === 'www.youtube.com') {
            // YouTube selects most videos with pushState, without a document
            // request. Leave the browsing page on the results behind the player.
            const video = youtubeVideo(p.url);
            if (video) {
                this.notify({ youtubeVideo: video });
                await this.back(true);
            }
        } else if (method === 'Page.frameNavigated' && !p.frame.parentId) {
            this.main = p.frame.id;
            const name = host(p.frame.url);
            if (p.frame.url === 'about:blank' && !this.host) return;
            if (!name || !canVisit(this.site, p.frame.url)) return this.fail();
            this.host = name;
            this.notify({ host: name });
        } else if (method === 'Page.windowOpen') {
            if (canVisit(this.site, p.url)) this.navigate(p.url);
            else this.notify({ notice: 'Use ↗ to open links outside this site.' });
        } else if (method === 'Page.javascriptDialogOpening') {
            await this.send('Page.handleJavaScriptDialog', { accept: false });
        } else if (method === 'Page.fileChooserOpened') {
            this.notify({ notice: 'Use ↗ for file uploads.' });
        } else if (method === 'detached' || method === 'Inspector.detached' || method === 'Inspector.targetCrashed') this.fail();
    }
    async setView(view) {
        await this.ready;
        if (this.closed) return;
        if (!view) {
            if (!this.casting) return;
            this.casting = false;
            await this.send('Page.stopScreencast');
            await this.send('Emulation.setFocusEmulationEnabled', { enabled: false });
            return;
        }
        const width = clamp(view.width, 320, 2200);
        const height = clamp(view.height, 200, 1600);
        await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        if (this.casting || this.closed) return;
        await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        this.casting = true;
        if (this.host) this.notify({ host: this.host });
        if (!this.started) {
            this.started = true;
            this.navigate(this.url);
        }
        await this.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: 1560, maxHeight: 1180, everyNthFrame: 1 });
    }
    async input(m) {
        if (!this.casting || this.closed) return;
        if (m.type === 'reload') return this.send('Page.reload');
        if (m.type === 'back') return this.back();
        if (m.type === 'copy') {
            // Only the user's selection, on a copy gesture. No caller-provided script.
            const { result } = await this.send('Runtime.evaluate', {
                expression: 'String(window.getSelection()).slice(0,65536)', returnByValue: true,
            });
            if (typeof result.value === 'string' && result.value) this.notify({ selection: result.value });
            return;
        }
        const command = inputCommand(m);
        if (command) await this.send(...command);
    }
    fail() {
        if (!this.closed) this.notify({ error: 'The chat browser stopped. Reconnect to continue.' });
        this.close();
    }
    removeTarget() {
        this.browser.send('Target.closeTarget', { targetId: this.target }).catch(() => {});
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        if (this.session) this.browser.off(this.session, this.event);
        if (this.target) this.removeTarget();
    }
}

module.exports = { chatSite, canVisit, inputCommand, ChromePipe, ChatPage };
