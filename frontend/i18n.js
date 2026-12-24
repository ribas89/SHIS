(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.ImageXpertI18n = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const VERSION = 2;
    const STORAGE_KEY = 'rs_locale';
    let dictionaries = Object.create(null);
    let fallbackLocale = 'en';
    let defaultLocale = 'en';

    function configure(languages, requestedDefault) {
        const next = Object.create(null);
        for (const language of languages) {
            // Intl rejects some otherwise language-like strings; ignore invalid locale tags.
            try { Intl.getCanonicalLocales(language.locale); } catch { console.warn('Invalid locale:', language.locale); continue; }
            next[language.locale] = Object.freeze(Object.assign(Object.create(null), language.translations));
        }
        if (!Object.keys(next).length) throw new Error('No languages configured');
        const selectedDefault = Object.keys(next).find(locale => locale.toLowerCase() === String(requestedDefault).toLowerCase());
        if (!selectedDefault) throw new Error('Invalid configured default locale');
        dictionaries = Object.freeze(next);
        fallbackLocale = Object.keys(next).find(locale => locale.toLowerCase() === 'en') || Object.keys(next)[0];
        defaultLocale = selectedDefault;
    }

    function resolveLocale(requested) {
        let candidate = String(requested || defaultLocale).toLowerCase().replaceAll('_', '-');
        while (candidate) {
            const exact = Object.keys(dictionaries).find(locale => locale.toLowerCase() === candidate);
            if (exact) return exact;
            const lastDash = candidate.lastIndexOf('-');
            if (lastDash < 0) break;
            candidate = candidate.slice(0, lastDash);
        }
        return defaultLocale;
    }

    function getLocale(storage) {
        let saved = '';
        try {
            saved = storage?.getItem?.(STORAGE_KEY) || '';
        } catch {
            // Storage denial is a supported browser state.
        }
        return resolveLocale(saved || defaultLocale);
    }

    function persistLocale(storage, locale) {
        const selected = resolveLocale(locale);
        try {
            storage?.setItem?.(STORAGE_KEY, selected);
        } catch {
            // The locale still applies for the current document.
        }
        return selected;
    }

    function t(key, locale = 'en', values = {}) {
        const selected = dictionaries[resolveLocale(locale)];
        const template = selected?.[key] ?? dictionaries[fallbackLocale]?.[key] ?? key;
        return String(template).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? `{${name}}`);
    }

    function apply(rootNode, requestedLocale) {
        const locale = resolveLocale(requestedLocale);
        if (rootNode?.documentElement) {
            rootNode.documentElement.lang = locale;
            rootNode.documentElement.dataset.locale = locale;
        }
        rootNode?.querySelectorAll?.('[data-i18n]').forEach((element) => {
            element.textContent = t(element.dataset.i18n, locale);
            element.setAttribute('dir', element.tagName === 'OPTION' ? 'ltr' : 'auto');
        });
        for (const attribute of ['placeholder', 'aria-label', 'alt', 'title']) {
            rootNode?.querySelectorAll?.(`[data-i18n-${attribute}]`).forEach((element) => {
                const suffix = attribute.replace(/(^|-)([a-z])/g, (_, __, letter) => letter.toUpperCase());
                element.setAttribute(attribute, t(element.dataset[`i18n${suffix}`], locale));
            });
        }
        return locale;
    }

    function formatDate(value, locale = 'en', options = { dateStyle: 'medium' }) {
        return new Intl.DateTimeFormat(resolveLocale(locale), options).format(new Date(value));
    }

    function formatNumber(value, locale = 'en', options) {
        return new Intl.NumberFormat(resolveLocale(locale), options).format(value);
    }

    function formatList(values, locale = 'en', options = { style: 'long', type: 'conjunction' }) {
        return new Intl.ListFormat(resolveLocale(locale), options).format(values);
    }

    function missingKeys(locale) {
        const selected = dictionaries[resolveLocale(locale)];
        return Object.keys(dictionaries[fallbackLocale] || {}).filter((key) => !Object.hasOwn(selected || {}, key));
    }

    return Object.freeze({
        VERSION,
        STORAGE_KEY,
        configure,
        get dictionaries() { return dictionaries; },
        resolveLocale,
        getLocale,
        persistLocale,
        t,
        apply,
        formatDate,
        formatNumber,
        formatList,
        missingKeys
    });
}));
