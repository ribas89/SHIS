package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"io/fs"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFrontendRoutes(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 25 << 20})
	handler := newHandler(mustFrontendFS(t), store, nil)

	tests := []struct {
		path        string
		wantStatus  int
		wantContent string
	}{
		{path: "/", wantStatus: http.StatusOK, wantContent: "<!DOCTYPE html>"},
		{path: "/app.js", wantStatus: http.StatusOK, wantContent: "uploadToServer"},
		{path: "/modules/engine-controller.mjs", wantStatus: http.StatusOK, wantContent: "createEngineRegistry"},
		{path: "/modules/svg-controller.mjs", wantStatus: http.StatusOK, wantContent: "rasterizeSvgFile"},
		{path: "/assets/source-icons/google-lens.svg", wantStatus: http.StatusOK, wantContent: "<svg"},
		{path: "/vtf/missing.js", wantStatus: http.StatusNotFound},
		{path: "/healthz", wantStatus: http.StatusOK, wantContent: "ok"},
		{path: "/api/version", wantStatus: http.StatusOK, wantContent: `"version":"1.8.99"`},
	}

	for _, tt := range tests {
		t.Run(tt.path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tt.path, nil)
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)

			if res.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d (Location: %q)", res.Code, tt.wantStatus, res.Header().Get("Location"))
			}
			if strings.HasSuffix(tt.path, ".svg") && res.Header().Get("Content-Type") != "image/svg+xml" {
				t.Fatalf("SVG Content-Type = %q, want image/svg+xml", res.Header().Get("Content-Type"))
			}
			body, err := io.ReadAll(res.Result().Body)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(body), tt.wantContent) {
				t.Fatalf("response body does not contain %q", tt.wantContent)
			}
		})
	}
}

func TestFrontendCannotBeFramed(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 25 << 20})
	handler := newHandler(mustFrontendFS(t), store, nil)

	for _, requestPath := range []string{"/", "/app.js"} {
		req := httptest.NewRequest(http.MethodGet, requestPath, nil)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if got := res.Header().Get("X-Frame-Options"); got != "DENY" {
			t.Errorf("%s X-Frame-Options = %q, want DENY", requestPath, got)
		}
		if got := res.Header().Get("Content-Security-Policy"); got != "" {
			t.Errorf("%s unexpected Content-Security-Policy header: %q", requestPath, got)
		}
	}
}

func TestOfflineDashboardAssetsAreServed(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 25 << 20})
	handler := newHandler(mustFrontendFS(t), store, nil)

	tests := []struct {
		path        string
		contentType string
	}{
		{path: "/accessibility.css", contentType: "text/css; charset=utf-8"},
		{path: "/assets/bootstrap.min.css", contentType: "text/css; charset=utf-8"},
		{path: "/assets/bootstrap-icons.min.css", contentType: "text/css; charset=utf-8"},
		{path: "/assets/bootstrap.bundle.min.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/assets/bootstrap-icons.woff2", contentType: "font/woff2"},
	}

	for _, tt := range tests {
		t.Run(tt.path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tt.path, nil)
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)

			if res.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d", res.Code, http.StatusOK)
			}
			if got := res.Header().Get("Content-Type"); got != tt.contentType {
				t.Fatalf("Content-Type = %q, want %q", got, tt.contentType)
			}
			if res.Body.Len() == 0 {
				t.Fatal("asset response is empty")
			}
		})
	}
}

func TestEngineProvidersAreNativeExternalLinks(t *testing.T) {
	frontend := mustFrontendFS(t)
	index, err := fs.ReadFile(frontend, "index.html")
	if err != nil {
		t.Fatal(err)
	}
	app, err := fs.ReadFile(frontend, "app.js")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(index, []byte(`id="engineHeading"`)) || bytes.Contains(index, []byte(`<a class="engine-button"`)) {
		t.Fatal("engine grid must be a dynamic container, not a hardcoded registry")
	}
	for _, required := range []string{"document.createElement('a')", "link.className = 'engine-button'", "link.target = '_blank'", "link.rel = 'noopener noreferrer'"} {
		if !bytes.Contains(app, []byte(required)) {
			t.Errorf("app.js missing %q", required)
		}
	}
	for _, obsolete := range [][]byte{
		[]byte("engine-toggle"),
		[]byte("engineSelectionCount"),
		[]byte("searchAgainBtn"),
		[]byte("openEngineFromClick"),
	} {
		if bytes.Contains(index, obsolete) || bytes.Contains(app, obsolete) {
			t.Errorf("frontend still contains obsolete engine interaction marker %q", obsolete)
		}
	}
	if !bytes.Contains(app, []byte("function updateEngineLinks()")) ||
		!bytes.Contains(app, []byte("engine.url(hostedUrl)")) {
		t.Error("frontend does not update native provider hrefs with the hosted image URL")
	}
}

func TestPWAAssetsAreNotServed(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 25 << 20})
	handler := newHandler(mustFrontendFS(t), store, nil)

	for _, route := range []string{"/sw.js", "/disable-service-worker.js", "/manifest.webmanifest"} {
		t.Run(route, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, route, nil)
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)
			if res.Code != http.StatusNotFound {
				t.Fatalf("status = %d, want %d", res.Code, http.StatusNotFound)
			}
		})
	}
}

