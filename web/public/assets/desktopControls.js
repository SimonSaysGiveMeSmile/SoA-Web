/** Shared desktop controls for paired terminals and the in-browser sandbox. */
export function paintThemeAction(resolved) {
    const button = document.getElementById('toggle-theme');
    if (!button) return;
    const next = resolved === 'dark' ? 'light' : 'dark';
    button.dataset.next = next;
    button.dataset.label = button.title = `Switch to ${next} mode`;
    button.setAttribute('aria-label', button.title);
}

export function wireMoreMenu(audio) {
    const button = document.getElementById('toggle-more');
    const menu = document.getElementById('more-menu');
    const outside = event => {
        if (!menu.contains(event.target) && !button.contains(event.target)) close();
    };
    const close = () => {
        const restore = menu.contains(document.activeElement);
        menu.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        document.removeEventListener('click', outside, true);
        document.removeEventListener('keydown', keydown, true);
        if (restore) button.focus();
    };
    const items = () => [...menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"][tabindex="0"]')]
        .filter(item => item.getClientRects().length && !item.disabled);
    const keydown = event => {
        if (event.key === 'Escape') {
            event.stopPropagation(); event.preventDefault(); close(); button.focus();
            return;
        }
        if (!menu.contains(event.target)) return;
        if (event.key === 'Tab') { close(); return; }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        // Left and right change layout. Up and down keep moving through the menu.
        event.preventDefault(); event.stopPropagation();
        const rows = items();
        const index = rows.indexOf(event.target);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        rows[next]?.focus();
    };
    button.addEventListener('click', event => {
        event.stopPropagation();
        if (!menu.hidden) { close(); return; }
        audio.play('panels');
        const host = button.offsetParent;
        if (host) menu.style.right = Math.max(0, Math.round(
            host.getBoundingClientRect().right - button.getBoundingClientRect().right)) + 'px';
        menu.hidden = false;
        menu.scrollTop = 0;
        button.setAttribute('aria-expanded', 'true');
        document.addEventListener('click', outside, true);
        document.addEventListener('keydown', keydown, true);
        if (event.detail === 0) items()[0]?.focus();
    });
    menu.addEventListener('keydown', event => event.stopPropagation());
    menu.addEventListener('click', event => {
        const item = event.target.closest('.more-item');
        if (!item || (item.classList.contains('mi-layout') && !event.target.closest('.mi-layout-opt'))) return;
        // A dialog opened by the item owns focus now. Never focus its hidden menu row.
        close();
    });
}

export function openNewTabChooser(el, pick, { local = true } = {}) {
    const backdrop = el('div', { class: 'soa-modal-backdrop' });
    const card = el('div', { class: 'soa-modal soa-newtab', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Open new' });
    const close = () => { backdrop.remove(); document.getElementById('new-tab')?.focus(); };
    const opt = (kind, icon, title, sub) => el('button', {
        class: 'newtab-opt', type: 'button',
        onclick: () => { close(); pick(kind); },
    }, [
        el('span', { class: 'nt-ico', 'aria-hidden': 'true', text: icon }),
        el('span', { class: 'nt-txt' }, [el('b', { text: title }), el('i', { text: sub })]),
    ]);
    const options = [opt('terminal', '❯_', 'Terminal', 'A shell in a new tab')];
    if (local) options.push(opt('localhost', '◉', 'Localhost', 'Preview a local port (e.g. 5555)'));
    options.push(opt('webpage', '⊕', 'Web', 'Open a web page in a new tab'));
    card.append(el('div', { class: 'newtab-title', text: 'OPEN NEW…' }), ...options);
    backdrop.appendChild(card);
    backdrop.addEventListener('click', event => { if (event.target === backdrop) close(); });
    backdrop.addEventListener('keydown', event => {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); close(); return; }
        if (!['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) return;
        event.preventDefault();
        const step = event.key === 'ArrowUp' || event.shiftKey ? -1 : 1;
        options[(options.indexOf(document.activeElement) + step + options.length) % options.length].focus();
    });
    document.body.appendChild(backdrop);
    options[0].focus();
}
