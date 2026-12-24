package main

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

//go:embed defaults/languages/*.json defaults/engines/*.json defaults/default_settings.json
var configDefaults embed.FS

// ConfigCache contains only the immutable HTTP representations, prepared before listening.
type ConfigCache struct{ languages, engines, settings cachedConfig }
type cachedConfig struct {
	body []byte
	etag string
}
type languageConfig struct {
	Locale       string            `json:"locale"`
	Name         string            `json:"name"`
	Translations map[string]string `json:"translations"`
}
type languagesConfig struct {
	DefaultLocale string           `json:"defaultLocale"`
	Languages     []languageConfig `json:"languages"`
}

// UI defaults are separate from deployment settings and browser preferences.
type previewDimensions struct {
	WidthRem  float64 `json:"widthRem"`
	HeightRem float64 `json:"heightRem"`
}
type expandedDefaults struct {
	FileInformation bool `json:"fileInformation"`
	ExifInformation bool `json:"exifInformation"`
	FileOperations  bool `json:"fileOperations"`
	ImageOperations bool `json:"imageOperations"`
	SearchEngines   bool `json:"searchEngines"`
}
type duplicateThresholds struct {
	PHash int `json:"phash"`
	DHash int `json:"dhash"`
}
type defaultSettings struct {
	DefaultLocale       string              `json:"defaultLocale"`
	Theme               string              `json:"theme"`
	RootFontSize        int64               `json:"rootFontSize"`
	HiddenEngines       []string            `json:"hiddenEngines"`
	PreviewSize         *previewDimensions  `json:"previewSize"`
	FramePickerSize     *previewDimensions  `json:"framePickerSize"`
	Expanded            expandedDefaults    `json:"expanded"`
	ResizeAspectLock    bool                `json:"resizeAspectLock"`
	DuplicateThresholds duplicateThresholds `json:"duplicateThresholds"`
}

func loadDefaultSettings(root string) (defaultSettings, error) {
	var v defaultSettings
	template, err := configDefaults.ReadFile("defaults/default_settings.json")
	if err != nil {
		return v, err
	}
	if err := json.Unmarshal(template, &v); err != nil {
		return v, err
	}
	file := filepath.Join(root, "default_settings.json")
	info, err := os.Lstat(file)
	if os.IsNotExist(err) {
		// Exclusive creation never overwrites an administrator's file.
		f, createErr := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
		if createErr != nil {
			return v, createErr
		}
		_, writeErr := f.Write(template)
		closeErr := f.Close()
		if writeErr != nil {
			_ = os.Remove(file)
			return v, writeErr
		}
		if closeErr != nil {
			_ = os.Remove(file)
			return v, closeErr
		}
		log.Printf("[CONFIG] Created %s", file)
		info, err = os.Lstat(file)
	}
	if err != nil {
		return v, err
	}
	if !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return v, fmt.Errorf("%s: expected a regular JSON file no larger than 1 MiB", file)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return v, err
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if len(bytes.TrimSpace(data)) == 0 || bytes.TrimSpace(data)[0] != '{' {
		return v, fmt.Errorf("%s: expected a JSON object", file)
	}
	// The locale must be explicitly selected in the generated or edited settings file.
	v.DefaultLocale = ""
	if err := d.Decode(&v); err != nil {
		return v, fmt.Errorf("%s: %w", file, err)
	}
	if err := d.Decode(new(any)); err != io.EOF {
		return v, fmt.Errorf("%s: unexpected trailing content", file)
	}
	if !localePattern.MatchString(v.DefaultLocale) {
		return v, fmt.Errorf("%s: invalid defaultLocale", file)
	}
	if v.Theme != "system" && v.Theme != "light" && v.Theme != "dark" {
		return v, fmt.Errorf("%s: invalid theme", file)
	}
	if v.RootFontSize < 1 || v.RootFontSize > 9007199254740991 {
		return v, fmt.Errorf("%s: rootFontSize must be a positive JavaScript-safe integer", file)
	}
	for _, size := range []*previewDimensions{v.PreviewSize, v.FramePickerSize} {
		if size != nil && (size.WidthRem <= 0 || size.HeightRem < 16.25) {
			return v, fmt.Errorf("%s: preview dimensions require positive widthRem and heightRem >= 16.25, or null for responsive sizing", file)
		}
	}
	for _, n := range []int{v.DuplicateThresholds.PHash, v.DuplicateThresholds.DHash} {
		if n < 0 || n > 16 {
			return v, fmt.Errorf("%s: duplicate thresholds must be 0–16", file)
		}
	}
	if v.HiddenEngines == nil {
		v.HiddenEngines = []string{}
	}
	log.Printf("[CONFIG] Loaded %s", file)
	return v, nil
}

