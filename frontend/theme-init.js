(function () {
    'use strict';

    const STORAGE_KEY = 'imagexpert_theme';
    const SETTINGS_STORAGE_KEY = 'rs_settings';
    const ROOT_FONT_SIZE_DEFAULT = 16;
    const validPreferences = new Set(['system', 'light', 'dark']);
    let defaultPreference = 'system';

    function getPreference() {
        try {
            const saved = window.localStorage.getItem(STORAGE_KEY);
            return validPreferences.has(saved) ? saved : defaultPreference;
        } catch {
            return defaultPreference;
        }
    }

    function normalizeRootFontSize(value, fallback = ROOT_FONT_SIZE_DEFAULT) {
        if (typeof value !== 'number' && typeof value !== 'string') return fallback;
        if (typeof value === 'string' && !value.trim()) return fallback;
        const size = Number(value);
        return Number.isSafeInteger(size) && size > 0 ? size : fallback;
    }

    function getRootFontSize() {
        try {
            const settings = JSON.parse(window.localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}');
            return normalizeRootFontSize(settings?.rootFontSize);
        } catch {
            return ROOT_FONT_SIZE_DEFAULT;
        }
    }

    function applyRootFontSize() {
        document.documentElement.style.setProperty('--root-font-size', `${getRootFontSize()}px`);
    }

    function resolveTheme(preference) {
        if (preference === 'light' || preference === 'dark') return preference;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light';
    }

    function apply(preference = getPreference(), persist = false) {
        const selected = validPreferences.has(preference) ? preference : 'system';
        const theme = resolveTheme(selected);
        document.documentElement.setAttribute('data-bs-theme', theme);
        document.documentElement.dataset.themePreference = selected;

        if (persist) {
            try {
                if (selected === defaultPreference) window.localStorage.removeItem(STORAGE_KEY);
                else window.localStorage.setItem(STORAGE_KEY, selected);
            } catch {
                // The selected theme still applies for this page if storage is unavailable.
            }
        }
        return selected;
    }

    function configureDefault(preference) {
        defaultPreference = validPreferences.has(preference) ? preference : 'system';
        return apply();
    }

    window.ImageXpertTheme = Object.freeze({ STORAGE_KEY, getPreference, resolveTheme, apply, normalizeRootFontSize, configureDefault });
    apply();
    applyRootFontSize();

    const colorScheme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
    colorScheme?.addEventListener?.('change', () => {
        if (getPreference() === 'system') apply('system');
    });
})();
