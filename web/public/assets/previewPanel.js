/** Compatibility entry point for localhost ports, monitor and new-page actions. */
import { workspace } from '/assets/browserWorkspace.js?v=browser-perf-20261222';

export function openPreviewModal(app, initialTarget) {
    workspace(app).show(initialTarget);
}
