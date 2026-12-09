/**
 * TabManager
 *
 * One PTY per tab. Each session owns a TabManager. The manager knows how to
 * spawn, resize, write to, and kill tabs, and it exposes the per-tab output
 * through a sink (a function the WebSocket layer sets up to forward bytes to
 * the browser).
 *
 * node-pty is required at call time so the server module itself can be loaded
 * on machines where native compilation failed — the user will still get a
 * readable error when they try to open a tab.
 */

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const tts = require('./tts');

// Our bundled CLIs (soa-msg, soa-browser) live alongside the server. Prepend
// that dir to a shell's PATH so agents can invoke them as bare commands. Scoped
// per-PTY — it never touches the user's global environment.
const SCRIPTS_DIR = path.resolve(__dirname, '..', '..', 'scripts');
function withScriptsOnPath(env) {
    const e = { ...env };
    const cur = e.PATH || process.env.PATH || '';
    if (!cur.split(':').includes(SCRIPTS_DIR)) {
        e.PATH = cur ? `${SCRIPTS_DIR}:${cur}` : SCRIPTS_DIR;
    }
    return e;
}

const DEFAULT_SHELL = (() => {
    if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe';
    return process.env.SOA_WEB_SHELL || process.env.SHELL || '/bin/bash';
})();

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;

// Bounded per-tab replay buffer. A browser reload (or a WS drop) must be able
// to catch up on output that arrived while nothing was listening, so every tab
// keeps the last N bytes of raw PTY output. 256 KiB is enough to cover many
// screens of scrollback without letting a runaway process balloon memory.
const DEFAULT_SCROLLBACK_BYTES = parseInt(
    process.env.SOA_WEB_SCROLLBACK_BYTES || String(256 * 1024), 10,
);

const { TabHistory } = require('./tabHistory');

class RingBuffer {
    constructor(cap) {
        this.cap = Math.max(1, cap | 0);
        this.chunks = [];
        this.size = 0;
    }
    push(str) {
        if (typeof str !== 'string' || str.length === 0) return;
        this.chunks.push(str);
        this.size += str.length;
        while (this.size > this.cap && this.chunks.length > 1) {
            this.size -= this.chunks.shift().length;
        }
        if (this.size > this.cap && this.chunks.length === 1) {
            const only = this.chunks[0];
            const trimmed = only.slice(only.length - this.cap);
            this.chunks[0] = trimmed;
            this.size = trimmed.length;
        }
    }
    snapshot() { return this.chunks.join(''); }
    clear() { this.chunks.length = 0; this.size = 0; }
}

// Resolve a process's current working directory by PID.
//
// The shell's cwd drifts as the user `cd`s around — we mirror the macOS
// Terminal.app behavior of labeling each tab with the folder the shell is
// sitting in right now, not the one it was spawned in. Platform options:
//   Linux:  readlink /proc/<pid>/cwd — single syscall, authoritative.
//   macOS:  `lsof -a -p <pid,...> -d cwd -Fpn` — `p` lines carry the pid,
//           the `n` line after each one holds that pid's cwd.
//   Other:  null, and the tab keeps its spawn cwd.
//
// Never synchronous on macOS. lsof costs ~10ms on a quiet machine and
// 80-500ms under load, and the periodic poll covers every tab. With 38 tabs
// a blocking call per tab kept the event loop busy for the whole 3s poll
// interval, and every terminal in the app froze (no keystrokes in, no output
// out) while the server sat at ~1% CPU waiting on lsof. One batched async
// call per poll costs the loop nothing.
const LSOF_TIMEOUT_MS = 2000;

function parseLsofCwds(out) {
    const map = new Map();
    let pid = null;
    for (const line of String(out || '').split('\n')) {
        if (line.startsWith('p')) pid = parseInt(line.slice(1), 10);
        else if (line.startsWith('n') && pid) {
            const cwd = line.slice(1).trim();
            if (cwd) map.set(pid, cwd);
        }
    }
    return map;
}

