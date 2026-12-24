// The containing block's content width is the usable space for a preview.
// Its height is content-driven, so do not clamp vertical resizing to it.
export function fitPreviewWidth(width, parentClientWidth, paddingStart = 0, paddingEnd = 0) {
    const available = parentClientWidth - paddingStart - paddingEnd;
    return Number.isFinite(available) && available > 0 ? Math.min(width, available) : width;
}
