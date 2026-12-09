const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point the store at a scratch state dir BEFORE requiring it.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-notes-'));
process.env.SOA_WEB_STATE_DIR = dir;

const notes = require('../src/notesStore');

test('upsert creates, updates, and orders pinned-first', () => {
    const a = notes.upsert({ text: 'alpha\nbody' });
    const b = notes.upsert({ text: 'beta' });
    assert.ok(a.id && b.id && a.id !== b.id);
    notes.upsert({ id: a.id, pinned: true });
    const list = notes.list();
    assert.strictEqual(list[0].id, a.id, 'pinned note leads');
    notes.upsert({ id: a.id, text: 'alpha v2' });
    assert.strictEqual(notes.list()[0].text, 'alpha v2');
});

test('flushNow writes the file set: live, lastgood, mirror', () => {
    notes.flushNow();
    const live = JSON.parse(fs.readFileSync(notes.FILE, 'utf8'));
    assert.strictEqual(live.notes.length, 2);
    const lastgood = JSON.parse(fs.readFileSync(notes.LASTGOOD, 'utf8'));
    assert.strictEqual(lastgood.notes.length, 2);
    const md = fs.readFileSync(path.join(dir, 'notes.md'), 'utf8');
    assert.match(md, /alpha v2/);
});

test('remove deletes exactly one and reports a miss', () => {
    const victim = notes.list()[1];
    assert.strictEqual(notes.remove(victim.id), true);
    assert.strictEqual(notes.remove('nope'), false);
    assert.strictEqual(notes.list().length, 1);
    notes.flushNow();
});

test('a corrupt live file recovers from lastgood on next load', () => {
    // Simulate the crash-mid-write the atomic rename is there to prevent
    // anyway: garbage in notes.json, good data in lastgood.
    fs.writeFileSync(notes.FILE, '{corrupt');
    // Force a re-load in a fresh module instance.
    delete require.cache[require.resolve('../src/notesStore')];
    const fresh = require('../src/notesStore');
    const list = fresh.load();
    assert.strictEqual(list.length, 1, 'recovered from lastgood');
});
