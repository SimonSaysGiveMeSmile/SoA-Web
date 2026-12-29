/** Compatibility entry point for localhost ports, monitor and new-page actions. */
import { workspace } from '/assets/browserWorkspace.js?v=multi-chat-20261228';

export function openPreviewModal(app, initialTarget) {
    workspace(app).show(initialTarget);
}
