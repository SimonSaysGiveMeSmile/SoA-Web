// Shared by the Node 18 supervisor (CommonJS) and both unbundled browser
// clients (agentDetect.js). Classification is observational, never approval.
(function () {
    'use strict';

    const work = /(?:^|[\s(·•…])esc\s*to\s*interrupt\b|\(esc\s+to\s+cancel\)|^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✳✶✽✻✢✷]/i;
    const progress = /^(?:[•●✦*]\s*)?(?:Thinking|Pondering|Crafting|Running|Executing|Processing|Working|Reading|Writing|Editing|Searching|Fetching|Analyzing|Wrangling|Brewing|Planning|Compiling|Installing|Building|Testing|Formatting|Linting|Deploying|Pushing|Pulling|Cloning|Downloading|Uploading|Generating|Updating|Checking|Scanning|Indexing|Resolving|Compacting|Streaming|Connecting|Waiting|Loading|Preparing|Initializing|Starting|Applying|Committing|Merging|Rebasing|Diffing|Nucleating|Forming|Roosting)(?:…|\.{3}| +\(\d+s\b)/i;
    const failure = /^(?:(?:■|⎿|✗|×|⚠|Error:|TypeError:)\s*)*(?:API\s*Error\b|Unable to connect to API\b|(?:connect\s+)?ECONNREFUSED\b|Connection\s*(?:refused|error)\b|fetch failed\b|overloaded_error\b)/i;
    const option = /^(?:[❯›>●◉]\s*)(?:\d+[.)]\s*(?:Yes|No|Always allow|Allow|Deny|Accept|Reject|Approve|Continue|Proceed|Cancel)\b|(?:Yes|No|Allow once|Allow always|Deny|Accept|Reject)\s*(?:$|[,(]))/i;
    const modal = /^(?:[❯›>●◉]\s*)?(?:\d+[.)]\s*)?No,?\s+and tell Codex what to do|^(?:↵\s*)?(?:press\s+)?enter\s+to\s+(?:confirm|approve|allow|select|submit)\b.*\besc\b/i;
    const question = /^(?:Do you want to (?:proceed|continue|make this (?:change|edit)|accept|create|run|overwrite|delete)|Would you like to (?:run|approve|allow|proceed|apply)|Allow\s+(?:Read|Write|Edit|Bash|Execute|NotebookEdit|WebFetch|WebSearch|Agent|LSP|Monitor)|(?:Permission|Approval)\s+(?:required|needed)|Waiting for (?:your )?input|Press enter to confirm)\b/i;
    const confirm = /(?:\(y\/n\)|\[y\/n\]|\(y\)es\s*\/\s*\(n\)o)\s*[:?]?\s*$/i;
    const finished = /^(?:[─✻✽✶✢✳✦]\s*)*(?:Worked|Brewed|Cooked|Crunched|Churned|Baked|Sautéed|Thought|Cogitated) for \d|^─+\s*Worked for\b|^✻\s+.+?\s+for \d+[smh]\b/i;
    const composer = /^›(?:\s|$)|^│\s*>\s*(?:│|$)|^(?:⏵⏵|bypass\s*permissions\s*on|accept\s*edits\s*on|plan\s*mode\s*on|shift\s*\+?\s*tab\s*to\s*cycle|\?\s+for shortcuts)|^(?:gpt-[\w.-]+|o[134](?:-[\w-]+)?|codex[\w.-]*)\s+(?:minimal|low|medium|high|xhigh|max)\s*·|^\d+%\s*context\s*left\b/i;
    const shell = /^(?:[➜❯▶►»](?:\s.*)?|[\w.-]+@[\w.-]+.{0,120}[$#%])$/;

    function cleanTail(text) {
        let s = (text || '').slice(-6000);
        // Do not let restored history, a previous screen, or an OSC window
        // title masquerade as the prompt. Keep vertical moves as row breaks.
        s = s.slice(Math.max(0, s.lastIndexOf('\x1b[2J'), s.lastIndexOf('\x1b[H\x1b[J'),
            s.lastIndexOf('\x1bc'), s.lastIndexOf('context restored from previous session')));
        return s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
            .replace(/\x1b\[[0-9;]*[ABHf]/g, '\n')
            .replace(/\x1b\[[0-9]*C/g, ' ')
            .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][AB012]/g, '')
            .replace(/\r\n?/g, '\n');
    }

    // Read the painted screen, never scrollback or the user's scroll position.
    // Join physical wraps so a narrow phone or split pane keeps the same signal.
    function screenText(term) {
        const buf = term.buffer.active;
        const end = Math.min(buf.length, buf.baseY + term.rows);
        const out = [];
        let wrapped = false;
        for (let row = end - 1; row >= buf.baseY && out.length < 24 && row >= end - 80; row--) {
            const line = buf.getLine(row);
            if (!line) continue;
            const text = line.translateToString(!wrapped);
            if (!text && !out.length) continue;
            if (wrapped) out[out.length - 1] = text + out[out.length - 1];
            else out.push(text);
            wrapped = line.isWrapped;
        }
        return out.reverse().join('\n');
    }

    function agentSignal(text) {
        const lines = cleanTail(text).split('\n').map(s => s.trim()).filter(Boolean).slice(-20);
        let prompt = null, selected = false;
        // Most recent actionable row wins. The composer is persistent during
        // work and approvals, so it is evidence of completion only as a fallback.
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].replace(/^[│┃]\s*/, '').replace(/\s*[│┃]$/, '');
            if (option.test(line) || modal.test(line)) return { status: 'attention', line };
            if (/^[❯›>●◉]\s*\d+[.)]\s*\S/.test(line)) selected = true;
            if (selected && /^☐\s*\S/.test(line)) return { status: 'attention', line };
            if (failure.test(line)) return { status: 'error', line };
            if (finished.test(line)) return { status: 'done', line };
            if (question.test(line) || confirm.test(line)) return { status: 'attention', line };
            if (work.test(line) || progress.test(line)) return { status: 'working', line };
            if (i === lines.length - 1 && shell.test(line) && !line.startsWith('❯')) return { status: 'idle', line };
            if (!prompt && composer.test(lines[i])) prompt = { status: 'done', line };
        }
        if (!prompt && shell.test(lines.at(-1))) return { status: 'idle', line: lines.at(-1) };
        return prompt;
    }

    function classifyAgent(text, current) {
        const status = agentSignal(text)?.status || null;
        return status === 'idle' && (!current || current === 'idle') ? null : status;
    }

    const signals = Object.freeze({ agentSignal, classifyAgent, screenText });
    if (typeof module !== 'undefined' && module.exports) module.exports = signals;
    else globalThis.SoAAgentSignals = signals;
})();
