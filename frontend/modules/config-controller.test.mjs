import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { loadConfig } from './config-controller.mjs';
import '../i18n.js';
const I18n = globalThis.ImageXpertI18n;
const folder = new URL('../../defaults/languages/',import.meta.url);
const languages = readdirSync(folder).filter(file => file.endsWith('.json')).map(file => JSON.parse(readFileSync(new URL(file,folder),'utf8')));
const english = languages.find(language => language.locale === 'en');
const spanish = languages.find(language => language.locale === 'es');

const defaults = JSON.parse(readFileSync(new URL('../../defaults/default_settings.json', import.meta.url), 'utf8'));

test('three requests are shared by concurrent and subsequent consumers', async () => {
    const calls = [];
    const fetch = async path => { calls.push(path); return { ok:true, json:async () => path.endsWith('languages') ? {defaultLocale:'pt-BR',languages} : path.endsWith('settings') ? {...defaults, defaultLocale:'pt-BR',rootFontSize:20} : [] }; };
    const first = loadConfig(fetch);
    assert.equal(loadConfig(fetch), first);
    const config = await first;
    assert.equal(await loadConfig(fetch),config);
    assert.equal(config.defaults.defaultLocale,'pt-BR');
    assert.equal(config.defaults.rootFontSize,20);
    assert.deepEqual(calls,['/config/languages','/config/engines','/config/settings']);
});

test('uses dynamically configured languages, regional matches, fallback and interpolation', () => {
    I18n.configure([english,spanish,{locale:'pt-BR',name:'Português',translations:{'settings.language':'Idioma','engine.searchWith':'Pesquisar com {name}'}}], 'en');
    assert.equal(I18n.resolveLocale('PT-br'),'pt-BR');
    assert.equal(I18n.resolveLocale('es-MX'),'es');
    assert.equal(I18n.resolveLocale('qps'),'en');
    assert.equal(I18n.t('engine.searchWith','pt-BR',{name:'Example'}),'Pesquisar com Example');
    assert.equal(I18n.t('drop.clipboard','pt-BR'),'Clipboard');
    assert.deepEqual(I18n.missingKeys('es'),[]);
});

test('default dictionaries match frontend translation references without orphaned keys', () => {
    const frontend = new URL('../', import.meta.url);
    const collect = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), directory);
        if (entry.isDirectory()) return entry.name === 'assets' ? [] : collect(url);
        return /\.(?:html|m?js)$/.test(entry.name) && !entry.name.endsWith('.test.mjs')
            ? [readFileSync(url, 'utf8')] : [];
    });
    const source = collect(frontend).join('\n');
    const namespaces = new Set(Object.keys(english.translations).map(key => key.split('.')[0]));
    const keys = new Set([
        ...[...source.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map(match => match[1]),
        ...[...source.matchAll(/\btr\(\s*['"]([^'"]+)['"]/g)].map(match => match[1]),
        // Includes conditional arguments and state-to-key lookup tables.
        ...[...source.matchAll(/(['"])([A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+)\1/g)]
            .map(match => match[2]).filter(key => namespaces.has(key.split('.')[0]))
    ]);
    // EXIF category headings are dynamically composed from these server categories.
    assert.ok(source.includes('exif.category.${categoryKey}'));
    for (const category of ['camera', 'capture', 'gps', 'image']) keys.add(`exif.category.${category}`);
    assert.deepEqual(Object.keys(english.translations).sort(), [...keys].sort());
    for (const language of languages) {
        assert.doesNotThrow(() => Intl.getCanonicalLocales(language.locale));
        assert.deepEqual(Object.keys(language.translations).sort(),Object.keys(english.translations).sort(),language.locale);
        for (const key of Object.keys(english.translations)) {
            const placeholders = text => [...text.matchAll(/\{\w+\}/g)].map(match=>match[0]).sort();
            assert.ok(language.translations[key].trim(),`${language.locale}: ${key}`);
            assert.deepEqual(placeholders(language.translations[key]),placeholders(english.translations[key]),`${language.locale}: ${key}`);
        }
    }
});


test('configured default replaces browser language but retains a valid saved preference', () => {
    I18n.configure(languages,'pt-BR');
    assert.equal(I18n.getLocale({getItem:()=>null},'ja'),'pt-BR');
    assert.equal(I18n.getLocale({getItem:()=>'ar'}),'ar');
    assert.equal(I18n.getLocale({getItem:()=>'unknown'}),'pt-BR');
    assert.equal(I18n.getLocale({getItem:()=>{throw new Error('denied')}}),'pt-BR');
    assert.equal(I18n.resolveLocale('PT-pt'),'pt-PT');
    assert.equal(I18n.t('settings.language','pt-PT'),'Idioma');
    I18n.configure(languages,'en');
    assert.equal(I18n.getLocale(null,'ja'),'en');
});
test('each requested language and regional locale is registered', () => {
    const expected = ['en','zh-Hans','hi','es','ar','fr','bn','pt','id','ur','ru','de','ja','pcm','ar-EG','mr','vi','te','sw','ha','pt-BR','pt-PT','zh-Hant','zh-CN','zh-TW','en-US','en-GB','es-ES','es-MX','fr-CA','de-CH','zh'];
    assert.deepEqual(languages.map(language=>language.locale).sort(),expected.sort());
    I18n.configure(languages, defaults.defaultLocale);
    for (const language of languages) assert.deepEqual(I18n.missingKeys(language.locale),[]);
});

test('configured default is required and cannot silently select another locale', () => {
    assert.throws(() => I18n.configure(languages), /Invalid configured default locale/);
    assert.throws(() => I18n.configure(languages, 'missing'), /Invalid configured default locale/);
    assert.throws(() => I18n.configure([spanish], 'en'), /Invalid configured default locale/);
    I18n.configure([spanish], 'es');
    assert.equal(I18n.getLocale(null), 'es');
});
