import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getSvgDimensions,
    isSvgFile,
    rasterizeSvgFile,
    stripExternalSvgDoctype,
    sanitizeSvgCss,
    sanitizeSvgRoot
} from './svg-controller.mjs';

function makeElement(localName, attributes = {}, children = [], textContent = '') {
    const element = {
        localName,
        children,
        parentNode: null,
        textContent,
        _attributes: Object.entries(attributes).map(([name, value]) => ({ name, value: String(value) })),
        get attributes() { return this._attributes; },
        getAttribute(name) {
            return this._attributes.find((attribute) => attribute.name === name)?.value ?? null;
        },
        setAttribute(name, value) {
            const existing = this._attributes.find((attribute) => attribute.name === name);
            if (existing) existing.value = String(value);
            else this._attributes.push({ name, value: String(value) });
        },
        removeAttribute(name) {
            this._attributes = this._attributes.filter((attribute) => attribute.name !== name);
        },
        hasAttribute(name) {
            return this._attributes.some((attribute) => attribute.name === name);
        },
        querySelectorAll() {
            const descendants = [];
            const visit = (node) => {
                for (const child of node.children || []) {
                    descendants.push(child);
                    visit(child);
                }
            };
            visit(this);
            return descendants;
        },
        remove() {
            if (!this.parentNode) return;
            this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
            this.parentNode = null;
        }
    };
    for (const child of children) child.parentNode = element;
    return element;
}

function makeFile(name, type, markup, lastModified = 1234) {
    return {
        name,
        type,
        size: new TextEncoder().encode(markup).length,
        lastModified,
        async text() { return markup; }
    };
}

test('recognizes SVG by MIME type or file extension', () => {
    assert.equal(isSvgFile({ name: 'drawing.svg', type: 'application/octet-stream' }), true);
    assert.equal(isSvgFile({ name: 'drawing', type: 'image/svg+xml' }), true);
    assert.equal(isSvgFile({ name: 'drawing.png', type: 'image/png' }), false);
    assert.equal(isSvgFile(null), false);
});