func TestUploadAndServeImage(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1024})
	handler := newHandler(mustFrontendFS(t), store, nil)
	png := tinyPNG()

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "original.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(png); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/upload", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusCreated {
		t.Fatalf("upload status = %d, body = %s", res.Code, res.Body.String())
	}

	var result uploadResult
	if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.ID) != 32 || !strings.HasPrefix(result.Path, "/media/") || !strings.HasSuffix(result.Path, ".png") {
		t.Fatalf("unexpected upload result: %#v", result)
	}

	mediaReq := httptest.NewRequest(http.MethodGet, result.Path, nil)
	mediaRes := httptest.NewRecorder()
	handler.ServeHTTP(mediaRes, mediaReq)
	if mediaRes.Code != http.StatusOK {
		t.Fatalf("media status = %d, body = %s", mediaRes.Code, mediaRes.Body.String())
	}
	if !bytes.Equal(mediaRes.Body.Bytes(), png) {
		t.Fatal("served image bytes differ from uploaded image")
	}
	if got := mediaRes.Header().Get("Content-Type"); got != "image/png" {
		t.Fatalf("content type = %q, want image/png", got)
	}
	if got := mediaRes.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("cache control = %q, want no-store", got)
	}
}

func TestImportRemoteVideoAndServeByteRangesFromMemory(t *testing.T) {
	video := []byte{
		0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm',
		0x00, 0x00, 0x02, 0x00, 'i', 's', 'o', 'm', 'i', 's', 'o', '2',
	}
	store := mustUploadStore(t, uploadConfig{
		dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1024,
		maxVideoSize: 1024, backend: "memory", memoryMaxBytes: 1 << 20,
	})
	store.client = &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.Host != "8.8.8.8" {
			t.Fatalf("unexpected remote host: %s", request.URL.Host)
		}
		if got := request.Header.Get("Accept"); !strings.Contains(got, "video/mp4") {
			t.Fatalf("Accept header does not include video/mp4: %q", got)
		}
		return &http.Response{
			StatusCode:    http.StatusOK,
			Header:        http.Header{"Content-Type": []string{"video/mp4"}},
			Body:          io.NopCloser(bytes.NewReader(video)),
			ContentLength: int64(len(video)),
			Request:       request,
		}, nil
	})}
	handler := newHandler(mustFrontendFS(t), store, nil)

	payload, _ := json.Marshal(map[string]string{"url": "https://8.8.8.8/clip.mp4?token=example"})
	importReq := httptest.NewRequest(http.MethodPost, "/api/import-url", bytes.NewReader(payload))
	importRes := httptest.NewRecorder()
	handler.ServeHTTP(importRes, importReq)
	if importRes.Code != http.StatusCreated {
		t.Fatalf("import status = %d, body = %s", importRes.Code, importRes.Body.String())
	}
	var result uploadResult
	if err := json.Unmarshal(importRes.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Kind != "video" || result.ContentType != "video/mp4" || result.Name != "clip.mp4" {
		t.Fatalf("unexpected imported video metadata: %#v", result)
	}
	if result.Size != int64(len(video)) {
		t.Fatalf("stored size = %d, want %d", result.Size, len(video))
	}

	rangeReq := httptest.NewRequest(http.MethodGet, result.Path, nil)
	rangeReq.Header.Set("Range", "bytes=4-11")
	rangeRes := httptest.NewRecorder()
	handler.ServeHTTP(rangeRes, rangeReq)
	if rangeRes.Code != http.StatusPartialContent {
		t.Fatalf("range status = %d, want 206; body=%s", rangeRes.Code, rangeRes.Body.String())
	}
	if got, want := rangeRes.Body.Bytes(), video[4:12]; !bytes.Equal(got, want) {
		t.Fatalf("range body = %v, want %v", got, want)
	}
	if got := rangeRes.Header().Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("Accept-Ranges = %q, want bytes", got)
	}
	if got := rangeRes.Header().Get("Content-Type"); got != "video/mp4" {
		t.Fatalf("Content-Type = %q, want video/mp4", got)
	}
}

func TestDiskStorageServesVideoByteRanges(t *testing.T) {
	video := []byte{0, 0, 0, 24, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'i', 's', 'o', '2'}
	store := mustUploadStore(t, uploadConfig{
		dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1024,
		maxVideoSize: 1024, backend: "disk",
	})
	result, err := store.storeVideo(bytes.NewReader(video))
	if err != nil {
		t.Fatal(err)
	}
	handler := newHandler(mustFrontendFS(t), store, nil)
	req := httptest.NewRequest(http.MethodGet, result.Path, nil)
	req.Header.Set("Range", "bytes=8-15")
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusPartialContent {
		t.Fatalf("range status = %d, want 206; body=%s", res.Code, res.Body.String())
	}
	if got, want := res.Body.Bytes(), video[8:16]; !bytes.Equal(got, want) {
		t.Fatalf("range body = %v, want %v", got, want)
	}
	if got := res.Header().Get("Content-Type"); got != "video/mp4" {
		t.Fatalf("Content-Type = %q, want video/mp4", got)
	}
}

