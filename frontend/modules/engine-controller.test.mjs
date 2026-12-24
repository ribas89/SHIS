import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngineRegistry, validateEngineRegistry } from './engine-controller.mjs';

import { readFileSync, readdirSync } from 'node:fs';
const directory = new URL('../../defaults/engines/', import.meta.url);
const records = readdirSync(directory).filter(file => file.endsWith('.json')).map(file => JSON.parse(readFileSync(new URL(file, directory), 'utf8'))).sort((a,b) => a.order - b.order);
const registry = createEngineRegistry(records);
const hostedImageURL = 'https://imgs.ribas.lab/media/0123456789abcdef0123456789abcdef.webp';

test('built-in engine registry is valid', () => {
    assert.equal(validateEngineRegistry(registry).valid, true);
});

test('URL-based engines receive the exact self-hosted image URL', () => {
    const ids = [
        'google', 'yandex', 'tineye', 'saucenao', 'tracemoe',
        'iqdb', 'iqdb_danbooru', 'iqdb_gelbooru', 'iqdb_sankaku'
    ];
    for (const id of ids) {
        const target = new URL(registry[id].url(hostedImageURL));
        assert.equal(target.searchParams.get('url'), hostedImageURL, `${id} URL parameter`);
    }
});

test('Bing uses the Visual Search endpoint and passes the hosted URL in its query', () => {
    const target = new URL(registry.bing.url(hostedImageURL));
    assert.equal(target.origin, 'https://www.bing.com');
    assert.equal(target.pathname, '/images/search');
    assert.equal(target.searchParams.get('view'), 'detailv2');
    assert.equal(target.searchParams.get('iss'), 'sbi');
    assert.equal(target.searchParams.get('form'), 'SBIVSP');
    assert.equal(target.searchParams.get('q'), `imgurl:${hostedImageURL}`);
    assert.equal(target.searchParams.get('imgurl'), null);
});

test('Bing safely encodes hosted image URLs containing query strings and fragments', () => {
    const complexUrl = 'https://cdn.example.test/image.webp?token=a%2Fb&size=large#preview';
    const target = new URL(registry.bing.url(complexUrl));
    assert.equal(target.searchParams.get('q'), `imgurl:${complexUrl}`);
});

test('SauceNAO requests all databases', () => {
    const target = new URL(registry.saucenao.url(hostedImageURL));
    assert.equal(target.searchParams.get('db'), '999');
});

test('ASCII2D receives the encoded hosted URL in its path', () => {
    assert.ok(registry.ascii2d.url(hostedImageURL).endsWith(encodeURIComponent(hostedImageURL)));
});

test('PimEyes opens directly without a consent confirmation', () => {
    assert.equal(registry.pimeyes.manualOnly, true);
    assert.equal(registry.pimeyes.url(hostedImageURL), registry.pimeyes.manualUrl);
    assert.equal(registry.pimeyes.consentNotice, undefined);
    assert.equal(registry.pimeyes.consentClass, undefined);
});


test('registry is generated from supplied data rather than hardcoded providers', () => {
    const custom = { ...records[0], id: 'example', name: 'Example', urlTemplate: 'https://example.test/?image={url}' };
    const result = createEngineRegistry([custom, {...records[1], enabled: false}]);
    assert.deepEqual(Object.keys(result), ['example']);
    assert.equal(new URL(result.example.url(hostedImageURL)).searchParams.get('image'), hostedImageURL);
});