// Resolves to Map<pid, cwd>. Pids it cannot resolve are left out. Never rejects.
// An optional node-style callback cb(Map) is also honoured (the earlier
// callback form of this helper), so either calling convention works.
function resolveCwdsByPids(pids, cb) {
    const p = _resolveCwdsByPids(pids);
    if (typeof cb === 'function') p.then(m => cb(m), () => cb(new Map()));
    return p;
}
function _resolveCwdsByPids(pids) {
    const list = [...new Set((pids || []).filter(p => Number.isInteger(p) && p > 0))];
    if (!list.length) return Promise.resolve(new Map());
    if (process.platform === 'linux') {
        const map = new Map();
        for (const pid of list) {
            try { map.set(pid, fs.readlinkSync(`/proc/${pid}/cwd`)); } catch (_) { /* gone */ }
        }
        return Promise.resolve(map);
    }
    if (process.platform !== 'darwin') return Promise.resolve(new Map());
    return new Promise((resolve) => {
        execFile('lsof', ['-a', '-p', list.join(','), '-d', 'cwd', '-Fpn'], {
            encoding: 'utf8',
            timeout: LSOF_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
        }, (_err, stdout) => {
            // lsof exits 1 when any listed pid is gone but still prints the
            // rest, so parse stdout whatever the exit status.
            resolve(parseLsofCwds(stdout));
        });
    });
}

// Single-pid form, kept for callers and the module export. Resolves to the
// cwd or null; never rejects.
function resolveCwdByPid(pid) {
    return resolveCwdsByPids([pid]).then(m => m.get(pid) || null);
}

let _pty = null;
function requirePty() {
    if (_pty) return _pty;
    try { _pty = require('node-pty'); }
    catch (err) {
        const e = new Error('node-pty is unavailable: ' + err.message + '. Install build tools and reinstall dependencies.');
        e.cause = err;
        throw e;
    }
    return _pty;
}

class Tab {
    constructor({ id, title, cwd, env, cols, rows, scrollbackBytes, onData, onExit, onInput, agent, userRenamed, sessionId, sessionCwd, command, args }) {
        this.id = id;
        this.historyId = require('node:crypto').randomUUID();
        this.cwd = cwd || process.cwd();
        this.command = command || DEFAULT_SHELL;
        this.args = args || [];
        // Default the tab label to the cwd's folder name so "Hireal" shows
        // up as "Hireal" instead of "tab 1". A caller-supplied title wins,
        // and so does any later user rename (tracked via userRenamed).
        this.autoTitleBase = path.basename(this.cwd) || 'terminal';
        this.title = title || this.autoTitleBase;
        // A title alone used to mean "the user named it", so every restore that
        // passed one froze it. Callers that know better (restore paths) say so;
        // userRenamed is only ever true for a name a person chose.
        this.userRenamed = userRenamed == null ? !!title : (!!userRenamed && !!title);
        this.env = { ...process.env, ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
        this.cols = cols || DEFAULT_COLS;
        this.rows = rows || DEFAULT_ROWS;
        this.onData = onData || (() => {});
        this.onExit = onExit || (() => {});
        this.onInput = onInput || (() => {});
        // 'claude' | 'codex' | null — which agent this tab runs (set by the
        // supervisor from the stream; seeded from tabs.json on restore).
        this.agent = agent || null;
        // The exact thread this tab's agent is on (stamped at launch, observed
        // off the running process by sessionIdentity) and that thread's own
        // directory. Seeded on restore so an un-resumed tab still remembers it.
        this.sessionId = (this.agent && sessionId) || null;
        this.sessionCwd = (this.sessionId && sessionCwd) || null;
        this.pty = null;
        this.exited = false;
        this.exitCode = null;
        this.scrollback = new RingBuffer(scrollbackBytes || DEFAULT_SCROLLBACK_BYTES);
        // The RENDERED history (tabHistory.js): a headless xterm fed the same
        // bytes, whose buffer survives repaint churn. Replays come from here;
        // the raw ring stays for the supervisor's stream parsing and as the
        // fallback when the emulator is unavailable.
        this.history = TabHistory.create({ cols: this.cols, rows: this.rows });
    }

    // Every byte the client sees goes through here — PTY output, seeds,
    // announcements — so the ring and the rendered history never disagree.
    record(data) {
        this.scrollback.push(data);
        if (this.history) this.history.feed(data);
    }

    /** What a (re)connecting client replays: rendered history, else the raw ring. */
    replay() {
        return this.history ? this.history.snapshot() : this.scrollback.snapshot();
    }

    /** The on-disk form: capped so a 20-tab flush stays a few MB. */
    persistSnapshot(maxBytes) {
        if (this.history) return this.history.snapshot({ maxBytes });
        const raw = this.scrollback.snapshot();
        return raw.length > maxBytes ? raw.slice(raw.length - maxBytes) : raw;
    }

    spawn() {
        const pty = requirePty();
        try {
            this.pty = pty.spawn(this.command, this.args, {
                name: 'xterm-256color',
                cols: this.cols,
                rows: this.rows,
                cwd: this.cwd,
                env: this.env,
            });
        } catch (err) {
            this.exited = true;
            this.exitCode = -1;
            const msg = `\x1b[31mfailed to spawn shell (${DEFAULT_SHELL}): ${err && err.message || err}\x1b[0m\r\n`;
            this.record(msg);
            queueMicrotask(() => {
                this.onData(msg);
                this.onExit(-1);
            });
            return this;
        }
        this.pty.onData(data => {
            this.record(data);
            this.onData(data);
        });
        this.pty.onExit(({ exitCode }) => {
            this.exited = true;
            this.exitCode = exitCode;
            this.onExit(exitCode);
        });
        return this;
    }

    write(data) {
        if (this.exited || !this.pty) return;
        this.pty.write(data);
        try { this.onInput(data); } catch (_) { /* observer only */ }
    }

    resize(cols, rows) {
        if (this.exited || !this.pty) return;
        this.cols = cols; this.rows = rows;
        if (this.history) this.history.resize(cols, rows);
        try { this.pty.resize(cols, rows); } catch (_) { /* PTY may be closing */ }
    }

    kill() {
        if (!this.pty) return;
        try { this.pty.kill(); } catch (_) { /* ignore */ }
    }

    // Poll the shell's live cwd. Returns true when it changed — the caller
    // uses that to skip the label recompute + snapshot for keystrokes that
    // didn't actually move the shell.
    async refreshCwd() {
        if (this.exited || !this.pty) return false;
        return this.applyCwd(await resolveCwdByPid(this.pty.pid));
    }

    // Record a freshly resolved cwd. Returns true when it changed.
    applyCwd(next) {
        if (this.exited || !next || next === this.cwd) return false;
        this.cwd = next;
        this.autoTitleBase = path.basename(next) || 'terminal';
        return true;
    }
}

class TabManager {
    constructor({ onData, onTabsChange, onExit, onInput, graveyardCap } = {}) {
        this.tabs = new Map();
        this.order = [];
        this.next = 1;
        this.onData = onData || (() => {});
        this.onInput = onInput || (() => {});
        this.onTabsChange = onTabsChange || (() => {});
        this.onExit = onExit || (() => {});
        // Graveyard holds a capped FIFO of recently-closed tabs so the client
        // can offer "restore closed tab". We store everything we can replay:
        // cwd, title (pre-auto-suffix), user-rename flag, and the final
        // scrollback snapshot. PTY state (env, jobs, shell history) dies with
        // the process — restore spawns a fresh shell at the saved cwd and
        // seeds the new tab's scrollback with the archived bytes plus a
        // visible divider, so the user can see what WAS there but knows the
        // process itself is new.
        this.graveyard = [];
        this.graveyardCap = Math.max(1, graveyardCap || 10);
    }