test('sanitizes CSS imports and external URLs while retaining local SVG references', () => {
    const css = '@import url(https://evil.example/a.css); .shape{fill:url(#gradient);background:url("https://evil.example/a.png");color:red}';
    const safe = sanitizeSvgCss(css);
    assert.doesNotMatch(safe, /@import|evil\.example/i);
    assert.match(safe, /fill:url\(#gradient\)/);
    assert.match(safe, /background:none/);
    assert.match(safe, /color:red/);
});

test('removes active SVG content and external references but keeps local gradients', () => {
    const script = makeElement('script');
    const foreignObject = makeElement('foreignObject');
    const animation = makeElement('animate');
    const rect = makeElement('rect', {
        onclick: 'alert(1)',
        href: 'https://evil.example/track',
        fill: 'url(https://evil.example/paint.svg#paint)',
        filter: 'url(#blur)'
    });
    const style = makeElement('style', {}, [], '@import url(https://evil.example/theme.css); .x{fill:url(#gradient)}');
    const root = makeElement('svg', { viewBox: '0 0 640 480' }, [script, foreignObject, animation, rect, style]);

    sanitizeSvgRoot(root);

    assert.deepEqual(root.children.map((child) => child.localName), ['rect', 'style']);
    assert.equal(rect.getAttribute('onclick'), null);
    assert.equal(rect.getAttribute('href'), null);
    assert.equal(rect.getAttribute('fill'), 'none');
    assert.equal(rect.getAttribute('filter'), 'url(#blur)');
    assert.doesNotMatch(style.textContent, /@import|evil\.example/i);
    assert.match(style.textContent, /url\(#gradient\)/);
    assert.equal(root.getAttribute('xmlns'), 'http://www.w3.org/2000/svg');
});

test('derives raster dimensions from SVG width, height, units and viewBox', () => {
    assert.deepEqual(getSvgDimensions(makeElement('svg', { viewBox: '0 0 640 480' })), { width: 640, height: 480 });
    assert.deepEqual(getSvgDimensions(makeElement('svg', { width: '10cm', viewBox: '0 0 2 1' })), { width: 378, height: 189 });
    assert.deepEqual(getSvgDimensions(makeElement('svg', { width: '800px', height: '400px' })), { width: 800, height: 400 });
});

test('rasterizes a sanitized SVG into a PNG file in the browser', async () => {
    const script = makeElement('script');
    const rect = makeElement('rect', { onclick: 'run()', href: 'https://evil.example/pixel' });
    const root = makeElement('svg', { viewBox: '0 0 640 480' }, [script, rect]);
    let serialized = '';
    let parsedMarkup = '';
    let drawSize = null;
    let revoked = false;
    let blobMime = '';

    class MockParser {
        parseFromString(markup, mimeType) {
            parsedMarkup = markup;
            assert.equal(mimeType, 'image/svg+xml');
            return { documentElement: root, querySelector: () => null };
        }
    }
    class MockSerializer {
        serializeToString(node) {
            serialized = node.children.map((child) => child.localName).join(',');
            return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480"><rect/></svg>';
        }
    }
    class MockImage {
        naturalWidth = 300;
        naturalHeight = 150;
        async decode() {}
    }
    class MockFile extends Blob {
        constructor(parts, name, options) {
            super(parts, options);
            this.name = name;
            this.lastModified = options.lastModified;
        }
    }
    const canvas = {
        width: 0,
        height: 0,
        getContext() {
            return {
                clearRect() {},
                drawImage(_image, _x, _y, width, height) { drawSize = { width, height }; }
            };
        },
        toBlob(callback, type) {
            blobMime = type;
            callback(new Blob(['png-data'], { type }));
        }
    };
    const file = makeFile(
        'avatar.svg',
        'image/svg+xml',
        '<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg/>',
        4321
    );

    const result = await rasterizeSvgFile(file, {
        DOMParserRef: MockParser,
        XMLSerializerRef: MockSerializer,
        ImageRef: MockImage,
        FileRef: MockFile,
        URLRef: {
            createObjectURL() { return 'blob:svg-test'; },
            revokeObjectURL() { revoked = true; }
        },
        documentRef: { createElement(tag) { assert.equal(tag, 'canvas'); return canvas; } },
        maxDimension: 16_384
    });

    assert.equal(serialized, 'rect');
    assert.doesNotMatch(parsedMarkup, /<!DOCTYPE/i);
    assert.match(parsedMarkup, /<svg\/>/);
    assert.deepEqual(drawSize, { width: 640, height: 480 });
    assert.equal(blobMime, 'image/png');
    assert.equal(result.name, 'avatar.png');
    assert.equal(result.type, 'image/png');
    assert.equal(result.lastModified, 4321);
    assert.equal(result.size, 8);
    assert.equal(revoked, true);
    assert.equal(canvas.width, 0);
    assert.equal(canvas.height, 0);
});

test('strips standard external SVG 1.1 DTD declarations without resolving them', () => {
    const source = '<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg/>';
    const result = stripExternalSvgDoctype(source);
    assert.doesNotMatch(result, /<!DOCTYPE/i);
    assert.match(result, /<svg\/>/);
    assert.match(result, /<\?xml version="1.0"\?>/);
});

test('rejects SVG documents with internal DTD entity declarations', async () => {
    const file = makeFile('unsafe.svg', 'image/svg+xml', '<!DOCTYPE svg [<!ENTITY x "y">]><svg/>');
    await assert.rejects(
        rasterizeSvgFile(file, { DOMParserRef: class {}, XMLSerializerRef: class {}, BlobRef: Blob, FileRef: class {}, ImageRef: class {}, URLRef: {}, documentRef: {} }),
        /internal entities/
    );
});

test('rejects malformed or non-SVG document type declarations', () => {
    assert.throws(() => stripExternalSvgDoctype('<!DOCTYPE html><svg/>'), /SVG root/);
    assert.throws(() => stripExternalSvgDoctype('<!DOCTYPE svg PUBLIC "broken"'), /incomplete document type/);
});

test('rejects SVG images exceeding the configured raster dimensions', async () => {
    const root = makeElement('svg', { width: '20000', height: '100' });
    class MockParser { parseFromString() { return { documentElement: root }; } }
    class MockSerializer { serializeToString() { return '<svg/>'; } }
    class MockImage { naturalWidth = 20000; naturalHeight = 100; async decode() {} }
    const file = makeFile('huge.svg', 'image/svg+xml', '<svg/>');
    await assert.rejects(
        rasterizeSvgFile(file, {
            DOMParserRef: MockParser,
            XMLSerializerRef: MockSerializer,
            ImageRef: MockImage,
            FileRef: class {},
            URLRef: { createObjectURL: () => 'blob:huge', revokeObjectURL() {} },
            documentRef: { createElement: () => ({}) },
            maxDimension: 16_384
        }),
        /dimensions exceed the 16384px limit/
    );
});
