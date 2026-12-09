// Use the running official app-server. Never start/resume a competing agent.
const path = require('node:path');
const os = require('node:os');
const WebSocket = require('ws');
const { supportedEffort } = require('./taskEffort');

class CodexControl {
    constructor({ socket = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
        'app-server-control/app-server-control.sock'), timeout = 20000 } = {}) {
        this.socket = socket; this.timeout = timeout; this.pending = new Map(); this.seq = 0;
    }
    async connect() {
        if (this.connecting) return this.connecting;
        this.connecting = new Promise((resolve, reject) => {
            const ws = this.ws = new WebSocket('ws+unix://' + this.socket + ':');
            const timer = setTimeout(() => { ws.terminate(); reject(new Error('Codex control connection timed out')); }, this.timeout);
            ws.once('error', error => { clearTimeout(timer); reject(error); });
            ws.on('message', raw => {
                let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
                const p = this.pending.get(msg.id);
                if (!p) return;
                this.pending.delete(msg.id); clearTimeout(p.timer);
                if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
            });
            ws.on('close', () => {
                clearTimeout(timer); this.connecting = null;
                for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Codex control disconnected')); }
                this.pending.clear();
            });
            ws.once('open', async () => {
                try {
                    await this.call('initialize', { clientInfo: { name: 'soa_task_control', version: '1' }, capabilities: { experimentalApi: true } });
                    clearTimeout(timer); resolve(this);
                } catch (error) { clearTimeout(timer); reject(error); ws.close(); }
            });
        });
        return this.connecting;
    }
    call(method, params) {
        return new Promise((resolve, reject) => {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error('Codex control unavailable'));
            const id = ++this.seq;
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timed out')); }, this.timeout);
            this.pending.set(id, { resolve, reject, timer });
            this.ws.send(JSON.stringify({ id, method, params }), error => {
                if (error) { this.pending.delete(id); clearTimeout(timer); reject(error); }
            });
        });
    }
    async read(threadId) { await this.connect(); return (await this.call('thread/read', { threadId, includeTurns: false })).thread; }
    async models() {
        await this.connect();
        if (this.catalog && Date.now() - this.catalogAt < 60000) return this.catalog;
        const models = []; let cursor;
        do {
            const page = await this.call('model/list', { ...(cursor ? { cursor } : {}), includeHidden: true });
            models.push(...page.data); cursor = page.nextCursor;
        } while (cursor);
        this.catalog = models; this.catalogAt = Date.now(); return models;
    }
    async submit(threadId, text, wanted, clientId, beforeSubmit = () => true) {
        const thread = await this.read(threadId);
        if (thread.status?.type !== 'idle' || thread.canAcceptDirectInput !== true) return { ok: false, why: 'busy' };
        const queue = await this.call('thread/queue/list', { threadId });
        if (queue.data?.length) return { ok: false, why: 'Codex has queued input' };
        const model = (await this.models()).find(m => m.model === thread.model || m.id === thread.model);
        const effort = wanted ? supportedEffort(wanted, model?.supportedReasoningEfforts?.map(e => e.reasoningEffort) || []) : null;
        // Model discovery can take time. Recheck the session and cancellation
        // immediately before sending, not just before the network lookups.
        const latest = await this.read(threadId);
        if (latest.status?.type !== 'idle' || latest.canAcceptDirectInput !== true || latest.model !== thread.model) return { ok: false, why: 'busy' };
        if (effort && !latest.reasoningEffort) throw new Error('Codex default effort is unknown; cannot restore it after this task');
        if (!beforeSubmit()) return { ok: false, why: 'cancelled' };
        // A unique user-message ID lets uncertain delivery be reconciled without
        // submitting twice. The manager leaves ambiguous failures visible.
        const result = await this.call('turn/start', { threadId, clientUserMessageId: clientId,
            input: [{ type: 'text', text }], ...(effort ? { effort } : {}), turnTrigger: 'soa-task' });
        let restoreError = null;
        if (effort && latest.reasoningEffort && effort !== latest.reasoningEffort) {
            // turn/start is sticky. Restore FUTURE defaults immediately; the
            // running turn retains its chosen effort. Never change permissions.
            try { await this.call('thread/settings/update', { threadId, effort: latest.reasoningEffort }); }
            catch (error) { restoreError = error.message; }
        }
        return { ok: true, effort, turnId: result.turn?.id, restoreError };
    }
    close() { this.ws?.close(); }
}
module.exports = { CodexControl };