    list() {
        return this.order.map(id => {
            const t = this.tabs.get(id);
            // cwd lets clients dedup by project — soa-relaunch skips tabs whose
            // cwd is already open instead of duplicating the whole fleet.
            return {
                id: t.id, historyId: t.historyId, title: t.title, cols: t.cols, rows: t.rows,
                exited: t.exited, cwd: t.cwd || null,
                // Per-tab process-tree memory (bytes), refreshed ~10s by the
                // daemon's memory sampler. null until the first sample.
                mem: (typeof t.memBytes === 'number' ? t.memBytes : null),
            };
        });
    }

    // Compact view of the graveyard for snapshots — just id + title so the
    // client can render a "restore this tab" affordance without carrying the
    // full scrollback around on every redraw.
    graveyardList() {
        return this.graveyard.map(g => ({
            id: g.id, title: g.displayTitle, closedAt: g.closedAt,
        }));
    }

    get(id) { return this.tabs.get(id) || null; }

    scrollback(id) {
        const t = this.tabs.get(id);
        return t ? t.replay() : '';
    }

    // Display-only attribution divider: a dim one-liner rendered in the tab
    // WITHOUT touching the PTY's stdin, so automations / broadcasts / API
    // writes can be told apart from local typing. Pushed through the same
    // scrollback + onData path as PTY output, so every connected client and
    // the persisted scrollback see it.
    announce(id, label) {
        const tab = this.tabs.get(id);
        if (!tab || tab.exited) return false;
        const clean = String(label == null ? '' : label).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 60).trim();
        if (!clean) return false;
        const line = `\r\n\x1b[2m── ${clean} ──\x1b[0m\r\n`;
        if (typeof tab.record === 'function') tab.record(line); else tab.scrollback.push(line);
        this.onData(tab.id, line);
        return true;
    }

