/**
 * TabPersist
 *
 * Saves tab state to disk so context survives server restarts AND browser
 * crashes. Three files, deliberately separate so a corrupt scrollback blob
 * can't take down the cheap metadata or session restore:
 *
 *   ~/.soa-web/tabs.json        — title, cwd, userRenamed, order, and the
 *                                 tab's IDENTITY: agent (claude|codex),
 *                                 sessionId (the exact thread — observed or
 *                                 launched, never a cwd guess) and sessionCwd
 *                                 (the directory that thread belongs to).
 *                                 Cheap. Saved on every change (debounced 500ms).
 *   ~/.soa-web/scrollback.json  — raw PTY bytes per tab, indexed positionally
 *                                 to tabs.json. Saved every 5 minutes by the
 *                                 server, and one final time on shutdown.
 *   ~/.soa-web/session.json     — primary session {id, token}, re-seated into
 *                                 SessionStore on boot so the existing browser
 *                                 cookie still resolves to a Session.
 *
 * On boot the server reads session.json first to seat the same session in
 * the in-memory store under the same token, then re-spawns shells at the
 * stored cwds and seeds each tab's scrollback ring buffer with the saved
 * bytes plus a divider — the user reconnects and lands on the same view
 * they left, with a fresh shell underneath.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const { STATE_DIR } = require('./stateDir');
const STATE_FILE = path.join(STATE_DIR, 'tabs.json');
const SCROLLBACK_FILE = path.join(STATE_DIR, 'scrollback.json');
const SESSION_FILE = path.join(STATE_DIR, 'session.json');
// Protected copy of the last HEALTHY tab list. Written only when we persist a
// real fleet (≥ MIN_HEALTHY_TABS), so a fleet *collapse* — tabs.json shrinking
// to a lone default shell, the signature that lost the fleet on 2026-08-06 —
// can never overwrite it. reconcileTabs() restores from here on the next boot.
// Unlike scrollback.json this survives the same incident that clobbers tabs.json.
const LASTGOOD_FILE = path.join(STATE_DIR, 'tabs.json.lastgood');
// A real session has ≥2 tabs; a single tab (usually the state-dir default shell)
// is the collapse signature, not a fleet. Recovery triggers at/below this.
const MIN_HEALTHY_TABS = 2;
// Deep-history ring of timestamped healthy snapshots (tabs.json.bak-*), capped.
const MAX_TAB_BACKUPS = 12;
const ROTATE_MS = 5 * 60 * 1000;

// Cap per-tab scrollback at 256 KiB on disk so a session with 20-30 tabs
// pushes a few MB of JSON per flush, not tens. Since 2026-09-29 the bytes are
// the RENDERED history (tabHistory.js) — text that had scrolled off, not the
// TUI's repaint churn — so the cap now holds roughly the last 1,500–2,000
// rows of what the user could actually see.
const MAX_SCROLLBACK_PER_TAB = 256 * 1024;

let _saveTimer = null;
const DEBOUNCE_MS = 500;

// Shrink guard window: for this long after boot, refuse to overwrite tabs.json
// (or scrollback.json) with a DRASTICALLY smaller tab set unless the user
// explicitly closed that many tabs. This is the backstop for the boot race
// that lost the fleet twice (2026-06-29, 2026-07-08): persistence is
// last-writer-wins across sessions, so a client that binds right after boot
// with 1-2 fresh tabs — before the fleet rehydrated anywhere — used to persist
// its tiny list straight over the 26-tab file. Explicit user closes are
// reported via noteUserClose() from the CLOSE_TAB input path, so a genuine
// "close most of my tabs" flurry still persists even inside the window.
const SHRINK_GUARD_MS = () => parseInt(process.env.SOA_WEB_TAB_SHRINK_GUARD_MS || String(10 * 60 * 1000), 10);
const _bootAt = Date.now();
let _userCloses = 0;
function noteUserClose() { _userCloses++; _pendingCloses++; }
// Closes whose shell has not exited yet: the next exits are those closes, not
// the fleet dying, and must not count toward a mass exit.
let _pendingCloses = 0;

// MASS-EXIT / SHUTDOWN GUARD (2026-11-16 incident: a restart loop shed the
// fleet 30 → 29 → 25 → 24 across ~60 restarts). launchd's SIGTERM hits the
// whole process group, so the tab shells die alongside the daemon; each PTY
// exit removes its tab and fires the debounced save, which then persisted the
// survivors. The early-boot shrink guard never fired: the shrink was neither
// early nor below half. The rule now: a tab lost to a shell dying is only
// persisted when it dies ALONE. Once shutdown begins, or several shells exit
// within MASS_EXIT_WINDOW_MS, any write that would drop tabs (beyond the
// user's explicit closes) is refused until things settle.
const MASS_EXIT_WINDOW_MS = 5000;
const MASS_EXIT_THRESHOLD = 3;
const MASS_EXIT_HOLD_MS = 60 * 1000;
let _shuttingDown = false;
let _exitTimes = [];
let _massExitUntil = 0;
let _closesAtHold = 0;
function noteShellExit(now = Date.now()) {
    if (_pendingCloses > 0) { _pendingCloses--; return; }   // the user closed it
    _exitTimes = _exitTimes.filter(t => now - t < MASS_EXIT_WINDOW_MS);
    _exitTimes.push(now);
    if (_exitTimes.length >= MASS_EXIT_THRESHOLD) {
        if (now >= _massExitUntil) _closesAtHold = _userCloses;
        _massExitUntil = now + MASS_EXIT_HOLD_MS;
    }
}
function beginShutdown() {
    if (!_shuttingDown) _closesAtHold = _userCloses;
    _shuttingDown = true;
}
function _massShrinkRefused(kind, priorCount, nextCount, now = Date.now()) {
    if (nextCount >= priorCount) return false;
    const holding = _shuttingDown || now < _massExitUntil;
    if (!holding) return false;
    // Closes the user made around/during the hold are still honoured.
    if (priorCount - nextCount <= _userCloses - _closesAtHold) return false;
    console.log(`tabPersist: refused ${kind} shrink ${priorCount} → ${nextCount} (${_shuttingDown ? 'shutting down' : 'mass shell exit'}) — tabs lost to a dying daemon are not user intent`);
    return true;
}

// Shutdown freeze. shutdown() flushes the fleet, THEN kills every PTY; each
// PTY exit fires onTabsChange → save() of a shrinking list, and the debounced
// write lands while server.close() is still draining — an empty list in a
// process that has seen tabs, i.e. a closedByUser tombstone. The next boot
// then "respected the intent" and left the whole fleet dead (2026-11-25).
// Once the final flush is on disk nothing this process does may replace it.
let _frozen = false;
function freeze() {
    _frozen = true;
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
}
function isFrozen() { return _frozen; }

// A tombstone with no user close behind it, written within this many ms of the
// last healthy snapshot, is the signature of every tab dying at once (shutdown,
// crash, mass PTY death) — not of a person closing their tabs.
const TOMBSTONE_SUSPECT_MS = () => parseInt(process.env.SOA_WEB_TOMBSTONE_SUSPECT_MS || '15000', 10);

// A shrink is suspicious when it's early, drastic (below half), and larger
// than what the user's explicit closes account for.
function _shrinkRefused(kind, priorCount, nextCount) {
    const uptimeMs = Date.now() - _bootAt;
    if (uptimeMs >= SHRINK_GUARD_MS()) return false;
    if (nextCount >= Math.ceil(priorCount / 2)) return false;
    if (priorCount - nextCount <= _userCloses) return false;
    console.log(`tabPersist: refused ${kind} shrink ${priorCount} → ${nextCount} at ${Math.round(uptimeMs / 1000)}s after boot (${_userCloses} user close(s) seen) — clobber guard`);
    return true;
}

// Has this process ever held a real (non-empty) tab list? Distinguishes a
// genuine user "close-all" (after having had tabs) from a *transient/pristine*
// empty list — e.g. the primary session re-seated empty on boot, or a WS client
// that binds before restore-on-connect runs. Only the former should be allowed
// to write an empty tabs.json over a good one; the latter is the clobber that
// lost the fleet (empty tabs.json + full scrollback.json) and forced a manual
// soa-relaunch. Set true the first time we persist a non-empty list (or recover
// one), so close-all still persists while a transient empty never clobbers.
let _liveTabsSeen = false;

// ── Tab identity: which agent, on which thread, from which directory ──────────
// Without it a restart re-guesses every tab from its cwd: Codex tabs came back
// as Claude, and one conversation was resumed into ten tabs at once
// (2026-11-25). So identity rides along in EVERY copy a restore can read from —
// tabs.json, lastgood, the bak-* ring and scrollback.json — and survives every
// reconcile. Normalised on the way in and out: an id is only identity when we
// also know whose (a claude id typed into codex fails, and vice versa).
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
function identityOf(t) {
    const agent = t && (t.agent === 'claude' || t.agent === 'codex') ? t.agent : null;
    const sessionId = agent && typeof t.sessionId === 'string' && SAFE_SESSION_ID.test(t.sessionId) ? t.sessionId : null;
    const sessionCwd = sessionId && typeof t.sessionCwd === 'string' && path.isAbsolute(t.sessionCwd) ? t.sessionCwd : null;
    return { agent, sessionId, sessionCwd };
}

// Did the USER name this tab? scrollback.json now records it; an older file
// only has the live title, and the old "differs from the basename" test read
// the tab manager's own dedupe labels (Side-Proj-1, Side-Proj-2) as renames,
// freezing names nobody chose. Those, and the bare basename, are auto titles.
function isAutoTitle(title, cwd) {
    if (!title || !cwd) return !title;
    const base = path.basename(cwd);
    if (title === base) return true;
    const m = /^(.*)-\d+$/.exec(title);
    return !!(m && m[1] === base);
}
function renamedFromScrollback(t) {
    if (!t) return false;
    if (typeof t.userRenamed === 'boolean') return t.userRenamed;
    if (!t.title || !t.cwd) return false;
    return !isAutoTitle(t.title, t.cwd);
}

// A persisted userRenamed:true is believed only for a title the tab manager
// would not have made itself. The restore before 2026-11-25 wrote the flag on
// dedupe labels (Side-Proj-1) and basenames, and taking it at face value kept
// those names frozen forever; this is what unfreezes them on the next load.
function userNamed(t) {
    return !!(t && t.userRenamed && t.title && !isAutoTitle(t.title, t.cwd));
}

function _entryFor(tab) {
    return {
        title: tab.userRenamed ? tab.title : null,
        cwd: tab.cwd,
        userRenamed: !!tab.userRenamed,
        ...identityOf(tab),   // so a restart relaunches the RIGHT agent on the RIGHT thread
    };
}

function ensureDir() {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
}

function load() {
    try {
        const raw = fs.readFileSync(STATE_FILE, 'utf8');
        const data = JSON.parse(raw);
        if (!Array.isArray(data.tabs)) return null;
        return data;
    } catch (_) {
        return null;
    }
}

function loadScrollback() {
    try {
        const raw = fs.readFileSync(SCROLLBACK_FILE, 'utf8');
        const data = JSON.parse(raw);
        if (!Array.isArray(data.tabs)) return null;
        return data;
    } catch (_) {
        return null;
    }
}

function loadSession() {
    try {
        const raw = fs.readFileSync(SESSION_FILE, 'utf8');
        const data = JSON.parse(raw);
        if (!data || typeof data.token !== 'string' || typeof data.id !== 'string') return null;
        return data;
    } catch (_) {
        return null;
    }
}

function saveSession({ id, token }) {
    try {
        ensureDir();
        fs.writeFileSync(
            SESSION_FILE,
            JSON.stringify({ id, token, savedAt: new Date().toISOString() }, null, 2) + '\n',
            { mode: 0o600 },
        );
    } catch (_) { /* best-effort */ }
}

