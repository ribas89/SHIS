function asBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError('Image data must be an ArrayBuffer or Uint8Array.');
}

function readFourCC(bytes, offset) {
    return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function readUint32LE(bytes, offset) {
    return (bytes[offset]
        | (bytes[offset + 1] << 8)
        | (bytes[offset + 2] << 16)
        | (bytes[offset + 3] << 24)) >>> 0;
}

export function parseAnimatedWebP(input) {
    let bytes;
    try {
        bytes = asBytes(input);
    } catch {
        return null;
    }

    if (bytes.length < 20 || readFourCC(bytes, 0) !== 'RIFF' || readFourCC(bytes, 8) !== 'WEBP') {
        return null;
    }

    const declaredEnd = readUint32LE(bytes, 4) + 8;
    if (declaredEnd > bytes.length || declaredEnd < 20) return null;

    let offset = 12;
    let hasAnimationControl = false;
    const frameDurations = [];

    while (offset + 8 <= declaredEnd) {
        const chunkType = readFourCC(bytes, offset);
        const chunkSize = readUint32LE(bytes, offset + 4);
        const dataStart = offset + 8;
        const dataEnd = dataStart + chunkSize;
        if (dataEnd > declaredEnd) return null;

        if (chunkType === 'ANIM') hasAnimationControl = true;
        if (chunkType === 'ANMF') {
            if (chunkSize < 16) return null;
            // ANMF stores frame duration as a 24-bit little-endian millisecond value.
            const durationMs = bytes[dataStart + 12]
                | (bytes[dataStart + 13] << 8)
                | (bytes[dataStart + 14] << 16);
            frameDurations.push(Math.max(20, durationMs));
        }

        offset = dataEnd + (chunkSize & 1);
    }

    return hasAnimationControl && frameDurations.length > 0
        ? { frameDurations, frameCount: frameDurations.length }
        : null;
}

/**
 * Detects animated image containers from their bytes, not their URL or filename.
 * GIF is identified by its signature; WebP is inspected for ANIM/ANMF chunks.
 */
export function detectAnimatedImageFormat(input) {
    let bytes;
    try {
        bytes = asBytes(input);
    } catch {
        return null;
    }

    if (bytes.length >= 6) {
        const signature = readFourCC(bytes, 0) + String.fromCharCode(bytes[4], bytes[5]);
        if (signature === 'GIF87a' || signature === 'GIF89a') return 'gif';
    }

    return parseAnimatedWebP(bytes) ? 'webp' : null;
}

function createCanvas(width, height) {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
    if (typeof document === 'undefined') throw new Error('Canvas decoding is unavailable in this browser.');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

function waitFor(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextPaint() {
    if (typeof requestAnimationFrame === 'function') {
        return new Promise((resolve) => requestAnimationFrame(() => resolve()));
    }
    return waitFor(16);
}

const MAX_NATIVE_CAPTURE_FRAMES = 300;
const MAX_NATIVE_CAPTURE_PIXELS = 24_000_000;

/**
 * Animated WebP decoder.
 * Uses WebCodecs ImageDecoder where available. Older browsers fall back to
 * capturing the browser's native animated <img> playback using ANMF timings.
 */
export class AnimatedWebPFrameDecoder {
    constructor(input, DecoderCtor = globalThis.ImageDecoder, canvasFactory = createCanvas, fallbackEnv = {}) {
        this.bytes = asBytes(input);
        this.canvasFactory = canvasFactory;
        this.fallbackEnv = fallbackEnv;
        this.decoder = null;
        this.mode = '';
        this.frameCount = 0;
        this.animated = false;
        this.frames = [];
        this.closed = false;
        this.ready = this.initialize(DecoderCtor);
    }

    async initialize(DecoderCtor) {
        if (typeof DecoderCtor === 'function') {
            try {
                const decoder = new DecoderCtor({ data: this.bytes, type: 'image/webp' });
                this.decoder = decoder;
                await decoder.tracks.ready;
                const track = decoder.tracks.selectedTrack;
                const frameCount = Number(track?.frameCount) || 0;
                if (track && frameCount > 1) {
                    this.frameCount = frameCount;
                    this.animated = true;
                    this.mode = 'image-decoder';
                    return;
                }
                decoder.close?.();
                this.decoder = null;
            } catch {
                this.decoder?.close?.();
                this.decoder = null;
            }
        }

        await this.captureWithNativeImage();
    }

    async captureWithNativeImage() {
        const metadata = parseAnimatedWebP(this.bytes);
        if (!metadata || metadata.frameCount <= 1) {
            throw new Error('This WebP does not contain multiple animation frames.');
        }
        if (metadata.frameCount > MAX_NATIVE_CAPTURE_FRAMES) {
            throw new Error(`This animated WebP has too many frames for this browser (${metadata.frameCount}; limit ${MAX_NATIVE_CAPTURE_FRAMES}).`);
        }

        const env = this.fallbackEnv;
        const createImage = env.createImage || (() => {
            if (typeof document === 'undefined') throw new Error('Animated WebP frame selection needs a browser with image animation support.');
            return document.createElement('img');
        });
        const appendImage = env.appendImage || ((image) => document.body.appendChild(image));
        const removeImage = env.removeImage || ((image) => image.remove());
        const createObjectURL = env.createObjectURL || ((blob) => URL.createObjectURL(blob));
        const revokeObjectURL = env.revokeObjectURL || ((url) => URL.revokeObjectURL(url));
        const wait = env.wait || waitFor;
        const paint = env.nextFrame || nextPaint;

        const image = createImage();
        this.image = image;
        image.alt = '';
        image.setAttribute?.('aria-hidden', 'true');
        if (image.style) {
            image.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1;';
        }

        const objectUrl = createObjectURL(new Blob([this.bytes], { type: 'image/webp' }));
        this.objectUrl = objectUrl;
        appendImage(image);

        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            removeImage(image);
            revokeObjectURL(objectUrl);
            if (this.image === image) this.image = null;
            if (this.objectUrl === objectUrl) this.objectUrl = null;
        };
        this.cleanupFallback = cleanup;

        try {
            image.src = objectUrl;
            if (typeof image.decode === 'function') {
                await image.decode();
            } else {
                await new Promise((resolve, reject) => {
                    image.onload = resolve;
                    image.onerror = () => reject(new Error('The browser could not play this animated WebP.'));
                });
            }
            await paint();

            const width = Number(image.naturalWidth || image.width);
            const height = Number(image.naturalHeight || image.height);
            if (!width || !height) throw new Error('The animated WebP has invalid dimensions.');
            if (width * height * metadata.frameCount > MAX_NATIVE_CAPTURE_PIXELS) {
                throw new Error('This animated WebP is too large to prepare all frames safely in this browser.');
            }

            const canvas = this.canvasFactory(width, height);
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (!context) throw new Error('Could not prepare the animated WebP frame selector.');

            let startTimeMs = 0;
            for (let index = 0; index < metadata.frameCount; index++) {
                if (this.closed) throw new Error('Animated WebP frame selection was cancelled.');
                if (index > 0) {
                    await wait(metadata.frameDurations[index - 1] + 8);
                    await paint();
                }
                if (this.closed) throw new Error('Animated WebP frame selection was cancelled.');
                context.drawImage(image, 0, 0, width, height);
                const imageData = context.getImageData(0, 0, width, height);
                this.frames.push({
                    index,
                    width,
                    height,
                    pixels: new Uint8ClampedArray(imageData.data),
                    startTimeMs
                });
                startTimeMs += metadata.frameDurations[index];
            }

            this.frameCount = this.frames.length;
            this.animated = this.frameCount > 1;
            this.mode = 'native-capture';
        } finally {
            cleanup();
            this.cleanupFallback = null;
        }
    }

    async decodeFrame(index) {
        await this.ready;
        if (this.closed) throw new Error('The animated WebP decoder is closed.');
        if (!Number.isInteger(index) || index < 0 || index >= this.frameCount) {
            throw new RangeError('The selected WebP frame is out of range.');
        }

        if (this.mode === 'native-capture') return this.frames[index];

        const decoded = await this.decoder.decode({ frameIndex: index });
        const frame = decoded?.image;
        if (!frame) throw new Error('The browser could not decode the selected WebP frame.');

        try {
            const width = Number(frame.displayWidth || frame.codedWidth || frame.width);
            const height = Number(frame.displayHeight || frame.codedHeight || frame.height);
            if (!width || !height) throw new Error('The selected WebP frame has invalid dimensions.');

            const canvas = this.canvasFactory(width, height);
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (!context) throw new Error('Could not prepare the selected WebP frame.');
            context.drawImage(frame, 0, 0, width, height);
            const imageData = context.getImageData(0, 0, width, height);
            return {
                index,
                width,
                height,
                pixels: new Uint8ClampedArray(imageData.data),
                startTimeMs: Number.isFinite(frame.timestamp) ? Math.max(0, frame.timestamp / 1000) : 0
            };
        } finally {
            frame.close?.();
        }
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.decoder?.close?.();
        this.cleanupFallback?.();
        this.cleanupFallback = null;
        this.frames = [];
    }
}
