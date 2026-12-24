import test from 'node:test';
import assert from 'node:assert/strict';
import {
    readImageUrlParameter,
    buildImageUrlPagePath,
    clearImageUrlPagePath
} from './share-url-controller.mjs';

test('reads url= as an auto-load parameter and decodes nested query strings', () => {
    const source = 'https://cdn.example.test/image.jpg?token=a%2Fb&size=large';
    const search = `?url=${encodeURIComponent(source)}`;
    assert.deepEqual(readImageUrlParameter(search), {
        value: source,
        autoLoad: true,
        source: 'url'
    });
});

test('prefers url= and keeps legacy image= as a prefill-only value', () => {
    assert.deepEqual(readImageUrlParameter('?image=https%3A%2F%2Fold.example%2Fa.jpg'), {
        value: 'https://old.example/a.jpg',
        autoLoad: false,
        source: 'image'
    });
    assert.equal(
        readImageUrlParameter('?image=https%3A%2F%2Fold.example%2Fa.jpg&url=https%3A%2F%2Fnew.example%2Fb.jpg').value,
        'https://new.example/b.jpg'
    );
});

test('builds a shareable page URL without losing unrelated parameters or hash', () => {
    const result = buildImageUrlPagePath(
        'https://imgs.example.test/view?theme=dark&image=old#preview',
        'https://imgs.example.test/media/0123456789abcdef0123456789abcdef.jpg'
    );
    assert.equal(
        result,
        '/view?theme=dark&url=https%3A%2F%2Fimgs.example.test%2Fmedia%2F0123456789abcdef0123456789abcdef.jpg#preview'
    );
});

test('clears both current and legacy image parameters', () => {
    assert.equal(
        clearImageUrlPagePath('https://imgs.example.test/?theme=dark&url=https%3A%2F%2Fcdn.example%2Fa.jpg&image=old#top'),
        '/?theme=dark#top'
    );
});