func TestMemoryChunkReadSeekerReadsAcrossChunksAndSeeks(t *testing.T) {
	reader := &memoryChunkReadSeeker{
		chunks: [][]byte{{1, 2}, {3, 4, 5}, {6, 7}},
		size:   7,
	}
	buffer := make([]byte, 5)
	n, err := reader.Read(buffer)
	if err != nil && err != io.EOF {
		t.Fatal(err)
	}
	if n != 5 || !bytes.Equal(buffer[:n], []byte{1, 2, 3, 4, 5}) {
		t.Fatalf("first read = %v (%d bytes), want [1 2 3 4 5]", buffer[:n], n)
	}
	if _, err := reader.Seek(1, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	remaining, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(remaining, []byte{2, 3, 4, 5, 6, 7}) {
		t.Fatalf("read after seek = %v, want [2 3 4 5 6 7]", remaining)
	}
}

func TestRemoteMediaDisplayNameUsesDetectedExtension(t *testing.T) {
	target, err := url.Parse("https://cdn.example/clip.webp?download=1")
	if err != nil {
		t.Fatal(err)
	}
	if got := remoteMediaDisplayName(target, "random-id.mp4"); got != "clip.mp4" {
		t.Fatalf("remote display name = %q, want clip.mp4", got)
	}
}

func TestDetectVideoFormatSupportsMP4AndWebM(t *testing.T) {
	mp4 := []byte{0, 0, 0, 24, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}
	if contentType, extension := detectVideoFormat(mp4); contentType != "video/mp4" || extension != ".mp4" {
		t.Fatalf("MP4 detection = (%q, %q), want (video/mp4, .mp4)", contentType, extension)
	}
	webm := append([]byte{0x1a, 0x45, 0xdf, 0xa3}, []byte("webm")...)
	if contentType, extension := detectVideoFormat(webm); contentType != "video/webm" || extension != ".webm" {
		t.Fatalf("WebM detection = (%q, %q), want (video/webm, .webm)", contentType, extension)
	}
	if _, extension := detectVideoFormat([]byte("not a video")); extension != "" {
		t.Fatal("invalid data was accepted as a video")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func TestUploadRejectsNonImage(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1024})
	handler := newHandler(mustFrontendFS(t), store, nil)
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "not-an-image.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = part.Write([]byte("hello world"))
	_ = writer.Close()

	req := httptest.NewRequest(http.MethodPost, "/api/upload", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body=%s", res.Code, http.StatusBadRequest, res.Body.String())
	}
}

func TestImportURLRejectsPrivateDestinations(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1024})
	handler := newHandler(mustFrontendFS(t), store, nil)
	for _, target := range []string{"http://127.0.0.1/image.png", "http://localhost/image.png", "http://192.168.1.10/image.png", "file:///etc/passwd"} {
		t.Run(target, func(t *testing.T) {
			payload, _ := json.Marshal(map[string]string{"url": target})
			req := httptest.NewRequest(http.MethodPost, "/api/import-url", bytes.NewReader(payload))
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)
			if res.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want %d; body=%s", res.Code, http.StatusBadRequest, res.Body.String())
			}
		})
	}
}

func TestCleanupExpiredFiles(t *testing.T) {
	dir := t.TempDir()
	store := mustUploadStore(t, uploadConfig{dir: dir, ttl: time.Minute, maxUploadSize: 1024})
	filename := strings.Repeat("a", 32) + ".png"
	filePath := filepath.Join(dir, filename)
	if err := os.WriteFile(filePath, tinyPNG(), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Minute)
	if err := os.Chtimes(filePath, old, old); err != nil {
		t.Fatal(err)
	}
	store.cleanupExpired()
	if _, err := os.Stat(filePath); !os.IsNotExist(err) {
		t.Fatalf("expired image still exists, stat error=%v", err)
	}
}

func TestValidateRemoteURLAllowsOnlyStandardPorts(t *testing.T) {
	for _, raw := range []string{"https://example.com:8443/a.png", "http://example.com:8080/a.png"} {
		t.Run(raw, func(t *testing.T) {
			target, err := url.Parse(raw)
			if err != nil {
				t.Fatal(err)
			}
			if err := trustedHosts(nil).validateRemoteURL(context.Background(), target); err == nil {
				t.Fatal("expected non-standard port to be rejected")
			}
		})
	}
}

func TestPWAReferencesAreAbsent(t *testing.T) {
	frontend := mustFrontendFS(t)
	index, err := fs.ReadFile(frontend, "index.html")
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"serviceWorker", "manifest.webmanifest", "Catbox", "Litterbox", "privacyModeBtn", "noUploadToggle"} {
		if bytes.Contains(index, []byte(forbidden)) {
			t.Errorf("index.html still contains %q", forbidden)
		}
	}
}

