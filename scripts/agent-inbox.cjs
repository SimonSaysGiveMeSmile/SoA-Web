// Agent notes use the existing soa-bus inbox, never the terminal input stream.
// This helper is also usable by CLI-only installs; it does not load the daemon.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function stateDir() {
    if (process.env.SOA_WEB_STATE_DIR) return process.env.SOA_WEB_STATE_DIR;
    const local = path.join(os.homedir(), '.soa-web-local');
    return fs.existsSync(local) ? local : path.join(os.homedir(), '.soa-web');
}
function busDir() {
    return process.env.SOA_BUS_DIR || path.join(stateDir(), 'a2a');
}
function policyFile() { return path.join(stateDir(), 'agent-message-policy.json'); }
function mode() {
    try {
        const value = JSON.parse(fs.readFileSync(policyFile(), 'utf8')).mode;
        return ['inbox', 'block', 'terminal'].includes(value) ? value : 'inbox';
    } catch (_) { return 'inbox'; }
}
function setMode(value) {
    if (!['inbox', 'block', 'terminal'].includes(value)) throw new Error('Message mode must be inbox, block, or terminal');
    fs.mkdirSync(stateDir(), { recursive: true });
    const temporary = policyFile() + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ mode: value }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, policyFile());
    return value;
}
function validId(value) { return Number.isSafeInteger(Number(value)) && Number(value) > 0; }
function isNote(body) {
    return body.action === 'send' || body.action === 'broadcast' || (body.action === 'goal' && body.verb === 'btw');
}

// Same cohort and inactive-project rules as the session API. Unknown selectors
// resolve to nothing, never the whole fleet.
function targets(body, snapshot, sender) {
    const selector = body.action === 'broadcast' ? body.to : body.id;
    const name = String(selector ?? '').trim();
    const rows = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    const explicit = Array.isArray(selector) || /^\d+$/.test(name);
    const lifecycle = ['active', 'inactive', 'archive'].includes(name);
    const group = /^group:(.+)$/i.exec(name)?.[1].trim();
    const meeting = /^meeting:(.+)$/i.exec(name)?.[1].trim();
    const signals = {
        working: row => row.status === 'working', done: row => row.status === 'done',
        attention: row => row.attention, stuck: row => row.stuck, idle: row => row.idle,
        highContext: row => row.highContext, limited: row => row.limited,
    };
    const ids = new Set((Array.isArray(selector) ? selector : [selector]).map(Number));
    return rows.filter(row => {
        if (!validId(row.id) || row.id === sender) return false;
        if (!explicit && !lifecycle && body.includeInactive !== true && (row.lifecycle || 'active') !== 'active') return false;
        if (explicit) return ids.has(row.id);
        if (name === 'all') return true;
        if (lifecycle) return (row.lifecycle || 'active') === name;
        if (group) return row.group === group;
        if (meeting) return row.meeting === meeting;
        return Object.hasOwn(signals, name) && !!signals[name](row);
    });
}

function deliver(body, snapshot, sender) {
    if (mode() === 'block') return { ok: false, code: 'AGENT_MESSAGES_BLOCKED', delivery: 'blocked', submitted: false,
        error: 'Agent messages are disabled. Do not retry through terminal input.' };
    const text = String(body.text || '');
    if (!text.trim() || Buffer.byteLength(text, 'utf8') > 12000) {
        return { ok: false, error: 'Agent notes must contain 1–12000 UTF-8 bytes', submitted: false };
    }
    const recipients = targets(body, snapshot, sender);
    if (!recipients.length) return { ok: false, error: 'No matching recipient other than the sender', submitted: false };
    const source = (snapshot.sessions || []).find(row => row.id === sender);
    const from = `#${sender}${source?.title ? ' ' + source.title : ''}`;
    const directory = path.join(busDir(), 'dm');
    const delivered = [];
    for (const target of recipients) {
        const record = { t: Date.now(), from, to: String(target.id), msg: text,
            kind: 'agent-note', via: 'soa-sessions', submitted: false };
        try {
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            // One append; no read/rewrite race with simultaneous senders.
            fs.appendFileSync(path.join(directory, `${target.id}.jsonl`), JSON.stringify(record) + '\n', { mode: 0o600 });
            delivered.push(target.id);
        } catch (_) {
            return { ok: false, delivery: 'inbox', delivered, submitted: false,
                error: 'Could not save an agent note. No terminal fallback was attempted.' };
        }
    }
    return { ok: true, delivery: 'inbox', delivered, submitted: false,
        note: 'Saved as an agent note, not a user prompt. Read with soa-sessions inbox or soa-bus inbox.' };
}

function read(id, { limit = 50, since = 0 } = {}) {
    if (!validId(id)) throw new Error('A positive tab id is required');
    const file = path.join(busDir(), 'dm', `${Number(id)}.jsonl`);
    let fd;
    try { fd = fs.openSync(file, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    try {
        const size = fs.fstatSync(fd).size;
        const start = Math.max(0, size - 1024 * 1024);
        const buffer = Buffer.alloc(size - start);
        const count = fs.readSync(fd, buffer, 0, buffer.length, start);
        let text = buffer.subarray(0, count).toString('utf8');
        if (start) text = text.slice(text.indexOf('\n') + 1);
        const records = [];
        for (const line of text.split('\n')) {
            try {
                const record = JSON.parse(line);
                if (typeof record.msg === 'string' && Number(record.t) > since) records.push(record);
            } catch (_) { /* tolerate incomplete/legacy records */ }
        }
        return records.slice(-Math.max(1, Math.min(200, Number(limit) || 50)));
    } finally { fs.closeSync(fd); }
}
function printable(value) { return String(value).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''); }
function format(records) {
    if (!records.length) return '(no agent messages)';
    return records.map(record => `[${new Date(record.t).toLocaleString()}] Agent ${printable(record.from)} → #${printable(record.to)}\n${printable(record.msg)}`).join('\n\n');
}

module.exports = { stateDir, busDir, mode, setMode, isNote, targets, deliver, read, format, validId };