function loadLastGood() {
    try {
        const data = JSON.parse(fs.readFileSync(LASTGOOD_FILE, 'utf8'));
        if (!Array.isArray(data.tabs)) return null;
        return data;
    } catch (_) {
        return null;
    }
}

// Persist the protected healthy snapshot. Only ever called with a real (≥2 tab)
// list, so a 1-tab collapse or empty write can never erase it. Also rotates a
// capped, throttled ring of timestamped backups for deeper point-in-time history.
let _lastRotateAt = 0;
function _writeLastGood(data) {
    try {
        ensureDir();
        const blob = JSON.stringify(data, null, 2) + '\n';
        const tmp = LASTGOOD_FILE + '.tmp';
        fs.writeFileSync(tmp, blob);
        fs.renameSync(tmp, LASTGOOD_FILE);
        const now = Date.now();
        if (now - _lastRotateAt >= ROTATE_MS) {
            _lastRotateAt = now;
            const stamp = new Date(now).toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15);
            try { fs.writeFileSync(path.join(STATE_DIR, `tabs.json.bak-${stamp}`), blob); } catch (_) {}
            try {
                const baks = fs.readdirSync(STATE_DIR).filter(f => /^tabs\.json\.bak-/.test(f)).sort();
                for (let i = 0; i < baks.length - MAX_TAB_BACKUPS; i++) {
                    fs.unlinkSync(path.join(STATE_DIR, baks[i]));
                }
            } catch (_) {}
        }
    } catch (_) { /* best-effort */ }
}