func TestFrontendUsesSelfHostedUploadAndHasNoCatboxMode(t *testing.T) {
	frontend := mustFrontendFS(t)
	index, err := fs.ReadFile(frontend, "index.html")
	if err != nil {
		t.Fatal(err)
	}
	app, err := fs.ReadFile(frontend, "app.js")
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"Catbox", "Litterbox", "privacyBanner", "privacyModeBtn", "noUploadToggle", "litterbox.catbox.moe"} {
		if bytes.Contains(index, []byte(forbidden)) || bytes.Contains(app, []byte(forbidden)) {
			t.Errorf("frontend still contains obsolete external-upload feature %q", forbidden)
		}
	}
	for _, required := range []string{"/api/upload", "/api/import-url", "window.location.origin"} {
		if !bytes.Contains(app, []byte(required)) {
			t.Errorf("frontend is missing self-hosted upload behavior %q", required)
		}
	}
}

func TestUploadRejectsOversizedImage(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 16})
	handler := newHandler(mustFrontendFS(t), store, nil)
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "large.png")
	if err != nil {
		t.Fatal(err)
	}
	large := append(tinyPNG(), bytes.Repeat([]byte{0x01}, 32)...)
	_, _ = part.Write(large)
	_ = writer.Close()

	req := httptest.NewRequest(http.MethodPost, "/api/upload", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want %d; body=%s", res.Code, http.StatusRequestEntityTooLarge, res.Body.String())
	}
}

func TestPrivateIPRangesAreRejected(t *testing.T) {
	for _, raw := range []string{
		"http://0.0.0.0/image.png",
		"http://10.0.0.1/image.png",
		"http://127.0.0.1/image.png",
		"http://169.254.169.254/latest/meta-data/",
		"http://172.16.0.1/image.png",
		"http://192.168.1.1/image.png",
		"http://[::1]/image.png",
		"http://[fd00::1]/image.png",
		"http://[fe80::1]/image.png",
	} {
		t.Run(raw, func(t *testing.T) {
			target, err := url.Parse(raw)
			if err != nil {
				t.Fatal(err)
			}
			if err := trustedHosts(nil).validateRemoteURL(context.Background(), target); err == nil {
				t.Fatal("expected private or reserved address to be rejected")
			}
		})
	}
}

func TestMemoryStorageDoesNotCreateOrWriteUploadDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "must-not-be-created")
	store := mustUploadStore(t, uploadConfig{
		dir:            dir,
		ttl:            time.Hour,
		maxUploadSize:  1024,
		backend:        "memory",
		memoryMaxBytes: 1 << 20,
	})
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("memory backend unexpectedly created upload directory; stat error=%v", err)
	}

	result, err := store.storeImage(bytes.NewReader(tinyPNG()))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("memory backend wrote to disk; stat error=%v", err)
	}

	handler := newHandler(mustFrontendFS(t), store, nil)
	req := httptest.NewRequest(http.MethodGet, result.Path, nil)
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("media status = %d, want %d; body=%s", res.Code, http.StatusOK, res.Body.String())
	}
	if !bytes.Equal(res.Body.Bytes(), tinyPNG()) {
		t.Fatal("memory-served image differs from uploaded bytes")
	}
}

func TestMemoryStorageTTLRemovesImage(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{
		dir:            filepath.Join(t.TempDir(), "unused"),
		ttl:            time.Hour,
		maxUploadSize:  1024,
		backend:        "memory",
		memoryMaxBytes: 1 << 20,
	})
	result, err := store.storeImage(bytes.NewReader(tinyPNG()))
	if err != nil {
		t.Fatal(err)
	}
	filename := filepath.Base(result.Path)

	store.mu.Lock()
	store.memory[filename].expiresAt = time.Now().Add(-time.Second)
	store.mu.Unlock()
	store.cleanupExpired()

	if store.memoryUsed != 0 {
		t.Fatalf("memory usage = %d, want 0 after expiry", store.memoryUsed)
	}
	handler := newHandler(mustFrontendFS(t), store, nil)
	req := httptest.NewRequest(http.MethodGet, result.Path, nil)
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusNotFound {
		t.Fatalf("expired media status = %d, want %d", res.Code, http.StatusNotFound)
	}
}

func TestMemoryStorageEnforcesConfiguredBudget(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{
		dir:            t.TempDir(),
		ttl:            time.Hour,
		maxUploadSize:  1024,
		backend:        "memory",
		memoryMaxBytes: 2048,
	})
	if _, err := store.storeImage(bytes.NewReader(tinyPNG())); err != nil {
		t.Fatal(err)
	}
	if _, err := store.storeImage(bytes.NewReader(tinyPNG())); !errors.Is(err, errMemoryCapacity) {
		t.Fatalf("second upload error = %v, want memory capacity error", err)
	}
	if store.memoryUsed > store.config.memoryMaxBytes {
		t.Fatalf("memory usage %d exceeds budget %d", store.memoryUsed, store.config.memoryMaxBytes)
	}
}

