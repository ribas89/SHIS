import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const extract = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const source = 'https://shis.example/media/0123456789abcdef0123456789abcdef.avif';
const blob = new Blob([Uint8Array.of(1, 2, 3, 4)], { type: 'image/avif' });
const dataUrl = 'data:image/avif;base64,AQIDBA==';

function setup() {
    const requests = [], rendered = [], inspected = [], errors = [];
    let conversions = 0;
    const c = {
        currentHostedMedia: null, currentUploadState: '', hostedUrl: null, currentUploadPromise: null,
        uploadGeneration: 1, exifReadGeneration: 1, currentPreviewSource: '',
        Core: { HOSTED_RETENTION_MS: 3600000 }, console,
        fetch: async url => { requests.push(url); return { ok: true, blob: async () => blob }; },
        blobToDataUrl: async value => { assert.equal(value, blob); conversions++; return dataUrl; },
        beginHeaderProgressTask: () => () => {}, updateImageInfo() {},
        setFeedbackMessage: text => errors.push(text),
        openHostedAnimatedImageForFrameSelection: async (url, bytes) => { inspected.push([url, bytes]); return false; },
        previewImage: { decode: async () => {}, naturalWidth: 400, naturalHeight: 400 },
        originalImageSnapshot: null, currentFileMetadata: null,
        renderFileMetadata() {}, updatePreprocessControls() {},
        loadImage(url, local, file, preserve, result, media) {
            assert.equal(local, false); assert.equal(file, blob); assert.equal(media.blob, blob);
            c.currentHostedMedia = media; c.currentPreviewSource = url; c.exifReadGeneration++;
            c.originalImageSnapshot = { source: url, dataUrl: null };
            return result || { url };
        },
        Image: class { set src(value) { rendered.push(value); this.onload(); } }
    };
    runInNewContext(extract('async function readImageBlob(', 'function applyExifResponse('), c);
    runInNewContext(extract('async function preserveOriginalBytes(', 'function inspectLocalFile('), c);
    runInNewContext(extract('async function loadHostedImage(', 'async function loadFromUrl('), c);
    runInNewContext(extract('function loadImageElement(', 'async function sha256FromDataUrl('), c);
    return { c, requests, rendered, inspected, errors, conversions: () => conversions };
}

test('static imported image downloads once; snapshot, hashing and edits reuse it', async () => {
    const { c, requests, rendered, inspected, conversions } = setup();
    const result = { url: source, exif: { status: 'none' } };
    assert.equal(await c.loadHostedImage(source, result), result);
    assert.deepEqual(requests, [source]);
    assert.deepEqual(inspected, [[source, blob]]);
    assert.equal(c.currentHostedMedia.dataUrl, dataUrl);
    await c.preserveOriginalBytes(source, blob, c.exifReadGeneration);
    assert.equal(c.originalImageSnapshot.dataUrl, dataUrl);
    assert.equal(await c.readImageBlob(source), blob);
    await c.loadImageElement(source);
    await c.loadImageElement(source);
    assert.deepEqual(rendered, [dataUrl, dataUrl]);
    assert.deepEqual(requests, [source]);
    assert.equal(conversions(), 1);
});

test('animated hosted image uses the downloaded Blob without making a static preview', async () => {
    const { c, requests, conversions } = setup();
    c.openHostedAnimatedImageForFrameSelection = async (url, value) => {
        assert.equal(url, source); assert.equal(value, blob); return true;
    };
    const result = { url: source };
    assert.equal(await c.loadHostedImage(source, result), result);
    assert.deepEqual(requests, [source]);
    assert.equal(conversions(), 0);
    assert.equal(c.currentHostedMedia, null);
});

test('server-generated static image skips animation detection and downloads once', async () => {
    const { c, requests, inspected, conversions } = setup();
    assert.equal((await c.loadHostedImage(source, null, false)).url, source);
    assert.deepEqual(requests, [source]);
    assert.deepEqual(inspected, []);
    assert.equal(conversions(), 1);
});

test('missing hosted image is not retried or rendered', async () => {
    const { c, requests, errors, conversions } = setup();
    c.fetch = async url => { requests.push(url); return { ok: false, status: 404 }; };
    assert.equal(await c.loadHostedImage(source), null);
    assert.equal(c.currentUploadState, 'expired');
    assert.match(errors[0], /404/);
    assert.deepEqual(requests, [source]);
    assert.equal(conversions(), 0);
});

test('a replaced download cannot overwrite a newer workspace', async () => {
    const { c, requests, conversions } = setup();
    let resolve;
    c.fetch = url => { requests.push(url); return new Promise(r => { resolve = r; }); };
    const pending = c.loadHostedImage(source);
    c.uploadGeneration++;
    resolve({ ok: true, blob: async () => blob });
    assert.equal(await pending, null);
    assert.equal(c.currentHostedMedia, null);
    assert.equal(conversions(), 0);
});

test('the real image renderer uses local bytes and retains the hosted link', () => {
    const renderer = extract('function loadImage(', 'function extractHttpUrl(');
    assert.match(renderer, /previewImage\.src = displaySource/);
    assert.match(renderer, /img\.src = displaySource/);
    assert.match(renderer, /hostedUrl = new URL\(src, window\.location\.origin\)\.href/);
    assert.match(renderer, /currentHostedMedia = isLocal \? null : media/);
    assert.match(extract('function clearImage(', 'function openPanel('), /currentHostedMedia = null/);
    assert.match(extract('function loadProcessedMedia(', 'async function importUrlToServer('), /loadImage\(uploaded\.url, false, media\.blob, preserveOriginal, uploaded, media\)/);
    assert.doesNotMatch(extract('async function openHostedAnimatedImageForFrameSelection(', 'async function loadHostedImage('), /\bfetch\(/);
});
