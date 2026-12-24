package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func postMediaOperation(t *testing.T, h http.Handler, path string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	var req *http.Request
	if data != nil {
		mw := multipart.NewWriter(&body)
		part, err := mw.CreateFormFile("file", "test-media")
		if err != nil {
			t.Fatal(err)
		}
		part.Write(data)
		mw.Close()
		req = httptest.NewRequest("POST", path, &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
	} else {
		req = httptest.NewRequest("POST", path, nil)
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	return res
}
func processedImage(t *testing.T, h http.Handler, res *httptest.ResponseRecorder) (uploadResult, image.Image, []byte) {
	t.Helper()
	if res.Code != 201 {
		t.Fatalf("status %d: %s", res.Code, res.Body.String())
	}
	var result uploadResult
	if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	get := httptest.NewRecorder()
	h.ServeHTTP(get, httptest.NewRequest("GET", result.Path, nil))
	if get.Code != 200 {
		t.Fatalf("media status %d", get.Code)
	}
	data := get.Body.Bytes()
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return result, img, data
}
func mediaTestHandler(t *testing.T, backend string) http.Handler {
	t.Helper()
	return newHandler(mustFrontendFS(t), mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 2 << 20, maxVideoSize: 8 << 20, backend: backend, memoryMaxBytes: 16 << 20}), nil)
}
func TestBackendExifRemoval(t *testing.T) {
	if _, err := exec.LookPath("magick"); err != nil {
		t.Skip("ImageMagick unavailable")
	}
	// Real JPEG with an EXIF orientation tag (6: rotate 90 degrees clockwise).
	src := image.NewRGBA(image.Rect(0, 0, 12, 8))
	var j bytes.Buffer
	if err := jpeg.Encode(&j, src, nil); err != nil {
		t.Fatal(err)
	}
	tiff := []byte{'I', 'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0}
	payload := append([]byte("Exif\x00\x00"), tiff...)
	var length [2]byte
	binary.BigEndian.PutUint16(length[:], uint16(len(payload)+2))
	original := append([]byte{0xff, 0xd8, 0xff, 0xe1}, length[:]...)
	original = append(original, payload...)
	original = append(original, j.Bytes()[2:]...)
	for _, backend := range []string{"memory", "disk"} {
		t.Run(backend, func(t *testing.T) {
			h := mediaTestHandler(t, backend)
			upload := postMediaOperation(t, h, "/api/upload", original)
			if upload.Code != 201 {
				t.Fatal(upload.Body.String())
			}
			var stored uploadResult
			json.Unmarshal(upload.Body.Bytes(), &stored)
			for _, remote := range []bool{false, true} {
				path := "/api/strip-exif"
				data := original
				if remote {
					path += "?source=" + stored.Path
					data = nil
				}
				result, img, out := processedImage(t, h, postMediaOperation(t, h, path, data))
				if img.Bounds().Dx() != 8 || img.Bounds().Dy() != 12 {
					t.Fatalf("orientation not retained: %v", img.Bounds())
				}
				if bytes.Contains(out, []byte("eXIf")) || bytes.Contains(out, []byte("Exif\x00\x00")) {
					t.Fatal("EXIF remains")
				}
				if result.Exif == nil || result.Exif.Status != "none" {
					t.Fatalf("processed image EXIF status: %#v", result.Exif)
				}
				if result.Path == stored.Path {
					t.Fatal("original overwritten")
				}
			}
		})
	}
}
func TestBackendAnimationFrame(t *testing.T) {
	if _, err := exec.LookPath("magick"); err != nil {
		t.Skip("ImageMagick unavailable")
	}
	h := mediaTestHandler(t, "memory")
	palette := color.Palette{color.RGBA{255, 0, 0, 255}, color.RGBA{0, 0, 255, 255}}
	a := image.NewPaletted(image.Rect(0, 0, 8, 8), palette)
	b := image.NewPaletted(image.Rect(0, 0, 8, 8), palette)
	for i := range b.Pix {
		b.Pix[i] = 1
	}
	var buf bytes.Buffer
	gif.EncodeAll(&buf, &gif.GIF{Image: []*image.Paletted{a, b}, Delay: []int{10, 10}})
	for i := 0; i < 2; i++ {
		path := "/api/extract-frame?kind=animation&index=" + string(rune('0'+i))
		_, img, _ := processedImage(t, h, postMediaOperation(t, h, path, buf.Bytes()))
		r, _, bl, _ := img.At(0, 0).RGBA()
		if (i == 0 && r <= bl) || (i == 1 && bl <= r) {
			t.Fatal("wrong frame")
		}
	}
	if res := postMediaOperation(t, h, "/api/extract-frame?kind=animation&index=8", buf.Bytes()); res.Code != 422 {
		t.Fatalf("out of range %d: %s", res.Code, res.Body.String())
	}
}
func TestBackendVideoFrame(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("FFmpeg unavailable")
	}
	h := mediaTestHandler(t, "memory")
	path := filepath.Join(t.TempDir(), "test.mp4")
	cmd := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=32x32:r=10:d=1", "-f", "lavfi", "-i", "color=c=blue:s=32x32:r=10:d=1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "mpeg4", "-threads", "1", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, out)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		time string
		blue bool
	}{{"0.2", false}, {"1.2", true}} {
		_, img, _ := processedImage(t, h, postMediaOperation(t, h, "/api/extract-frame?kind=video&time="+tc.time, data))
		r, _, b, _ := img.At(0, 0).RGBA()
		if (tc.blue && b <= r) || (!tc.blue && r <= b) {
			t.Fatal("wrong timestamp frame")
		}
	}
}
func TestMediaOperationsRejectInvalidInput(t *testing.T) {
	h := mediaTestHandler(t, "memory")
	for _, path := range []string{"/api/strip-exif?source=https://example.org/a.jpg", "/api/strip-exif?source=/media/../config.json", "/api/extract-frame?kind=video&time=NaN", "/api/extract-frame?kind=animation&index=-1", "/api/extract-frame?kind=bogus"} {
		if res := postMediaOperation(t, h, path, nil); res.Code != 400 {
			t.Fatalf("%s: %d", path, res.Code)
		}
	}
	if res := postMediaOperation(t, h, "/api/strip-exif", []byte("not media")); res.Code != 400 {
		t.Fatalf("invalid file: %d", res.Code)
	}
}

func TestMediaDiagnosticBuffer(t *testing.T) {
	var b mediaDiagnosticBuffer
	data := bytes.Repeat([]byte("x"), mediaDiagnosticLimit+500)
	n, err := b.Write(data)
	if err != nil || n != len(data) || b.Len() != mediaDiagnosticLimit || !b.truncated {
		t.Fatalf("diagnostics not bounded: %d %d %v %v", n, b.Len(), b.truncated, err)
	}
	var paths mediaDiagnosticBuffer
	paths.Write([]byte("failed /tmp/private/input"))
	if got := paths.message("/tmp/private"); got != "failed <processing-dir>/input" {
		t.Fatalf("unexpected diagnostic %q", got)
	}
}
