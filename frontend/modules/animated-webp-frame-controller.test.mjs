import test from 'node:test';
import assert from 'node:assert/strict';
import {
    detectAnimatedImageFormat,
    parseAnimatedWebP,
    AnimatedWebPFrameDecoder
} from './animated-webp-frame-controller.mjs';

function chunk(name, payload) {
    const bytes = new Uint8Array(8 + payload.length + (payload.length & 1));
    bytes.set(new TextEncoder().encode(name), 0);
    new DataView(bytes.buffer).setUint32(4, payload.length, true);
    bytes.set(payload, 8);
    return bytes;
}

function makeFramePayload(durationMs) {
    const payload = new Uint8Array(16);
    payload[12] = durationMs & 0xff;
    payload[13] = (durationMs >>> 8) & 0xff;
    payload[14] = (durationMs >>> 16) & 0xff;
    return payload;
}

function makeWebP(animated = true, frameCount = 1) {
    const chunks = animated
        ? [
            chunk('VP8X', new Uint8Array(10)),
            chunk('ANIM', new Uint8Array(6)),
            ...Array.from({ length: frameCount }, (_, index) => chunk('ANMF', makeFramePayload(100 + index * 25)))
        ]
        : [chunk('VP8 ', new Uint8Array([1, 2, 3, 4]))];
    const bodyLength = 4 + chunks.reduce((sum, part) => sum + part.length, 0);
    const bytes = new Uint8Array(8 + bodyLength);
    bytes.set(new TextEncoder().encode('RIFF'), 0);
    new DataView(bytes.buffer).setUint32(4, bodyLength, true);
    bytes.set(new TextEncoder().encode('WEBP'), 8);
    let offset = 12;
    for (const part of chunks) {
        bytes.set(part, offset);
        offset += part.length;
    }
    return bytes;
}

test('detects animation from GIF and WebP file signatures, not filenames', () => {
    assert.equal(detectAnimatedImageFormat(new TextEncoder().encode('GIF89a' + 'payload')), 'gif');
    assert.equal(detectAnimatedImageFormat(makeWebP(true, 2)), 'webp');
    assert.equal(detectAnimatedImageFormat(makeWebP(false)), null);
    assert.equal(detectAnimatedImageFormat(new TextEncoder().encode('not an image')), null);
    assert.deepEqual(parseAnimatedWebP(makeWebP(true, 2)).frameDurations, [100, 125]);
});

test('decodes selected animated WebP frames through ImageDecoder when available', async () => {
    class MockImageDecoder {
        constructor(options) {
            assert.equal(options.type, 'image/webp');
            this.tracks = {
                ready: Promise.resolve(),
                selectedTrack: { frameCount: 2, animated: true }
            };
            this.closed = false;
        }
        async decode({ frameIndex }) {
            return {
                image: {
                    displayWidth: 2,
                    displayHeight: 1,
                    timestamp: frameIndex * 125000,
                    close() {}
                }
            };
        }
        close() { this.closed = true; }
    }

    const canvasFactory = (width, height) => ({
        width,
        height,
        getContext() {
            return {
                drawImage() {},
                getImageData() {
                    return { data: new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]) };
                }
            };
        }
    });

    const decoder = new AnimatedWebPFrameDecoder(makeWebP(true, 2), MockImageDecoder, canvasFactory);
    await decoder.ready;
    assert.equal(decoder.frameCount, 2);
    assert.equal(decoder.animated, true);

    const frame = await decoder.decodeFrame(1);
    assert.equal(frame.index, 1);
    assert.equal(frame.width, 2);
    assert.equal(frame.height, 1);
    assert.equal(frame.startTimeMs, 125);
    assert.deepEqual([...frame.pixels], [10, 20, 30, 255, 40, 50, 60, 255]);

    decoder.close();
    assert.equal(decoder.decoder.closed, true);
});

test('falls back to native animated image capture when ImageDecoder is unavailable', async () => {
    const image = {
        naturalWidth: 2,
        naturalHeight: 1,
        currentFrame: 0,
        style: {},
        setAttribute() {},
        async decode() {}
    };
    let removed = false;

    const canvasFactory = () => ({
        getContext() {
            let capturedFrame = 0;
            return {
                drawImage(source) { capturedFrame = source.currentFrame; },
                getImageData() {
                    const red = capturedFrame === 0 ? 10 : 90;
                    return { data: new Uint8ClampedArray([red, 20, 30, 255, red, 50, 60, 255]) };
                }
            };
        }
    });

    const decoder = new AnimatedWebPFrameDecoder(makeWebP(true, 2), null, canvasFactory, {
        createImage: () => image,
        appendImage() {},
        removeImage() { removed = true; },
        createObjectURL: () => 'blob:test-webp',
        revokeObjectURL() {},
        wait: async () => { image.currentFrame += 1; },
        nextFrame: async () => {}
    });

    await decoder.ready;
    assert.equal(decoder.mode, 'native-capture');
    assert.equal(decoder.frameCount, 2);
    assert.equal(removed, true);

    const second = await decoder.decodeFrame(1);
    assert.deepEqual([...second.pixels.slice(0, 4)], [90, 20, 30, 255]);
    assert.equal(second.startTimeMs, 100);
    decoder.close();
});

test('rejects malformed or single-frame WebP as non-animated', async () => {
    assert.equal(parseAnimatedWebP(makeWebP(false)), null);
    const decoder = new AnimatedWebPFrameDecoder(makeWebP(true, 1), null, () => null, {
        createImage: () => ({
            naturalWidth: 2,
            naturalHeight: 1,
            style: {},
            setAttribute() {},
            async decode() {}
        }),
        appendImage() {},
        removeImage() {},
        createObjectURL: () => 'blob:test',
        revokeObjectURL() {},
        wait: async () => {},
        nextFrame: async () => {}
    });
    await assert.rejects(decoder.ready, /does not contain multiple animation frames/);
});
