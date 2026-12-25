// The browser owns sign-in. This panel only knows the provider, an opaque
// handoff ID and, after an explicit switch, the new SoA chat profile key.
export function mountLogin({ node, title, site, endpoint, signal, switchProfile, secret }) {
    const backend = new URL(endpoint('start'));
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(backend.hostname);
    const pendingKey = 'soa_native_login:v1:' + backend.origin + ':' + site;
    let id, busy = false, atGoogle = false, suggested = false;
    try { if (local) id = sessionStorage.getItem(pendingKey); } catch (_) {}
    if (!/^[a-f0-9]{64}$/.test(id)) id = null;

    const panel = document.createElement('section');
    panel.className = 'bw-login';
    panel.hidden = true;
    panel.setAttribute('aria-label', title + ' sign-in');
    const heading = document.createElement('strong');
    heading.setAttribute('aria-live', 'polite');
    const message = document.createElement('p');
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const actions = document.createElement('div');
    actions.className = 'bw-agents';
    const primary = document.createElement('button');
    const secondary = document.createElement('button');
    for (const button of [primary, secondary]) {
        button.type = 'button';
        button.className = 'bw-btn';
        actions.append(button);
    }
    panel.append(heading, message, status, actions);
    node.append(panel);

    function show(error = '') {
        heading.textContent = id ? 'Finish in Chrome' : 'Sign in to ' + title + (atGoogle ? ' with Google' : '');
        if (!local) {
            message.textContent = 'Google may block this streamed tab. Open ' + title + ' on this device for a separate session. To use a login in SoA, connect locally on your Mac and choose Chrome sign-in.';
            primary.textContent = 'Open ' + title + ' ↗';
        } else if (id) {
            message.textContent = 'Finish signing in to ' + title + ' in the new Chrome window. Save any drafts first. Use in SoA closes that window and reloads this tab.';
            primary.textContent = 'Use in SoA';
        } else {
            message.textContent = (atGoogle ? 'Google may block this streamed tab. ' : '') +
                'Sign in to ' + title + ' in a separate Chrome window on this Mac, then return here and choose Use in SoA.';
            primary.textContent = 'Open Chrome';
        }
        secondary.textContent = id ? 'Discard sign-in' : suggested ? 'Stay in tab' : 'Back';
        status.textContent = error;
        status.hidden = !error;
        panel.hidden = false;
        node.querySelector('.bw-chat-key').inert = true;
    }
    function hide() {
        suggested = false;
        panel.hidden = true;
        node.querySelector('.bw-chat-key').inert = false;
    }
    function clear() {
        id = null;
        try { sessionStorage.removeItem(pendingKey); } catch (_) {}
    }
    async function request(action) {
        if (busy || signal.aborted) return;
        busy = primary.disabled = secondary.disabled = true;
        status.hidden = false;
        status.textContent = action === 'start' ? 'Opening Chrome…' : 'Closing the sign-in window…';
        try {
            if (!id) {
                id = secret();
                try { sessionStorage.setItem(pendingKey, id); } catch (_) {}
            }
            const response = await fetch(endpoint(action), {
                method: 'POST', credentials: 'include', cache: 'no-store', signal,
                headers: { 'x-soa-chat': '1', 'content-type': 'text/plain' },
                body: JSON.stringify({ site, id }),
            });
            if (signal.aborted) return;
            if (!response.ok) {
                if (action !== 'start' && [404, 410].includes(response.status)) {
                    clear();
                    return show('Sign-in has ended. Open Chrome to try again.');
                }
                if (response.status === 423) return show('Close the separate Chrome instance on this Mac, then try again.');
                if (action === 'start') clear();
                if (response.status === 409) return show('Another sign-in is in progress. Finish it first.');
                return show('Sign-in helper unavailable. Check the connection to this Mac.');
            }
            const data = await response.json();
            if (signal.aborted) return;
            if (action === 'start' && data.opened) { suggested = false; return show(); }
            if (action === 'use') {
                if (!/^[a-f0-9]{64}$/.test(data.profile)) throw new Error();
                switchProfile(data.profile);
            } else if (action !== 'cancel') throw new Error();
            clear();
            hide();
        } catch (_) {
            if (signal.aborted) return;
            // A lost response can still mean Chrome opened. Keep the ID so
            // that the user can finish or discard exactly that session.
            show(action === 'start' ? 'If no window opened, discard this sign-in and try again.' :
                'Could not confirm the handoff. Check your Mac and try again.');
        } finally { busy = primary.disabled = secondary.disabled = false; }
    }
    // Never open or replay the OAuth URL. Remote devices only get a separate
    // session on the original provider, with no access to the Mac helper.
    primary.onclick = () => {
        if (!local) return window.open('https://' + site + '/', '_blank', 'noopener,noreferrer');
        return request(id ? 'use' : 'start');
    };
    secondary.onclick = () => id ? request('cancel') : hide();
    if (local && id) show();
    return {
        available: local,
        onHost(host) {
            // Show once per visit. A fast redirect can complete on its own.
            const next = host === 'accounts.google.com' || host === 'accounts.google.ca';
            if (next === atGoogle || signal.aborted) return;
            atGoogle = next;
            if (busy || id) return;
            if (atGoogle && panel.hidden) {
                suggested = true;
                show();
            } else if (!atGoogle && suggested) hide();
        },
        open() {
            if (!local || busy) return;
            suggested = false;
            show();
            primary.focus({ preventScroll: true });
        },
    };
}
