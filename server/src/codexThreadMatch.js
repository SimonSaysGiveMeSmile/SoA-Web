// A bare `codex` command does not advertise its thread ID in argv. Match only
// freshly-created threads using three independent facts: this CLI process's
// start time, the running CLI cwd and thread creation time, and assistant text
// visible in this tab's own rendered terminal. A resumed/ambiguous thread has
// no automatic match; a shared cwd or newest rollout is never enough.
const { execFileSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');
const { locate, readPage } = require('./agentTranscript');
const identity = require('./sessionIdentity');

function liveCodexPid(tab, table = identity.processTable()) {
    if (!table || !tab?.pty?.pid) return null;
    // The PTY owns a shell. Match creation time to the CLI child, which may
    // start much later than that shell (for example after a manual `codex`).
    for (const pid of identity.descendants(tab.pty.pid, table.kids)) {
        const found = identity.idFromCommand(table.procs.get(pid)?.cmd);
        if (found) return found.agent === 'codex' ? pid : null;
    }
    return null;
}

function processStartMs(pid) {
    if (!Number.isInteger(pid) || pid < 2) return NaN;
    try {
        const line = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
            encoding: 'utf8', timeout: 3000, maxBuffer: 4096 }).trim();
        return Date.parse(line);
    } catch (_) { return NaN; }
}

function cliCwd(pid) {
    if (!Number.isInteger(pid) || pid < 2) return null;
    try {
        // launchd's daemon PATH may omit /usr/sbin even though lsof is present.
        const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
        const output = execFileSync(lsof, ['-nP', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
            encoding: 'utf8', timeout: 3000, maxBuffer: 4096 });
        return output.split('\n').find(line => line.startsWith('n/'))?.slice(1) || null;
    } catch (_) { return null; }
}

function workingCwd(tab) {
    return cliCwd(liveCodexPid(tab)) || tab?.cwd || null;
}

function normalize(text) {
    return stripVTControlCharacters(String(text || '')).toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function screenFor(tab) {
    return typeof tab?.replay === 'function' ? tab.replay()
        : tab?.history?.snapshot?.() || tab?.scrollback?.snapshot?.() || '';
}

function matchScore(screen, messages) {
    const visible = normalize(screen).slice(-6000);
    if (visible.length < 150) return 0;
    let score = 0;
    for (const message of messages.filter(m => m.role === 'assistant').slice(-8)) {
        const words = normalize(message.text).split(' ');
        for (let i = 0; i + 16 <= words.length; i += 4) {
            const fragment = words.slice(i, i + 16).join(' ');
            if (fragment.length >= 90 && visible.includes(fragment)) score++;
        }
    }
    return score;
}

async function resolve(tab, control, { cliPid = liveCodexPid, startMs = processStartMs,
    cwdForPid = cliCwd, findFile = locate, page = readPage, requireStable = true } = {}) {
    if (!tab?.pty?.pid || !tab.cwd || !control) return null;
    const pid = cliPid(tab);
    const started = startMs(pid);
    if (!Number.isFinite(started)) return null;
    const cwd = cwdForPid(pid) || tab.cwd;
    const screen = screenFor(tab);
    if (!screen) return null;
    await control.connect?.();
    const loaded = await control.call('thread/loaded/list', {});
    const ids = [...new Set((loaded.data || []).map(x => typeof x === 'string' ? x : x.id).filter(Boolean))];
    if (ids.length > 64) return null;
    const threads = await Promise.all(ids.map(id => control.read(id).catch(() => null)));
    const candidates = threads.filter(t => t?.cwd === cwd && t.canAcceptDirectInput === true
        && Math.abs(Number(t.createdAt) * 1000 - started) <= 15000);
    if (candidates.length !== 1) return null;
    const file = findFile('codex', candidates[0].id);
    if (!file) return null;
    const messages = (await page(file, 'codex', { limit: 40 })).messages;
    // A live Codex TUI redraws while we read its transcript. Queue delivery
    // requires a stable screen; a read-only history view can use the unique
    // identity established from the first snapshot even as it redraws.
    if (requireStable && normalize(screenFor(tab)).slice(-6000) !== normalize(screen).slice(-6000)) return null;
    return matchScore(screen, messages) >= 2 ? candidates[0].id : null;
}

module.exports = { liveCodexPid, processStartMs, cliCwd, workingCwd, normalize, screenFor, matchScore, resolve };
