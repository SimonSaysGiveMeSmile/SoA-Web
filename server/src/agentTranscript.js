// The CLI's durable conversation, independent of terminal scrollback.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { identify } = require('./taskControl');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const locations = new Map();
function locate(agent, id, home = os.homedir()) {
    if (!UUID.test(id || '') || !['codex', 'claude'].includes(agent)) return null;
    const root = path.join(home, agent === 'codex' ? '.codex/sessions' : '.claude/projects');
    const key = root + '/' + id;
    if (locations.has(key) && fs.existsSync(locations.get(key))) return locations.get(key);
    const walk = (dir, depth) => {
        let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return null; }
        for (const ent of entries) {
            if (ent.isFile() && (ent.name === id + '.jsonl' || (agent === 'codex' && ent.name.endsWith('-' + id + '.jsonl')))) return path.join(dir, ent.name);
        }
        if (depth) for (const ent of entries.filter(e => e.isDirectory()).reverse()) { const found = walk(path.join(dir, ent.name), depth - 1); if (found) return found; }
        return null;
    };
    const file = walk(root, agent === 'codex' ? 3 : 1);
    if (file) locations.set(key, file);
    return file;
}
function messageFrom(record, agent) {
    const msg = agent === 'codex' ? (record.type === 'response_item' ? record.payload : null) : record.message;
    if (!msg || !['user', 'assistant'].includes(msg.role)) return null;
    if (agent === 'codex' && (msg.type !== 'message' || msg.channel === 'analysis')) return null;
    const content = typeof msg.content === 'string' ? msg.content : (msg.content || [])
        .filter(c => ['text', 'input_text', 'output_text'].includes(c.type)).map(c => c.text || '').join('\n');
    if (!content.trim()) return null;
    return { role: msg.role, text: content, timestamp: record.timestamp || null };
}
async function readPage(file, agent, { before, limit = 40, budget = 4 * 1024 * 1024 } = {}) {
    const handle = await fs.promises.open(file, 'r');
    try {
        const stat = await handle.stat();
        let end = before == null ? stat.size : Number(before);
        if (!Number.isSafeInteger(end) || end < 0 || end > stat.size) throw new Error('Invalid history cursor');
        let pos = end, carry = Buffer.alloc(0), scanned = 0, nextBefore = end;
        const messages = [];
        // Byte cursors preserve non-ASCII text. Bounded reads avoid loading
        // months of tool logs into memory just to display one page.
        while (pos > 0 && messages.length < limit && scanned < budget) {
            const len = Math.min(128 * 1024, pos); pos -= len;
            const block = Buffer.alloc(len); await handle.read(block, 0, len, pos); scanned += len;
            const data = Buffer.concat([block, carry]); let last = data.length;
            for (let n = data.length - 1; n >= -1; n--) {
                if (n !== -1 && data[n] !== 10) continue;
                if (n === -1 && pos > 0) break;
                const start = n + 1, line = data.subarray(start, last); last = n;
                if (!line.length) continue;
                nextBefore = pos + start;
                let message; try { message = messageFrom(JSON.parse(line.toString('utf8')), agent); } catch (_) {}
                if (message) { messages.push({ ...message, offset: nextBefore }); if (messages.length >= limit) break; }
            }
            if (messages.length >= limit) break;
            carry = data.subarray(0, Math.max(0, last));
            if (carry.length > budget) break;
        }
        // A single tool result can span several scan budgets. No complete
        // record means no cursor was set. Advance past the scanned bytes;
        // the incomplete JSON prefix on the next page will be ignored.
        if (nextBefore === end && pos < end) nextBefore = pos;
        const hasMore = nextBefore > 0 && !(pos === 0 && messages.length < limit);
        return { messages: messages.reverse(), nextBefore: hasMore ? nextBefore : null, hasMore };
    } finally { await handle.close(); }
}
function mount(app, requireAuthed, getSession) {
    app.get('/api/agent-history', requireAuthed, async (req, res) => {
        try {
            const tab = getSession(req)?.tabMgr?.get(Number(req.query.tab));
            if (!tab) return res.status(404).json({ ok: false, error: 'Tab unavailable' });
            const who = identify(tab), agent = who.agent;
            let sessionId = who.sessionId;
            if (!sessionId && agent === 'codex' && !req.query.session) {
                try {
                    const control = getSession(req)?.tabMgr?._taskManager?._taskControl?.control;
                    sessionId = await require('./codexThreadMatch').resolve(tab, control, { requireStable: false });
                } catch (_) { /* Offer the saved-conversation chooser instead. */ }
            }
            if (!sessionId || req.query.session) {
                let candidates = [];
                if (agent === 'codex') {
                    const cwd = require('./codexThreadMatch').workingCwd(tab);
                    candidates = require('./codexSessions').recentSessionsByCwd(24 * 30).get(cwd) || [];
                }
                else if (agent === 'claude') candidates = require('./fleetRestore').recentSessionsByCwd([tab.cwd], 24 * 30).get(tab.cwd) || [];
                if (req.query.session) {
                    if (!candidates.some(c => c.sessionId === req.query.session)) return res.status(400).json({ ok: false, error: 'Conversation does not belong to this workspace' });
                    sessionId = req.query.session;
                } else if (candidates.length) {
                    // Listing choices is safe; guessing the newest thread in a
                    // shared directory would display somebody else's task.
                    return res.json({ ok: true, agent, chooseConversation: true,
                        conversations: candidates.slice(0, 40).map(c => ({ id: c.sessionId, updatedAt: c.mtime })) });
                }
            }
            const file = locate(agent, sessionId);
            if (!file) return res.status(409).json({ ok: false, error: 'Exact conversation identity is unavailable. Resume this tab with its conversation ID to enable full history.' });
            const page = await readPage(file, agent, { before: req.query.before });
            res.setHeader('Cache-Control', 'no-store');
            res.json({ ok: true, agent, sessionId, ...page });
        } catch (error) { res.status(400).json({ ok: false, error: error.message }); }
    });
}
module.exports = { locate, messageFrom, readPage, mount };
