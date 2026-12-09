/**
 * agentHandoff — save a tab's working context in a form NEITHER provider owns,
 * so the work can move from Claude Code to Codex CLI (or back) the moment one
 * of them runs out of credits.
 *
 * Both agents keep their own transcript in their own format (`~/.claude/
 * projects/<enc-cwd>/<sid>.jsonl` vs `~/.codex/sessions/…/rollout-*.jsonl`) and
 * neither can read the other's. A tab that hits its usage limit therefore used
 * to be stuck until the reset: the other agent could be launched in the same
 * directory, but it would start cold. This module folds what is already on disk
 * — the recent prompts, the last assistant turns, the unfinished to-dos, the
 * canvas's next steps and artifacts, and the last screen of the terminal — into
 * ONE markdown document per tab under `<state>/handoff/<tabId>.md`, plus a JSON
 * sidecar. Either agent can read markdown, so the handoff is the same file
 * whichever direction the switch goes.
 *
 * Three entry points, one document:
 *   save(session, tabId, {reason})      write it now (button, CLI, or the
 *                                       supervisor's `limited` event)
 *   latest(tabId)                       the last saved copy + sidecar
 *   switchAgent(session, tabId, {to})   save, quit the running agent in the
 *                                       SAME tab, launch the other one with the
 *                                       handoff path as its first prompt
 *
 * Everything is read-only against the agents' own files; nothing here ever
 * writes into ~/.claude or ~/.codex, and no credential is read or copied. The
 * daemon keeps working with either home directory missing — the document then
 * holds only the workspace facts and the terminal tail.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const { stateFile } = require('./stateDir');
const contextCanvas = require('./contextCanvas');
const claudeSessions = require('./claudeSessions');
const codexSessions = require('./codexSessions');
const tabPersist = require('./tabPersist');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const CLAUDE_PROJECTS = path.join(CLAUDE_DIR, 'projects');
const CLAUDE_TASKS = path.join(CLAUDE_DIR, 'tasks');
const CODEX_SESSIONS = codexSessions.SESSIONS_DIR;

const HANDOFF_DIR = stateFile('handoff');
const HISTORY_DIR = path.join(HANDOFF_DIR, 'history');
const HISTORY_KEEP = 10;

// A transcript is tens of MB; the last few turns live in its tail.
const TRANSCRIPT_TAIL_BYTES = 3 * 1024 * 1024;
const MAX_PROMPTS = 8;            // recent user prompts kept
const MAX_ASSISTANT = 3;          // recent assistant text blocks kept
const PROMPT_CHARS = 700;
const ASSISTANT_CHARS = 1600;
const CONVERSATION_CAP = 6 * 1024; // hard cap on the conversation section
const TERMINAL_LINES = 40;
const TERMINAL_CAP = 4 * 1024;
const SAFE_ID = /^[A-Za-z0-9_-]{6,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── small file helpers ─────────────────────────────────────────────────────

function readTail(file, maxBytes) {
    let fd = null;
    try {
        const size = fs.statSync(file).size;
        const start = Math.max(0, size - maxBytes);
        const len = size - start;
        if (len <= 0) return '';
        fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        const text = buf.toString('utf8');
        return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
    } catch (_) {
        return '';
    } finally {
        if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
    }
}

function stripAnsi(s) {
    return String(s || '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')   // OSC
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')            // CSI
        .replace(/\x1b[()][A-Za-z0-9]/g, '')                  // charset
        .replace(/\x1b[=>]/g, '')
        .replace(/\x1b[\s\S]/g, '')
        .replace(/\r/g, '');
}

const clip = (s, n) => {
    s = String(s || '').trim();
    return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
};

// Turn-injection scaffolding is not the user's words: environment blocks, the
// caveats around local commands, task notifications, system reminders.
const NOISE_PREFIX = /^\s*<(?:local-command|task-notification|system-reminder|environment_context|permissions|skills_instructions|command-name|user_instructions|collaboration_mode|turn_aborted)/i;
const IMAGE_ONLY = /^\s*\[Image[^\]]*\]\s*$/;
// A bare control command (`/compact`, `/clear`, `continue`) is not work to hand over.
const CONTROL_ONLY = /^\s*(?:\/[A-Za-z][\w:-]*|continue)\s*$/i;

function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .filter(p => p && (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') && typeof p.text === 'string')
        .map(p => p.text).join('\n');
}

// ── Claude Code transcript ─────────────────────────────────────────────────

function findClaudeTranscript(cwd, sessionId) {
    if (sessionId && SAFE_ID.test(sessionId)) {
        const guess = cwd ? cwd.replace(/[/.]/g, '-') : null;
        const dirs = guess ? [guess, guess.replace(/^-/, '')] : [];
        for (const d of dirs) {
            const p = path.join(CLAUDE_PROJECTS, d, `${sessionId}.jsonl`);
            if (fs.existsSync(p)) return { file: p, sessionId };
        }
        let entries = [];
        try { entries = fs.readdirSync(CLAUDE_PROJECTS); } catch (_) { return null; }
        for (const e of entries) {
            const p = path.join(CLAUDE_PROJECTS, e, `${sessionId}.jsonl`);
            if (fs.existsSync(p)) return { file: p, sessionId };
        }
    }
    if (!cwd) return null;
    const hit = claudeSessions.latestSessionByCwd(24 * 30).get(cwd);
    if (!hit) return null;
    return findClaudeTranscript(cwd, hit.sessionId);
}

/** Recent prompts + assistant turns from a Claude Code transcript file. */
function extractClaude(file) {
    const out = { prompts: [], replies: [], lastAt: 0 };
    if (!file) return out;
    for (const line of readTail(file, TRANSCRIPT_TAIL_BYTES).split('\n')) {
        if (!line || (line[0] !== '{')) continue;
        if (!line.includes('"message"')) continue;
        let d;
        try { d = JSON.parse(line); } catch (_) { continue; }
        if (d.isSidechain) continue;
        const m = d.message;
        if (!m || typeof m !== 'object') continue;
        const at = Date.parse(d.timestamp) || 0;
        if (d.type === 'user' && m.role === 'user') {
            if (Array.isArray(m.content) && m.content.some(p => p && p.type === 'tool_result')) continue;
            const text = textOf(m.content).trim();
            if (!text || NOISE_PREFIX.test(text) || IMAGE_ONLY.test(text) || CONTROL_ONLY.test(text)) continue;
            out.prompts.push({ text: clip(text, PROMPT_CHARS), at });
            if (at > out.lastAt) out.lastAt = at;
        } else if (d.type === 'assistant' && m.role === 'assistant') {
            const text = textOf(m.content).trim();
            if (!text) continue;
            out.replies.push({ text: clip(text, ASSISTANT_CHARS), at });
            if (at > out.lastAt) out.lastAt = at;
        }
    }
    out.prompts = out.prompts.slice(-MAX_PROMPTS);
    out.replies = out.replies.slice(-MAX_ASSISTANT);
    return out;
}

