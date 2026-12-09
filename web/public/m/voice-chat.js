/** One explicit microphone turn. Speech is a draft, never terminal controls. */
export class VoiceChat {
    constructor({ host = window, onDraft = () => {}, onState = () => {}, onError = () => {}, onLevel = () => {} } = {}) {
        Object.assign(this, { host, onDraft, onState, onError, onLevel });
        this.rec = null;
        this._meter = null;
    }
    get supported() { return !!(this.host.SpeechRecognition || this.host.webkitSpeechRecognition); }
    get active() { return !!this.rec; }
    start(draft = '') {
        if (this.rec) return;
        const SR = this.host.SpeechRecognition || this.host.webkitSpeechRecognition;
        if (!SR || this.host.isSecureContext === false) {
            this.onError('Voice input is unavailable here. Use your keyboard’s dictation microphone, or open the secure link in Safari or Chrome.');
            return;
        }
        this.host.speechSynthesis?.cancel();
        const rec = new SR();
        this.rec = rec;
        rec.lang = this.host.navigator?.language || 'en-US';
        rec.continuous = false;
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        const prefix = draft.trim();
        let latest = '';
        rec.onstart = () => { if (this.rec === rec) { this.onState('listening'); this._startMeter(); } };
        rec.onresult = event => {
            if (this.rec !== rec) return;
            latest = Array.from(event.results, r => r[0]?.transcript || '').join(' ').trim();
            this.onDraft([prefix, latest].filter(Boolean).join(' '));
        };
        rec.onerror = event => {
            if (this.rec !== rec) return;
            const errors = {
                'not-allowed': 'Microphone access denied. Allow access in browser settings, or use keyboard dictation.',
                'service-not-allowed': 'Speech recognition is unavailable here. Try Safari or keyboard dictation.',
                'audio-capture': 'No microphone is available. Check your headset and try again.',
                'network': 'Speech recognition lost its connection. Your draft is kept; try again.',
                'no-speech': 'No speech detected. Tap the mic to try again.',
            };
            this.cancel();
            if (event.error !== 'aborted') this.onError(errors[event.error] || 'Voice input failed. Your draft is kept.');
        };
        rec.onend = () => {
            if (this.rec !== rec) return;
            this.rec = null;
            clearTimeout(this.timer);
            this._stopMeter();
            this.onState(latest ? 'review' : 'idle');
        };
        this.onState('starting');
        try {
            rec.start();
            this.timer = setTimeout(() => this.stop(), 45000);
        } catch (_) {
            this.cancel();
            this.onError('Could not start the microphone. Tap the mic again or use keyboard dictation.');
        }
    }
    stop() {
        const rec = this.rec;
        if (!rec) return;
        this.onState('finishing');
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.cancel(), 2000);
        try { rec.stop(); } catch (_) { this.cancel(); }
    }
    cancel() {
        const rec = this.rec;
        this.rec = null;
        clearTimeout(this.timer);
        this._stopMeter();
        if (rec) { try { rec.abort(); } catch (_) {} }
        this.onState('idle');
    }

    // ── Loudness, for the ring around the mic ───────────────────────────
    //
    // Purely cosmetic, and deliberately best-effort: a second getUserMedia
    // stream alongside SpeechRecognition is fine on Chrome and usually fine on
    // iOS, but if it is refused the TURN MUST STILL WORK — so every failure
    // here resolves to "no meter", never to an error the user sees.
    //
    // The level is measured against the room rather than a fixed threshold. A
    // constant gate is what makes a quiet Bluetooth headset look dead: its
    // signal never clears the bar even though the recognizer hears it fine. We
    // track the quietest recent frame as the floor and scale from there, so the
    // ring responds to the same speech in a loud room and a silent one.
    async _startMeter() {
        if (this._meter) return;
        const md = this.host.navigator?.mediaDevices;
        const AC = this.host.AudioContext || this.host.webkitAudioContext;
        if (!md?.getUserMedia || !AC) return;
        const token = {};
        this._meter = token;
        let stream;
        try {
            stream = await md.getUserMedia({
                // autoGainControl earns its place: it lifts a quiet or distant
                // speaker toward a usable level before we ever see the samples.
                audio: { autoGainControl: true, noiseSuppression: true, echoCancellation: true },
            });
        } catch (_) { if (this._meter === token) this._meter = null; return; }
        // The turn ended while permission was pending — drop the stream rather
        // than leaving the OS recording indicator lit.
        if (this._meter !== token) { stream.getTracks().forEach(t => t.stop()); return; }

        let ctx, analyser;
        try {
            ctx = new AC();
            analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.75;
            ctx.createMediaStreamSource(stream).connect(analyser);
        } catch (_) {
            stream.getTracks().forEach(t => t.stop());
            try { ctx?.close(); } catch (_) {}
            if (this._meter === token) this._meter = null;
            return;
        }

        const buf = new Uint8Array(analyser.frequencyBinCount);
        let floor = 0.004;          // seeded low; the room pulls it to the truth
        const state = { token, stream, ctx, raf: 0 };
        this._meter = state;
        const tick = () => {
            if (this._meter !== state) return;
            analyser.getByteTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i++) {
                const v = (buf[i] - 128) / 128;
                sum += v * v;
            }
            const rms = Math.sqrt(sum / buf.length);
            // Follow the floor down quickly, let it drift up slowly: a door
            // slamming should not deafen the ring for the rest of the turn.
            floor = rms < floor ? rms * 0.2 + floor * 0.8 : floor * 0.999 + rms * 0.001;
            const level = Math.max(0, Math.min(1, (rms - floor * 1.6) / 0.12));
            // Square-root shaping: speech spends most of its time quiet, and a
            // linear map leaves the ring barely moving for an ordinary voice.
            this.onLevel(Math.sqrt(level));
            state.raf = this.host.requestAnimationFrame(tick);
        };
        state.raf = this.host.requestAnimationFrame(tick);
    }

    _stopMeter() {
        const m = this._meter;
        this._meter = null;
        if (!m || !m.stream) return;
        try { this.host.cancelAnimationFrame(m.raf); } catch (_) {}
        try { m.stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        try { m.ctx?.close(); } catch (_) {}
        this.onLevel(0);
    }
}
