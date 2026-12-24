package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func readConfigRecords[T any](t *testing.T, c cachedConfig) []T {
	t.Helper()
	var items []T
	if err := json.Unmarshal(c.body, &items); err != nil {
		t.Fatal(err)
	}
	return items
}
func readLanguagesConfig(t *testing.T, c cachedConfig) languagesConfig {
	t.Helper()
	var result languagesConfig
	if err := json.Unmarshal(c.body, &result); err != nil {
		t.Fatal(err)
	}
	return result
}
func writeConfigFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
}
func TestConfigSeedsOnceAndServesImmutableCache(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config")
	config, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	langs := readLanguagesConfig(t, config.languages).Languages
	engines := readConfigRecords[engineConfig](t, config.engines)
	if len(langs) != 32 || len(engines) != 12 {
		t.Fatalf("got %d languages, %d engines", len(langs), len(engines))
	}
	if engines[0].ID != "google" || engines[11].ID != "pimeyes" {
		t.Fatal("engine order changed")
	}
	handler := newHandler(mustFrontendFS(t), nil, config)
	enPath := filepath.Join(root, "languages", "en.json")
	writeConfigFile(t, enPath, `{"locale":"en","name":"Edited English","translations":{"settings.language":"New language"}}`)
	writeConfigFile(t, filepath.Join(root, "languages", "ko.json"), `{"locale":"ko","name":"한국어","translations":{"settings.language":"언어"}}`)
	if err := os.Remove(filepath.Join(root, "engines", "google.json")); err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		path   string
		cached cachedConfig
	}{{"/config/languages", config.languages}, {"/config/engines", config.engines}, {"/config/settings", config.settings}} {
		req := httptest.NewRequest("GET", item.path, nil)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != 200 || res.Body.String() != string(item.cached.body) || res.Header().Get("Content-Type") != "application/json; charset=utf-8" {
			t.Fatalf("unexpected response %d", res.Code)
		}
		req.Header.Set("If-None-Match", res.Header().Get("ETag"))
		res = httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != 304 || res.Body.Len() != 0 {
			t.Fatalf("expected 304, got %d", res.Code)
		}
		res = httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest("HEAD", item.path, nil))
		if res.Code != 200 || res.Body.Len() != 0 {
			t.Fatal("HEAD returned a body")
		}
		res = httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest("POST", item.path, nil))
		if res.Code != http.StatusMethodNotAllowed {
			t.Fatal("configuration must be read-only")
		}
	}
	next, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	langs = readLanguagesConfig(t, next.languages).Languages
	engines = readConfigRecords[engineConfig](t, next.engines)
	edited := false
	for _, lang := range langs {
		if lang.Locale == "en" && lang.Name == "Edited English" {
			edited = true
		}
	}
	if len(langs) != 33 || !edited || len(engines) != 11 {
		t.Fatal("restart did not preserve edits and deletions")
	}
	if _, err := os.Stat(filepath.Join(root, "engines", "google.json")); !os.IsNotExist(err) {
		t.Fatal("deleted default restored")
	}
	if next.languages.etag == config.languages.etag || next.engines.etag == config.engines.etag {
		t.Fatal("ETag did not change")
	}
}
func TestConfigSkipsInvalidAndDuplicateFiles(t *testing.T) {
	root := t.TempDir()
	if _, err := InitializeConfig(root); err != nil {
		t.Fatal(err)
	}
	writeConfigFile(t, filepath.Join(root, "languages", "zz-duplicate.json"), `{"locale":"EN","name":"Duplicate","translations":{"a":"b"}}`)
	writeConfigFile(t, filepath.Join(root, "languages", "broken.json"), `{`)
	writeConfigFile(t, filepath.Join(root, "engines", "invalid.json"), `{"id":"invalid","name":"Invalid","host":"example.test","manualUrl":"javascript:alert(1)","urlTemplate":"https://example.test/?url={url}","capabilities":["general"]}`)
	writeConfigFile(t, filepath.Join(root, "engines", "extra.json"), `{"id":"extra","name":"Extra","host":"example.test","manualUrl":"https://example.test/","urlTemplate":"https://example.test/?url={url}","capabilities":["general"],"order":5}`)
	writeConfigFile(t, filepath.Join(root, "engines", "disabled.json"), `{"id":"disabled","name":"Disabled","host":"example.test","manualUrl":"https://example.test/","urlTemplate":"https://example.test/?url={url}","capabilities":["general"],"enabled":false}`)
	config, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	langs := readLanguagesConfig(t, config.languages).Languages
	engines := readConfigRecords[engineConfig](t, config.engines)
	if len(langs) != 32 || len(engines) != 13 || engines[0].ID != "extra" {
		t.Fatal("unexpected configuration after validation")
	}
}
func TestConfigEmptyDirectoriesArePreserved(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "engines"), 0755); err != nil {
		t.Fatal(err)
	}
	config, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	if string(config.engines.body) != "[]" {
		t.Fatal("empty engines must remain empty")
	}
	if err := os.RemoveAll(filepath.Join(root, "languages")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "languages"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := InitializeConfig(root); err == nil || !strings.Contains(err.Error(), "no valid languages") {
		t.Fatalf("expected startup error, got %v", err)
	}
}

