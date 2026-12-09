/** View-only Mac screen stream for paired Son of Anton clients.
 * A local desktop arms sharing; the persisted intent survives browser and
 * daemon reconnects. ffmpeg runs only while a paired viewer is subscribed.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const WebSocket = require('ws');
const { MSG, frame } = require('./protocol');
const { stateFile } = require('./stateDir');

const MAX_JPEG_BYTES = 2 * 1024 * 1024;
const MAX_QUEUED_BYTES = 512 * 1024;

class DesktopStream {
    constructor({ spawnProcess = spawn, platform = process.platform, statePath = stateFile('desktop-share.json') } = {}) {
        this.spawnProcess = spawnProcess;
        this.platform = platform;
        this.statePath = statePath;
        let saved = {};
        try { if (statePath) saved = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (_) {}
        this.enabled = saved.enabled === true;
        this.sessionId = this.enabled && typeof saved.sessionId === 'string' ? saved.sessionId : null;
        if (!this.sessionId) this.enabled = false;
        this.session = null;
        this.viewers = new Set();
        this.child = null;
        this.bytes = Buffer.alloc(0);
        this.error = '';
    }

    _persist() {
        if (!this.statePath) return;
        const tmp = this.statePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ enabled: this.enabled, sessionId: this.sessionId }), { mode: 0o600 });
        fs.renameSync(tmp, this.statePath);
    }

    _sameSession(session) {
        return this.enabled && session && session.id === this.sessionId;
    }

    _currentState() { return this.error ? 'error' : this.child ? 'live' : 'ready'; }

    _send(ws, type, data) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(frame(type, data)); } catch (_) {}
        }
    }

    _status(state, message = '') {
        const data = { state, message, viewers: this.viewers.size };
        if (this.session) {
            for (const ws of this.session.sockets) this._send(ws, MSG.DESKTOP_STATUS, data);
        }
        return data;
    }

    status(session, ws) {
        if (this._sameSession(session)) this.session = session;
        this._send(ws, MSG.DESKTOP_STATUS, this._sameSession(session)
            ? { state: this._currentState(), message: this.error, viewers: this.viewers.size }
            : { state: 'off', viewers: 0 });
    }

    start(session, ws) {
        if (this.platform !== 'darwin') {
            this._send(ws, MSG.DESKTOP_STATUS, { state: 'error', message: 'Screen capture requires macOS.' });
            return;
        }
        if (this.sessionId !== session.id) { this._stopCapture(); this.viewers.clear(); }
        this.enabled = true;
        this.sessionId = session.id;
        this.session = session;
        this.error = '';
        try { this._persist(); }
        catch (err) {
            this.enabled = false;
            this._send(ws, MSG.DESKTOP_STATUS, { state: 'error', message: `Could not save screen-sharing state: ${err.message}` });
            return;
        }
        this._status(this._currentState());
        this._ensureCapture();
    }

    stop(session) {
        if (!this._sameSession(session)) return;
        this._stopCapture();
        this.viewers.clear();
        this.enabled = false;
        this.sessionId = null;
        this.error = '';
        this._persist();
        this._status('off');
        this.session = null;
    }

    restart(session, ws) {
        if (!this._sameSession(session)) { this.status(session, ws); return; }
        this.session = session;
        this._stopCapture();
        this.error = '';
        this._status('ready');
        this._ensureCapture();
    }

    // The fleet can rehydrate under a new primary session ID after a restart.
    // Local consent remains in force; migrate its scope to that restored fleet.
    rebindToRestoredSession(session) {
        if (!this.enabled || !session || this.sessionId === session.id) return;
        this._stopCapture();
        this.viewers.clear();
        this.session = session;
        this.sessionId = session.id;
        this.error = '';
        try { this._persist(); this._status('ready'); }
        catch (err) { this._captureFailed(`Could not save screen-sharing state: ${err.message}`); }
    }

    subscribe(session, ws) {
        if (!this._sameSession(session)) {
            this._send(ws, MSG.DESKTOP_STATUS, { state: 'off', viewers: 0 });
            return;
        }
        this.session = session;
        this.viewers.add(ws);
        this._status(this._currentState(), this.error);
        this._ensureCapture();
    }

    unsubscribe(ws) {
        if (!this.viewers.delete(ws)) return;
        if (!this.viewers.size) this._stopCapture();
        this._status(this._currentState(), this.error);
    }

    disconnect(_session, ws) { this.unsubscribe(ws); }

    _ensureCapture() {
        if (this.child || !this.enabled || this.error || !this.viewers.size) return;
        const args = [
            '-hide_banner', '-loglevel', 'error', '-nostdin',
            '-f', 'avfoundation', '-pixel_format', 'nv12', '-framerate', '4',
            '-capture_cursor', '1', '-i', process.env.SOA_DESKTOP_CAPTURE_DEVICE || 'Capture screen 0:none',
            '-vf', 'scale=1024:-2', '-q:v', '8', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
        ];
        let child;
        try { child = this.spawnProcess(process.env.SOA_FFMPEG || 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch (err) { this._captureFailed(err.message); return; }
        this.child = child;
        this.bytes = Buffer.alloc(0);
        let stderr = '';
        child.stdout.on('data', chunk => this._consume(chunk));
        child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-500); });
        child.on('error', err => { stderr = err.message; });
        child.on('close', code => {
            if (this.child !== child) return; // intentional stop
            this.child = null;
            this.bytes = Buffer.alloc(0);
            this._captureFailed(stderr.trim() || `Screen capture stopped (${code}).`);
        });
        this._status('live');
    }

    _captureFailed(message) {
        this.error = message;
        this._status('error', message);
    }

    _stopCapture() {
        const child = this.child;
        this.child = null;
        this.bytes = Buffer.alloc(0);
        // AVFoundation can leave ffmpeg spinning after SIGTERM. Capture has no
        // state to flush, so terminate it immediately when the last viewer leaves.
        if (child) { try { child.kill('SIGKILL'); } catch (_) {} }
    }

    _consume(chunk) {
        this.bytes = Buffer.concat([this.bytes, chunk]);
        while (this.bytes.length) {
            const start = this.bytes.indexOf(Buffer.from([0xff, 0xd8]));
            if (start < 0) { this.bytes = Buffer.alloc(0); return; }
            if (start) this.bytes = this.bytes.subarray(start);
            const end = this.bytes.indexOf(Buffer.from([0xff, 0xd9]), 2);
            if (end < 0) {
                if (this.bytes.length > MAX_JPEG_BYTES) this.bytes = Buffer.alloc(0);
                return;
            }
            const jpeg = this.bytes.subarray(0, end + 2);
            this.bytes = this.bytes.subarray(end + 2);
            if (jpeg.length <= MAX_JPEG_BYTES) {
                const data = frame(MSG.DESKTOP_FRAME, { data: jpeg.toString('base64'), ts: Date.now() });
                for (const ws of this.viewers) {
                    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < MAX_QUEUED_BYTES) {
                        try { ws.send(data); } catch (_) {}
                    }
                }
            }
        }
    }
}

module.exports = { DesktopStream };
