/** Compatibility entry point for localhost ports, monitor and new-page actions. */
import { workspace } from '/assets/browserWorkspace.js?v=google-signin-20261225';

export function openPreviewModal(app, initialTarget) {
    workspace(app).show(initialTarget);
}