func TestDefaultLocaleFromSettingsAndCache(t *testing.T) {
	root := t.TempDir()
	first, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := readLanguagesConfig(t, first.languages).DefaultLocale; got != "en" {
		t.Fatalf("default %q", got)
	}
	path := filepath.Join(root, "default_settings.json")
	writeConfigFile(t, path, `{"defaultLocale":"PT-br"}`)
	next, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := readLanguagesConfig(t, next.languages).DefaultLocale; got != "pt-BR" {
		t.Fatalf("default %q", got)
	}
	if readDefaultSettings(t, next).DefaultLocale != "pt-BR" {
		t.Fatal("cached settings locale differs")
	}
	if first.languages.etag == next.languages.etag || first.settings.etag == next.settings.etag {
		t.Fatal("locale change must change both ETags")
	}
	if got := readLanguagesConfig(t, first.languages).DefaultLocale; got != "en" {
		t.Fatal("previous cache changed")
	}
	for _, value := range []string{`{"defaultLocale":"missing"}`, `{"defaultLocale":""}`, `{"defaultLocale":null}`, `{}`} {
		writeConfigFile(t, path, value)
		if _, err := InitializeConfig(root); err == nil || !strings.Contains(err.Error(), "defaultLocale") {
			t.Fatalf("invalid default accepted: %s (%v)", value, err)
		}
		data, err := os.ReadFile(path)
		if err != nil || string(data) != value {
			t.Fatal("invalid configuration overwritten")
		}
	}
	writeConfigFile(t, path, `{"defaultLocale":"en"}`)
	if err := os.Remove(filepath.Join(root, "languages", "en.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := InitializeConfig(root); err == nil || !strings.Contains(err.Error(), "defaultLocale") {
		t.Fatalf("missing configured locale accepted: %v", err)
	}
	writeConfigFile(t, path, `{"defaultLocale":"es"}`)
	if _, err := InitializeConfig(root); err != nil {
		t.Fatal(err)
	}
}

func readDefaultSettings(t *testing.T, config *ConfigCache) defaultSettings {
	t.Helper()
	var defaults defaultSettings
	if err := json.Unmarshal(config.settings.body, &defaults); err != nil {
		t.Fatal(err)
	}
	return defaults
}

func TestDefaultSettingsSeedAndRestart(t *testing.T) {
	root := t.TempDir()
	first, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "default_settings.json")
	template, err := configDefaults.ReadFile("defaults/default_settings.json")
	if err != nil {
		t.Fatal(err)
	}
	actual, err := os.ReadFile(path)
	if err != nil || string(actual) != string(template) {
		t.Fatal("default settings template was not seeded")
	}
	original := readDefaultSettings(t, first)
	if original.RootFontSize != 16 || original.DefaultLocale != "en" || !original.Expanded.SearchEngines || original.Expanded.FileOperations || original.PreviewSize != nil {
		t.Fatalf("unexpected initial settings: %+v", original)
	}
	edited := `{"defaultLocale":"pt-BR","rootFontSize":20,"theme":"dark","previewSize":{"widthRem":40,"heightRem":28},"framePickerSize":{"widthRem":38,"heightRem":24},"hiddenEngines":["bing","bing","missing"],"expanded":{"fileInformation":true,"exifInformation":true,"fileOperations":true,"imageOperations":true,"searchEngines":false},"resizeAspectLock":false,"duplicateThresholds":{"phash":4,"dhash":2}}`
	writeConfigFile(t, path, edited)
	handler := newHandler(mustFrontendFS(t), nil, first)
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, httptest.NewRequest("GET", "/config/settings", nil))
	if res.Code != 200 || res.Body.String() != string(first.settings.body) {
		t.Fatal("live settings cache changed")
	}
	req := httptest.NewRequest("GET", "/config/settings", nil)
	req.Header.Set("If-None-Match", res.Header().Get("ETag"))
	res = httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != 304 {
		t.Fatal("settings ETag not honored")
	}
	res = httptest.NewRecorder()
	handler.ServeHTTP(res, httptest.NewRequest("POST", "/config/settings", nil))
	if res.Code != 405 {
		t.Fatal("settings API must be read-only")
	}
	next, err := InitializeConfig(root)
	if err != nil {
		t.Fatal(err)
	}
	v := readDefaultSettings(t, next)
	if v.RootFontSize != 20 || v.DefaultLocale != "pt-BR" || v.Theme != "dark" || v.PreviewSize.WidthRem != 40 || v.FramePickerSize.HeightRem != 24 || len(v.HiddenEngines) != 1 || v.HiddenEngines[0] != "bing" || !v.Expanded.FileInformation || !v.Expanded.ExifInformation || !v.Expanded.FileOperations || !v.Expanded.ImageOperations || v.Expanded.SearchEngines || v.ResizeAspectLock || v.DuplicateThresholds.PHash != 4 || v.DuplicateThresholds.DHash != 2 {
		t.Fatalf("unexpected settings: %+v", v)
	}
	if readLanguagesConfig(t, next.languages).DefaultLocale != v.DefaultLocale || next.settings.etag == first.settings.etag {
		t.Fatal("resolved locale/cache inconsistent")
	}
	actual, err = os.ReadFile(path)
	if err != nil || string(actual) != edited {
		t.Fatal("modified settings overwritten")
	}

}

func TestInvalidDefaultSettingsFailsWithoutOverwriting(t *testing.T) {
	root := t.TempDir()
	if _, err := InitializeConfig(root); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "default_settings.json")
	for _, value := range []string{`{`, `[]`, `null`, `{"defaultLocale":"en","rootFontSize":0}`, `{"defaultLocale":"en","theme":"blue"}`, `{"defaultLocale":"en","previewSize":{"widthRem":30,"heightRem":2}}`, `{"defaultLocale":"en","duplicateThresholds":{"phash":17}}`, `{"defaultLocale":"en","unknown":1}`, `{} {}`} {
		writeConfigFile(t, path, value)
		if _, err := InitializeConfig(root); err == nil || !strings.Contains(err.Error(), "default_settings.json") {
			t.Fatalf("invalid settings accepted: %s (%v)", value, err)
		}
		b, err := os.ReadFile(path)
		if err != nil || string(b) != value {
			t.Fatal("invalid file overwritten")
		}
	}
}
