import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHiddenEngines, visibleEngineIds, toggleEngineVisibility } from './engine-visibility.mjs';
const ids = ['google', 'yandex', 'bing'];
test('all server engines are visible by default and malformed storage is ignored', () => {
    for (const value of [undefined, null, {}, 'google', 42]) assert.deepEqual(visibleEngineIds(ids, value), ids);
});
test('visibility toggles without changing registry order', () => {
    const hidden = toggleEngineVisibility(ids, [], 'yandex');
    assert.deepEqual(visibleEngineIds(ids, hidden), ['google', 'bing']);
    assert.deepEqual(visibleEngineIds(ids, toggleEngineVisibility(ids, hidden, 'yandex')), ids);
});
test('all engines can remain hidden after a storage round trip', () => {
    const stored = JSON.parse(JSON.stringify({ hiddenEngines: ids }));
    assert.deepEqual(visibleEngineIds(ids, stored.hiddenEngines), []);
    assert.deepEqual(visibleEngineIds([...ids, 'new_engine'], stored.hiddenEngines), ['new_engine']);
});
test('stale, duplicate and invalid hidden IDs are removed', () => {
    assert.deepEqual(normalizeHiddenEngines(['google','google','deleted', null, {}], ids), ['google']);
    assert.deepEqual(toggleEngineVisibility(ids, ['google'], 'unknown'), ['google']);
    assert.deepEqual(visibleEngineIds([], ['google']), []);
});
