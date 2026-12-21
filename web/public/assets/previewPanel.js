/** Compatibility entry point for localhost ports, monitor and new-page actions. */
import { workspace } from '/assets/browserWorkspace.js?v=browser-workspace-20261220';

export function openPreviewModal(app, initialTarget) {
    workspace(app).show(initialTarget);
}