func TestClipboardURLImportUsesNoAddressBar(t *testing.T) {
	frontend := mustFrontendFS(t)
	index, err := fs.ReadFile(frontend, "index.html")
	if err != nil {
		t.Fatal(err)
	}
	app, err := fs.ReadFile(frontend, "app.js")
	if err != nil {
		t.Fatal(err)
	}
	i18n, err := fs.ReadFile(frontend, "i18n.js")
	if err != nil {
		t.Fatal(err)
	}

	for _, required := range [][]byte{
		[]byte(`id="uploadFeedback"`),
		[]byte(`id="uploadFeedbackText"`),
		[]byte(`data-i18n="drop.title">Paste or Drop an image or video</h2>`),
		[]byte(`id="cameraDialog"`),
		[]byte(`id="cameraVideo"`),
		[]byte(`id="cameraCaptureBtn"`),
	} {
		if !bytes.Contains(index, required) {
			t.Errorf("index.html is missing clipboard workflow marker %q", required)
		}
	}
	for _, removed := range [][]byte{
		[]byte("url-card"),
		[]byte(`id="urlInput"`),
		[]byte(`id="urlUploadBtn"`),
		[]byte(`id="toast"`),
		[]byte(`class="toast"`),
		[]byte(`id="uploadingPanel"`),
		[]byte(`class="uploading-panel"`),
		[]byte(`id="cameraInput"`),
		[]byte(`id="clipboardPasteTarget"`),
		[]byte(`data-i18n="drop.file"`),
		[]byte("Drop a file"),
		[]byte("stage.videoTitle"),
		[]byte("stage.videoDescription"),
		[]byte(`class="drop-subtitle"`),
		[]byte(`id="uploadingPanelText"`),
		[]byte("uploading-panel-description"),
	} {
		if bytes.Contains(index, removed) {
			t.Errorf("index.html still contains removed URL/video-stage UI %q", removed)
		}
	}

	appText := string(app)
	i18nText := string(i18n)
	for _, removed := range []string{"drop.subtitle", "stage.emptyDescription", "stage.uploadingDescription", "stage.checkingDescription", "stage.readyDescription"} {
		if strings.Contains(i18nText, removed) {
			t.Errorf("i18n still contains redundant feedback copy %q", removed)
		}
	}
	if strings.Contains(appText, "urlInput") || strings.Contains(appText, "urlUploadBtn") {
		t.Error("app.js still depends on the removed URL address bar")
	}
	if !strings.Contains(appText, "function extractHttpUrl(text)") {
		t.Error("clipboard URL parsing helper is missing")
	}
	pasteStart := strings.Index(appText, "// Accept clipboard images and URLs")
	if pasteStart < 0 {
		t.Fatal("could not locate clipboard paste handler")
	}
	pasteEnd := strings.Index(appText[pasteStart:], "// Actions")
	if pasteEnd < 0 {
		t.Fatal("could not locate end of clipboard paste handler")
	}
	pasteHandler := appText[pasteStart : pasteStart+pasteEnd]
	if !strings.Contains(pasteHandler, "void loadFromUrl(url)") {
		t.Error("pasting an HTTP URL should start a server-side import")
	}
	if !strings.Contains(pasteHandler, "loadFromFile(pastedImage)") {
		t.Error("pasting an image should load the image file")
	}

	dropStart := strings.Index(appText, "dropZone.addEventListener('drop'")
	if dropStart < 0 {
		t.Fatal("could not locate drag/drop URL handler")
	}
	dropEnd := strings.Index(appText[dropStart:], "fileInput.addEventListener")
	if dropEnd < 0 {
		t.Fatal("could not locate end of drag/drop URL handler")
	}
	dropHandler := appText[dropStart : dropStart+dropEnd]
	if !strings.Contains(dropHandler, "void loadFromUrl(url)") {
		t.Error("dropping an HTTP URL should start a server-side import")
	}
	if !strings.Contains(appText, "const upload = startCurrentUpload({ sourceUrl });") ||
		!strings.Contains(appText, "return loadHostedImage(uploaded.url, uploaded);") {
		t.Error("URL import must finish on the backend before its hosted image is shown in the canvas")
	}
	if !strings.Contains(appText, "const uploadState = currentUploadState || 'empty';") ||
		!strings.Contains(appText, "uploadState === 'uploading'") ||
		!strings.Contains(appText, "uploadState === 'ready'") ||
		!strings.Contains(appText, "'stage.uploadingTitle'") ||
		!strings.Contains(appText, "'stage.readyTitle'") ||
		strings.Contains(appText, "activeVideoFile ? 'video'") {
		t.Error("workflow stage should track image upload state, not video selection")
	}
	if strings.Contains(string(i18n), "stage.videoTitle") || strings.Contains(string(i18n), "stage.videoDescription") {
		t.Error("duplicate video-frame workflow-stage translations should be removed")
	}
}

