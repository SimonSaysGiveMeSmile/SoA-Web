/** Distance left over after a native drag has reached the oldest terminal row.
 * A tap, a horizontal pan or a second finger must never open a transcript. */
export function pullDistance(start, end, scrollTop) {
    if (!start || !end || scrollTop > 1) return 0;
    const dy = end.clientY - start.y;
    const extra = dy - start.top;
    return extra >= 40 && dy > Math.abs(end.clientX - start.x) * 1.3 ? extra : 0;
}

// A reload can restore both an xterm buffer and the corresponding saved
// turns. Only skip an exact, ordered suffix that the terminal already shows.
// Work on a copy of rendered text. Never feed message text through the parser.
function gridText(buffer) {
    const rows = [];
    for (let i = 0; i < buffer.length; i++) {
        const row = buffer.getLine(i);
        if (!row) continue;
        const text = row.translateToString(true);
        if (row.isWrapped && rows.length) rows[rows.length - 1] += text;
        else rows.push(text);
    }
    return '\n' + rows.map(s => s.trim()).filter(Boolean).join('\n') + '\n';
}

// Both clients page through the same saved turns above an untouched live grid.
export class TermHistory {
    constructor({ host, request, notify, requiredAgent = null, getGrid, onRead }) {
        this.host = host;
        this.request = request;
        this.notify = notify;
        this.requiredAgent = requiredAgent;
        this.getGrid = getGrid;
        this.onRead = onRead;
    }

    clear() {
        this.pending?.abort();
        this.pending = null;
        this.chooser?.remove();
        this.chooser = null;
        this.chosen = null;
        this.node?.remove();
        this.node = null;
        this.session = null;
        this.agent = null;
        this.before = null;
        this.tab = null;
        this.grid = null;
    }

    _beforeGrid(messages) {
        if (this.node || this.agent !== 'codex' || this.chosen || !messages.length) return messages;
        const buffer = this.getGrid?.();
        if (!buffer) return messages;
        let grid = this.grid ?? gridText(buffer);
        let end = messages.length;
        while (end) {
            const { role, text } = messages[end - 1];
            const marker = role === 'user' ? '› ' : '• ';
            const clean = text.split('\n').map(s => s.trim()).filter(Boolean).join('\n');
            const at = grid.lastIndexOf('\n' + marker + clean + '\n');
            if (at < 0) break;
            grid = grid.slice(0, at + 1);
            end--;
        }
        this.grid = end ? null : grid;
        return messages.slice(0, end);
    }

    async earlier(tab, distance) {
        if (this.pending || this.chooser || tab == null || (this.session && this.before == null)) return;
        const controller = new AbortController();
        this.pending = controller;
        this.tab = tab;
        try {
            let before = this.before, page, messages;
            // A page of large tool records may contain no visible messages.
            for (let i = 0; i < 6; i++) {
                const path = '/api/agent-history?tab=' + encodeURIComponent(tab)
                    + (this.chosen ? '&session=' + encodeURIComponent(this.chosen) : '')
                    + (before != null ? '&before=' + before : '');
                page = await this.request(path, controller.signal);
                if (controller.signal.aborted) return;
                if (this.requiredAgent && page.agent !== this.requiredAgent) {
                    this.notify('No matching conversation for this tab.');
                    return;
                }
                if (page.chooseConversation && !this.session && !this.chosen && page.conversations?.length) {
                    this._choose(page.conversations, tab, distance);
                    return;
                }
                if (!page.sessionId || (this.chosen && page.sessionId !== this.chosen) ||
                    !['claude', 'codex'].includes(page.agent) ||
                    (this.session && (this.session !== page.sessionId || this.agent !== page.agent))) {
                    this.notify('No matching conversation for this tab.');
                    return;
                }
                this.session = page.sessionId;
                this.agent = page.agent;
                // Older daemons can stop mid-record at the same byte offset.
                const next = page.hasMore ? page.nextBefore : null;
                before = before != null && next === before ? Math.max(0, before - 4 * 1024 * 1024) : next;
                this.before = before;
                messages = this._beforeGrid(page.messages);
                if (messages.length || before == null) break;
            }
            if (!messages.length) {
                this.notify(before == null ? 'Beginning of conversation' : 'Scroll up again for earlier messages');
                return;
            }
            this._prepend(messages, distance);
        } catch (_) {
            if (!controller.signal.aborted) this.notify('Earlier messages unavailable for this tab.');
        } finally {
            if (this.pending === controller) this.pending = null;
        }
    }

