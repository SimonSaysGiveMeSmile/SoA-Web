'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const feedback = require('../../api/feedback');

const origin = 'https://www.s0a.app';
const key = 'ad082f92-5dac-46f0-9e49-20e312170a4b';
function request({ method = 'POST', body = { message: '  More contrast\nplease  ' }, headers } = {}) {
    const req = { method, body, headers: {
        origin, 'content-type': 'application/json', 'idempotency-key': key,
        cookie: 'session=private', authorization: 'Bearer private', 'x-forwarded-for': '192.0.2.7',
        ...headers,
    } };
    const res = {
        headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        end(data) { this.data = data && JSON.parse(data); },
    };
    return Promise.resolve(feedback(req, res)).then(() => res);
}

test('feedback is opt-in, private and addressed only to the SoA mailbox', async t => {
    const previous = process.env.SOA_FEEDBACK_RESEND_KEY;
    delete process.env.SOA_FEEDBACK_RESEND_KEY;
    t.after(() => {
        if (previous == null) delete process.env.SOA_FEEDBACK_RESEND_KEY;
        else process.env.SOA_FEEDBACK_RESEND_KEY = previous;
    });
    const calls = [];
    let result;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push([url, options]);
        return result;
    });
    assert.equal((await request()).statusCode, 503);
    process.env.SOA_FEEDBACK_RESEND_KEY = 'test-only';
    assert.equal((await request({ method: 'GET' })).data.ready, true);
    assert.equal((await request({ headers: { origin: 'https://attacker.example' } })).statusCode, 403);
    assert.equal((await request({ headers: { 'content-type': 'text/plain' } })).statusCode, 415);
    assert.equal((await request({ method: 'PUT' })).statusCode, 405);
    for (const body of [{}, { message: '  ' }, { message: 'a'.repeat(2001) },
        { message: 'test', to: 'other@example.com' }, { message: 1 }, { message: 'ok', profile: {} }]) {
        assert.equal((await request({ body })).statusCode, 400);
    }
    assert.equal(calls.length, 0);
    result = { ok: true, json: async () => ({ id: 'provider-id' }) };
    const sent = await request();
    assert.equal(sent.statusCode, 202);
    assert.deepEqual(sent.data, { ok: true });
    const [url, options] = calls[0];
    assert.equal(url, 'https://api.resend.com/emails');
    assert.deepEqual(JSON.parse(options.body), {
        from: 'SoA Feedback <feedback@s0a.app>', to: ['info@s0a.app'],
        subject: 'Anonymous SoA feedback', text: 'More contrast\nplease',
    });
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer test-only', 'Idempotency-Key': 'feedback/' + key });
    result = { ok: false };
    assert.equal((await request()).statusCode, 502);
    result = { ok: true, json: async () => ({}) };
    assert.equal((await request()).statusCode, 502);
    assert.equal((await request()).statusCode, 429);
    assert.equal(calls.length, 3);
});