// ── Codex CLI rollout ──────────────────────────────────────────────────────

function numericDirs(dir) {
    try { return fs.readdirSync(dir).filter(x => /^\d+$/.test(x)).sort((a, b) => +b - +a); }
    catch (_) { return []; }
}

/** The rollout file for a Codex thread id, newest day first. */
function findCodexRollout(cwd, sessionId) {
    const want = sessionId && UUID.test(sessionId) ? sessionId.toLowerCase() : null;
    if (!want) {
        if (!cwd) return null;
        const hit = codexSessions.latestSessionByCwd(24 * 30).get(cwd);
        return hit ? findCodexRollout(null, hit.sessionId) : null;
    }
    for (const y of numericDirs(CODEX_SESSIONS)) {
        for (const m of numericDirs(path.join(CODEX_SESSIONS, y))) {
            for (const d of numericDirs(path.join(CODEX_SESSIONS, y, m))) {
                const dir = path.join(CODEX_SESSIONS, y, m, d);
                let files = [];
                try { files = fs.readdirSync(dir); } catch (_) { continue; }
                const f = files.find(x => x.startsWith('rollout-') && x.toLowerCase().endsWith(`-${want}.jsonl`));
                if (f) return { file: path.join(dir, f), sessionId: want };
            }
        }
    }
    return null;
}

