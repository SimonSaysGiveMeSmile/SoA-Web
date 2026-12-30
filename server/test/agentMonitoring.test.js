'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyAgent } = require('../src/sessionManager');

const examples = [
    ['Claude permission overrides a stale spinner', '✳ Working… (esc to interrupt)\n❯ 1. Yes\n  2. No\nEnter to confirm · Esc to cancel', 'attention'],
    ['Claude custom options', '☐ Choose an approach\n❯ 1. Keep both\n  2. Replace one\nEnter to select', 'attention'],
    ['Codex selection with composer underneath', '• Working (14s • esc to interrupt)\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n›\ngpt-5 high · ~/work', 'attention'],
    ['Codex highlighted option only', '› 1. Yes, proceed (y)', 'attention'],
    ['Gemini interactive tool request', '⠼ Loading…\n● 1. Allow once\n  2. Always allow\n  3. No, suggest changes (esc)', 'attention'],
    ['shell confirmation', 'Remove files? [y/N] ', 'attention'],
    ['a new operation supersedes a choice', '❯ 1. Yes\n✳ Editing…\n⏵⏵ auto mode on', 'working'],
    ['Codex activity with persistent composer', '• Working (8s • esc to interrupt)\n› Explain this codebase\ngpt-5 high · ~/work', 'working'],
    ['a completion supersedes previous activity', '• Working (8s • esc to interrupt)\n─ Worked for 8s ───\n› \ngpt-5 high · ~/work', 'done'],
    ['Claude idle status with collapsed spaces', '❯ \n⏵⏵autoon (shift+tabtocycle)', 'done'],
    ['a prompt typed by the user', '❯ Yes I fixed the API Error and the testing.\n⏵⏵ auto mode on', 'done'],
    ['no warning for a quoted prompt', 'The docs say "Do you want to proceed?" or [Y/n].\n› Ask a question', 'done'],
    ['ordinary prose', 'Please keep working. We can now proceed with testing.', null],
    ['a decorative frame', '╭────────╮\n│ report │\n╰────────╯', null],
    ['an actual provider failure', '✳ Working…\n ⎿  API Error: 503 service unavailable\n⏵⏵ auto mode on', 'error'],
    ['failed tool output is not a provider error', 'The dev server returned ECONNREFUSED.\n› ', 'done'],
    ['recovery from failure', '■ Connection error: timed out\n• Working (1s • esc to interrupt)', 'working'],
    ['an OSC title cannot trigger an alert', '\x1b]0;API Error: 404\x1b\\\x1b[32m› \x1b[0m', 'done'],
    ['a cleared prompt cannot trigger an alert', 'Would you like to run this command?\x1b[2J\x1b[H› \ngpt-5 medium · /tmp', 'done'],
    ['clear from the home position replaces old work', '✳ Thinking…\x1b[H\x1b[J› ', 'done'],
    ['cancel hint on a permission request', 'Would you like to run this command? (esc to cancel)', 'attention'],
    ['restored history is not live', '❯ 1. Yes\ncontext restored from previous session\nuser@host:~$ ', 'idle'],
];

for (const [label, text, expected] of examples) {
    test('agent status: ' + label, () => {
        assert.equal(classifyAgent(text, 'working'), expected);
    });
}