    // Several agents can use the same directory. Only open an ambiguous
    // thread after an explicit choice, as in the desktop history reader.
    _choose(conversations, tab, distance) {
        const box = document.createElement('div');
        this.chooser = box;
        box.className = 'term-history-choice';
        if (this.host.id === 'term') box.id = 'term-history-choice';
        const select = document.createElement('select');
        select.setAttribute('aria-label', 'Saved conversation');
        select.add(new Option('Choose a saved conversation…', ''));
        for (const c of conversations) {
            select.add(new Option(new Date(c.updatedAt).toLocaleString() + ' · ' + c.id.slice(0, 13), c.id));
        }
        select.onchange = () => {
            if (!select.value || this.chooser !== box) return;
            this.chosen = select.value;
            this.chooser = null;
            box.remove();
            this.earlier(tab, distance);
        };
        const close = document.createElement('button');
        close.type = 'button';
        close.setAttribute('aria-label', 'Close saved conversations');
        close.textContent = '×';
        close.onclick = () => this.cancel();
        box.append(select, close);
        this.host.after(box);
    }

    cancel() { this.clear(); }

    _prepend(messages, distance) {
        const host = this.host;
        const first = !this.node;
        const oldHeight = host.scrollHeight;
        const top = Math.max(0, host.scrollTop);
        if (first) {
            this.node = document.createElement('div');
            if (this.host.id === 'term') this.node.id = 'term-history';
            if (this.agent === 'codex') this.node.className = 'term-saved-lines';
            this.node.setAttribute('aria-label', 'Saved terminal output');
            host.prepend(this.node);
        }
        const rows = document.createDocumentFragment();
        for (const message of messages) {
            const row = document.createElement('div');
            const prompt = message.role === 'user';
            const label = document.createElement(this.agent === 'codex' ? 'span' : 'strong');
            if (this.agent === 'codex') {
                row.dataset.role = message.role;
                label.setAttribute('aria-label', prompt ? 'You' : 'Codex');
                label.textContent = prompt ? '› ' : '• ';
            } else label.textContent = prompt ? 'You' : 'Claude';
            row.append(label, document.createTextNode(message.text));
            rows.append(row);
        }
        this.node.prepend(rows);
        this.position({ first, oldHeight, top, distance });
    }

    position({ first, oldHeight, top, distance }) {
        const host = this.host;
        // Preserve the previous first line and carry the drag into the new
        // page. On a short grid there was also free space above that line.
        const added = host.scrollHeight - oldHeight;
        host.scrollTop = Math.max(0, first && this.agent !== 'codex' ? this.node.offsetHeight - host.clientHeight + 32
            : top + added - Math.min(host.clientHeight, distance));
        this.onRead?.();
    }
}

// A desktop xterm owns its own viewport. At row zero extend the scroll surface
// above its fixed-size grid. Keep a distance from the grid, even if the first
// wheel gesture finishes before the request or the tab is hidden during a load.
export class CodexScrollback extends TermHistory {
    constructor({ host, tab, request, resume, getGrid }) {
        const note = document.createElement('div');
        note.className = 'term-history-note';
        note.setAttribute('role', 'status');
        super({ host, request, getGrid, requiredAgent: 'codex', notify: text => {
            note.textContent = text;
            host.after(note);
        } });
        this.tab = tab;
        this.note = note;
        this.resume = resume;
        this.distance = 0;
        this.observer = new ResizeObserver(() => this.show());
        this.observer.observe(host);
    }

    cancel() { this.resume(0); }

    _choose(...args) {
        this.note.remove();
        super._choose(...args);
    }

    dispose() {
        this.observer.disconnect();
        this.note.remove();
        this.clear();
        this.host.scrollTop = 0;
    }

    scroll(dy) {
        const height = this.node?.offsetHeight || 0;
        if (dy > 0 && !height && !this.pending) return this.resume(dy);
        if (dy > 0 && height) this.distance = Math.min(this.distance, height);
        this.distance -= dy;
        if (this.distance <= 0) return this.resume(-this.distance);
        if (dy < 0 && this.distance >= height && !this.pending && !this.chooser && (!this.session || this.before != null)) {
            if (!this.node) this.notify('Loading history…');
            this.earlier(this.tab, this.distance);
        }
        this.show();
    }

    position() {
        this.note.remove();
        // Carry a flick across a page boundary, but stop at the oldest
        // available line instead of accumulating an invisible scroll debt.
        if (this.host.clientHeight) this.distance = Math.min(this.distance, this.node.offsetHeight);
        this.show();
    }

    show() {
        if (!this.node || !this.host.clientHeight) return;
        const height = this.node.offsetHeight;
        if (!this.pending) this.distance = Math.min(this.distance, height);
        this.host.scrollTop = Math.max(0, height - this.distance);
    }
}