function save(tabMgr) {
    if (_frozen) return;
    if (_saveTimer) clearTimeout(_saveTimer);
    _saveTimer = setTimeout(() => {
        _saveTimer = null;
        _writeMetaSync(tabMgr);
    }, DEBOUNCE_MS);
}

function saveImmediate(tabMgr) {
    if (_frozen) return;
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    _writeMetaSync(tabMgr);
}

// Full flush: metadata + scrollback. Called by the periodic interval and on
// graceful shutdown. Atomic via tmp + rename so a crash mid-write can't leave
// a half-written blob — the prior file stays usable.
function saveAll(tabMgr) {
    if (_frozen) return;
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    _writeMetaSync(tabMgr);
    _writeScrollbackSync(tabMgr);
}

function _writeMetaSync(tabMgr) {
    try {
        ensureDir();
        const tabs = [];
        for (const id of tabMgr.order) {
            const tab = tabMgr.tabs.get(id);
            if (!tab) continue;
            tabs.push(_entryFor(tab));
        }
        const data = { savedAt: new Date().toISOString(), tabs };
        // ANTI-CLOBBER (shrink guard): early after boot, never let a much
        // smaller list replace a bigger saved fleet without matching explicit
        // user closes. Applies to the empty case too — the specific guards
        // below stay as after-window backstops.
        {
            const prior = load();
            if (prior && Array.isArray(prior.tabs) && prior.tabs.length > 0 && !prior.closedByUser
                && (_shrinkRefused('tabs.json', prior.tabs.length, tabs.length)
                    || _massShrinkRefused('tabs.json', prior.tabs.length, tabs.length))) {
                return;
            }
        }
        if (tabs.length > 0) {
            // Real list → remember it, and never carry a stale close-all marker.
            _liveTabsSeen = true;
        } else if (!_liveTabsSeen) {
            // ANTI-CLOBBER: we've never seen tabs this process, so an empty list
            // here is transient (pristine boot / pre-restore bind), NOT a user
            // action. Refuse to overwrite a good tabs.json — this is the exact
            // write that lost the fleet (empty tabs.json beside a full
            // scrollback.json). If the on-disk list is already empty/absent
            // there's nothing to protect, so fall through and write.
            const prior = load();
            if (prior && Array.isArray(prior.tabs) && prior.tabs.length > 0 && !prior.closedByUser) {
                console.log('tabPersist: refused empty tabs.json write over', prior.tabs.length, 'saved tab(s) (transient empty, no live tabs seen) — clobber guard');
                return;
            }
        } else {
            // _liveTabsSeen && empty → genuine user close-all. Record intent so
            // boot/self-heal recovery won't resurrect a fleet the user retired.
            // EXCEPT: never tombstone a tabs.json that was just recovered from
            // scrollback and not yet re-persisted by a real tab — a transient
            // empty in that window (e.g. a probe/second session) would wrongly
            // mark the fleet user-closed and block self-heal on the next boot.
            const prior = load();
            if (prior && prior.recoveredFrom) {
                console.log(`tabPersist: refused close-all tombstone over a ${prior.recoveredFrom}-recovered tabs.json (transient empty post-recovery)`);
                return;
            }
            // A close-all is only real if the user actually closed tabs. An empty
            // list with ZERO observed closes is a teardown artifact — shutdown()
            // flushes via persistableSession(), which can resolve to a session
            // holding no tabs, and that write used to be tombstoned as intent.
            // The tombstone then defeated BOTH self-heal paths on the next boot
            // (reconcile noops on closedByUser; the fleet-restore watchdog logs
            // `ok` and skips) — the 2026-09-24 collapse: live=1 lastgood=28.
            // _userCloses is the same counter the shrink guard already trusts.
            if (_userCloses === 0) {
                console.log(`tabPersist: refused close-all tombstone over ${prior && prior.tabs ? prior.tabs.length : 0} saved tab(s) (empty list, 0 user closes — teardown artifact, not intent)`);
                return;
            }
            data.closedByUser = true;
            // How many explicit closes stand behind this tombstone — reconcile
            // uses it to tell a person's close-all from every tab dying at once.
            data.userCloses = _userCloses;
        }
        const tmp = STATE_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
        fs.renameSync(tmp, STATE_FILE);
        // Snapshot the protected copy only for a real fleet, so a later collapse
        // can self-heal from it. A lone/empty list never touches lastgood.
        if (tabs.length >= MIN_HEALTHY_TABS) _writeLastGood(data);
    } catch (_) { /* best-effort */ }
}