func mustUploadStore(t *testing.T, config uploadConfig) *uploadStore {
	t.Helper()
	store, err := newUploadStore(config)
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func tinyPNG() []byte {
	return []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R'}
}

type icoTestResource struct {
	width  int
	height int
	bits   uint16
	png    []byte
}

func makeICOTestResource(t *testing.T, width, height int, fill color.RGBA) []byte {
	t.Helper()
	canvas := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			canvas.SetRGBA(x, y, fill)
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, canvas); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func makeICOTestFile(resources ...icoTestResource) []byte {
	directorySize := 6 + len(resources)*16
	result := make([]byte, directorySize)
	binary.LittleEndian.PutUint16(result[2:4], 1)
	binary.LittleEndian.PutUint16(result[4:6], uint16(len(resources)))
	nextOffset := directorySize
	for index, resource := range resources {
		entry := result[6+index*16 : 6+(index+1)*16]
		if resource.width == 256 {
			entry[0] = 0
		} else {
			entry[0] = byte(resource.width)
		}
		if resource.height == 256 {
			entry[1] = 0
		} else {
			entry[1] = byte(resource.height)
		}
		binary.LittleEndian.PutUint16(entry[4:6], 1)
		binary.LittleEndian.PutUint16(entry[6:8], resource.bits)
		binary.LittleEndian.PutUint32(entry[8:12], uint32(len(resource.png)))
		binary.LittleEndian.PutUint32(entry[12:16], uint32(nextOffset))
		result = append(result, resource.png...)
		nextOffset += len(resource.png)
	}
	return result
}

func mustFrontendFS(t *testing.T) fs.FS {
	t.Helper()
	frontend, err := fs.Sub(embeddedFrontend, "frontend")
	if err != nil {
		t.Fatal(err)
	}
	return frontend
}

func TestDetectImageFormatSupportsICO(t *testing.T) {
	header := []byte{0, 0, 1, 0, 2, 0}
	contentType, extension := detectImageFormat(header)
	if contentType != "image/x-icon" || extension != ".ico" {
		t.Fatalf("detectImageFormat() = (%q, %q), want (image/x-icon, .ico)", contentType, extension)
	}
}

func TestLargestICOImageIndexSelectsHighestResolution(t *testing.T) {
	ico := makeICOTestFile(
		icoTestResource{width: 16, height: 16, bits: 32, png: []byte{1, 2, 3}},
		icoTestResource{width: 64, height: 64, bits: 32, png: []byte{4, 5, 6}},
		icoTestResource{width: 32, height: 32, bits: 32, png: []byte{7, 8, 9}},
	)
	path := filepath.Join(t.TempDir(), "multi-resolution.ico")
	if err := os.WriteFile(path, ico, 0o600); err != nil {
		t.Fatal(err)
	}
	index, err := largestICOImageIndex(path, int64(len(ico)))
	if err != nil {
		t.Fatal(err)
	}
	if index != 1 {
		t.Fatalf("largest ICO index = %d, want 1 (64x64 resource)", index)
	}
}

func TestICOUploadUsesLargestEmbeddedImage(t *testing.T) {
	if _, err := exec.LookPath("magick"); err != nil {
		t.Skip("ImageMagick is not installed")
	}
	ico := makeICOTestFile(
		icoTestResource{width: 16, height: 16, bits: 32, png: makeICOTestResource(t, 16, 16, color.RGBA{R: 255, A: 255})},
		icoTestResource{width: 64, height: 64, bits: 32, png: makeICOTestResource(t, 64, 64, color.RGBA{B: 255, A: 255})},
	)
	store := mustUploadStore(t, uploadConfig{
		dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 2 << 20,
		backend: "memory", memoryMaxBytes: 8 << 20,
	})
	result, err := store.storeImage(bytes.NewReader(ico))
	if err != nil {
		t.Fatal(err)
	}
	if result.ContentType != "image/png" || !strings.HasSuffix(result.Path, ".png") {
		t.Fatalf("ICO upload result = %#v, want normalized PNG", result)
	}

	store.mu.Lock()
	item := store.memory[filepath.Base(result.Path)]
	var output bytes.Buffer
	if item != nil {
		for _, chunk := range item.chunks {
			output.Write(chunk)
		}
	}
	store.mu.Unlock()
	if item == nil {
		t.Fatal("normalized ICO PNG was not stored")
	}
	decoded, err := png.Decode(bytes.NewReader(output.Bytes()))
	if err != nil {
		t.Fatalf("decode normalized ICO PNG: %v", err)
	}
	if got := decoded.Bounds().Dx(); got != 64 {
		t.Fatalf("normalized ICO width = %d, want largest embedded width 64", got)
	}
	if got := decoded.Bounds().Dy(); got != 64 {
		t.Fatalf("normalized ICO height = %d, want largest embedded height 64", got)
	}
}

func TestDetectImageFormatSupportsAnimatedGIF(t *testing.T) {
	tests := []struct {
		name   string
		header []byte
	}{
		{name: "GIF87a", header: []byte("GIF87a")},
		{name: "GIF89a", header: []byte("GIF89a")},
	}
	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			contentType, extension := detectImageFormat(testCase.header)
			if contentType != "image/gif" || extension != ".gif" {
				t.Fatalf("detectImageFormat() = (%q, %q), want (image/gif, .gif)", contentType, extension)
			}
		})
	}
}

func TestDetectImageFormatSupportsWebP(t *testing.T) {
	header := append([]byte("RIFF"), []byte{0x00, 0x00, 0x00, 0x00}...)
	header = append(header, []byte("WEBP")...)
	contentType, extension := detectImageFormat(header)
	if contentType != "image/webp" || extension != ".webp" {
		t.Fatalf("detectImageFormat() = (%q, %q), want (image/webp, .webp)", contentType, extension)
	}
}

