'use strict';

// Vercel only. Keep the sender key out of the paired daemon and its child
// shells. No account lookup, persisted draft, identifying email headers or logs.
const { createHmac, randomBytes } = require('node:crypto');
const origins = new Set([
    'https://www.s0a.app', 'https://s0a.app',
    'http://127.0.0.1:4010', 'http://localhost:4010',
]);

// Best-effort per warm instance. Rotate the salt and discard counters together.
// Configure a platform rate limit for a deployment-wide cap.
let windowEnd = 0, salt, total;
const counts = new Map();
function limited(req) {
    const now = Date.now();
    if (now >= windowEnd) {
        windowEnd = now + 600_000;
        counts.clear();
        salt = randomBytes(32);
        total = 0;
    }
    if (total >= 30) return true;
    const ip = req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '';
    const bucket = createHmac('sha256', salt).update(ip.split(',')[0].trim()).digest('hex');
    const count = counts.get(bucket) || 0;
    if (count >= 3) return true;
    counts.set(bucket, count + 1);
    total++;
    return false;
}

module.exports = async function feedback(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    const reply = (status, payload = { ok: false }) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
    };
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return reply(403);
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
        res.statusCode = 204;
        return res.end();
    }
    const token = process.env.SOA_FEEDBACK_RESEND_KEY?.trim();
    if (req.method === 'GET') return reply(200, { ready: !!token });
    if (req.method !== 'POST') return reply(405);
    if (!origin) return reply(403);
    if (!token) return reply(503);
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return reply(415);
    const key = req.headers['idempotency-key'];
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(key)) return reply(400);
    const body = req.body;
    if (typeof body?.message !== 'string' || Object.keys(body).length !== 1 ||
        !body.message.trim() || body.message.length > 2000) return reply(400);
    if (limited(req)) return reply(429);

    try {
        const sent = await fetch('https://api.resend.com/emails', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
            headers: {
                'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
                'Idempotency-Key': 'feedback/' + key,
            },
            body: JSON.stringify({
                from: 'SoA Feedback <feedback@s0a.app>',
                to: ['info@s0a.app'],
                subject: 'Anonymous SoA feedback',
                text: body.message.trim(),
            }),
        });
        if (sent.ok && (await sent.json()).id) return reply(202, { ok: true });
    } catch (_) { /* A failed or uncertain handoff must keep the draft editable. */ }
    return reply(502);
};