// A closedByUser tombstone that no explicit close stands behind (userCloses
// absent or 0) and that was written within TOMBSTONE_SUSPECT_MS of the last
// healthy snapshot: the fleet went from full to empty in one burst without the
// user closing anything. Treat it as a collapse, not as intent.
function _suspectTombstone(meta) {
    if (!meta || !meta.closedByUser) return false;
    if (Number(meta.userCloses) > 0) return false;
    const lastgood = loadLastGood();
    if (!lastgood || !Array.isArray(lastgood.tabs) || lastgood.tabs.length < MIN_HEALTHY_TABS) return false;
    const tomb = Date.parse(meta.savedAt), good = Date.parse(lastgood.savedAt);
    if (!Number.isFinite(tomb) || !Number.isFinite(good)) return false;
    const gap = tomb - good;
    return gap >= 0 && gap <= TOMBSTONE_SUSPECT_MS();
}

// Boot-time fleet recovery. If tabs.json is empty/missing — but NOT because the
// user closed everything (closedByUser) — rebuild the tab list from
// scrollback.json, whose per-tab {title, cwd} survives the clobber (its flush is
// guarded by persistableSession). The daemon's restore-on-connect then re-seeds
// each tab's scrollback and auto-resumes Claude, so the fleet comes back with no
// manual soa-relaunch. Idempotent and safe: a no-op when tabs are present or the
// user intentionally cleared them. Returns a small report for the boot log.
function reconcileTabsFromScrollback() {
    const meta = load();
    // Respect an explicit user close-all above all else.
    if (meta && meta.closedByUser && !_suspectTombstone(meta)) {
        return { action: 'noop', reason: 'closedByUser — respecting intent' };
    }
    const metaCount = (meta && Array.isArray(meta.tabs)) ? meta.tabs.length : 0;
    // A real fleet (≥2 tabs) is ALWAYS trusted as-is: backups can legitimately
    // lag a user who just closed tabs, so we never second-guess a multi-tab
    // list. Recovery fires only on the collapse signature — empty (0) or a lone
    // tab (1) — which no normal multi-project session sits at.
    if (metaCount >= MIN_HEALTHY_TABS) {
        return { action: 'noop', reason: 'tabs.json intact', count: metaCount };
    }

    // Collapsed. Rebuild from the richest known-good source. Prefer lastgood — a
    // real persisted list that, unlike scrollback.json, is never overwritten by
    // the same collapse that clobbered tabs.json. Fall back to scrollback (its
    // per-tab cwd survives an empty tabs.json) when no lastgood exists yet, e.g.
    // the first boot after this upgrade.
    const lastgood = loadLastGood();
    const lgCount = (lastgood && Array.isArray(lastgood.tabs)) ? lastgood.tabs.length : 0;
    const sb = loadScrollback();
    const sbCount = (sb && Array.isArray(sb.tabs)) ? sb.tabs.length : 0;

    let tabs = null, from = null;
    if (lgCount >= MIN_HEALTHY_TABS) {
        tabs = lastgood.tabs
            .filter(t => t && typeof t.cwd === 'string' && t.cwd)
            .map(t => ({ title: userNamed(t) ? t.title : null, cwd: t.cwd, userRenamed: userNamed(t), ...identityOf(t) }));
        from = 'lastgood';
    } else if (sbCount >= MIN_HEALTHY_TABS) {
        tabs = [];
        for (const t of sb.tabs) {
            if (!t || typeof t.cwd !== 'string' || !t.cwd) continue;
            // A user-chosen name survives; an auto title is re-derived from the cwd.
            const renamed = renamedFromScrollback(t);
            tabs.push({ title: renamed ? t.title : null, cwd: t.cwd, userRenamed: renamed, ...identityOf(t) });
        }
        from = 'scrollback';
    }
    if (!tabs || tabs.length === 0) {
        return { action: 'noop', reason: metaCount ? 'collapsed but no richer source' : 'no scrollback to recover from', count: metaCount };
    }
    // Union in the collapsed file's lone tab if it names a distinct real cwd, so
    // a genuinely-new tab that outlived the collapse isn't dropped on recovery.
    if (meta && Array.isArray(meta.tabs)) {
        const have = new Set(tabs.map(t => t.cwd));
        for (const t of meta.tabs) {
            if (t && typeof t.cwd === 'string' && t.cwd && !have.has(t.cwd)) {
                tabs.push({ title: userNamed(t) ? t.title : null, cwd: t.cwd, userRenamed: userNamed(t), ...identityOf(t) });
                have.add(t.cwd);
            }
        }
    }
    try {
        ensureDir();
        const data = { savedAt: new Date().toISOString(), tabs, recoveredFrom: from };
        const tmp = STATE_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
        fs.renameSync(tmp, STATE_FILE);
        // NOTE: deliberately do NOT set _liveTabsSeen here. Recovery already
        // rewrote tabs.json on disk (now non-empty + recoveredFrom), which the
        // existing clobber guard protects via load(). Latching the process-global
        // _liveTabsSeen at boot would let a LATER transient-empty session write a
        // closedByUser tombstone over this recovered fleet (cross-session poison)
        // — the recurring "self-heal recovered but the next boot won't". The latch
        // is earned legitimately the first time a real tab is persisted.
        return { action: 'recovered', count: tabs.length, from, over: metaCount };
    } catch (e) {
        return { action: 'error', reason: (e && e.message) || String(e) };
    }
}

