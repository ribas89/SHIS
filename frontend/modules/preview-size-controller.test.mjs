import test from 'node:test';
import assert from 'node:assert/strict';
import { fitPreviewWidth } from './preview-size-controller.mjs';

test('fits only oversized previews to the parent content width', () => {
    assert.equal(fitPreviewWidth(1200, 800, 16, 16), 768);
    assert.equal(fitPreviewWidth(500, 800, 16, 16), 500);
    assert.equal(fitPreviewWidth(320, 240, 8, 8), 224);
    assert.equal(fitPreviewWidth(500, 0), 500); // hidden parent
});
