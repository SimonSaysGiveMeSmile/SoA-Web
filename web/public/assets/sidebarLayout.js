/**
 * Sidebar layout — the saved arrangement of the sidebar's widgets.
 *
 * Pure: no DOM, and the storage is passed in (anything with getItem/setItem,
 * which may throw), so the migrations are testable under node and a broken
 * localStorage can never stop the sidebar from mounting.
 *
 * A layout is an array of { id, on } in display order. loadLayout() turns the
 * saved array into one that matches the current registry:
 *
 *   1. read the RAW saved array (ids the registry no longer has included);
 *   2. run the order migrations (LAYOUT_MIGRATIONS) not yet recorded;
 *   3. run the merges (LAYOUT_MERGES) not yet recorded — on the raw array,
 *      because a merge has to see the ids it folds away (device, cpu, …);
 *   4. keep only known ids, once each, and append new ones (on);
 *   5. persist when anything ran.
 *
 * Each migration runs once per storage key; the ids that ran are kept under
 * `<key>:migrations`. A user with no saved layout gets the registry order and
 * every migration recorded as done, so none of them ever moves their sidebar.
 */

export const MIGRATIONS_SUFFIX = ':migrations';

// Default-order changes reach saved layouts once, then the user's own
// arrangement is respected again.
export const LAYOUT_MIGRATIONS = [
    { id: 'installer-last-20260929', apply: (l) => { const i = l.findIndex(e => e.id === 'installer'); if (i !== -1) l.push(...l.splice(i, 1)); } },
    // SYSTEM HEALTH (2026-10-30) sits right under TOKEN USAGE, not at the end.
    { id: 'health-after-usage-20261030', apply: (l) => {
        const i = l.findIndex(e => e.id === 'health'); if (i === -1) return;
        const [h] = l.splice(i, 1); const u = l.findIndex(e => e.id === 'claude');
        l.splice(u === -1 ? 0 : u + 1, 0, h);
    } },
];

/**
 * Fold several widgets into one. `into` takes the slot of the first of its
 * sources present in the saved order (its own id counts as a source), and is
 * shown when ANY source was shown. Missing sources are simply skipped.
 */
export function mergeInto(layout, into, sources) {
    const ids = new Set([into, ...sources]);
    const hits = layout.filter(e => ids.has(e.id));
    if (!hits.length) return layout;
    const slot = layout.findIndex(e => ids.has(e.id));
    const on = hits.some(e => e.on !== false);
    const rest = layout.filter(e => !ids.has(e.id));
    // The slot index counted entries BEFORE it, none of which were removed.
    rest.splice(slot, 0, { id: into, on });
    return rest;
}

/** Drop ids outright (a widget that went away with nothing to fold into). */
export function dropIds(layout, ids) {
    const gone = new Set(ids);
    return layout.filter(e => !gone.has(e.id));
}

/**
 * Insert a NEW widget after the first anchor present (else at `fallback`),
 * shown. A layout that already has it is left alone.
 */
export function insertAfter(layout, id, anchors, fallback = 1) {
    if (layout.some(e => e.id === id)) return layout;
    const out = layout.slice();
    let at = -1;
    for (const a of anchors) { at = out.findIndex(e => e.id === a); if (at !== -1) break; }
    out.splice(at === -1 ? Math.min(fallback, out.length) : at + 1, 0, { id, on: true });
    return out;
}

// Merges that fold the redundant widgets together (permissions-20261103).
// One entry, so it runs as a unit: half a merge would leave orphans.
export const LAYOUT_MERGES = [
    { id: 'merge-permissions-20261103', apply: (l) => {
        l = mergeInto(l, 'sysinfo', ['device', 'cpu', 'memory']);
        l = mergeInto(l, 'network', ['netchart']);
        l = mergeInto(l, 'mobile', ['account']);
        l = mergeInto(l, 'about', ['installer', 'contribute']);
        l = mergeInto(l, 'local', ['sandbox']);
        // VOICE was one button duplicating the top bar's microphone.
        l = dropIds(l, ['voice']);
        // PERMISSIONS is new and asked for: shown, under SYSTEM HEALTH.
        l = insertAfter(l, 'permissions', ['health', 'claude', 'local'], 1);
        return l;
    } },
    // PERMISSIONS moves low (2026-11-24): just above ABOUT, or last.
    { id: 'permissions-low-20261124', apply: (l) => {
        const i = l.findIndex(e => e.id === 'permissions'); if (i === -1) return l;
        const [e] = l.splice(i, 1); const a = l.findIndex(x => x.id === 'about');
        l.splice(a === -1 ? l.length : a, 0, e);
        return l;
    } },
];

function readJson(storage, key) {
    try {
        const raw = storage && storage.getItem(key);
        return raw == null ? null : JSON.parse(raw);
    } catch (_) { return undefined; }   // corrupt or unreadable
}

function writeJson(storage, key, value) {
    try { storage && storage.setItem(key, JSON.stringify(value)); } catch (_) {}
}

/** Normalise a saved array: objects with a string id, `on` defaulting to true. */
function normalise(saved) {
    if (!Array.isArray(saved)) return null;
    const out = [];
    for (const e of saved) {
        if (e && typeof e.id === 'string' && e.id) out.push({ id: e.id, on: e.on !== false });
    }
    return out;
}

/** Keep known ids once each, in order; append missing registry ids (on). */
export function reconcile(layout, ids) {
    const known = new Set(ids), seen = new Set(), out = [];
    for (const e of layout) {
        if (known.has(e.id) && !seen.has(e.id)) { out.push({ id: e.id, on: e.on !== false }); seen.add(e.id); }
    }
    for (const id of ids) if (!seen.has(id)) out.push({ id, on: true });
    return out;
}

/**
 * The layout for `key`, given the registry's ids in default order.
 * Never throws; a corrupt or missing layout yields the registry order.
 */
export function loadLayout(storage, key, ids) {
    const all = [...LAYOUT_MIGRATIONS, ...LAYOUT_MERGES];
    const saved = normalise(readJson(storage, key));
    let done = readJson(storage, key + MIGRATIONS_SUFFIX);
    done = Array.isArray(done) ? done.filter(x => typeof x === 'string') : [];

    if (!saved) {
        // Fresh (or unreadable): the registry order is already current.
        const layout = ids.map(id => ({ id, on: true }));
        const missing = all.filter(m => !done.includes(m.id));
        if (missing.length) writeJson(storage, key + MIGRATIONS_SUFFIX, [...done, ...missing.map(m => m.id)]);
        return layout;
    }

    let raw = saved;
    let changed = false;
    for (const m of all) {
        if (done.includes(m.id)) continue;
        try {
            const next = m.apply(raw);
            if (Array.isArray(next)) raw = next;
        } catch (_) {}
        done.push(m.id); changed = true;
    }
    const layout = reconcile(raw, ids);
    if (changed) {
        writeJson(storage, key + MIGRATIONS_SUFFIX, done);
        writeJson(storage, key, layout);
    }
    return layout;
}

export function saveLayout(storage, key, layout) { writeJson(storage, key, layout); }