function _writeScrollbackSync(tabMgr) {
    try {
        ensureDir();
        const tabs = [];
        for (const id of tabMgr.order) {
            const tab = tabMgr.tabs.get(id);
            if (!tab) continue;
            let snap = typeof tab.persistSnapshot === 'function'
                ? tab.persistSnapshot(MAX_SCROLLBACK_PER_TAB)
                : (tab.scrollback ? tab.scrollback.snapshot() : '');
            if (snap.length > MAX_SCROLLBACK_PER_TAB) {
                snap = snap.slice(snap.length - MAX_SCROLLBACK_PER_TAB);
            }
            // Identity + userRenamed here too: scrollback.json is the last-resort
            // recovery source, and a fleet rebuilt from it must not re-guess.
            tabs.push({ title: tab.title, cwd: tab.cwd, userRenamed: !!tab.userRenamed, ...identityOf(tab), scrollback: snap });
        }
        // ANTI-CLOBBER (symmetric to _writeMetaSync's guard): scrollback.json is
        // the self-heal recovery source — reconcileTabsFromScrollback() rebuilds
        // the whole fleet from it — so a transient empty list must NEVER overwrite
        // a good one. If we've never held real tabs this process AND the on-disk
        // file still has tabs, refuse: the empty is a pristine / pre-restore bind,
        // not a real close-all. (Once _liveTabsSeen, a genuine close-all IS
        // written, mirroring the metadata path.) Without this guard a periodic
        // saveAll() on an empty session could orphan tabs.json beside an emptied
        // scrollback.json — the exact "fleet lost, nothing to recover from" state.
        if (tabs.length === 0 && !_liveTabsSeen) {
            const prior = loadScrollback();
            if (prior && Array.isArray(prior.tabs) && prior.tabs.length > 0) {
                console.log('tabPersist: refused empty scrollback.json write over', prior.tabs.length, 'saved tab(s) (transient empty, no live tabs seen) — clobber guard');
                return;
            }
        }
        // Same shrink guard as the metadata path: scrollback.json is the
        // recovery source, so an early drastic shrink would erase exactly what
        // reconcileTabsFromScrollback() needs to bring the fleet back.
        {
            const prior = loadScrollback();
            if (prior && Array.isArray(prior.tabs) && prior.tabs.length > 0
                && _shrinkRefused('scrollback.json', prior.tabs.length, tabs.length)) {
                return;
            }
        }
        const data = { savedAt: new Date().toISOString(), tabs };
        const tmp = SCROLLBACK_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data));
        fs.renameSync(tmp, SCROLLBACK_FILE);
    } catch (_) { /* best-effort */ }
}

