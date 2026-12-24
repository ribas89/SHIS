export function formatVideoTime(seconds) {
    const totalCentiseconds = Math.max(0, Math.floor((Number(seconds) || 0) * 100));
    const wholeSeconds = Math.floor(totalCentiseconds / 100);
    const minutes = Math.floor(wholeSeconds / 60);
    const secondsPart = wholeSeconds % 60;
    const centiseconds = totalCentiseconds % 100;
    return `${String(minutes).padStart(2, '0')}:${String(secondsPart).padStart(2, '0')}.${String(centiseconds).padStart(2, '0')}`;
}

export function validateVideoMetadata({ duration, width, height }, {
    maxSeconds = Number.POSITIVE_INFINITY,
    maxDimension = 16_384
} = {}) {
    const length = Number(duration);
    const videoWidth = Number(width);
    const videoHeight = Number(height);
    if (!Number.isFinite(length) || length <= 0) {
        throw new Error('The video has no readable duration.');
    }
    if (length > maxSeconds) {
        throw new Error(`The video exceeds the ${maxSeconds}-second limit.`);
    }
    if (!Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) || videoWidth <= 0 || videoHeight <= 0) {
        throw new Error('The video dimensions could not be read.');
    }
    if (videoWidth > maxDimension || videoHeight > maxDimension) {
        throw new Error(`The video exceeds the ${maxDimension}px dimension limit.`);
    }
    return { duration: length, width: videoWidth, height: videoHeight };
}

export function videoFrameFilename(originalName, seconds) {
    const base = String(originalName || 'video')
        .replace(/\.[^.]*$/, '')
        .replace(/[^a-z0-9_-]+/gi, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 72) || 'video';
    const stamp = formatVideoTime(seconds).replace(/[:.]/g, '-');
    return `${base}-frame-${stamp}.png`;
}

