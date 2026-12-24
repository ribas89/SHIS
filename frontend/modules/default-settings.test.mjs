import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const defaults = JSON.parse(readFileSync(new URL('../../defaults/default_settings.json', import.meta.url), 'utf8'));

test('server defaults preserve the initial UI and all five accordion settings', () => {
    assert.equal(defaults.rootFontSize, 16);
    assert.equal(defaults.theme, 'system');
    assert.deepEqual(defaults.expanded, {
        fileInformation: false, exifInformation: false, fileOperations: false,
        imageOperations: false, searchEngines: true
    });
    for (const field of Object.keys(defaults.expanded)) {
        assert.ok(app.includes(`DEFAULT_SETTINGS.expanded.${field}`), field);
        assert.ok(app.slice(app.indexOf('function clearImage(')).includes(`DEFAULT_SETTINGS.expanded.${field}`), field);
    }
    assert.match(app, /function loadImage[\s\S]*?exifDetailsExpanded = DEFAULT_SETTINGS\.expanded\.exifInformation/);
    assert.doesNotMatch(app, /if \(!hasExif\) exifDetailsExpanded = false/);
    assert.match(app, /I18n\.configure\(configuration\.languages, DEFAULT_SETTINGS\.defaultLocale\)/);
    assert.match(app, /Theme\.configureDefault\(DEFAULT_SETTINGS\.theme\)/);
    assert.match(app, /resizeAspectLock\.checked = DEFAULT_SETTINGS\.resizeAspectLock/);
});

test('only the changed personal setting is persisted, not all server defaults', () => {
    const values = new Map();
    const context = {
        localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key,value) },
        Core: { STORAGE_VERSION: 4, safeParse: (value,fallback) => value ? JSON.parse(value) : fallback },
        settings: {rootFontSize:20, hiddenEngines:['bing']}
    };
    runInNewContext(app.slice(app.indexOf('function saveSettings('),app.indexOf('function updateEngineLinks(')), context);
    context.saveSettings('rootFontSize');
    assert.deepEqual(JSON.parse(values.get('rs_settings')), {rootFontSize:20});
    context.settings.hiddenEngines = ['bing','google'];
    context.saveSettings('hiddenEngines');
    assert.deepEqual(JSON.parse(values.get('rs_settings')), {rootFontSize:20,hiddenEngines:['bing','google']});
    const init = app.slice(app.lastIndexOf('// Init'),app.indexOf('const initialImageParameter'));
    assert.doesNotMatch(init, /saveSettings\(\);/);
    assert.match(init, /if \(!isSettingsLauncherVisible[\s\S]*?saveSettings\('rootFontSize'\)/);
});

test('configured preview dimensions are used only when no valid personal size is saved', () => {
    const calls = [];
    const context = {
        DEFAULT_SETTINGS: {previewSize:{widthRem:30,heightRem:20}, framePickerSize:{widthRem:25,heightRem:18}},
        getRootFontSizePx: () => 20,
        readStoredPreviewSize: () => null,
        readStoredFramePickerSize: () => null,
        applyPreviewSize: (...args) => calls.push(args),
        applyFramePickerSize: (...args) => calls.push(args)
    };
    for (const [start,end] of [['function configuredPreviewSize(', 'function beginPreviewResize('], ['function restoreFramePickerSize(', 'function beginFramePickerResize(']]) {
        runInNewContext(app.slice(app.indexOf(start),app.indexOf(end)),context);
    }
    context.restorePreviewSize();context.restoreFramePickerSize('frame');
    assert.deepEqual(calls,[[600,400],['frame',500,360]]);
    context.readStoredPreviewSize = () => ({width:450,height:360});
    context.restorePreviewSize();
    assert.deepEqual(calls.at(-1),[450,360]);
    context.readStoredFramePickerSize = () => ({width:300,height:350});
    context.restoreFramePickerSize('frame');
    assert.deepEqual(calls.at(-1),['frame',300,350]);
    context.DEFAULT_SETTINGS.previewSize=null;
    context.readStoredPreviewSize=()=>null;
    const count=calls.length;context.restorePreviewSize();assert.equal(calls.length,count);
});