    open({ title, cwd, cols, rows, env, silent, seedScrollback, agent, userRenamed, sessionId, sessionCwd, command, args } = {}) {
        const id = this.next++;
        const tab = new Tab({
            id,
            title: title || undefined,
            cwd, cols, rows,
            ...require('./voiceChat').launchOptions(cwd),
            ...(command ? { command, args } : {}),
            // Inject SOA_WEB_TTS_URL + SOA_WEB_TAB so a Claude Code Stop hook
            // running under this shell can post its spoken text back to us, and
            // put our scripts dir on PATH so agents can run `soa-msg` /
            // `soa-browser` as bare commands (scoped to SoA shells only).
            env: withScriptsOnPath({ ...env, ...tts.envFor(id) }),
            onData: data => this.onData(id, data),
            onInput: data => this.onInput(id, data),
            agent, userRenamed, sessionId, sessionCwd,
            onExit: code => {
                this._archive(id);
                this.onExit(id, code);
                this._forget(id);
                // A tab closing can un-collide its neighbors — e.g. the
                // only other "Hireal" left shouldn't keep a -N suffix.
                this._refreshAutoTitles();
                this.onTabsChange(this.list());
            },
        }).spawn();
        // Seed scrollback BEFORE spawn writes anything so the client sees
        // the seed then the fresh prompt in chronological order. node-pty
        // won't emit until its onData listener runs (next tick), so this
        // write lands cleanly at the start of the ring buffer.
        if (seedScrollback) tab.record(String(seedScrollback));
        this.tabs.set(id, tab);
        this.order.push(id);
        this._refreshAutoTitles();
        if (!silent) this.onTabsChange(this.list());
        return tab;
    }

    close(id) {
        const tab = this.tabs.get(id);
        if (!tab) return;
        tab.kill();
    }

