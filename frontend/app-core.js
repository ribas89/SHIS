(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.ImageXpertCore = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const STORAGE_VERSION = 4;
    const HOSTED_RETENTION_MS = 60 * 60 * 1000;
    const MAX_FILES = 10;
    const MAX_FILE_BYTES = 25 * 1024 * 1024;
    const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
    const MAX_IMAGE_DIMENSION = 16_384;

    function safeParse(value, fallback) {
        if (typeof value !== 'string' || value.length === 0) return fallback;
        try {
            return JSON.parse(value);
        } catch {
            return fallback;
        }
    }

    function isHttpUrl(value) {
        try {
            const url = new URL(String(value));
            return url.protocol === 'http:' || url.protocol === 'https:';
        } catch {
            return false;
        }
    }

    function migrateState(raw, validEngines, defaults) {
        const settingsValue = safeParse(raw.settings, {});
        const enginesValue = safeParse(raw.engines, defaults.engines);
        const engines = Array.isArray(enginesValue)
            ? enginesValue.filter((id) => validEngines.includes(id))
            : [...defaults.engines];
        const settings = {
            ...defaults.settings,
            ...(settingsValue && typeof settingsValue === 'object' && !Array.isArray(settingsValue) ? settingsValue : {})
        };
        delete settings.autoSearch;
        delete settings.noUpload;
        delete settings.externalUploadConsent;
        delete settings.saveHistory;
        return {
            version: STORAGE_VERSION,
            settings,
            engines: engines.length ? engines : [...defaults.engines]
        };
    }

    function validateFiles(files) {
        const accepted = [];
        const rejected = [];
        Array.from(files || []).forEach((file, index) => {
            if (index >= MAX_FILES) {
                rejected.push({ name: file.name, reason: `Maximum ${MAX_FILES} files per batch` });
            } else if (!/^image\/|^video\//.test(file.type || '')
                && !/\.(?:ico|svg)$/i.test(file.name || '')) {
                rejected.push({ name: file.name, reason: 'Unsupported file type' });
            } else {
                const limit = String(file.type || '').startsWith('video/') ? MAX_VIDEO_BYTES : MAX_FILE_BYTES;
                if (file.size > limit) rejected.push({ name: file.name, reason: `File exceeds ${Math.round(limit / 1024 / 1024)} MB limit` });
                else accepted.push(file);
            }
        });
        return { accepted, rejected };
    }

    return Object.freeze({
        STORAGE_VERSION,
        HOSTED_RETENTION_MS,
        MAX_FILES,
        MAX_FILE_BYTES,
        MAX_VIDEO_BYTES,
        MAX_IMAGE_DIMENSION,
        safeParse,
        isHttpUrl,
        migrateState,
        validateFiles
    });
}));
