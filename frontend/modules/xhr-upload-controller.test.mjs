import test from 'node:test';
import assert from 'node:assert/strict';
import { postWithUploadProgress } from './xhr-upload-controller.mjs';

class FakeTarget {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, listener) {
        const listeners = this.listeners.get(type) || [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }
    dispatch(type, event = {}) {
        for (const listener of this.listeners.get(type) || []) listener(event);
    }
}

class FakeXHR extends FakeTarget {
    static instances = [];
    constructor() {
        super();
        this.upload = new FakeTarget();
        this.status = 201;
        this.responseText = '{"path":"/media/0123456789abcdef0123456789abcdef.jpg"}';
        this.headers = {};
        this.aborted = false;
        FakeXHR.instances.push(this);
    }
    open(method, url, async) { this.method = method; this.url = url; this.async = async; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    send(body) { this.body = body; }
    abort() {
        this.aborted = true;
        this.dispatch('abort');
    }
}

function installFakeXHR(t) {
    const original = globalThis.XMLHttpRequest;
    FakeXHR.instances = [];
    globalThis.XMLHttpRequest = FakeXHR;
    t.after(() => { globalThis.XMLHttpRequest = original; });
}

test('reports measurable upload progress and returns a response-compatible result', async (t) => {
    installFakeXHR(t);
    const updates = [];
    const body = { file: true };
    const request = postWithUploadProgress('/api/upload', body, {
        headers: { 'X-Test': 'yes' },
        onProgress: (loaded, total) => updates.push([loaded, total])
    });

    const xhr = FakeXHR.instances[0];
    assert.equal(xhr.method, 'POST');
    assert.equal(xhr.url, '/api/upload');
    assert.equal(xhr.body, body);
    assert.equal(xhr.headers['X-Test'], 'yes');
    xhr.upload.dispatch('progress', { lengthComputable: true, loaded: 25, total: 100 });
    xhr.upload.dispatch('progress', { lengthComputable: false, loaded: 50, total: 0 });
    xhr.dispatch('load');

    const response = await request;
    assert.deepEqual(updates, [[25, 100]]);
    assert.equal(response.ok, true);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).path, '/media/0123456789abcdef0123456789abcdef.jpg');
});

test('rejects with AbortError when the supplied signal is aborted', async (t) => {
    installFakeXHR(t);
    const controller = new AbortController();
    const request = postWithUploadProgress('/api/upload', {}, { signal: controller.signal });
    const xhr = FakeXHR.instances[0];
    controller.abort();

    await assert.rejects(request, { name: 'AbortError' });
    assert.equal(xhr.aborted, true);
});

test('rejects network failures', async (t) => {
    installFakeXHR(t);
    const request = postWithUploadProgress('/api/upload', {});
    FakeXHR.instances[0].dispatch('error');
    await assert.rejects(request, { name: 'TypeError', message: 'Network request failed' });
});