// Multiset of live (non-exited) tab cwds across the given sessions — the
// "already running" side of restore-on-connect. Counted fleet-wide, not per
// session: the saved list describes the whole fleet, and the fleet may be alive
// in ANOTHER session (a lapsed cookie, a phone bound to a fresh token session).
// Re-opening those here `claude --resume`s agents that are already running —
// the 2026-08-25 duplication (16 agents, 8 of them doubled or tripled).
function liveCwdCounts(sessionsIterable) {
    const counts = new Map();
    for (const s of sessionsIterable || []) {
        if (!s || !s.tabMgr) continue;
        for (const id of s.tabMgr.order) {
            const t = s.tabMgr.tabs.get(id);
            if (t && t.cwd && !t.exited) counts.set(t.cwd, (counts.get(t.cwd) || 0) + 1);
        }
    }
    return counts;
}

// The live side of a restore, per tab: {cwd, sessionId}. Fleet-wide for the
// same reason as liveCwdCounts.
function liveTabs(sessionsIterable) {
    const out = [];
    for (const s of sessionsIterable || []) {
        if (!s || !s.tabMgr) continue;
        for (const id of s.tabMgr.order) {
            const t = s.tabMgr.tabs.get(id);
            if (t && t.cwd && !t.exited) out.push({ cwd: t.cwd, sessionId: t.sessionId || null });
        }
    }
    return out;
}

