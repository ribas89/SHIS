import test from 'node:test';
import assert from 'node:assert/strict';
import '../app-core.js';
const Core = globalThis.ImageXpertCore;

test('discards legacy auto-search and history settings during migration', () => {
    const migrated = Core.migrateState({
        version: '3',
        settings: JSON.stringify({ autoSearch: true, saveHistory: true, noUpload: true }),
        engines: JSON.stringify(['google', 'not-a-real-engine']),
        history: JSON.stringify([{ url: 'https://example.com/private.jpg', thumb: 'data:image/jpeg;base64,abc' }])
    }, ['google', 'yandex'], {
        settings: {},
        engines: ['google', 'yandex']
    });

    assert.deepEqual(migrated.settings, {});
    assert.deepEqual(migrated.engines, ['google']);
    assert.equal('history' in migrated, false);
});


test('accepts ICO files even when the browser reports a nonstandard MIME type', () => {
    const iconMime = { name: 'favicon.ico', type: 'image/x-icon', size: 1024 };
    const iconUnknownMime = { name: 'app-icon.ico', type: '', size: 2048 };
    const result = Core.validateFiles([iconMime, iconUnknownMime]);
    assert.deepEqual(result.accepted, [iconMime, iconUnknownMime]);
    assert.deepEqual(result.rejected, []);
});

test('accepts SVG uploads by MIME type or file extension', () => {
    const svgMime = { name: 'artwork.svg', type: 'image/svg+xml', size: 1024 };
    const svgUnknownMime = { name: 'export.svg', type: '', size: 2048 };
    const ordinaryUnknown = { name: 'notes.txt', type: '', size: 512 };
    const result = Core.validateFiles([svgMime, svgUnknownMime, ordinaryUnknown]);
    assert.deepEqual(result.accepted, [svgMime, svgUnknownMime]);
    assert.deepEqual(result.rejected.map((file) => file.name), ['notes.txt']);
});

test('validates image and video file sizes before accepting them', () => {
    const validImage = { name: 'a.jpg', type: 'image/jpeg', size: 100 };
    const animatedGif = { name: 'animation.gif', type: 'image/gif', size: 120 };
    const validVideo = { name: 'clip.mp4', type: 'video/mp4', size: 100 };
    const tooLargeVideo = { name: 'huge.mp4', type: 'video/mp4', size: Core.MAX_VIDEO_BYTES + 1 };
    const result = Core.validateFiles([validImage, animatedGif, validVideo, tooLargeVideo]);
    assert.deepEqual(result.accepted, [validImage, animatedGif, validVideo]);
    assert.equal(result.rejected.length, 1);
});