func TestAnimatedWebPUploadConvertsToGIF(t *testing.T) {
	magick, err := exec.LookPath("magick")
	if err != nil {
		t.Skip("ImageMagick is not installed")
	}
	if _, err := exec.LookPath("dwebp"); err != nil {
		t.Skip("libwebp-tools (dwebp) is not installed")
	}
	dir := t.TempDir()
	redPath := filepath.Join(dir, "red.png")
	bluePath := filepath.Join(dir, "blue.png")
	webpPath := filepath.Join(dir, "animated.webp")

	for _, args := range [][]string{
		{"-size", "24x24", "xc:red", redPath},
		{"-size", "24x24", "xc:blue", bluePath},
		{"-delay", "8", redPath, "-delay", "12", bluePath, "-loop", "0", webpPath},
	} {
		if output, err := exec.Command(magick, args...).CombinedOutput(); err != nil {
			t.Fatalf("ImageMagick setup failed: %v: %s", err, output)
		}
	}

	animated, frames, duration, err := inspectAnimatedWebPFile(webpPath)
	if err != nil {
		t.Fatal(err)
	}
	if !animated || frames != 2 || duration <= 0 {
		t.Fatalf("WebP animation inspection = (%v, %d, %s), want animated two-frame WebP", animated, frames, duration)
	}

	store := mustUploadStore(t, uploadConfig{
		dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1 << 20,
	})
	input, err := os.Open(webpPath)
	if err != nil {
		t.Fatal(err)
	}
	result, storeErr := store.storeImage(input)
	_ = input.Close()
	if storeErr != nil {
		t.Fatal(storeErr)
	}
	if result.ContentType != "image/gif" || !strings.HasSuffix(result.Path, ".gif") {
		t.Fatalf("animated WebP result = %#v, want a hosted GIF", result)
	}

	secondInput, err := os.Open(webpPath)
	if err != nil {
		t.Fatal(err)
	}
	secondResult, secondErr := store.storeImage(secondInput)
	_ = secondInput.Close()
	if secondErr != nil {
		t.Fatal(secondErr)
	}
	if secondResult.Path != result.Path {
		t.Fatalf("second identical WebP import returned %q, want cached GIF %q", secondResult.Path, result.Path)
	}

	gifPath := filepath.Join(store.config.dir, filepath.Base(result.Path))
	gifBytes, err := os.ReadFile(gifPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(gifBytes) < 6 || (string(gifBytes[:6]) != "GIF87a" && string(gifBytes[:6]) != "GIF89a") {
		t.Fatalf("converted file does not have a GIF signature: %q", gifBytes[:min(6, len(gifBytes))])
	}
	framesOutput, err := exec.Command(magick, "identify", "-format", "%[scene]\\n", gifPath).Output()
	if err != nil {
		t.Fatalf("could not inspect converted GIF frames: %v", err)
	}
	if got := strings.Fields(string(framesOutput)); len(got) != 2 {
		t.Fatalf("converted GIF contains %d frames, want 2 (identify output %q)", len(got), framesOutput)
	}
}

func TestAnimatedWebPCacheReusesMemoryHostedGIF(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{
		ttl: time.Hour, maxUploadSize: 1 << 20,
		backend: "memory", memoryMaxBytes: 4 << 20,
	})
	cacheKey := animatedWebPCacheKey([]byte("same animated WebP bytes"))
	gifBytes := []byte("GIF89a" + "cached-gif-content")

	store.animatedWebPCacheMu.Lock()
	first, err := store.storeAnimatedWebPCacheResult(cacheKey, bytes.NewReader(gifBytes))
	store.animatedWebPCacheMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	usedAfterFirst := store.memoryUsed

	store.animatedWebPCacheMu.Lock()
	second, ok := store.lookupAnimatedWebPCache(cacheKey)
	store.animatedWebPCacheMu.Unlock()
	if !ok {
		t.Fatal("second import did not find the cached GIF")
	}
	if first.Path != second.Path {
		t.Fatalf("cached path = %q, first path = %q", second.Path, first.Path)
	}
	if store.memoryUsed != usedAfterFirst {
		t.Fatalf("cache hit used %d bytes, want no additional allocation beyond %d", store.memoryUsed, usedAfterFirst)
	}
}

func TestAnimatedWebPCachePersistsAcrossDiskStoreRestart(t *testing.T) {
	dir := t.TempDir()
	config := uploadConfig{dir: dir, ttl: time.Hour, maxUploadSize: 1 << 20, backend: "disk"}
	firstStore := mustUploadStore(t, config)
	cacheKey := animatedWebPCacheKey([]byte("same animated WebP bytes on disk"))
	gifBytes := []byte("GIF89a" + "cached-gif-content")

	first, err := firstStore.storeAnimatedWebPCacheResult(cacheKey, bytes.NewReader(gifBytes))
	if err != nil {
		t.Fatal(err)
	}
	secondStore := mustUploadStore(t, config)
	second, ok := secondStore.lookupAnimatedWebPCache(cacheKey)
	if !ok {
		t.Fatal("new server instance did not find the persisted GIF cache entry")
	}
	if first.Path != second.Path {
		t.Fatalf("persisted cache path = %q, first path = %q", second.Path, first.Path)
	}
	if _, err := os.Stat(filepath.Join(dir, filepath.Base(second.Path))); err != nil {
		t.Fatalf("cached GIF is not present in upload storage: %v", err)
	}
}

