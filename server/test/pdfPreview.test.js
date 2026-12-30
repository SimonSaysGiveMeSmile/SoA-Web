const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Terminal } = require('@xterm/headless');
const source = fs.readFileSync(path.join(__dirname, '../../web/public/m/pdfPreview.js'));
const preview = import('data:text/javascript;base64,' + source.toString('base64'));

async function read(rows, cols = 52) {
    const { visiblePdf } = await preview;
    const term = new Terminal({ cols, rows: 15, allowProposedApi: true });
    try {
        await new Promise(done => term.write(rows.join('\r\n'), done));
        return visiblePdf(term);
    } finally { term.dispose(); }
}

test('recognizes the Codex sidebar despite wide glyphs and wrapped directory names', async () => {
    const doc = await read(['        │ 1:Ro…pdf', '        │', '中文    │ No preview available for this file',
        '        │', 'err     │ Road map.PDF', '        │ in /Users/dev/Side Projects/', '        │ app/test/review/', 'next    │']);
    assert.deepEqual(doc, { path: '/Users/dev/Side Projects/app/test/review/Road map.PDF', col: 10, row: 7 });
});

test('recognizes a narrow document pane across multiple lines', async () => {
    const doc = await read(['No preview available', 'for this file', '', '12345678901234567890', '123.pdf', 'in /project/'], 20);
    assert.equal(doc.path, '/project/12345678901234567890123.pdf');
});

test('ignores incomplete, ambiguous and non-PDF terminal output', async () => {
    for (const rows of [['a.png', 'in /test/'], ['a.pdf'], ['a.pdf', 'in /test'], ['a.pdf', 'in ../'],
        ['a.pdf', 'in /etc/../'], ['a.pdf', 'in /projects/…/'], ['a.pdf', 'in //host/path/'], ['a.pdf', 'in https://test/']]) {
        assert.equal(await read(['No preview available for this file', '', ...rows]), null);
    }
    assert.equal(await read(['a.pdf', 'in /test/']), null);
});