/** Recent prompts + assistant turns from a Codex rollout. */
function extractCodex(file) {
    const out = { prompts: [], replies: [], lastAt: 0 };
    if (!file) return out;
    let lastFinal = null;
    for (const line of readTail(file, TRANSCRIPT_TAIL_BYTES).split('\n')) {
        if (!line || line[0] !== '{') continue;
        if (!line.includes('"message"') && !line.includes('task_complete')) continue;
        let d;
        try { d = JSON.parse(line); } catch (_) { continue; }
        const p = d.payload || {};
        const at = Date.parse(d.timestamp) || 0;
        if (d.type === 'response_item' && p.type === 'message') {
            const text = textOf(p.content).trim();
            if (!text) continue;
            if (p.role === 'user') {
                if (NOISE_PREFIX.test(text) || IMAGE_ONLY.test(text) || CONTROL_ONLY.test(text)) continue;
                out.prompts.push({ text: clip(text, PROMPT_CHARS), at });
            } else if (p.role === 'assistant') {
                out.replies.push({ text: clip(text, ASSISTANT_CHARS), at });
            } else continue;
            if (at > out.lastAt) out.lastAt = at;
        } else if (d.type === 'event_msg' && p.type === 'task_complete' && p.last_agent_message) {
            lastFinal = { text: clip(p.last_agent_message, ASSISTANT_CHARS), at };
        }
    }
    if (lastFinal && !out.replies.some(r => r.text === lastFinal.text)) out.replies.push(lastFinal);
    out.prompts = out.prompts.slice(-MAX_PROMPTS);
    out.replies = out.replies.slice(-MAX_ASSISTANT);
    return out;
}

// ── Claude Code to-dos (the on-disk task store, not the terminal) ──────────

function claudeTodos(sessionId) {
    if (!sessionId || !SAFE_ID.test(sessionId)) return [];
    const dir = path.join(CLAUDE_TASKS, sessionId);
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch (_) { return []; }
    const out = [];
    for (const f of files.sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0))) {
        let t;
        try { t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { continue; }
        if (!t || t.status === 'completed' || t.status === 'deleted') continue;
        const subject = String(t.subject || t.content || '').trim();
        if (!subject) continue;
        out.push({
            status: t.status === 'in_progress' ? 'in_progress' : 'pending',
            subject: clip(subject, 200),
            description: clip(String(t.description || ''), 240),
        });
    }
    return out.slice(0, 30);
}

// ── Terminal tail (rendered, colour stripped) ──────────────────────────────

function terminalTail(session, tabId) {
    let raw = '';
    try { raw = session.tabMgr.scrollback(tabId) || ''; } catch (_) {
        try { raw = session.tabMgr.get(tabId).scrollback.snapshot(); } catch (_) { raw = ''; }
    }
    const lines = stripAnsi(raw).split('\n').map(l => l.replace(/\s+$/, ''));
    // Drop the trailing empty rows a TUI leaves below its footer.
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    let tail = lines.slice(-TERMINAL_LINES).join('\n');
    if (tail.length > TERMINAL_CAP) tail = tail.slice(-TERMINAL_CAP).replace(/^[^\n]*\n/, '');
    return tail;
}

// ── The document ───────────────────────────────────────────────────────────