func TestStaticWebPUploadRemainsWebP(t *testing.T) {
	magick, err := exec.LookPath("magick")
	if err != nil {
		t.Skip("ImageMagick is not installed")
	}
	webpPath := filepath.Join(t.TempDir(), "static.webp")
	if output, err := exec.Command(magick, "-size", "24x24", "xc:green", webpPath).CombinedOutput(); err != nil {
		t.Fatalf("ImageMagick setup failed: %v: %s", err, output)
	}
	input, err := os.Open(webpPath)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()

	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1 << 20})
	result, err := store.storeImage(input)
	if err != nil {
		t.Fatal(err)
	}
	if result.ContentType != "image/webp" || !strings.HasSuffix(result.Path, ".webp") {
		t.Fatalf("static WebP result = %#v, want an unchanged WebP", result)
	}
}

func TestUploadPickerOpensFromCloudAndEmptyDropArea(t *testing.T) {
	frontend := mustFrontendFS(t)
	index, err := fs.ReadFile(frontend, "index.html")
	if err != nil {
		t.Fatal(err)
	}
	app, err := fs.ReadFile(frontend, "app.js")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(index, []byte(`id="chooseFileBtn"`)) {
		t.Fatal("cloud icon button is missing")
	}
	if bytes.Contains(index, []byte(`id="dropZone" role="button"`)) {
		t.Fatal("drop area must not be exposed as a file-picker button")
	}
	appText := string(app)
	if strings.Contains(appText, `dropZone.addEventListener('keydown'`) {
		t.Fatal("the drop area must not open the file picker from keyboard activation")
	}
	dropClickStart := strings.Index(appText, `dropZone.addEventListener('click'`)
	clipboardClickStart := strings.Index(appText, `pasteClipboardBtn?.addEventListener('click'`)
	if dropClickStart < 0 || clipboardClickStart <= dropClickStart {
		t.Fatal("missing separate drop area and clipboard handlers")
	}
	dropClickHandler := appText[dropClickStart:clipboardClickStart]
	if !strings.Contains(dropClickHandler, `openDropZoneFilePicker()`) || strings.Contains(dropClickHandler, `readClipboardImageOrUrl()`) {
		t.Fatal("the empty drop area must open the file picker, not the clipboard")
	}
	if !bytes.Contains(index, []byte(`id="pasteClipboardBtn"`)) || bytes.Contains(index, []byte(`id="browseFilesBtn"`)) {
		t.Fatal("Clipboard must replace Browse Files")
	}
	if !strings.Contains(appText[clipboardClickStart:], `if (canUseEmptyDropZone()) void readClipboardImageOrUrl()`) {
		t.Fatal("the Clipboard button must use the existing image-or-URL reader")
	}
	if strings.Contains(appText, `clipboardPasteTarget`) {
		t.Fatal("the invisible contenteditable paste field should remain removed")
	}
	if !strings.Contains(appText, `chooseFileBtn.addEventListener('click', openDropZoneFilePicker)`) {
		t.Fatal("the cloud icon must remain an explicit file-picker target")
	}
	if !strings.Contains(appText, `dropZone.addEventListener('drop'`) {
		t.Fatal("drag-and-drop must remain enabled")
	}
}

func TestDockerRuntimeIncludesImageMagick(t *testing.T) {
	dockerfile, err := os.ReadFile("Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(dockerfile, []byte("apk add --no-cache ca-certificates imagemagick")) {
		t.Fatal("Docker runtime must install ImageMagick for animated WebP normalization")
	}
	if !bytes.Contains(dockerfile, []byte("FROM alpine:3.21")) {
		t.Fatal("Docker runtime must use Alpine rather than a scratch image")
	}
}

func TestAnimatedWebPRuntimeInstallsDWebPDelegate(t *testing.T) {
	dockerfile, err := os.ReadFile("Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(dockerfile, []byte("imagemagick libwebp-tools")) {
		t.Fatal("runtime image must install libwebp-tools for ImageMagick's dwebp delegate")
	}
	if !bytes.Contains(dockerfile, []byte("command -v dwebp")) {
		t.Fatal("runtime image must fail the build if dwebp is unavailable")
	}
}

func TestAnimatedWebPConverterMissingDependencyIsServiceUnavailable(t *testing.T) {
	if got := uploadErrorStatus(errImageConverterUnavailable); got != http.StatusServiceUnavailable {
		t.Fatalf("uploadErrorStatus(errImageConverterUnavailable) = %d, want %d", got, http.StatusServiceUnavailable)
	}
}

func TestRuntimeInstallsHEICDecoder(t *testing.T) {
	dockerfile, err := os.ReadFile("Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(dockerfile, []byte("imagemagick-heic")) {
		t.Fatal("runtime image must install the HEIC/AVIF decoder module")
	}
}
