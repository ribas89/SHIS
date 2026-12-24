export const IMAGE_OPERATIONS_SCHEMA_VERSION = 1;
export const MAX_IMAGE_OPERATIONS_FILE_BYTES = 64 * 1024;
export const MAX_IMAGE_OPERATIONS = 50;

const OPERATION_TYPES = new Map([
    ['rotate-90', 'rotate'],
    ['center-crop', 'crop'],
    ['trim-bottom', 'trim'],
    ['trim-bottom-strip', 'trim'],
    ['select-region', 'region'],
    ['flip-horizontal', 'flip-horizontal'],
    ['flip-vertical', 'flip-vertical'],
    ['resize', 'resize'],
    ['delete-exif', 'strip-metadata']
]);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateResizeDimensions(widthValue, heightValue, prefix = '') {
    const width = Number(widthValue);
    const height = Number(heightValue);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
        || width < 1 || height < 1 || width > 16384 || height > 16384
        || width * height > 64_000_000) {
        throw new Error(`${prefix}resize dimensions must be positive whole numbers within the image limits`);
    }
    return { width, height };
}

function parseJson(input, maximumBytes) {
    const text = typeof input === 'string' ? input : JSON.stringify(input);
    if (!text || new TextEncoder().encode(text).byteLength > maximumBytes) {
        throw new Error('Operations file exceeds the 64 KB limit');
    }
    try {
        return typeof input === 'string' ? JSON.parse(input) : input;
    } catch {
        throw new Error('Operations file is not valid JSON');
    }
}

export function createImageOperationsRecipe(operations, {
    appVersion = '',
    now = new Date()
} = {}) {
    if (!Array.isArray(operations) || operations.length > MAX_IMAGE_OPERATIONS) {
        throw new Error(`An operations recipe can contain at most ${MAX_IMAGE_OPERATIONS} operations`);
    }
    const normalized = operations.map((operation) => {
        const mode = String(operation?.mode || '');
        const type = [...OPERATION_TYPES.entries()].find(([, value]) => value === mode)?.[0];
        if (!type) throw new Error(`Unsupported image operation: ${mode || 'unknown'}`);
        const record = { type };
        if (mode === 'resize') {
            Object.assign(record, validateResizeDimensions(operation.width, operation.height));
        }
        if (mode === 'region') {
            for (const key of ['x', 'y', 'width', 'height']) {
                const value = Number(operation[key]);
                if (!Number.isFinite(value) || value < 0 || value > 1) {
                    throw new Error(`Region ${key} must be between 0 and 1`);
                }
                record[key] = Number(value.toFixed(6));
            }
            if (record.width <= 0 || record.height <= 0 || record.x + record.width > 1.000001 || record.y + record.height > 1.000001) {
                throw new Error('Region coordinates are outside the image');
            }
        }
        return record;
    });
    return {
        app: 'ImageXpert',
        kind: 'image-operations',
        schemaVersion: IMAGE_OPERATIONS_SCHEMA_VERSION,
        appVersion: String(appVersion).slice(0, 30),
        exportedAt: now.toISOString(),
        operations: normalized
    };
}

export function validateImageOperationsRecipe(input, {
    maximumBytes = MAX_IMAGE_OPERATIONS_FILE_BYTES
} = {}) {
    const source = parseJson(input, maximumBytes);
    if (!isPlainObject(source) || source.app !== 'ImageXpert'
        || source.kind !== 'image-operations'
        || source.schemaVersion !== IMAGE_OPERATIONS_SCHEMA_VERSION) {
        throw new Error('File is not a supported ImageXpert image-operations recipe');
    }
    if (!Array.isArray(source.operations) || source.operations.length === 0
        || source.operations.length > MAX_IMAGE_OPERATIONS) {
        throw new Error(`Recipe must contain between 1 and ${MAX_IMAGE_OPERATIONS} operations`);
    }
    const operations = source.operations.map((item, index) => {
        if (!isPlainObject(item)) throw new Error(`Operation ${index + 1} is invalid`);
        const mode = OPERATION_TYPES.get(String(item.type || ''));
        if (!mode) throw new Error(`Operation ${index + 1} has an unknown type`);
        const operation = { mode };
        if (mode === 'resize') {
            Object.assign(operation, validateResizeDimensions(item.width, item.height, `Operation ${index + 1}: `));
        }
        if (mode === 'region') {
            for (const key of ['x', 'y', 'width', 'height']) {
                const value = Number(item[key]);
                if (!Number.isFinite(value) || value < 0 || value > 1) {
                    throw new Error(`Operation ${index + 1}: ${key} must be between 0 and 1`);
                }
                operation[key] = value;
            }
            if (operation.width <= 0 || operation.height <= 0
                || operation.x + operation.width > 1.000001
                || operation.y + operation.height > 1.000001) {
                throw new Error(`Operation ${index + 1}: region is outside the image`);
            }
        }
        return operation;
    });
    return {
        app: 'ImageXpert',
        kind: 'image-operations',
        schemaVersion: IMAGE_OPERATIONS_SCHEMA_VERSION,
        operations
    };
}