const OTHER = { claude: 'codex', codex: 'claude' };
const NAME = { claude: 'Claude Code', codex: 'Codex CLI' };
const when = ms => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '');
// Colour-free and unable to close its own fence, whatever the caller passed.
const fence = s => '```\n' + stripAnsi(s).replace(/```/g, "'''") + '\n```';

function buildDocument(parts) {
    const {
        tabId, title, cwd, branch, fromAgent, sessionId, reason, savedAt,
        prompts = [], replies = [], todos = [], steps = [], artifacts = [], terminal = '',
    } = parts;
    const L = [];
    L.push(`# Handoff — ${title || path.basename(cwd || '') || `tab ${tabId}`}`);
    L.push('');
    L.push('Provider-neutral context for whichever agent picks this up next. Read it, then');
    L.push('continue the work from **What is left** — do not redo what is marked done.');
    L.push('');
    L.push('## Workspace');
    L.push(`- Directory: \`${cwd || '(unknown)'}\``);
    if (branch) L.push(`- Branch: \`${branch}\``);
    L.push(`- Tab: #${tabId}${title ? ` "${title}"` : ''}`);
    L.push(`- Saved: ${when(savedAt)} · from ${fromAgent ? NAME[fromAgent] || fromAgent : 'unknown agent'}${sessionId ? ` (session ${sessionId})` : ''}${reason ? ` · reason: ${reason}` : ''}`);
    L.push('');

    L.push('## What is left');
    const open = [];
    for (const t of todos) open.push(`- [${t.status === 'in_progress' ? '~' : ' '}] ${t.subject}${t.description ? ` — ${t.description}` : ''}`);
    for (const s of steps) {
        if (s.status === 'completed') continue;
        if (open.some(o => o.includes(s.text))) continue;
        open.push(`- [${s.status === 'in_progress' ? '~' : ' '}] ${s.text}`);
    }
    const done = steps.filter(s => s.status === 'completed').map(s => `- [x] ${s.text}`);
    if (!open.length && !done.length) L.push('_No recorded to-dos. Infer the task from the conversation below._');
    L.push(...open, ...done);
    L.push('');

    if (artifacts.length) {
        L.push('## Artifacts');
        for (const a of artifacts.slice(-10)) L.push(`- ${a.title ? `${a.title} — ` : ''}${a.url}`);
        L.push('');
    }

    L.push('## Recent conversation');
    let budget = CONVERSATION_CAP;
    const conv = [];
    const push = s => { if (budget - s.length < 0) return false; budget -= s.length; conv.push(s); return true; };
    // Newest first when trimming, oldest first when reading: build from the end.
    const items = [];
    for (const p of prompts) items.push({ at: p.at, s: `**User${p.at ? ` · ${when(p.at)}` : ''}:** ${p.text}` });
    for (const r of replies) items.push({ at: r.at, s: `**Agent${r.at ? ` · ${when(r.at)}` : ''}:** ${r.text}` });
    items.sort((a, b) => (a.at || 0) - (b.at || 0));
    const kept = [];
    for (let i = items.length - 1; i >= 0; i--) { if (!push(items[i].s)) break; kept.unshift(items[i].s); }
    if (!kept.length) L.push('_No transcript found for this tab — the terminal tail below is all there is._');
    else for (const s of kept) { L.push(s); L.push(''); }
    L.push('');

    L.push('## Terminal (last screen)');
    L.push(terminal ? fence(terminal) : '_empty_');
    L.push('');
    return L.join('\n');
}

// ── assemble + persist ─────────────────────────────────────────────────────

function agentOf(session, tab) {
    const man = session && session._manager;
    const s = man && man.tabs ? man.tabs.get(tab.id) : null;
    return (s && s.agent) || tab.agent || null;
}

function assemble(session, tabId, { reason = 'manual' } = {}) {
    const tab = session.tabMgr.get(tabId);
    if (!tab) throw new Error('tab not found');
    const cwd = tab.cwd || null;
    const fromAgent = agentOf(session, tab) || 'claude';
    const savedAt = Date.now();

    let canvas = null;
    try { canvas = cwd ? contextCanvas.contextFor(cwd) : null; } catch (_) { canvas = null; }

    let transcript = null, conv = { prompts: [], replies: [] };
    const claudeSid = fromAgent === 'claude' ? (tab.sessionId || (canvas && canvas.sessionId) || null) : (canvas && canvas.sessionId) || null;
    try {
        if (fromAgent === 'codex') {
            transcript = findCodexRollout(cwd, tab.sessionId);
            if (transcript) conv = extractCodex(transcript.file);
        } else {
            transcript = findClaudeTranscript(cwd, claudeSid);
            if (transcript) conv = extractClaude(transcript.file);
        }
    } catch (_) { transcript = null; }
    // The canvas's own prompt history fills in when the transcript is missing
    // (history.jsonl survives a transcript that was compacted or moved).
    if (!conv.prompts.length && canvas && Array.isArray(canvas.prompts)) {
        conv.prompts = canvas.prompts.slice(-MAX_PROMPTS).map(p => ({ text: clip(p.text, PROMPT_CHARS), at: p.at }));
    }

    const sessionId = (transcript && transcript.sessionId) || tab.sessionId || claudeSid || null;
    const parts = {
        tabId, title: tab.title, cwd, branch: canvas && canvas.workspace ? canvas.workspace.branch : null,
        fromAgent, sessionId, reason, savedAt,
        prompts: conv.prompts, replies: conv.replies,
        todos: claudeTodos(claudeSid),
        steps: (canvas && canvas.nextSteps) || [],
        artifacts: (canvas && canvas.artifacts) || [],
        terminal: terminalTail(session, tabId),
    };
    const meta = {
        tabId, title: tab.title || null, cwd, fromAgent, sessionId, reason, savedAt,
        counts: { prompts: parts.prompts.length, replies: parts.replies.length, todos: parts.todos.length, steps: parts.steps.length },
    };
    return { doc: buildDocument(parts), meta };
}

function docPath(tabId) { return path.join(HANDOFF_DIR, `${tabId}.md`); }
function metaPath(tabId) { return path.join(HANDOFF_DIR, `${tabId}.json`); }

function persist(tabId, doc, meta, dir = HANDOFF_DIR) {
    const hist = path.join(dir, 'history');
    fs.mkdirSync(hist, { recursive: true });
    const file = path.join(dir, `${tabId}.md`);
    fs.writeFileSync(file, doc, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, `${tabId}.json`), JSON.stringify({ ...meta, path: file }, null, 1), { mode: 0o600 });
    const stamp = new Date(meta.savedAt || Date.now()).toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(hist, `${tabId}-${stamp}.md`), doc, { mode: 0o600 });
    // Keep the last N per tab; a handoff every reset would otherwise pile up.
    let files = [];
    try { files = fs.readdirSync(hist).filter(f => f.startsWith(`${tabId}-`) && f.endsWith('.md')).sort(); } catch (_) {}
    for (const f of files.slice(0, Math.max(0, files.length - HISTORY_KEEP))) {
        try { fs.unlinkSync(path.join(hist, f)); } catch (_) {}
    }
    return file;
}

