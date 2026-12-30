// Read the *visible* screen, never a stream of ANSI updates or tab labels.
// Codex wraps the filename and the "in /directory/" separately. The other
// pane can be changing, and its wide characters can take two terminal cells.
const heading = 'No preview available for this file';
export function visiblePdf(term) {
    const buffer = term.buffer.active;
    const line = y => buffer.getLine(buffer.viewportY + y);
    for (let row = 0; row < Math.min(term.rows, 10); row++) {
        const first = line(row);
        const text = first?.translateToString(true) || '';
        const start = text.lastIndexOf('No preview');
        if (start < 0) continue;
        let col = start;
        if (first.getCell) {
            let offset = 0;
            for (col = 0; col < term.cols && offset < start; col++) {
                const cell = first.getCell(col);
                if (cell?.getWidth()) offset += cell.getChars().length || 1;
            }
        }
        const part = y => y >= term.rows ? '' : (line(y)?.translateToString(true, col) || '').replace(/[│┃]$/, '').trimEnd();
        let y = row, title = part(y++);
        while (heading.startsWith(title + ' ') && y < term.rows) title += ' ' + part(y++).trim();
        if (title !== heading || part(y++) !== '') continue;
        let name = '', previousShort = false;
        while (y < term.rows && part(y) && !part(y).startsWith('in /')) {
            const piece = part(y++);
            if (name && previousShort) name += ' ';
            name += piece;
            previousShort = piece.length < term.cols - col;
        }
        if (!/^[^/\\]+\.pdf$/i.test(name) || !part(y).startsWith('in /')) continue;
        let dir = part(y++).slice(3);
        while (y < term.rows && part(y)) dir += part(y++);
        if (y >= term.rows || !dir.endsWith('/') || dir.includes('//') || /\/\.\.?\//.test(dir) ||
            /[\x00-\x1f\\…]/.test(dir + name)) continue;
        return { path: dir + name, col, row: y };
    }
    return null;
}

// Only the explicit click loads the renderer or sends a path to the paired host.
export function choosePdf() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,application/pdf';
    input.onchange = () => { if (input.files[0]) previewPdf(input.files[0]); };
    input.click();
}

export async function previewPdf(path, endpoint) {
    try {
        const { openReader } = await import('./pdfReader.js?v=pdf-1');
        openReader(path, endpoint);
    } catch {
        window.alert('PDF viewer unavailable. Reload SoA and try again.');
    }
}

export function pdfAction(host, getTerm, getEndpoint, phone = false) {
    let timer, button;
    function paint() {
        timer = null;
        const term = getTerm();
        if (!term || !host.isConnected || !host.clientWidth) { button?.remove(); return; }
        const doc = visiblePdf(term);
        if (!doc) { button?.remove(); return; }
        if (!button) {
            button = document.createElement('button');
            button.type = 'button';
            button.className = 'soa-pdf-action';
            button.textContent = 'Preview PDF';
            button.addEventListener('click', e => {
                e.stopPropagation();
                const current = getTerm();
                const file = current && visiblePdf(current);
                if (file && file.path === button.title) previewPdf(file.path, getEndpoint());
                else paint();
            });
        }
        button.title = doc.path;
        if (!button.isConnected) host.appendChild(button);
        const screen = !phone && term.element?.querySelector('.xterm-screen');
        if (screen) {
            const box = screen.getBoundingClientRect(), parent = host.getBoundingClientRect();
            const cell = term._core?._renderService?.dimensions?.css?.cell;
            const x = box.left - parent.left + (cell?.width || box.width / term.cols) * doc.col;
            const y = box.top - parent.top + (cell?.height || box.height / term.rows) * (doc.row + 0.6);
            button.style.left = Math.max(4, Math.min(x, host.clientWidth - button.offsetWidth - 8)) + 'px';
            button.style.top = Math.max(4, Math.min(y, host.clientHeight - button.offsetHeight - 8)) + 'px';
        }
    }
    return {
        refresh() { if (!timer) timer = setTimeout(paint, 180); },
        dispose() { clearTimeout(timer); button?.remove(); },
    };
}
