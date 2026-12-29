/** Distance left over after a native drag has reached the oldest terminal row.
 * A tap, a horizontal pan or a second finger must never open a transcript. */
export function pullDistance(start, end, scrollTop) {
    if (!start || !end || scrollTop > 1) return 0;
    const dy = end.clientY - start.y;
    const extra = dy - start.top;
    return extra >= 40 && dy > Math.abs(end.clientX - start.x) * 1.3 ? extra : 0;
}

// Some Codex screens only repaint existing rows. Continue into the same
// tab's saved conversation above the live grid, using the native scroller.
// The caller holds DOM updates while this is visible. The parser keeps running.
export class TermHistory {
    constructor({ host, request, notify }) {
        this.host = host;
        this.request = request;
        this.notify = notify;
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
    }

    async earlier(tab, distance) {
        if (this.pending || this.chooser || tab == null || (this.node && this.before == null)) return;
        const controller = new AbortController();
        this.pending = controller;
        this.tab = tab;
        try {
            let before = this.before, page;
            // A page of large tool records may contain no visible messages.
            for (let i = 0; i < 6; i++) {
                const path = '/api/agent-history?tab=' + encodeURIComponent(tab)
                    + (this.chosen ? '&session=' + encodeURIComponent(this.chosen) : '')
                    + (before != null ? '&before=' + before : '');
                page = await this.request(path, controller.signal);
                if (controller.signal.aborted) return;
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
                if (page.messages.length || before == null) break;
            }
            this.before = before;
            if (!page.messages.length) {
                this.notify(before == null ? 'Beginning of conversation' : 'Pull again for earlier messages');
                return;
            }
            this._prepend(page.messages, distance);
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
        box.id = 'term-history-choice';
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
        close.onclick = () => this.clear();
        box.append(select, close);
        this.host.after(box);
    }

    _prepend(messages, distance) {
        const host = this.host;
        const first = !this.node;
        const oldHeight = host.scrollHeight;
        const top = Math.max(0, host.scrollTop);
        if (first) {
            this.node = document.createElement('div');
            this.node.id = 'term-history';
            this.node.setAttribute('aria-label', 'Saved messages');
            host.prepend(this.node);
        }
        const rows = document.createDocumentFragment();
        for (const message of messages) {
            const row = document.createElement('div');
            const label = document.createElement('strong');
            label.textContent = message.role === 'user' ? 'You' : this.agent === 'claude' ? 'Claude' : 'Codex';
            row.append(label, document.createTextNode(message.text));
            rows.append(row);
        }
        this.node.prepend(rows);
        // Preserve the previous first line and carry the drag into the new
        // page. On a short grid there was also free space above that line.
        const added = host.scrollHeight - oldHeight;
        host.scrollTop = Math.max(0, first ? this.node.offsetHeight - host.clientHeight + 32
            : top + added - Math.min(host.clientHeight, distance));
    }
}
