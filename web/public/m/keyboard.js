/**
 * VirtualKeyboard — OS-native input with a slim modifier strip.
 *
 * The hidden input is actually visible as a compose preview so the user
 * can see what they've typed before sending. Each edit (add/remove/
 * autocorrect replace) is diffed against the previous value and the delta
 * is synchronized to the remote shell as term-keys. Hitting Enter sends
 * the newline hotkey and clears the preview.
 */

import { IOSDictation, terminalEdit, withoutLastCharacter } from './iosTerminal.js';
import { setHardwareKeyboardHint } from './focusPolicy.js';

const MOD_KEYS = [
    { label: 'esc',   kind: 'hotkey', combo: 'esc' },
    { label: 'tab',   kind: 'hotkey', combo: 'tab' },
    { label: 'ctrl',  kind: 'sticky-ctrl' },
    { label: '⌫',     kind: 'special', text: '\x7f' },
    { label: '◀',     kind: 'hotkey', combo: 'left',  css: 'k-arrow' },
    { label: '▼',     kind: 'hotkey', combo: 'down',  css: 'k-arrow' },
    { label: '▲',     kind: 'hotkey', combo: 'up',    css: 'k-arrow' },
    { label: '▶',     kind: 'hotkey', combo: 'right', css: 'k-arrow' },
    { label: '↵',     kind: 'hotkey', combo: 'enter', css: 'k-enter' },
];

// Browsers do not expose whether a Bluetooth keyboard is connected. The iOS
// shell supplies that state through a tiny native plugin; the PWA offers a
// manual override. inputmode="none" keeps hardware typing intact while asking
// WebKit/Chrome not to open their software keyboard on focus.
const MODE_KEY = 'soa.m.keyboard-mode';
const EDITABLE = 'input:not([type="file"]):not([type="hidden"]), textarea, [contenteditable="true"]';

class KeyboardMode {
    constructor() {
        this.connected = false;
        this.preference = 'auto';
        this.originalModes = new Map();
        this.listeners = new Set();
        try {
            const saved = localStorage.getItem(MODE_KEY);
            if (saved === 'hardware' || saved === 'touch') this.preference = saved;
        } catch (_) {}

        this._applyAll();
        document.addEventListener('pointerdown', e => this.prepare(e.target), true);
        document.addEventListener('focusin', e => this.prepare(e.target), true);
        // Login and settings fields can be created after boot. Ignore terminal
        // paint nodes; that stream changes constantly and never contains inputs.
        new MutationObserver(records => {
            for (const record of records) for (const node of record.addedNodes) {
                if (node.nodeType !== 1 || node.closest?.('#term')) continue;
                if (node.matches?.(EDITABLE)) this.prepare(node);
                node.querySelectorAll?.(EDITABLE).forEach(el => this.prepare(el));
            }
        }).observe(document.body, { childList: true, subtree: true });
        this._watchNative();
    }

    get suppress() {
        return this.preference === 'hardware' || (this.preference === 'auto' && this.connected);
    }

    prepare(el) {
        if (!el?.matches?.(EDITABLE)) return;
        if (this.suppress) {
            if (!this.originalModes.has(el)) this.originalModes.set(el, el.getAttribute('inputmode'));
            el.setAttribute('inputmode', 'none');
        } else if (this.originalModes.has(el)) {
            const original = this.originalModes.get(el);
            if (original === null) el.removeAttribute('inputmode');
            else el.setAttribute('inputmode', original);
            this.originalModes.delete(el);
        }
    }

    _applyAll() {
        document.querySelectorAll(EDITABLE).forEach(el => this.prepare(el));
        for (const el of this.originalModes.keys()) {
            if (!el.isConnected) this.originalModes.delete(el);
        }
        for (const listener of this.listeners) listener();
        // focusPolicy reads the same answer, so "may the app focus a field by
        // itself" and "is this a hardware keyboard" never disagree.
        setHardwareKeyboardHint(this.suppress ? true : this.preference === 'touch' ? false : null);
    }

    toggle() {
        this.preference = this.preference === 'auto'
            ? (this.connected ? 'touch' : 'hardware') : 'auto';
        try { localStorage.setItem(MODE_KEY, this.preference); } catch (_) {}
        this._applyAll();
        if (this.suppress) {
            try { navigator.virtualKeyboard?.hide(); } catch (_) {}
        }
    }