function save(session, tabId, opts = {}) {
    const { doc, meta } = assemble(session, tabId, opts);
    const file = persist(tabId, doc, meta);
    return { path: file, doc, meta: { ...meta, path: file } };
}

function latest(tabId) {
    try {
        const meta = JSON.parse(fs.readFileSync(metaPath(tabId), 'utf8'));
        const doc = fs.readFileSync(docPath(tabId), 'utf8');
        return { path: docPath(tabId), doc, meta };
    } catch (_) { return null; }
}

// The supervisor's `limited` hook. Best-effort and silent: a failed auto-save
// must never disturb the limit handling that called it.
function autoSave(session, tabId, extra = {}) {
    try {
        const cur = latest(tabId);
        // One save per limit episode: the banner repaints often.
        if (cur && cur.meta && cur.meta.reason === 'limited' && Date.now() - (cur.meta.savedAt || 0) < 5 * 60_000) return cur;
        return save(session, tabId, { reason: `limited${extra.detail ? ` (${extra.detail})` : ''}` });
    } catch (_) { return null; }
}

// ── the switch ─────────────────────────────────────────────────────────────

const sleep = ms => new Promise(r => setTimeout(r, ms));
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function bootstrapPrompt(file, fromAgent) {
    return `Read ${file} first — it is a context handoff from ${NAME[fromAgent] || fromAgent} for this directory (the previous agent ran out of usage). Then continue the work from its "What is left" section without redoing what is already done.`;
}

/**
 * Save, quit the running agent in the same tab, launch the other one with the
 * handoff as its opening prompt. Returns what was done; throws on a bad target.
 */
