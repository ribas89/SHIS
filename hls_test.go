package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestHLSPlaylistRanges(t *testing.T) {
	segments, err := parseHLSPlaylist([]byte("#EXTM3U\n#EXT-X-MAP:URI=\"clip.m4s\",BYTERANGE=\"12@0\"\n#EXTINF:2,\n#EXT-X-BYTERANGE:20@12\nclip.m4s\n#EXTINF:2,\n#EXT-X-BYTERANGE:22\nclip.m4s\n#EXT-X-ENDLIST\n"))
	if err != nil || len(segments) != 2 {
		t.Fatalf("segments=%v err=%v", segments, err)
	}
	if *segments[0].init.byteRange != (hlsRange{0, 12}) || *segments[1].resource.byteRange != (hlsRange{32, 22}) {
		t.Fatalf("bad ranges: %#v", segments)
	}
	for _, p := range []string{
		"#EXTINF:1,\na.ts\n", // live
		"#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST\n",
		"#EXT-X-STREAM-INF:BANDWIDTH=123\na.m3u8\n",
		"#EXTINF:1,\n#EXT-X-BYTERANGE:22\na.ts\n#EXT-X-ENDLIST\n",
		"#EXTINF:1,\n#EXT-X-BYTERANGE:22@9223372036854775800\na.ts\n#EXT-X-ENDLIST\n",
	} {
		if _, err := parseHLSPlaylist([]byte("#EXTM3U\n" + p)); err == nil {
			t.Fatalf("accepted %q", p)
		}
	}
}

func TestImportHLSVideo(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg unavailable")
	}
	for _, format := range []string{"fmp4", "mpegts"} {
		t.Run(format, func(t *testing.T) {
			dir := t.TempDir()
			manifest := filepath.Join(dir, "test.m3u8")
			args := []string{"-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=2", "-c:v", "libx264", "-threads", "1", "-g", "10", "-sc_threshold", "0", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod", "-hls_segment_type", format}
			if format == "fmp4" {
				args = append(args, "-hls_flags", "single_file", "-hls_segment_filename", filepath.Join(dir, "clip.m4s"))
			} else {
				args = append(args, "-hls_segment_filename", filepath.Join(dir, "clip%d.ts"))
			}
			args = append(args, manifest)
			if out, err := exec.Command("ffmpeg", args...).CombinedOutput(); err != nil {
				t.Fatalf("generate fixture: %v %s", err, out)
			}
			store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1 << 20, maxVideoSize: 2 << 20, backend: "memory", memoryMaxBytes: 4 << 20})
			var ranges int
			store.client = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.URL.Host != "8.8.8.8" {
					t.Fatalf("unexpected URL %s", req.URL)
				}
				data, err := os.ReadFile(filepath.Join(dir, filepath.Base(req.URL.Path)))
				if err != nil {
					return nil, err
				}
				status := 200
				headers := http.Header{}
				if value := req.Header.Get("Range"); value != "" {
					ranges++
					parts := strings.Split(strings.TrimPrefix(value, "bytes="), "-")
					start, _ := strconv.Atoi(parts[0])
					end, _ := strconv.Atoi(parts[1])
					headers.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
					data = data[start : end+1]
					status = 206
				}
				return &http.Response{StatusCode: status, Header: headers, Body: io.NopCloser(bytes.NewReader(data)), ContentLength: int64(len(data)), Request: req}, nil
			})}
			handler := newHandler(mustFrontendFS(t), store, nil)
			request := httptest.NewRequest(http.MethodPost, "/api/import-url", strings.NewReader(`{"url":"https://8.8.8.8/test.m3u8"}`))
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != 201 {
				t.Fatalf("status %d: %s", response.Code, response.Body.String())
			}
			var result uploadResult
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if result.Kind != "video" || result.ContentType != "video/mp4" || result.Name != "test.mp4" {
				t.Fatalf("unexpected result %#v", result)
			}
			if format == "fmp4" && ranges != 3 {
				t.Fatalf("expected initialization and two segment ranges, got %d", ranges)
			}
			extract := httptest.NewRecorder()
			handler.ServeHTTP(extract, httptest.NewRequest(http.MethodPost, "/api/extract-frame?source="+result.Path+"&kind=video&time=1.2", nil))
			if extract.Code != 201 {
				t.Fatalf("extract status %d: %s", extract.Code, extract.Body.String())
			}
		})
	}
}

func TestHLSRejectsPrivateResourceBeforeDownload(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1 << 20, maxVideoSize: 2 << 20, backend: "memory", memoryMaxBytes: 4 << 20})
	requests := 0
	store.client = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		requests++
		if requests > 1 {
			t.Fatal("private resource was requested")
		}
		body := "#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1/segment.ts\n#EXT-X-ENDLIST\n"
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body)), Request: req}, nil
	})}
	response := httptest.NewRecorder()
	store.handleImportURL(response, httptest.NewRequest(http.MethodPost, "/api/import-url", strings.NewReader(`{"url":"https://8.8.8.8/test.m3u8"}`)))
	if response.Code != 400 || requests != 1 {
		t.Fatalf("status=%d requests=%d %s", response.Code, requests, response.Body.String())
	}
}

func TestHLSResourceBudgetAndRangeResponse(t *testing.T) {
	store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 1024, maxVideoSize: 1024, backend: "memory", memoryMaxBytes: 1 << 20})
	requests := 0
	store.client = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		requests++
		body := "abcdefgh"
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body)), Request: req}, nil
	})}
	base, _ := url.Parse("https://8.8.8.8/index.m3u8")
	destination := filepath.Join(t.TempDir(), "segment.m4s")
	resource := hlsResource{uri: "clip.m4s", byteRange: &hlsRange{offset: 10, length: 8}}
	if _, err := store.downloadHLSResource(context.Background(), base, resource, destination, 7); !errors.Is(err, errUploadTooLarge) || requests != 0 {
		t.Fatalf("budget not enforced: %v requests %d", err, requests)
	}
	if _, err := store.downloadHLSResource(context.Background(), base, resource, destination, 10); err == nil || requests != 1 {
		t.Fatalf("ignored range accepted: %v requests %d", err, requests)
	}
}
