// WebKit can send successive dictation hypotheses as plain insertText, even
// outside an IME composition. Recognise a growing run of whole phrases. Never
// fold keyboard presses, pastes or intentional repetitions of the same word.
export class IOSDictation {
    reset() { this.last = null; }

    replacement(event) {
        const last = this.last;
        this.reset();
        const text = event?.data;
        if (event?.isComposing || event?.inputType !== 'insertText' || !text || text.length < 2) return '';
        const at = performance.now();
        const next = { at, text, growing: false };
        this.last = next;
        if (!last || at - last.at > 2000 || !/\s/.test(text)) return '';
        // After a strict extension, allow a recognizer to correct the tail.
        const extendsLast = text.length > last.text.length && text.startsWith(last.text);
        const revisesTail = last.growing && text !== last.text && last.text.length >= 12 &&
            text.startsWith(last.text.slice(0, Math.max(8, Math.floor(last.text.length / 2))));
        if (!extendsLast && !revisesTail) return '';
        next.growing = true;
        return last.text;
    }
}

// Backspace consumes a displayed character, not one half of a UTF-16 pair.
// Appending, by far the common case, never needs segmentation.
let segmenter;
function graphemes(text) {
    if (!segmenter && Intl.Segmenter) segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return segmenter ? Array.from(segmenter.segment(text), s => s.segment) : Array.from(text);
}

export function withoutLastCharacter(text) {
    return graphemes(text).slice(0, -1).join('');
}

export function terminalEdit(previous, current) {
    if (current.startsWith(previous)) return { erase: 0, insert: current.slice(previous.length) };
    const a = graphemes(previous), b = graphemes(current);
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return { erase: a.length - i, insert: b.slice(i).join('') };
}

// In the full dashboard xterm normally forwards event.data verbatim. Leave
// real compositions to xterm, and only replace confirmed cumulative updates.
export function bindIOSInput(textarea, write) {
    const stream = new IOSDictation();
    const reset = () => stream.reset();
    for (const type of ['blur', 'compositionstart', 'paste', 'pointerdown']) {
        textarea.addEventListener(type, reset);
    }
    textarea.addEventListener('keydown', e => {
        if (e.key !== 'Unidentified' && e.key !== 'Process' && e.keyCode !== 229) reset();
    }, true);
    // xterm registers its own capturing listener on the textarea at open.
    // Intercept one level above it, before it can write the whole update.
    textarea.parentElement.addEventListener('input', event => {
        if (event.target !== textarea) return;
        const previous = stream.replacement(event);
        if (!previous) return;
        const { erase, insert } = terminalEdit(previous, event.data);
        event.stopImmediatePropagation();
        if (erase) write('\x7f'.repeat(erase));
        if (insert) write(insert);
    }, true);
}
