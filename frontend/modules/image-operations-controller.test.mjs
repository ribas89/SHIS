import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageOperationsRecipe, validateImageOperationsRecipe } from './image-operations-controller.mjs';

test('exports and validates a data-only image operations recipe', () => {
    const recipe = createImageOperationsRecipe([
        { mode: 'rotate' },
        { mode: 'region', x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
        { mode: 'strip-metadata' }
    ], { appVersion: '1.4.3', now: new Date('2026-12-20T12:00:00Z') });
    const validated = validateImageOperationsRecipe(JSON.stringify(recipe));
    assert.deepEqual(validated.operations, [
        { mode: 'rotate' },
        { mode: 'region', x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
        { mode: 'strip-metadata' }
    ]);
});

test('rejects unknown and out-of-bounds operations', () => {
    const base = { app: 'ImageXpert', kind: 'image-operations', schemaVersion: 1, operations: [] };
    assert.throws(() => validateImageOperationsRecipe({ ...base, operations: [{ type: 'run-code' }] }), /unknown type/);
    assert.throws(() => validateImageOperationsRecipe({ ...base, operations: [{ type: 'select-region', x: 0.8, y: 0, width: 0.4, height: 0.5 }] }), /outside the image/);
});


test('exports and validates horizontal and vertical flips plus resize dimensions', () => {
    const recipe = createImageOperationsRecipe([
        { mode: 'flip-horizontal' },
        { mode: 'flip-vertical' },
        { mode: 'resize', width: 1280, height: 720 }
    ]);
    assert.deepEqual(validateImageOperationsRecipe(recipe).operations, [
        { mode: 'flip-horizontal' },
        { mode: 'flip-vertical' },
        { mode: 'resize', width: 1280, height: 720 }
    ]);
});

test('keeps older trim-bottom-strip recipes importable and exports the shorter trim-bottom name', () => {
    const oldRecipe = {
        app: 'ImageXpert', kind: 'image-operations', schemaVersion: 1,
        operations: [{ type: 'trim-bottom-strip' }]
    };
    assert.deepEqual(validateImageOperationsRecipe(oldRecipe).operations, [{ mode: 'trim' }]);
    const newRecipe = createImageOperationsRecipe([{ mode: 'trim' }]);
    assert.deepEqual(newRecipe.operations, [{ type: 'trim-bottom' }]);
});

test('rejects invalid or oversized resize dimensions in operation sequences', () => {
    assert.throws(() => createImageOperationsRecipe([{ mode: 'resize', width: 0, height: 100 }]), /resize dimensions/);
    assert.throws(() => createImageOperationsRecipe([{ mode: 'resize', width: 20000, height: 100 }]), /resize dimensions/);
    assert.throws(() => createImageOperationsRecipe([{ mode: 'resize', width: 12000, height: 12000 }]), /resize dimensions/);
});