type engineConfig struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Host           string   `json:"host"`
	Input          string   `json:"input"`
	DispatchMethod string   `json:"dispatchMethod"`
	PrivacyClass   string   `json:"privacyClass"`
	Capabilities   []string `json:"capabilities"`
	State          string   `json:"state"`
	LastVerified   string   `json:"lastVerified,omitempty"`
	ManualURL      string   `json:"manualUrl"`
	URLTemplate    string   `json:"urlTemplate,omitempty"`
	Enabled        bool     `json:"enabled"`
	Order          int      `json:"order"`
	Icon           string   `json:"icon,omitempty"`
}

var localePattern = regexp.MustCompile(`^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$`)
var engineIDPattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,40}$`)
var iconNamePattern = regexp.MustCompile(`^[a-zA-Z0-9_-]+\.svg$`)

// Seed only missing directories, not deleted files inside existing directories.
// Stage the files before renaming to avoid leaving a half-initialized directory.
func seedConfigDir(root, kind string) error {
	dir := filepath.Join(root, kind)
	info, err := os.Stat(dir)
	if err == nil {
		if !info.IsDir() {
			return fmt.Errorf("%s is not a directory", dir)
		}
		log.Printf("[CONFIG] Existing directory: %s (preserving files)", dir)
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	log.Printf("[CONFIG] Creating %s from embedded defaults", dir)
	stage, err := os.MkdirTemp(root, "."+kind+"-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	entries, err := configDefaults.ReadDir("defaults/" + kind)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		data, err := configDefaults.ReadFile("defaults/" + kind + "/" + entry.Name())
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(stage, entry.Name()), data, 0644); err != nil {
			return err
		}
	}
	if err := os.Chmod(stage, 0755); err != nil {
		return err
	}
	if err := os.Rename(stage, dir); err != nil {
		return err
	}
	for _, entry := range entries {
		log.Printf("[CONFIG] Created %s", filepath.Join(dir, entry.Name()))
	}
	return nil
}

func loadConfigFiles[T any](dir string, decode func([]byte) (T, string, string, error)) ([]T, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	records := make([]T, 0)
	seen := map[string]bool{}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		file := filepath.Join(dir, entry.Name())
		info, err := entry.Info()
		if err != nil {
			log.Printf("[CONFIG] Skipping %s: %v", file, err)
			continue
		}
		if !info.Mode().IsRegular() || info.Size() > 1<<20 {
			log.Printf("[CONFIG] Skipping %s: not a regular JSON file or exceeds 1 MiB", file)
			continue
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", file, err)
		}
		record, id, name, err := decode(data)
		if err != nil {
			log.Printf("[CONFIG] Skipping %s: %v", file, err)
			continue
		}
		key := strings.ToLower(id)
		if seen[key] {
			log.Printf("[CONFIG] Skipping %s: duplicate ID %q", file, id)
			continue
		}
		seen[key] = true
		records = append(records, record)
		log.Printf("[CONFIG] Loaded %s: %s (%s)", file, id, name)
	}
	return records, nil
}

func decodeLanguage(data []byte) (languageConfig, string, string, error) {
	var v languageConfig
	err := json.Unmarshal(data, &v)
	if err == nil && (!localePattern.MatchString(v.Locale) || strings.TrimSpace(v.Name) == "" || len(v.Translations) == 0) {
		err = fmt.Errorf("locale, name and nonempty translations are required")
	}
	return v, v.Locale, v.Name, err
}
func validHTTPS(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil
}
func validIcon(s string) bool {
	if s == "" {
		return true
	}
	if iconNamePattern.MatchString(s) {
		_, err := fs.Stat(embeddedFrontend, "frontend/assets/source-icons/"+s)
		return err == nil
	}
	if len(s) > 32*1024 {
		return false
	}
	prefix, payload, ok := strings.Cut(s, ",")
	if !ok {
		return false
	}
	switch prefix {
	case "data:image/png;base64", "data:image/jpeg;base64", "data:image/gif;base64", "data:image/webp;base64", "data:image/svg+xml;base64":
	default:
		return false
	}
	b, err := base64.StdEncoding.DecodeString(payload)
	return err == nil && len(b) > 0
}
func decodeEngine(data []byte) (engineConfig, string, string, error) {
	v := engineConfig{Enabled: true, State: "active", Input: "url-or-manual", DispatchMethod: "url-template", PrivacyClass: "remote-url"}
	err := json.Unmarshal(data, &v)
	if err == nil {
		err = validateEngine(v)
	}
	return v, v.ID, v.Name, err
}
func validateEngine(v engineConfig) error {
	if !engineIDPattern.MatchString(v.ID) || strings.TrimSpace(v.Name) == "" || strings.TrimSpace(v.Host) == "" || len(v.Capabilities) == 0 {
		return fmt.Errorf("valid id, name, host and capabilities are required")
	}
	if !validHTTPS(v.ManualURL) {
		return fmt.Errorf("manualUrl must be an HTTPS URL without credentials")
	}
	switch v.DispatchMethod {
	case "url-template":
		if strings.Count(v.URLTemplate, "{url}") != 1 || !validHTTPS(strings.Replace(v.URLTemplate, "{url}", "https%3A%2F%2Fexample.com%2Fimage.jpg", 1)) || v.Input != "url-or-manual" {
			return fmt.Errorf("url-template requires one {url} placeholder, HTTPS URL and url-or-manual input")
		}
		// The substituted URL must not be able to change the destination origin.
		probe, _ := url.Parse(strings.Replace(v.URLTemplate, "{url}", "SHISPLACEHOLDER", 1))
		if strings.Contains(strings.ToLower(probe.Host), "shisplaceholder") {
			return fmt.Errorf("{url} cannot appear in the URL authority")
		}
	case "manual-only":
		if v.Input != "manual-only" || v.URLTemplate != "" {
			return fmt.Errorf("manual-only requires manual-only input and no urlTemplate")
		}
	default:
		return fmt.Errorf("invalid dispatchMethod")
	}
	if v.State != "active" && v.State != "degraded" && v.State != "deprecated" {
		return fmt.Errorf("invalid state")
	}
	if v.PrivacyClass != "remote-url" && v.PrivacyClass != "biometric-manual" && v.PrivacyClass != "custom-remote-url" {
		return fmt.Errorf("invalid privacyClass")
	}
	if v.LastVerified != "" {
		if _, err := time.Parse("2006-01-02", v.LastVerified); err != nil {
			return fmt.Errorf("invalid lastVerified date")
		}
	}
	if !validIcon(v.Icon) {
		return fmt.Errorf("icon must be a bundled SVG filename or a valid Base64 image data URL (32 KiB maximum)")
	}
	return nil
}
func makeCachedConfig(value any) (cachedConfig, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return cachedConfig{}, err
	}
	return cachedConfig{body: body, etag: fmt.Sprintf(`"%x"`, sha256.Sum256(body))}, nil
}
func InitializeConfig(root string) (*ConfigCache, error) {
	log.Printf("[CONFIG] Initializing %s", root)
	if err := os.MkdirAll(root, 0755); err != nil {
		return nil, err
	}
	for _, kind := range []string{"languages", "engines"} {
		if err := seedConfigDir(root, kind); err != nil {
			return nil, err
		}
	}
	settings, err := loadDefaultSettings(root)
	if err != nil {
		return nil, err
	}
	languages, err := loadConfigFiles(filepath.Join(root, "languages"), decodeLanguage)
	if err != nil {
		return nil, err
	}
	if len(languages) == 0 {
		return nil, fmt.Errorf("no valid languages in %s", filepath.Join(root, "languages"))
	}
	engines, err := loadConfigFiles(filepath.Join(root, "engines"), decodeEngine)
	if err != nil {
		return nil, err
	}
	enabled := make([]engineConfig, 0, len(engines))
	for _, engine := range engines {
		if engine.Enabled {
			enabled = append(enabled, engine)
		} else {
			log.Printf("[CONFIG] Engine disabled: %s", engine.ID)
		}
	}
	sort.Slice(languages, func(i, j int) bool { return languages[i].Locale < languages[j].Locale })
	sort.Slice(enabled, func(i, j int) bool {
		if enabled[i].Order == enabled[j].Order {
			return enabled[i].ID < enabled[j].ID
		}
		return enabled[i].Order < enabled[j].Order
	})
	defaultLocale := ""
	for _, language := range languages {
		if strings.EqualFold(language.Locale, settings.DefaultLocale) {
			defaultLocale = language.Locale
			break
		}
	}
	if defaultLocale == "" {
		return nil, fmt.Errorf("%s: defaultLocale %q is not in the loaded language registry", filepath.Join(root, "default_settings.json"), settings.DefaultLocale)
	}
	log.Printf("[CONFIG] Default language: %s", defaultLocale)
	settings.DefaultLocale = defaultLocale
	// Drop unknown or disabled engine IDs and duplicates from the served defaults.
	hidden := make([]string, 0, len(settings.HiddenEngines))
	for _, engine := range enabled {
		for _, id := range settings.HiddenEngines {
			if id == engine.ID {
				hidden = append(hidden, id)
				break
			}
		}
	}
	settings.HiddenEngines = hidden
	l, err := makeCachedConfig(languagesConfig{DefaultLocale: defaultLocale, Languages: languages})
	if err != nil {
		return nil, err
	}
	e, err := makeCachedConfig(enabled)
	if err != nil {
		return nil, err
	}
	settingsCache, err := makeCachedConfig(settings)
	if err != nil {
		return nil, err
	}
	log.Printf("[CONFIG] Cached %d languages (%d bytes), %d enabled engines (%d bytes), default settings (%d bytes)", len(languages), len(l.body), len(enabled), len(e.body), len(settingsCache.body))
	return &ConfigCache{languages: l, engines: e, settings: settingsCache}, nil
}

func (c cachedConfig) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("ETag", c.etag)
	http.ServeContent(w, r, "config.json", time.Time{}, bytes.NewReader(c.body))
}
