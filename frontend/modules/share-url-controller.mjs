export function readImageUrlParameter(search = '') {
    const params = new URLSearchParams(search);
    if (params.has('url')) {
        const value = String(params.get('url') || '').trim();
        return { value, autoLoad: Boolean(value), source: 'url' };
    }
    const legacyValue = String(params.get('image') || '').trim();
    return { value: legacyValue, autoLoad: false, source: legacyValue ? 'image' : null };
}

export function buildImageUrlPagePath(currentHref, imageUrl) {
    const next = new URL(currentHref);
    next.searchParams.delete('image');
    next.searchParams.set('url', String(imageUrl));
    return `${next.pathname}${next.search}${next.hash}`;
}

export function clearImageUrlPagePath(currentHref) {
    const next = new URL(currentHref);
    next.searchParams.delete('url');
    next.searchParams.delete('image');
    return `${next.pathname}${next.search}${next.hash}`;
}