    // Pop the most-recently-closed tab (or a specific id) from the graveyard,
    // spawn a fresh shell at its saved cwd, seed the scrollback with the old
    // output plus a divider so the user sees the continuity without being
    // misled about the process. Returns the new tab or null.
    restore({ id, cols, rows } = {}) {
        let entry;
        if (id != null) {
            const idx = this.graveyard.findIndex(g => g.id === id);
            if (idx === -1) return null;
            entry = this.graveyard.splice(idx, 1)[0];
        } else {
            entry = this.graveyard.pop();
        }
        if (!entry) return null;
        const divider = `\r\n\x1b[2m── ${entry.displayTitle} · restored from closed tab (fresh shell) ──\x1b[0m\r\n`;
        // Bracket the replayed scrollback with a terminal-mode reset so any
        // mouse-tracking / alt-screen / bracketed-paste mode the prior TUI left
        // armed can't survive into the fresh shell (see SANE_TERM_RESET in
        // index.js — the 2026-07-13 mouse-code input flood).
        const SANE = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1049l\x1b[?2004l\x1b[?25h\x1b>';
        const seed = SANE + (entry.scrollback || '') + divider + SANE;
        const tab = this.open({
            title: entry.userRenamed ? entry.displayTitle : undefined,
            cwd: entry.cwd,
            cols, rows,
            silent: false,
            seedScrollback: seed,
        });
        return tab;
    }

    // Snapshot a tab's restorable state into the graveyard. Called from the
    // PTY exit path — by then the ring buffer is final and the cwd is the
    // shell's last known one. Trims the graveyard to its cap.
    _archive(id) {
        const tab = this.tabs.get(id);
        if (!tab) return;
        this.graveyard.push({
            id: tab.id,
            displayTitle: tab.title,
            userRenamed: tab.userRenamed,
            cwd: tab.cwd,
            closedAt: Date.now(),
            scrollback: tab.replay(),
        });
        while (this.graveyard.length > this.graveyardCap) this.graveyard.shift();
    }

    // title === '' or null clears the user-rename flag and reverts to the
    // auto name (cwd basename + -N suffix on collision). Passing a real
    // string pins it — subsequent cd's won't touch it.
    rename(id, title) {
        const tab = this.tabs.get(id);
        if (!tab) return false;
        const trimmed = (title || '').trim();
        let next;
        if (trimmed) {
            tab.userRenamed = true;
            next = trimmed;
        } else {
            tab.userRenamed = false;
            // Fall back to the auto name; _refreshAutoTitles will assign
            // the final string with any needed -N suffix.
            next = tab.autoTitleBase || path.basename(tab.cwd) || `tab ${id}`;
        }
        if (tab.title !== next) tab.title = next;
        this._refreshAutoTitles();
        this.onTabsChange(this.list());
        return true;
    }

    move(id, beforeId) {
        if (!this.tabs.has(id)) return;
        this.order = this.order.filter(x => x !== id);
        if (beforeId == null || beforeId === -1) {
            this.order.push(id);
        } else {
            const idx = this.order.indexOf(beforeId);
            if (idx === -1) this.order.push(id);
            else this.order.splice(idx, 0, id);
        }
        this.onTabsChange(this.list());
    }

    // Called after each Enter keypress: re-resolves the shell's cwd and,
    // if it changed, recomputes the auto title for this tab and any other
    // tab that might collide with it. Returns true when a snapshot should
    // be emitted.
    // Async: resolves to that boolean and never rejects.
    async pokeCwd(id) {
        const tab = this.tabs.get(id);
        if (!tab) return false;
        if (!(await tab.refreshCwd())) return false;
        if (this.tabs.get(id) !== tab) return false; // closed while lsof ran
        const changed = this._refreshAutoTitles();
        // Always emit when the cwd changed for an auto-named tab — the
        // title itself may be the same (same basename) but a sibling tab
        // may have newly collided or un-collided.
        if (changed || !tab.userRenamed) this.onTabsChange(this.list());
        return true;
    }

    // The periodic poll: every live tab in ONE lsof call. If the previous
    // poll is still running (a heavily loaded machine), skip this round
    // rather than stack lsof processes. One snapshot for the whole batch.
    async pokeAllCwds() {
        if (this._cwdPollInFlight) return false;
        const tabs = [...this.tabs.values()].filter(t => !t.exited && t.pty && t.pty.pid);
        if (!tabs.length) return false;
        this._cwdPollInFlight = true;
        try {
            const cwds = await resolveCwdsByPids(tabs.map(t => t.pty.pid));
            let moved = false;
            let autoMoved = false;
            for (const tab of tabs) {
                if (this.tabs.get(tab.id) !== tab) continue;
                if (tab.applyCwd(cwds.get(tab.pty.pid))) {
                    moved = true;
                    if (!tab.userRenamed) autoMoved = true;
                }
            }
            if (!moved) return false;
            const changed = this._refreshAutoTitles();
            if (changed || autoMoved) this.onTabsChange(this.list());
            return true;
        } finally {
            this._cwdPollInFlight = false;
        }
    }

    killAll() {
        for (const tab of this.tabs.values()) tab.kill();
    }

    _forget(id) {
        const t = this.tabs.get(id);
        if (t && t.history) { t.history.dispose(); t.history = null; }
        this.tabs.delete(id);
        this.order = this.order.filter(x => x !== id);
    }

    // Assign titles for every auto-named tab. Two auto tabs sharing a
    // basename both get a -N suffix starting at -1, numbered by tab id so
    // the oldest keeps -1 and newcomers stack on the end. Tabs the user
    // renamed are skipped — their labels are sacred. Returns true when
    // any title changed, so callers can skip a no-op snapshot emit.
    _refreshAutoTitles() {
        const buckets = new Map();
        for (const id of this.order) {
            const tab = this.tabs.get(id);
            if (!tab || tab.userRenamed) continue;
            const base = tab.autoTitleBase || path.basename(tab.cwd) || `tab ${id}`;
            let list = buckets.get(base);
            if (!list) { list = []; buckets.set(base, list); }
            list.push(tab);
        }
        let changed = false;
        for (const [base, list] of buckets) {
            if (list.length === 1) {
                const only = list[0];
                if (only.title !== base) { only.title = base; changed = true; }
                continue;
            }
            // Stable order: sort by id so older tabs keep their suffix
            // across renames or cwd changes.
            list.sort((a, b) => a.id - b.id);
            list.forEach((tab, i) => {
                const label = `${base}-${i + 1}`;
                if (tab.title !== label) { tab.title = label; changed = true; }
            });
        }
        return changed;
    }
}

module.exports = { TabManager, Tab, RingBuffer, DEFAULT_SHELL, resolveCwdByPid, resolveCwdsByPids, parseLsofCwds };
