/** Isolated end-to-end check: run against scripts/soa-testmode on :7799. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');
const port = Number(process.env.TEST_PORT || 7799);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
    const recovering = process.env.RECOVER === '1';
    const stateDir = process.env.TEST_STATE_DIR || path.join(require('node:os').homedir(), '.soa-web-test/desktop-stream-state');
    let cookie = '', query = '';
    if (recovering) {
        const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'session.json'), 'utf8'));
        query = '?t=' + encodeURIComponent(saved.token);
    } else {
        const response = await fetch(`http://127.0.0.1:${port}/api/tabs`);
        assert.equal(response.ok, true);
        cookie = response.headers.get('set-cookie')?.split(';')[0];
        assert.ok(cookie, 'session cookie');
    }
    const events = new Map();
    const connect = () => new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers: cookie ? { Cookie: cookie } : {} });
        events.set(ws, []);
        ws.on('message', raw => {
            const msg = JSON.parse(raw.toString());
            if (msg.t.startsWith('desktop-')) events.get(ws).push(msg);
        });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
    });
    const input = (ws, kind) => ws.send(JSON.stringify({ v: 1, t: 'input', d: { kind } }));
    const waitFor = async (ws, type, match = () => true) => {
        for (let i = 0; i < 100; i++) {
            const found = events.get(ws).find(msg => msg.t === type && match(msg.d));
            if (found) return found;
            await sleep(100);
        }
        const states = events.get(ws).filter(msg => msg.t === 'desktop-status').map(msg => msg.d);
        throw Error(`Timed out waiting for ${type}; statuses: ${JSON.stringify(states)}`);
    };
    const owner = await connect();
    const viewer = await connect();
    try {
        if (!recovering) {
            input(owner, 'desktop-start');
            await waitFor(owner, 'desktop-status', status => status.state === 'ready');
        }
        input(viewer, 'desktop-subscribe');
        const status = await waitFor(viewer, 'desktop-status', d => d.state === 'live' || d.state === 'error');
        assert.equal(status.d.state, 'live', status.d.message);
        const image = await waitFor(viewer, 'desktop-frame');
        const bytes = Buffer.from(image.d.data, 'base64');
        assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
        assert.deepEqual([...bytes.subarray(-2)], [0xff, 0xd9]);
        assert.equal(events.get(owner).some(msg => msg.t === 'desktop-frame'), false);
        input(viewer, 'desktop-unsubscribe');
        if (process.env.KEEP_SHARE !== '1') {
            input(owner, 'desktop-stop');
            await waitFor(owner, 'desktop-status', d => d.state === 'off');
        }
        console.log(`PASS desktop stream: ${recovering ? 'restored' : 'authenticated start'} → ${bytes.length}-byte JPEG → unsubscribe${process.env.KEEP_SHARE === '1' ? ' → persisted' : ' → stop'}`);
    } finally {
        owner.close();
        viewer.close();
    }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