async function switchAgent(session, tabId, { to } = {}) {
    const tab = session.tabMgr.get(tabId);
    if (!tab) throw new Error('tab not found');
    if (tab.exited) throw new Error('tab has exited');
    const from = agentOf(session, tab) || 'claude';
    const target = to === 'claude' || to === 'codex' ? to : OTHER[from];
    if (target === from) throw new Error(`tab is already running ${NAME[target]}`);

    const saved = save(session, tabId, { reason: `switch → ${target}` });

    // Quit whichever TUI is up. Both agents need a double Ctrl-C ("press again
    // to exit"); a bare shell just clears its line. Beats between so the second
    // arrives after the first was processed, like the fleet recovery path.
    const sm = require('./sessionManager');
    const man = sm.ensure(session);
    const st = man._state(tabId);
    try { tab.write('\x03'); } catch (_) {}
    await sleep(350);
    try { tab.write('\x03'); } catch (_) {}
    await sleep(1400);

    // The tab now belongs to the other agent: the supervisor's sticky kind, the
    // persisted kind (so a restart relaunches the RIGHT one), and the limit
    // episode + its auto-resume — which were the old agent's — are cleared.
    st.agent = target;
    tab.agent = target;
    tab.sessionId = null;                     // the new agent starts its own thread
    if (st.limit) { st.limitPrev = null; st.limit = null; }
    for (const s of (man.state.schedules || []).filter(s => s.tabId === tabId && s.auto)) man.unschedule(s.id);
    try { tabPersist.save(session.tabMgr); } catch (_) {}

    const prompt = bootstrapPrompt(saved.path, from);
    // No startup update check: its prompt defaults to a reinstall (see sessionManager).
    const line = target === 'codex' ? `codex -c check_for_update_on_startup=false ${shq(prompt)}` : `claude ${shq(prompt)}`;
    const submitted = await sm.submitToTab(tab, line);
    return { from, to: target, path: saved.path, submitted, meta: saved.meta };
}

// ── routes ─────────────────────────────────────────────────────────────────

function mount(app, requireAuthed, sessions) {
    const router = express.Router();
    function resolveSession(req) {
        if (req.session && req.session.tabMgr) return req.session;
        for (const s of sessions.sessions.values()) if (s.tabMgr) return s;
        return null;
    }
    const withTab = (req, res) => {
        const s = resolveSession(req);
        if (!s) { res.status(503).json({ ok: false, error: 'no active session' }); return null; }
        const id = parseInt(req.params.id, 10);
        const tab = Number.isInteger(id) ? s.tabMgr.get(id) : null;
        if (!tab) { res.status(404).json({ ok: false, error: 'tab not found' }); return null; }
        return { s, id, tab };
    };
    const live = (s, tab) => {
        const st = s._manager && s._manager.tabs ? s._manager.tabs.get(tab.id) : null;
        return { agent: agentOf(s, tab), limited: !!(st && st.limit), exited: !!tab.exited };
    };

    router.get('/api/tabs/:id/handoff', requireAuthed, (req, res) => {
        const c = withTab(req, res); if (!c) return;
        const cur = latest(c.id);
        res.json({ ok: true, ...live(c.s, c.tab), saved: cur ? cur.meta : null, doc: req.query.doc === '1' && cur ? cur.doc : undefined });
    });

    router.post('/api/tabs/:id/handoff', requireAuthed, (req, res) => {
        const c = withTab(req, res); if (!c) return;
        try {
            const reason = String((req.body && req.body.reason) || 'manual').slice(0, 80);
            const r = save(c.s, c.id, { reason });
            res.json({ ok: true, ...live(c.s, c.tab), path: r.path, saved: r.meta, doc: r.doc });
        } catch (e) {
            res.status(500).json({ ok: false, error: String((e && e.message) || e) });
        }
    });

    router.post('/api/tabs/:id/handoff/switch', requireAuthed, async (req, res) => {
        const c = withTab(req, res); if (!c) return;
        try {
            const r = await switchAgent(c.s, c.id, { to: req.body && req.body.to });
            res.json({ ok: true, ...r });
        } catch (e) {
            res.status(400).json({ ok: false, error: String((e && e.message) || e) });
        }
    });

    app.use(router);
}

module.exports = {
    mount, save, latest, autoSave, switchAgent, assemble,
    // pure pieces, exported for the tests
    buildDocument, extractClaude, extractCodex, claudeTodos, persist, stripAnsi, bootstrapPrompt,
    HANDOFF_DIR, HISTORY_KEEP,
};