    subscribe(listener) {
        this.listeners.add(listener);
        listener();
        return () => this.listeners.delete(listener);
    }

    async _watchNative() {
        const cap = window.Capacitor;
        if (!cap?.registerPlugin || cap.getPlatform?.() !== 'ios') return;
        try {
            const plugin = cap.registerPlugin('HardwareKeyboard');
            await plugin.addListener('change', ({ connected }) => this._setConnected(connected));
            const state = await plugin.isConnected();
            this._setConnected(state.connected);
        } catch (error) {
            console.warn('[keyboard] Native keyboard detection unavailable', error);
        }
    }

    _setConnected(connected) {
        if (this.connected === !!connected) return;
        const wasSuppressed = this.suppress;
        this.connected = !!connected;
        this._applyAll();
        if (this.suppress) {
            try { navigator.virtualKeyboard?.hide(); } catch (_) {}
        } else if (wasSuppressed && document.activeElement?.matches?.(EDITABLE)) {
            // iOS cannot raise the software keyboard without a fresh gesture.
            // Release focus so the next tap can do that naturally.
            document.activeElement.blur();
        }
    }
}

export const keyboardMode = new KeyboardMode();

export class VirtualKeyboard {
    constructor(rootEl, { onInput, ios = false }) {
        this.root = rootEl;
        this.onInput = onInput;
        this.ios = ios;
        if (ios) this._dictation = new IOSDictation();
        this.ctrl = false;
        this._lastValue = '';

        this._render();
    }