// Which saved entries to (re)open given what is live. Pure; mutates nothing.
//
// Identity first: a live tab ON an entry's saved thread consumes that entry,
// wherever it sits. Only then does the cwd multiset apply, and only to entries
// with no saved thread — any live tab on that cwd consumes one. An entry whose
// thread no live tab is on is always opened: letting a bare shell (the default
// tab a phone got before rehydrate) or a tab on ANOTHER thread consume it threw
// its identity away and the next save forgot the conversation existed.
//
// `live` is liveTabs() output, or (legacy) a Map cwd -> count of id-less tabs.
// `elsewhere` = ids live in sessions whose cwds should not count (restoreFleet
// counts cwds in the target session only, but a thread live anywhere is open).
function planRestore(savedTabs, live, { elsewhere = null } = {}) {
    const list = live instanceof Map
        ? [...live].flatMap(([cwd, n]) => Array.from({ length: n }, () => ({ cwd, sessionId: null })))
        : [...(live || [])];
    const used = new Array(list.length).fill(false);
    const byId = new Map();
    list.forEach((t, i) => { if (t.sessionId && !byId.has(t.sessionId)) byId.set(t.sessionId, i); });
    const open = [];
    let skipped = 0;
    const pending = [];
    (savedTabs || []).forEach((entry, index) => {
        const sid = entry && identityOf(entry).sessionId;
        if (sid && byId.has(sid) && !used[byId.get(sid)]) { used[byId.get(sid)] = true; skipped++; return; }
        if (sid && elsewhere && elsewhere.has(sid)) { skipped++; return; }
        pending.push({ entry, index, sid });
    });
    const remaining = new Map();
    list.forEach((t, i) => { if (!used[i]) remaining.set(t.cwd, (remaining.get(t.cwd) || 0) + 1); });
    for (const p of pending) {
        const have = (!p.sid && p.entry && remaining.get(p.entry.cwd)) || 0;
        if (have > 0) { remaining.set(p.entry.cwd, have - 1); skipped++; continue; }
        open.push({ entry: p.entry, index: p.index });
    }
    open.sort((a, b) => a.index - b.index);
    return { open, skipped };
}

module.exports = {
    liveCwdCounts, liveTabs, planRestore, identityOf, renamedFromScrollback, isAutoTitle, userNamed,
    load, loadScrollback, loadLastGood, loadSession, saveSession,
    save, saveImmediate, saveAll, reconcileTabsFromScrollback,
    noteUserClose, noteShellExit, beginShutdown, freeze, isFrozen,
    STATE_FILE, SCROLLBACK_FILE, SESSION_FILE,
    // test hook: reset the per-process "have we seen tabs" latch
    _resetLiveTabsSeen: () => { _liveTabsSeen = false; },
    // test hook: reset the explicit-user-close counter (gates the tombstone)
    _resetUserCloses: () => { _userCloses = 0; },
    // test hook: clear the mass-exit / shutdown hold
    _resetMassExit: () => { _shuttingDown = false; _exitTimes = []; _massExitUntil = 0; _closesAtHold = 0; _pendingCloses = 0; },
    _resetForTest: () => {
        _liveTabsSeen = false; _frozen = false; _userCloses = 0;
        _shuttingDown = false; _exitTimes = []; _massExitUntil = 0; _closesAtHold = 0; _pendingCloses = 0;
    },
};
