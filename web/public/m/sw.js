/**
 * Minimal service worker for the mobile companion PWA.
 *
 * Strategy: "shell-cache, network-first for HTML, cache-first for static
 * assets". The actual session data flows over WebSocket, never HTTP, so this
 * SW is purely about making the app installable and fast to launch.
 */

// Scope-relative shell cache supports both standalone / and hosted /m/ apps.
const VERSION = 'soa-mobile-glass-20270101-' + new URL(self.registration.scope).pathname;
const SHELL = [
    '/',
    '/index.html',
    '/styles.css',
    '/app.js?v=glass-20270101',
    '/clear-glass.css?v=glass-20270101',
    '/pdfPreview.js?v=pdf-1',
    '/pdfPreview.css?v=pdf-1',
    '/quotaAccounts.js',
    '/quotaAccountsView.js',
    '/quotaAccounts.css',
    '/cloud-account.js',
    '/cloud-config.js',
    '/fullscreen.js',
    '/socket.js',
    '/doors.js',
    '/ansi.js',
    '/terminal.js',
    '/termHistory.js',
    '/termHistory.css?v=history-button-20270101',
    '/voice-chat.js',
    '/dictation.js',
    '/chat-attachments.js',
    '/camera.js',
    '/layoutPrefs.js',
    '/voice-chat.css',
    '/health.js',
    '/health.css',
    '/artifacts.js',
    '/artifacts.css',
    '/permissions.js',
    '/permissions.css',
    '/session-history.js',
    '/saved-links.js',
    '/computers.js',
    '/tabOrganizer.js',
    '/vendor/xterm-headless.mjs',
    '/agentDetect.js',
    '/agentSignals.js',
    '/sessionMetadata.js',
    '/keyboard.js',
    '/iosTerminal.js',
    '/focusPolicy.js',
    '/sizeClaim.js',
    '/sounds.js',
    '/qrscan.js',
    // 130KB, precached deliberately: the scanner's whole job is recovering a
    // phone whose session is dead, and a lazy fetch at that moment is one more
    // thing that can fail. Only iOS (no BarcodeDetector) ever executes it.
    '/vendor/jsQR.min.js',
    '/manifest.webmanifest',
    '/icon.svg',
    '/icon-192.png',
    '/icon-512.png',
    '/apple-touch-icon.png',
    '/audio/granted.wav',
    '/audio/denied.wav',
    '/audio/panels.wav',
    '/audio/keyboard.wav',
    '/audio/theme.wav',
].map(file => new URL(file.slice(1), self.registration.scope).href);

self.addEventListener('install', (e) => {
    e.waitUntil(
        caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())
    );
});

// The ⋯ sheet's Reload app asks a waiting worker to take over at once.
self.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
    e.waitUntil((async () => {
        const keys = await caches.keys();
        const scopePath = new URL(self.registration.scope).pathname;
        await Promise.all(keys.filter(k => k.startsWith('soa-mobile-') && k !== VERSION &&
            (!k.includes('-/') || k.endsWith('-' + scopePath))).map(k => caches.delete(k)));
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (e) => {
    const req = e.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    const scope = new URL(self.registration.scope);
    if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
    // Don't cache API or WS upgrade calls
    if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
    // Proxied local services (code, artifacts, previews) are live data: a
    // cache-first copy of /preview/6083/api/file would hand back stale code.
    if (url.pathname.startsWith('/preview/')) return;
    // Release notes must always be fresh (the What's new card reads them with
    // cache: 'no-store'): never answer them from, or store them in, the cache.
    if (url.pathname.endsWith('/release-notes.json')) return;

    // A project can change without a new app version. Keep an offline copy,
    // but always ask the desktop/site for its current public account config.
    if (url.pathname.endsWith('/cloud-config.js')) {
        e.respondWith((async () => {
            try {
                const fresh = await fetch(req);
                if (!fresh.ok) throw new Error('configuration unavailable');
                const cache = await caches.open(VERSION);
                await cache.put(req, fresh.clone());
                return fresh;
            } catch (_) {
                return (await caches.match(req)) || new Response('export default null;',
                    { headers: { 'Content-Type': 'application/javascript' } });
            }
        })());
        return;
    }

    if (req.mode === 'navigate' || req.headers.get('accept')?.includes('text/html')) {
        e.respondWith((async () => {
            const shell = () => caches.match(new URL('index.html', scope).href);
            try {
                const fresh = await fetch(req);
                const cache = await caches.open(VERSION);
                if (fresh.ok) cache.put(new URL('index.html', scope).href, fresh.clone());
                // A dead tunnel often still answers — with the edge's own
                // error page (cloudflare 502–530, a dead ngrok domain's 404,
                // localhost.run / pinggy's own codes). SoA answers every /m/
                // navigation with 200, so any other status is not SoA, and
                // the cached shell is more use: its Computers entry can
                // still reach a cloud VM. (An opaque redirect is passed on.)
                if (!fresh.ok && fresh.type !== 'opaqueredirect') return (await shell()) || fresh;
                return fresh;
            } catch (_) {
                return (await shell()) || new Response('offline', { status: 503 });
            }
        })());
        return;
    }

    e.respondWith((async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        try {
            const fresh = await fetch(req);
            if (fresh.ok) {
                const cache = await caches.open(VERSION);
                cache.put(req, fresh.clone());
            }
            return fresh;
        } catch (_) {
            return new Response('offline', { status: 503 });
        }
    })());
});
