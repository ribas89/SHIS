package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"
	"time"
)

func TestAVIFExifRealFiles(t *testing.T) {
	for _, tc := range []struct{ file, status string }{{"no-exif.avif", "none"}, {"with-exif.avif", "found"}} {
		t.Run(tc.file, func(t *testing.T) {
			data, err := os.ReadFile("testdata/" + tc.file)
			if err != nil {
				t.Fatal(err)
			}
			info := inspectExif(bytes.NewReader(data), ".avif")
			if info.Status != tc.status {
				t.Fatal(info)
			}
			if tc.status == "found" && !reflect.DeepEqual(info.Entries, []exifEntry{{"Camera maker", "Camera", "NIKON"}, {"Camera model", "Camera", "P1000"}}) {
				t.Fatal(info)
			}
			for _, storage := range []string{"memory", "disk"} {
				store := mustUploadStore(t, uploadConfig{dir: t.TempDir(), ttl: time.Hour, maxUploadSize: 2 << 20, backend: storage, memoryMaxBytes: 8 << 20})
				h := newHandler(mustFrontendFS(t), store, nil)
				resp := postMediaOperation(t, h, "/api/upload", data)
				var result uploadResult
				if resp.Code != 201 || json.Unmarshal(resp.Body.Bytes(), &result) != nil || !reflect.DeepEqual(result.Exif, &info) {
					t.Fatalf("%d %s", resp.Code, resp.Body.String())
				}
				lookup := httptest.NewRecorder()
				h.ServeHTTP(lookup, httptest.NewRequest("GET", "/api/media-exif?source="+result.Path, nil))
				var actual exifInfo
				if lookup.Code != 200 || json.Unmarshal(lookup.Body.Bytes(), &actual) != nil || !reflect.DeepEqual(actual, info) {
					t.Fatalf("%d %s", lookup.Code, lookup.Body.String())
				}
			}
			if malformed := inspectExif(bytes.NewReader(data[:len(data)-1]), ".avif"); malformed.Status != "error" {
				t.Fatal(malformed)
			}
		})
	}
}
func bmffTestBox(kind string, payload []byte) []byte {
	b := make([]byte, 8)
	binary.BigEndian.PutUint32(b, uint32(len(payload)+8))
	copy(b[4:], kind)
	return append(b, payload...)
}
func TestHEIFExifIDAT(t *testing.T) {
	// Version 1 item locations, construction method 1, two extents in idat.
	tiff := exifTestGPS('S')
	raw := append([]byte{0, 0, 0, 0}, tiff...)
	infe := bmffTestBox("infe", []byte{2, 0, 0, 0, 0, 1, 0, 0, 'E', 'x', 'i', 'f', 0})
	iinf := bmffTestBox("iinf", append([]byte{0, 0, 0, 0, 0, 1}, infe...))
	iloc := bmffTestBox("iloc", []byte{1, 0, 0, 0, 0x11, 0, 0, 1, 0, 1, 0, 1, 0, 0, 0, 2, 0, 4, 4, byte(len(raw) - 4)})
	idat := bmffTestBox("idat", raw)
	meta := bmffTestBox("meta", append(append(append([]byte{0, 0, 0, 0}, iinf...), iloc...), idat...))
	file := append(bmffTestBox("ftyp", []byte("heic\x00\x00\x00\x00mif1")), meta...)
	got := inspectExif(bytes.NewReader(file), ".heic")
	if got.Status != "found" || got.GPS == nil {
		t.Fatal(got)
	}
}
