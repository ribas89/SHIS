package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/jpeg"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"
)

func exifTestTIFF() []byte {
	b := make([]byte, 52)
	copy(b, []byte{'I', 'I', 42, 0, 8, 0, 0, 0, 2, 0})
	copy(b[10:], []byte{15, 1, 2, 0, 6, 0, 0, 0, 38, 0, 0, 0})
	copy(b[22:], []byte{16, 1, 2, 0, 8, 0, 0, 0, 44, 0, 0, 0})
	copy(b[38:], "NIKON\x00")
	copy(b[44:], "P1000\x00\x00\x00")
	return b
}
func exifTestJPEG(tiff []byte) []byte {
	payload := append([]byte("Exif\x00\x00"), tiff...)
	b := []byte{255, 216, 255, 225, 0, 0}
	binary.BigEndian.PutUint16(b[4:], uint16(len(payload)+2))
	b = append(b, payload...)
	return append(b, 255, 217)
}
func TestServerExifContainers(t *testing.T) {
	tiff := exifTestTIFF()
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 8)...)
	binary.BigEndian.PutUint32(png[8:], uint32(len(tiff)))
	copy(png[12:], "eXIf")
	png = append(png, tiff...)
	png = append(png, make([]byte, 4)...)
	webp := []byte("RIFF\x00\x00\x00\x00WEBPEXIF\x00\x00\x00\x00")
	binary.LittleEndian.PutUint32(webp[16:], uint32(len(tiff)))
	webp = append(webp, tiff...)
	binary.LittleEndian.PutUint32(webp[4:], uint32(len(webp)-8))
	for ext, data := range map[string][]byte{".jpg": exifTestJPEG(tiff), ".png": png, ".webp": webp, ".tif": tiff} {
		t.Run(ext, func(t *testing.T) {
			got := inspectExif(bytes.NewReader(data), ext)
			want := []exifEntry{{"Camera maker", "Camera", "NIKON"}, {"Camera model", "Camera", "P1000"}}
			if got.Status != "found" || !reflect.DeepEqual(got.Entries, want) {
				t.Fatalf("unexpected EXIF: %#v", got)
			}
		})
	}
	if got := inspectExif(bytes.NewReader([]byte{255, 216, 255, 217}), ".jpg"); got.Status != "none" || len(got.Entries) != 0 {
		t.Fatal(got)
	}
	// Invalid TIFF offsets must not panic, escape the container, or return fields.
	broken := append([]byte(nil), tiff...)
	binary.LittleEndian.PutUint32(broken[18:], 0xffffffff)
	if got := inspectExif(bytes.NewReader(exifTestJPEG(broken)), ".jpg"); got.Status != "found" || len(got.Entries) != 1 {
		t.Fatal(got)
	}
}
func exifTestGPS(ref byte) []byte {
	b := make([]byte, 128)
	copy(b, []byte{'I', 'I', 42, 0, 8, 0, 0, 0, 1, 0})
	copy(b[10:], []byte{0x25, 0x88, 4, 0, 1, 0, 0, 0, 26, 0, 0, 0})
	b[26] = 4
	copy(b[28:], []byte{1, 0, 2, 0, 2, 0, 0, 0, ref, 0, 0, 0})
	copy(b[40:], []byte{2, 0, 5, 0, 3, 0, 0, 0, 80, 0, 0, 0})
	copy(b[52:], []byte{3, 0, 2, 0, 2, 0, 0, 0, 'W', 0, 0, 0})
	copy(b[64:], []byte{4, 0, 5, 0, 3, 0, 0, 0, 104, 0, 0, 0})
	for i, n := range []uint32{24, 14, 39, 49, 42, 0} {
		binary.LittleEndian.PutUint32(b[80+i*8:], n)
		binary.LittleEndian.PutUint32(b[84+i*8:], 1)
	}
	return b
}
func TestServerExifGPS(t *testing.T) {
	g := inspectExif(bytes.NewReader(exifTestJPEG(exifTestGPS('S'))), ".jpg").GPS
	if g == nil || math.Abs(g.Latitude-(-24.244166666666665)) > 1e-10 || math.Abs(g.Longitude-(-49.7)) > 1e-10 {
		t.Fatal(g)
	}
	if g := inspectExif(bytes.NewReader(exifTestJPEG(exifTestGPS('X'))), ".jpg").GPS; g != nil {
		t.Fatal(g)
	}
}
func TestExifUploadImportAndHostedLookup(t *testing.T) {
	var imageData bytes.Buffer
	if err := jpeg.Encode(&imageData, image.NewRGBA(image.Rect(0, 0, 8, 8)), nil); err != nil {
		t.Fatal(err)
	}
	header := exifTestJPEG(exifTestTIFF())
	original := append(header[:len(header)-2], imageData.Bytes()[2:]...)
	for _, backend := range []string{"memory", "disk"} {
		t.Run(backend, func(t *testing.T) {
			store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 2 << 20, backend: backend, memoryMaxBytes: 8 << 20})
			store.client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(original)), Header: http.Header{"Content-Type": []string{"image/jpeg"}}, ContentLength: int64(len(original))}, nil
			})}
			h := newHandler(mustFrontendFS(t), store, nil)
			upload := postMediaOperation(t, h, "/api/upload", original)
			remote := httptest.NewRecorder()
			h.ServeHTTP(remote, httptest.NewRequest("POST", "/api/import-url", strings.NewReader(`{"url":"https://8.8.8.8/example.jpg"}`)))
			for _, r := range []*httptest.ResponseRecorder{upload, remote} {
				if r.Code != 201 {
					t.Fatalf("%d %s", r.Code, r.Body.String())
				}
				var result uploadResult
				if err := json.Unmarshal(r.Body.Bytes(), &result); err != nil {
					t.Fatal(err)
				}
				if result.Exif == nil || result.Exif.Status != "found" || len(result.Exif.Entries) != 2 {
					t.Fatalf("missing EXIF: %#v", result.Exif)
				}
				lookup := httptest.NewRecorder()
				h.ServeHTTP(lookup, httptest.NewRequest("GET", "/api/media-exif?source="+url.QueryEscape(result.Path), nil))
				var info exifInfo
				if lookup.Code != 200 || json.Unmarshal(lookup.Body.Bytes(), &info) != nil || !reflect.DeepEqual(&info, result.Exif) {
					t.Fatalf("lookup %d %s", lookup.Code, lookup.Body.String())
				}
			}
			for _, bad := range []string{"https://example.com/image.jpg", "/media/../secret", ""} {
				r := httptest.NewRecorder()
				h.ServeHTTP(r, httptest.NewRequest("GET", "/api/media-exif?source="+url.QueryEscape(bad), nil))
				if r.Code != 400 {
					t.Fatalf("unexpected status %d", r.Code)
				}
			}
			noExif := postMediaOperation(t, h, "/api/upload", imageData.Bytes())
			var result uploadResult
			json.Unmarshal(noExif.Body.Bytes(), &result)
			if result.Exif == nil || result.Exif.Status != "none" {
				t.Fatal(noExif.Body.String())
			}
		})
	}
}