    _render() {
        this.root.innerHTML = '';
        this.root.className = 'kbd-strip';

        this.input = document.createElement('input');
        this.input.type = 'text';
        this.input.className = 'kbd-hidden-input';
        this.input.autocomplete = 'on';
        this.input.autocapitalize = 'sentences';
        this.input.autocorrect = 'on';
        this.input.spellcheck = true;
        this.input.placeholder = 'Type here…';
        this.input.setAttribute('enterkeyhint', 'send');
        const compose = document.createElement('div');
        compose.className = 'kbd-compose';
        compose.appendChild(this.input);
        this.modeButton = document.createElement('button');
        this.modeButton.type = 'button';
        this.modeButton.className = 'kbd-mode';
        compose.appendChild(this.modeButton);
        this.root.appendChild(compose);
        keyboardMode.subscribe(() => {
            const hardware = keyboardMode.suppress;
            this.root.classList.toggle('hardware', hardware);
            this.modeButton.textContent = hardware ? '⌨ Hardware' : '⌨ Touch';
            this.modeButton.setAttribute('aria-pressed', hardware ? 'true' : 'false');
            this.modeButton.setAttribute('aria-label', hardware
                ? 'Hardware keyboard mode. Tap to show the touch keyboard.'
                : 'Touch keyboard mode. Tap to use a hardware keyboard.');
            this.modeButton.title = keyboardMode.preference === 'auto'
                ? 'Automatic keyboard mode' : 'Manual keyboard mode; tap to return to automatic';
        });
        const toggleMode = () => {
            keyboardMode.toggle();
            // Keep the caret in the compose preview. This pointer gesture also
            // lets iOS show the touch keyboard when the user requests it.
            this.input.blur();
            this.input.focus();
        };
        this.modeButton.addEventListener('pointerdown', e => {
            e.preventDefault();
            toggleMode();
        });
        this.modeButton.addEventListener('click', e => {
            if (e.detail === 0) toggleMode(); // keyboard / assistive activation
        });

        if (this.ios) {
            // A marked range belongs to the IME until WebKit commits it.
            // In particular, dictation can replace the whole phrase many times.
            this.input.addEventListener('compositionstart', () => {
                this._dictation?.reset();
                this._composing = true;
            });
            this.input.addEventListener('compositionend', () => this._commitComposition());
            this.input.addEventListener('blur', () => {
                this._dictation?.reset();
                this._commitComposition();
            });
        }
        this.input.addEventListener('input', e => {
            if (this.ios && (e.isComposing || (this._composing && e.inputType === 'insertCompositionText'))) {
                this._composing = true;
                return;
            }
            // Some keyboards commit with an unmarked input alone.
            this._composing = false;
            this._onInputEvent(e);
        });

        this.input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                if (this.ios && (e.isComposing || e.keyCode === 229 || this._composing)) return;
                e.preventDefault();
                this._flushPendingAndClear();
                // Send a carriage return through the term-keys path (the same
                // path typed characters use). The server's hotkey map has no
                // 'enter' entry, so sending it as a hotkey wrote nothing —
                // text appeared at the prompt but never submitted.
                this.onInput('term-keys', { text: '\r' });
            }
        });

        const strip = document.createElement('div');
        strip.className = 'kbd-mods';
        for (const m of MOD_KEYS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'k k-mod';
            if (m.css) btn.classList.add(m.css);
            btn.textContent = m.label;
            btn.addEventListener('pointerdown', (e) => {
                e.preventDefault();
                this._handleMod(m, btn);
            });
            strip.appendChild(btn);
        }
        this.root.appendChild(strip);
    }

    _commitComposition() {
        if (!this._composing) return;
        this._composing = false;
        this._onInputEvent();
    }

    _onInputEvent(event) {
        let cur = this.input.value;
        const prev = this._lastValue;
        if (cur === prev) return;

        // The phone field usually contains the corrected text already.
        // Repair only a literal append of another cumulative hypothesis.
        const last = this._dictation?.replacement(event);
        if (last && prev.endsWith(last) && cur === prev + event.data) {
            cur = prev.slice(0, -last.length) + event.data;
            this.input.value = cur;
        }
        const { erase, insert: toInsert } = terminalEdit(prev, cur);
        if (erase && this.ios) this.onInput('term-keys', { text: '\x7f'.repeat(erase) });
        else for (let n = 0; n < erase; n++) this.onInput('term-keys', { text: '\x7f' });
        // Then insert new text (handling ctrl-prefix for single chars)
        if (toInsert) {
            if (this.ctrl && toInsert.length === 1) {
                const lower = toInsert.toLowerCase();
                if (lower >= 'a' && lower <= 'z') {
                    this.onInput('term-keys', { text: String.fromCharCode(lower.charCodeAt(0) - 96) });
                } else {
                    this.onInput('term-keys', { text: toInsert });
                }
                this._setCtrl(false);
            } else {
                this.onInput('term-keys', { text: toInsert });
            }
        }

        this._lastValue = cur;
    }

    _flushPendingAndClear() {
        this._commitComposition();
        this._dictation?.reset();
        this.input.value = '';
        this._lastValue = '';
    }

    _handleMod(m, el) {
        this._commitComposition();
        this._dictation?.reset();
        el.classList.add('pressed');
        setTimeout(() => el.classList.remove('pressed'), 80);
        switch (m.kind) {
            case 'sticky-ctrl':
                this._setCtrl(!this.ctrl);
                break;
            case 'hotkey':
                if (m.combo === 'enter') {
                    // Submit via the term-keys CR path (see keydown handler).
                    this._flushPendingAndClear();
                    this.onInput('term-keys', { text: '\r' });
                } else if (this.ctrl && m.combo && /^[a-z]$/.test(m.combo)) {
                    this.onInput('hotkey', { combo: `ctrl+${m.combo}` });
                    this._setCtrl(false);
                } else {
                    this.onInput('hotkey', { combo: m.combo });
                }
                break;
            case 'special':
                // Handle local backspace — trim the preview too
                if (m.text === '\x7f' && this._lastValue.length > 0) {
                    this._lastValue = withoutLastCharacter(this._lastValue);
                    this.input.value = this._lastValue;
                }
                this.onInput('term-keys', { text: m.text });
                break;
        }
    }

    _setCtrl(on) {
        this.ctrl = on;
        this.root.querySelectorAll('.k.k-mod').forEach(b => {
            if (b.textContent === 'ctrl') b.classList.toggle('active', on);
        });
    }

    focus() {
        if (this.input) {
            keyboardMode.prepare(this.input);
            this.input.focus();
        }
    }

    blur() {
        if (this.input) this.input.blur();
    }

    show() { this.root.classList.remove('hidden'); }
    hide() { this.root.classList.add('hidden'); }
}
