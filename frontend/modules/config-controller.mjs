// One shared promise per page; interactions never fetch configuration again.
let configuration;
export function loadConfig(fetchFunction = globalThis.fetch) {
    if (!configuration) {
        const read = async (path) => {
            const response = await fetchFunction(path);
            if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
            return response.json();
        };
        configuration = Promise.all([read('/config/languages'), read('/config/engines'), read('/config/settings')])
            .then(([languageConfig, engines, defaults]) => {
                const { languages } = languageConfig || {};
                if (!Array.isArray(languages) || !languages.length || !languages.some(language => language.locale === defaults?.defaultLocale)) {
                    throw new Error('Invalid language configuration');
                }
                if (!Array.isArray(engines)) throw new Error('Invalid engine configuration');
                if (!defaults || !Number.isSafeInteger(defaults.rootFontSize) || defaults.rootFontSize <= 0 ||
                    !['system', 'light', 'dark'].includes(defaults.theme) || !Array.isArray(defaults.hiddenEngines) || !defaults.expanded || !defaults.duplicateThresholds) {
                    throw new Error('Invalid default settings');
                }
                return { languages, engines, defaults };
            })
            .catch(error => { configuration = undefined; throw error; });
    }
    return configuration;
}
