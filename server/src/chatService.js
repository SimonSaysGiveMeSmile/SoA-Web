'use strict';

const http = require('node:http');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { WebSocketServer } = require('ws');
const { chatSite, ChromePipe, ChatPage } = require('./chatBrowser');

const SECRET = /^[0-9a-f]{64}$/;
const RECONNECT_MS = 90_000;

// The HTTP proxy can accept writes long before the browser sees them. Bound
// outstanding frames end to end, keeping only the latest unsent image. Frames
// are numbered implicitly in WebSocket order, starting over on every socket.
function frameStream(ws, enabled) {
    let sent = 0, seen = 0, latest;
    function write(data) {
        if (!enabled) {
            if (ws.bufferedAmount < 1024 * 1024) ws.send(data);
        } else if (sent - seen < 2) {
            sent++;
            ws.send(data);
        } else latest = data;
    }
    return {
        write,
        acknowledge(frame) {
            if (!Number.isSafeInteger(frame) || frame <= seen || frame > sent) return;
            seen = frame;
            if (latest) { write(latest); latest = null; }
        },
        pause() { latest = null; seen = sent; },
    };
}

// The authenticated /preview proxy strips SoA credentials upstream. Require a
// one-time ticket from its HTTP gate as well, including on older WS proxies.
function createService({ root, origins, Browser = ChromePipe, Page = ChatPage }) {
    const tickets = new Map();
    const profiles = new Map();
    const wss = new WebSocketServer({ noServer: true, maxPayload: 384 * 1024, perMessageDeflate: false });
    const trusted = req => req.headers.host === '127.0.0.1:' + server.address().port &&
        !!req.headers.origin && origins.includes(req.headers.origin);
    const server = http.createServer((req, res) => {
        if (!trusted(req) || req.method !== 'POST' || req.headers['x-soa-chat'] !== '1' || req.url.split('?')[0] !== '/ticket') {
            res.writeHead(403).end(); return;
        }
        for (const [id, t] of tickets) if (t.expires < Date.now()) tickets.delete(id);
        if (tickets.size >= 64) { res.writeHead(429).end(); return; }
        const ticket = randomBytes(32).toString('hex');
        tickets.set(ticket, { origin: req.headers.origin, expires: Date.now() + 15000 });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ticket }));
    });
    server.on('upgrade', (req, socket, head) => {
        if (!trusted(req) || req.url.split('?')[0] !== '/view' || wss.clients.size >= 48) {
            socket.destroy(); return;
        }
        wss.handleUpgrade(req, socket, head, ws => connect(ws, req.headers.origin));
    });

    function dispose(profile, tab, entry) {
        if (profile.tabs.get(tab) !== entry) return;
        clearTimeout(entry.expiry);
        profile.tabs.delete(tab);
        entry.page.close();
        entry.ws?.close();
        if (!profile.tabs.size) {
            profile.timer = setTimeout(() => profile.browser.close(), 20000);
            profile.timer.unref();
        }
    }
    function attach(ws, origin, m) {
        // Never share Google cookies or background audio with a chat profile.
        const youtube = chatSite(m.url) === 'www.youtube.com';
        const key = createHash('sha256').update(origin + '/' + m.profile + (youtube ? '/youtube' : '')).digest('hex');
        let profile = profiles.get(key);
        if (!profile) {
            if (profiles.size >= 4) throw new Error('Capacity');
            const browser = new Browser(path.join(root, key), { mute: youtube });
            profile = { browser, tabs: new Map() };
            profiles.set(key, profile);
            browser.once('closed', () => {
                profiles.delete(key);
                for (const entry of profile.tabs.values()) {
                    clearTimeout(entry.expiry);
                    entry.page.close();
                    entry.ws?.close(1011);
                }
                profile.tabs.clear();
            });
        }
        clearTimeout(profile.timer);
        let entry = profile.tabs.get(m.tab);
        if (entry && (entry.page.closed || entry.page.url !== m.url)) {
            dispose(profile, m.tab, entry);
            clearTimeout(profile.timer);
            entry = null;
        }
        if (!entry) {
            if (profile.tabs.size >= 16) throw new Error('Capacity');
            entry = { queue: Promise.resolve() };
            entry.page = new Page(profile.browser, m.url, data => {
                const client = entry.ws;
                if (client?.readyState !== 1) return;
                if (Buffer.isBuffer(data)) entry.frames.write(data);
                else client.send(JSON.stringify(data));
            });
            profile.tabs.set(m.tab, entry);
        }
        clearTimeout(entry.expiry);
        const old = entry.ws;
        entry.ws = ws;
        entry.frames = frameStream(ws, m.frameAck === true);
        if (m.frameAck === true) ws.send(JSON.stringify({ frameAck: true }));
        old?.close(1000);
        const failed = () => { if (entry.ws === ws) ws.close(1011); };
        const view = size => {
            entry.queue = entry.queue.then(() => entry.page.setView(size)).catch(failed);
        };
        let pending = 0;
        // A network switch can reconnect before the previous socket times out.
        // Restart the stream so a static page also sends a fresh first frame.
        if (old) view(null);
        view(m);
        ws.on('close', () => {
            if (entry.ws !== ws || profile.tabs.get(m.tab) !== entry) return;
            entry.ws = null;
            entry.frames = null;
            view(null);
            entry.expiry = setTimeout(() => dispose(profile, m.tab, entry), RECONNECT_MS);
            entry.expiry.unref();
        });
        return event => {
            if (entry.ws !== ws) return;
            if (event.type === 'close') dispose(profile, m.tab, entry);
            else if (event.type === 'frame') entry.frames.acknowledge(event.seen);
            else if (event.type === 'pause') { entry.frames.pause(); view(null); }
            else if (event.type === 'view') view(event);
            else {
                // Chrome processes pipe commands in order. Do not wait a full round trip
                // between keystrokes, or queue unbounded input on a stalled page.
                if (pending >= 256) { ws.close(1013); return; }
                pending++;
                entry.queue.then(() => {
                    if (entry.ws === ws) return entry.page.input(event);
                }).catch(failed).finally(() => pending--);
            }
        };
    }

    function connect(ws, origin) {
        let handle;
        const timer = setTimeout(() => ws.terminate(), 15000);
        ws.on('error', () => ws.terminate());
        ws.on('close', () => clearTimeout(timer));
        ws.on('message', (data, binary) => {
            if (ws.readyState !== 1) return;
            let m;
            try { m = JSON.parse(data); } catch (_) {}
            if (binary || typeof m?.type !== 'string') return ws.close(1008);
            if (handle) return handle(m);
            const ticket = tickets.get(m.ticket);
            tickets.delete(m.ticket);
            if (!ticket || ticket.origin !== origin || ticket.expires < Date.now() || m.type !== 'start' ||
                typeof m.profile !== 'string' || !SECRET.test(m.profile) || typeof m.tab !== 'string' || !SECRET.test(m.tab) ||
                typeof m.url !== 'string' || m.url.length > 4096 || !chatSite(m.url)) return ws.close(1008);
            clearTimeout(timer);
            try { handle = attach(ws, origin, m); } catch (_) { ws.close(1013); }
        });
    }
    const interval = setInterval(() => {
        for (const ws of wss.clients) {
            if (ws.waiting) ws.terminate();
            else { ws.waiting = true; ws.once('pong', () => { ws.waiting = false; }); ws.ping(); }
        }
    }, 25000);
    interval.unref();
    function close() {
        clearInterval(interval);
        for (const ws of wss.clients) ws.terminate();
        for (const profile of profiles.values()) {
            clearTimeout(profile.timer);
            profile.browser.close();
        }
        wss.close();
        server.close();
    }
    return { server, close };
}
module.exports = { createService };
