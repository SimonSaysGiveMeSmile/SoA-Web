// Effort belongs to the submitted task, never to a fleet-wide default.
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
function chooseEffort(text, mode = 'auto') {
    if (mode === 'inherit') return { mode, level: null, reason: 'session default' };
    if (LEVELS.includes(mode)) return { mode, level: mode, reason: 'chosen for this task' };
    if (mode !== 'auto') throw new Error('Unknown effort: ' + mode);
    const t = String(text).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    // Assess the request, not the length of a pasted document. Explicit UI
    // overrides remain available for cases a local classifier cannot infer.
    if (/\b(?:resume|résumé|cv)\b.{0,60}\b(?:review|audit|rewrite|tailor|critique|improv)|\b(?:review|audit|rewrite|tailor|critique)\b.{0,60}\b(?:resume|résumé|cv)\b|\b(?:diagnos\w*|debug\w*|root cause|regression|security audit|incident|data loss|production outage)\b|\b(?:fix|investigate|reproduce)\b.{0,60}\b(?:bug|error|crash|failure|broken)\b/i.test(t)) {
        return { mode, level: 'max', reason: 'review or diagnosis' };
    }
    if (/\b(?:rank|prioriti[sz]e|shortlist|compare|apply|application|submit|negotiate|decision|architect\w*|migration|deploy|critical|important)\b/.test(t)) {
        return { mode, level: 'high', reason: 'consequential or complex task' };
    }
    return { mode, level: 'medium', reason: 'routine task' };
}
function supportedEffort(wanted, supported) {
    if (!wanted) return null;
    const available = new Set(supported);
    const i = LEVELS.indexOf(wanted);
    // Never silently enable ultra (multi-agent orchestration).
    for (let n = i; n >= 0; n--) if (available.has(LEVELS[n])) return LEVELS[n];
    for (const level of LEVELS) if (available.has(level)) return level;
    throw new Error('This model does not report supported reasoning levels');
}
module.exports = { chooseEffort, supportedEffort, LEVELS };
