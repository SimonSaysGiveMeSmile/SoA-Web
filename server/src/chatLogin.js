'use strict';

// Sign-in is performed by the person at this Mac in stock Chrome. Never attach
// DevTools, inspect the page, or accept a URL, PID or profile path from the UI.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { findChrome } = require('./agentBrowser');

const SITES = new Map([
    ['chatgpt.com', 'https://chatgpt.com/'],
    ['claude.ai', 'https://claude.ai/'],
    ['gemini.google.com', 'https://gemini.google.com/app'],
    ['www.youtube.com', 'https://www.youtube.com/'],
]);
const FORWARDED = ['cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'tailscale-user-login'];

function launch(dir, site) {
    const chrome = findChrome();
    if (!chrome) throw new Error('Chrome unavailable');
    return spawn(chrome, ['--user-data-dir=' + dir, '--no-first-run', '--no-default-browser-check',
        '--new-window', SITES.get(site)], { stdio: 'ignore' });
}

// Ask only our child application to quit normally so Chrome flushes its profile.
// Never quit by app name, kill a process, or attach to an existing browser.
function quit(child) {
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return;
    const script = 'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(' + child.pid + ').terminate';
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 4000 }, () => {});
}

function createLoginService({ root, origins, open = launch, requestQuit = quit, waitMs = 7000 }) {
    const jobs = new Map();
    const dispose = job => {
        clearTimeout(job.expiry);
        jobs.delete(job.id);
        // Only discard a temporary login profile after its Chrome has exited.
        if (!job.used && job.exited) fs.rm(job.dir, { recursive: true, force: true, maxRetries: 2 }, () => {});
    };
    function start(id, origin, site) {
        const profile = randomBytes(32).toString('hex');
        // Same per-dashboard mapping as chatService. The profile key is withheld
        // until the user chooses to switch and the native process has exited.
        const suffix = site === 'www.youtube.com' ? '/youtube' : '';
        const dir = path.join(root, createHash('sha256').update(origin + '/' + profile + suffix).digest('hex'));
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        fs.mkdirSync(dir, { mode: 0o700 });
        const job = { id, origin, site, profile, dir };
        try { job.child = open(dir, site); }
        catch (error) { fs.rmdir(dir, () => {}); throw error; }
        jobs.set(id, job);
        job.closed = new Promise(resolve => {
            job.child.once('error', () => { job.failed = true; });
            job.child.once('close', (code) => {
                job.exited = true;
                job.failed ||= code !== 0;
                job.expiry = setTimeout(() => dispose(job), 30 * 60 * 1000);
                job.expiry.unref();
                resolve();
            });
        });
        return job;
    }
    const server = http.createServer(async (req, res) => {
        const send = (status, data = {}) => {
            res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' });
            res.end(JSON.stringify(data));
        };
        const h = req.headers;
        const origin = h.origin;
        if (req.method !== 'POST' || !['/start', '/use', '/cancel'].includes(req.url) ||
            h.host !== '127.0.0.1:' + server.address().port || req.socket.remoteAddress !== '127.0.0.1' ||
            !origins.includes(origin) || h['x-soa-chat'] !== '1' || FORWARDED.some(name => name in h)) return send(403);
        let body = '';
        try {
            for await (const chunk of req) {
                if (body.length + chunk.length > 512) return send(413);
                body += chunk;
            }
            const { id, site } = JSON.parse(body);
            if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || !SITES.has(site)) return send(400);
            let job = jobs.get(id);
            if (job && (job.origin !== origin || job.site !== site)) return send(404);
            if (req.url === '/start') {
                if (!job) {
                    if (jobs.size >= 12 || [...jobs.values()].some(j => j.site === site && !j.exited)) return send(409);
                    try { job = start(id, origin, site); } catch (_) { return send(503); }
                }
                if (job.failed || job.used) return send(410);
                return send(200, { opened: true });
            }
            if (!job) return send(404);
            if (job.busy) return send(409);
            if (job.used) return req.url === '/use' ? send(200, { profile: job.profile }) : send(409);
            if (!job.exited) {
                job.busy = true;
                try {
                    requestQuit(job.child);
                    let timer;
                    await Promise.race([job.closed, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
                    clearTimeout(timer);
                } finally { job.busy = false; }
                if (!job.exited) return send(423);
            }
            if (req.url === '/cancel' || job.failed) {
                dispose(job);
                return send(job.failed ? 410 : 200);
            }
            job.used = true;
            return send(200, { profile: job.profile });
        } catch (_) { return send(400); }
    });
    return server;
}

module.exports = { createLoginService };
