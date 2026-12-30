// agentSignals.js also runs in the CommonJS session supervisor.
import * as shared from './agentSignals.js';

export const { agentSignal, classifyAgent, screenText } = shared.default || globalThis.SoAAgentSignals;

export function cssStatus(status) {
    return { working: 'running', attention: 'input', error: 'error', done: 'completed', idle: 'idle' }[status] || null;
}

// The summary and its callouts should agree with the tab strip even between
// supervisor snapshots. Keep the original snapshot for cohort actions.
export function displayFleet(snapshot, local) {
    if (!snapshot?.sessions?.length || !local?.size) return snapshot;
    const counts = { ...snapshot.counts, working: 0, idle: 0, attention: 0, error: 0, stuck: 0 };
    const sessions = snapshot.sessions.map(row => {
        const status = local.get(row.id) || row.status;
        const idle = status === 'idle' || status === 'done';
        const attention = status === 'attention';
        const stuck = status === 'working' && !!row.stuck;
        if (idle) counts.idle++;
        if (attention) counts.attention++;
        if (status === 'working') counts.working++;
        if (status === 'error') counts.error++;
        if (stuck) counts.stuck++;
        return { ...row, status, idle, attention, stuck };
    });
    return { ...snapshot, sessions, counts };
}
