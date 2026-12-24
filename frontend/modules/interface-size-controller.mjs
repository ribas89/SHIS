// Measure the entire size control (including both step buttons), not just its input.
// The drawer is right-anchored and only animates horizontally. Project its geometry
// onto its final open position so opening/closing transitions cannot cause a false reset.
export function isSizeControlVisible(panel, control) {
    if (!panel || !control || !panel.classList.contains('open')) return false;
    const doc = panel.ownerDocument;
    const viewport = doc.documentElement;
    const panelRect = panel.getBoundingClientRect();
    const shiftX = viewport.clientWidth - panelRect.right;
    const rect = control.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || !control.getClientRects().length) return false;
    const epsilon = 1; // CSS pixel rounding tolerance, not a size limit.
    const fits = (left, top, right, bottom) =>
        rect.left + shiftX >= left - epsilon && rect.top >= top - epsilon &&
        rect.right + shiftX <= right + epsilon && rect.bottom <= bottom + epsilon;
    if (!fits(0, 0, viewport.clientWidth, viewport.clientHeight)) return false;
    for (let parent = control.parentElement; parent; parent = parent.parentElement) {
        const style = doc.defaultView.getComputedStyle(parent);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        const clipX = /^(auto|scroll|hidden|clip|overlay)$/.test(style.overflowX);
        const clipY = /^(auto|scroll|hidden|clip|overlay)$/.test(style.overflowY);
        if (clipX || clipY) {
            const bounds = parent.getBoundingClientRect();
            const left = bounds.left + parent.clientLeft + shiftX;
            const top = bounds.top + parent.clientTop;
            if (!fits(clipX ? left : -Infinity, clipY ? top : -Infinity,
                clipX ? left + parent.clientWidth : Infinity,
                clipY ? top + parent.clientHeight : Infinity)) return false;
        }
        if (parent === panel) break;
    }
    return true;
}

// Ordinary vertical scrolling is not a broken layout. When opening Settings,
// bring the control into view if possible before deciding a saved size is unsafe.
export function revealSizeControl(panel, control) {
    if (isSizeControlVisible(panel, control)) return true;
    const content = panel?.querySelector('.panel-content');
    if (!content || !control) return false;
    const bounds = content.getBoundingClientRect();
    const rect = control.getBoundingClientRect();
    const top = bounds.top + content.clientTop;
    const bottom = top + content.clientHeight;
    if (rect.top < top) content.scrollTop += rect.top - top;
    else if (rect.bottom > bottom) content.scrollTop += rect.bottom - bottom;
    return isSizeControlVisible(panel, control);
}

// A legacy saved size can place the Settings launcher off-screen before the
// drawer can be opened. Recover on initialization only in that case.
export function isSettingsLauncherVisible(launcher) {
    if (!launcher || !launcher.getClientRects().length) return false;
    const rect = launcher.getBoundingClientRect();
    const viewport = launcher.ownerDocument.documentElement;
    return rect.width > 0 && rect.height > 0 && rect.left >= -1 && rect.top >= -1 &&
        rect.right <= viewport.clientWidth + 1 && rect.bottom <= viewport.clientHeight + 1;
}
