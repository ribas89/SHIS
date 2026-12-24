import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, '..', 'theme-init.js'), 'utf8');

function createThemeEnvironment({ saved = null, savedSettings = null, systemDark = false } = {}) {
    const values = new Map(saved ? [['imagexpert_theme', saved]] : []);
    if (savedSettings !== null) values.set('rs_settings', JSON.stringify(savedSettings));
    const storage = {
        getItem(key) { return values.has(key) ? values.get(key) : null; },
        setItem(key, value) { values.set(key, String(value)); },
        removeItem(key) { values.delete(key); }
    };
    const root = {
        dataset: {},
        attributes: {},
        style: {
            properties: {},
            setProperty(name, value) { this.properties[name] = value; }
        },
        setAttribute(name, value) { this.attributes[name] = value; }
    };
    const listeners = new Map();
    const media = {
        matches: systemDark,
        addEventListener(type, callback) { listeners.set(type, callback); }
    };
    const window = {
        localStorage: storage,
        matchMedia() { return media; }
    };
    vm.runInNewContext(source, { window, document: { documentElement: root } });
    return { api: window.ImageXpertTheme, root, values, media, listeners };
}

test('uses the browser color scheme by default', () => {
    const dark = createThemeEnvironment({ systemDark: true });
    assert.equal(dark.root.attributes['data-bs-theme'], 'dark');
    assert.equal(dark.root.dataset.themePreference, 'system');

    const light = createThemeEnvironment({ systemDark: false });
    assert.equal(light.root.attributes['data-bs-theme'], 'light');
    assert.equal(light.api.getPreference(), 'system');
});

test('restores an explicit theme and persists user changes', () => {
    const env = createThemeEnvironment({ saved: 'light', systemDark: true });
    assert.equal(env.root.attributes['data-bs-theme'], 'light');
    env.api.apply('dark', true);
    assert.equal(env.root.attributes['data-bs-theme'], 'dark');
    assert.equal(env.values.get('imagexpert_theme'), 'dark');
});

test('returning to System clears the saved override and follows later OS changes', () => {
    const env = createThemeEnvironment({ saved: 'dark', systemDark: false });
    env.api.apply('system', true);
    assert.equal(env.values.has('imagexpert_theme'), false);
    assert.equal(env.root.attributes['data-bs-theme'], 'light');
    env.media.matches = true;
    env.listeners.get('change')();
    assert.equal(env.root.attributes['data-bs-theme'], 'dark');
});


test('uses 16px as the default root size and restores the saved size before first paint', () => {
    const defaults = createThemeEnvironment();
    assert.equal(defaults.root.style.properties['--root-font-size'], '16px');

    const larger = createThemeEnvironment({ savedSettings: { locale: 'en', rootFontSize: 22 } });
    assert.equal(larger.root.style.properties['--root-font-size'], '22px');
});

test('restores positive whole pixel values outside the former slider range', () => {
    for (const size of [1, 8, 15, 25, 40, 64]) {
        const env = createThemeEnvironment({ savedSettings: { rootFontSize: size } });
        assert.equal(env.root.style.properties['--root-font-size'], `${size}px`);
    }
});

test('rejects invalid root font sizes and supports retaining the previous value', () => {
    for (const size of [null, '', 'large', 0, -1, 16.5, true, Number.MAX_SAFE_INTEGER + 1]) {
        const env = createThemeEnvironment({ savedSettings: { rootFontSize: size } });
        assert.equal(env.root.style.properties['--root-font-size'], '16px');
        assert.equal(env.api.normalizeRootFontSize(size, 19), 19);
    }
    const env = createThemeEnvironment();
    assert.equal(env.api.normalizeRootFontSize('32', 19), 32);
    assert.equal(env.api.normalizeRootFontSize(Infinity, 19), 19);
});


test('server theme default applies only without a browser override, including explicit System', () => {
    const env = createThemeEnvironment({systemDark:false});
    env.api.configureDefault('dark');
    assert.equal(env.api.getPreference(),'dark');
    assert.equal(env.root.attributes['data-bs-theme'],'dark');
    env.api.apply('system',true);
    assert.equal(env.values.get('imagexpert_theme'),'system');
    assert.equal(env.root.attributes['data-bs-theme'],'light');
    env.api.configureDefault('dark');
    assert.equal(env.api.getPreference(),'system');
    env.api.apply('dark',true);
    assert.equal(env.values.has('imagexpert_theme'),false);
});
