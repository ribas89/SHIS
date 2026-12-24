package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
)

type exifEntry struct {
	Label    string `json:"label"`
	Category string `json:"category"`
	Value    string `json:"value"`
}
type exifGPS struct {
	Latitude  float64 `json:"latitude"`
	Longitude float64 `json:"longitude"`
}
type exifInfo struct {
	Status  string      `json:"status"`
	Entries []exifEntry `json:"entries"`
	GPS     *exifGPS    `json:"gps"`
}
type exifTag struct{ label, category string }

var exifTags = map[string]map[uint16]exifTag{
	"ifd0": {
		0x0100: {"Image width", "Image"},
		0x0101: {"Image height", "Image"},
		0x010E: {"Image description", "Image"},
		0x010F: {"Camera maker", "Camera"},
		0x0110: {"Camera model", "Camera"},
		0x0112: {"Orientation", "Image"},
		0x011A: {"X resolution", "Image"},
		0x011B: {"Y resolution", "Image"},
		0x0128: {"Resolution unit", "Image"},
		0x0131: {"Software", "Image"},
		0x0132: {"Date modified", "Capture"},
		0x013B: {"Artist", "Image"},
		0x8298: {"Copyright", "Image"},
		0x8769: {"Exif IFD pointer", "Internal"},
		0x8825: {"GPS IFD pointer", "Internal"},
	},
	"exif": {
		0x829A: {"Exposure time", "Capture"},
		0x829D: {"F-number", "Capture"},
		0x8822: {"Exposure program", "Capture"},
		0x8827: {"ISO speed", "Capture"},
		0x9000: {"Exif version", "Capture"},
		0x9003: {"Date taken", "Capture"},
		0x9004: {"Date digitized", "Capture"},
		0x9101: {"Components configuration", "Capture"},
		0x9201: {"Shutter speed value", "Capture"},
		0x9202: {"Aperture value", "Capture"},
		0x9203: {"Brightness value", "Capture"},
		0x9204: {"Exposure bias", "Capture"},
		0x9205: {"Maximum aperture", "Capture"},
		0x9206: {"Subject distance", "Capture"},
		0x9207: {"Metering mode", "Capture"},
		0x9208: {"Light source", "Capture"},
		0x9209: {"Flash", "Capture"},
		0x920A: {"Focal length", "Capture"},
		0x9214: {"Subject area", "Capture"},
		0xA001: {"Color space", "Image"},
		0xA002: {"Pixel width", "Image"},
		0xA003: {"Pixel height", "Image"},
		0xA20E: {"Focal plane X resolution", "Image"},
		0xA20F: {"Focal plane Y resolution", "Image"},
		0xA210: {"Focal plane resolution unit", "Image"},
		0xA402: {"Exposure mode", "Capture"},
		0xA403: {"White balance", "Capture"},
		0xA404: {"Digital zoom ratio", "Capture"},
		0xA405: {"35mm equivalent focal length", "Capture"},
		0xA406: {"Scene capture type", "Capture"},
		0xA407: {"Gain control", "Capture"},
		0xA408: {"Contrast", "Capture"},
		0xA409: {"Saturation", "Capture"},
		0xA40A: {"Sharpness", "Capture"},
		0xA420: {"Image unique ID", "Image"},
		0xA430: {"Camera owner", "Camera"},
		0xA431: {"Camera serial number", "Camera"},
		0xA432: {"Lens specification", "Camera"},
		0xA433: {"Lens maker", "Camera"},
		0xA434: {"Lens model", "Camera"},
	},
	"gps": {
		0x0001: {"GPS latitude reference", "GPS"},
		0x0002: {"GPS latitude", "GPS"},
		0x0003: {"GPS longitude reference", "GPS"},
		0x0004: {"GPS longitude", "GPS"},
		0x0005: {"GPS altitude reference", "GPS"},
		0x0006: {"GPS altitude", "GPS"},
		0x0007: {"GPS time", "GPS"},
		0x001D: {"GPS date", "GPS"},
	},
}

// Bounded metadata-only reads; pixel data is skipped, not decoded or copied.
type exifReader struct {
	r          io.ReadSeeker
	base, size int64
}

func (r exifReader) at(off int64, n int) []byte {
	if off < 0 || n < 0 || n > 32768 || off > r.size || int64(n) > r.size-off {
		return nil
	}
	if _, e := r.r.Seek(r.base+off, io.SeekStart); e != nil {
		return nil
	}
	b := make([]byte, n)
	if _, e := io.ReadFull(r.r, b); e != nil {
		return nil
	}
	return b
}
func inspectExif(r io.ReadSeeker, ext string) exifInfo {
	result := exifInfo{Status: "none", Entries: []exifEntry{}}
	size, err := r.Seek(0, io.SeekEnd)
	if err != nil {
		result.Status = "error"
		return result
	}
	b := exifReader{r, 0, size}
	found := func(off, n int64) exifInfo {
		result.Status = "found"
		if off >= 0 && n >= 0 && off <= size && n <= size-off {
			result.Entries, result.GPS = parseExifTIFF(exifReader{r, off, n})
		}
		return result
	}
	switch ext {
	case ".jpg":
		for p, steps := int64(2), 0; p+4 <= size && steps < 65536; steps++ {
			h := b.at(p, 2)
			if len(h) != 2 || h[0] != 255 {
				break
			}
			p += 2
			m := h[1]
			if m == 255 {
				p--
				continue
			}
			if m == 0xda || m == 0xd9 {
				break
			}
			if m == 1 || m >= 0xd0 && m <= 0xd7 {
				continue
			}
			l := b.at(p, 2)
			if l == nil {
				break
			}
			n := int64(binary.BigEndian.Uint16(l))
			if n < 2 || n > size-p {
				break
			}
			if m == 0xe1 && n >= 8 && string(b.at(p+2, 6)) == "Exif\x00\x00" {
				return found(p+8, n-8)
			}
			p += n
		}
	case ".png", ".webp":
		p := int64(8)
		if ext == ".webp" {
			p = 12
		}
		for steps := 0; p+8 <= size && steps < 65536; steps++ {
			h := b.at(p, 8)
			if h == nil {
				break
			}
			var n int64
			var kind string
			pad := int64(4)
			if ext == ".png" {
				n = int64(binary.BigEndian.Uint32(h))
				kind = string(h[4:])
			} else {
				n = int64(binary.LittleEndian.Uint32(h[4:]))
				kind = string(h[:4])
				pad = n % 2
			}
			p += 8
			if n > size-p || pad > size-p-n {
				break
			}
			if kind == "eXIf" || kind == "EXIF" {
				if n >= 6 && string(b.at(p, 6)) == "Exif\x00\x00" {
					p += 6
					n -= 6
				}
				return found(p, n)
			}
			if kind == "IEND" {
				break
			}
			p += n + pad
		}
	case ".tif":
		return found(0, size)
	case ".avif", ".heic":
		info, err := inspectBMFFExif(b)
		if err != nil {
			log.Printf("[EXIF] format=%s inputBytes=%d inspection failed: %v", ext, size, err)
			result.Status = "error"
			return result
		}
		return info
	}
	return result
}

type exifValue struct {
	text     string
	nums     []float64
	ints     []int64
	fraction string
}

func (v exifValue) num() float64 {
	if len(v.nums) > 0 {
		return v.nums[0]
	}
	return math.NaN()
}
func exifNumber(n float64, places int) string {
	return strconv.FormatFloat(math.Round(n*math.Pow10(places))/math.Pow10(places), 'f', -1, 64)
}
func parseExifTIFF(b exifReader) ([]exifEntry, *exifGPS) {
	entries := []exifEntry{}
	h := b.at(0, 8)
	if h == nil {
		return entries, nil
	}
	var o binary.ByteOrder = binary.LittleEndian
	if string(h[:2]) == "MM" {
		o = binary.BigEndian
	} else if string(h[:2]) != "II" {
		return entries, nil
	}
	if o.Uint16(h[2:]) != 42 {
		return entries, nil
	}
	type record struct {
		tag   uint16
		group string
		value exifValue
	}
	records := []record{}
	seen := map[int64]bool{}
	gps := map[uint16]exifValue{}
	sizes := map[uint16]int64{1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8}
	var walk func(int64, string, int)
	walk = func(off int64, group string, depth int) {
		if off < 8 || depth > 2 || seen[off] {
			return
		}
		seen[off] = true
		c := b.at(off, 2)
		if c == nil {
			return
		}
		count := min(int(o.Uint16(c)), 256)
		for i := 0; i < count && len(records) < 120; i++ {
			e := b.at(off+2+int64(i)*12, 12)
			if e == nil {
				break
			}
			tag, typ, n := o.Uint16(e), o.Uint16(e[2:]), int64(o.Uint32(e[4:]))
			def := exifTags[group][tag]
			if group == "exif" && tag == 0x927c || typ == 7 && n > 64 && def.label == "" || n > 128 && typ != 2 || n < 1 || n > 4096 {
				continue
			}
			sz := sizes[typ]
			if sz == 0 {
				continue
			}
			length := sz * n
			data := e[8:]
			if length > 4 {
				data = b.at(int64(o.Uint32(e[8:])), int(length))
			} else {
				data = data[:length]
			}
			if data == nil {
				continue
			}
			v := exifValue{}
			if typ == 2 {
				v.text = strings.TrimSpace(strings.TrimRight(string(data), "\x00"))
			} else {
				parts := []string{}
				for j := int64(0); j < n; j++ {
					d := data[j*sz:]
					var a, z int64
					switch typ {
					case 3:
						a = int64(o.Uint16(d))
					case 4, 5:
						a = int64(o.Uint32(d))
					case 9, 10:
						a = int64(int32(o.Uint32(d)))
					default:
						a = int64(d[0])
					}
					v.ints = append(v.ints, a)
					num := float64(a)
					text := strconv.FormatInt(a, 10)
					if typ == 5 || typ == 10 {
						z = int64(o.Uint32(d[4:]))
						if typ == 10 {
							z = int64(int32(z))
						}
						num = float64(a) / float64(z)
						frac := fmt.Sprintf("%d/%d", a, z)
						if n == 1 {
							v.fraction = frac
						}
						if z != 1 {
							text = frac
							if z != 0 {
								text += " (" + exifNumber(num, 4) + ")"
							}
						}
					}
					v.nums = append(v.nums, num)
					parts = append(parts, text)
				}
				v.text = strings.Join(parts, ", ")
			}
			if group == "ifd0" && (tag == 0x8769 || tag == 0x8825) && len(v.ints) == 1 {
				g := "exif"
				if tag == 0x8825 {
					g = "gps"
				}
				walk(v.ints[0], g, depth+1)
				continue
			}
			if group == "gps" {
				gps[tag] = v
			}
			records = append(records, record{tag, group, v})
		}
	}
	walk(int64(o.Uint32(h[4:])), "ifd0", 0)
	coordinate := func(tag, ref uint16, maximum float64, positive, negative string) (float64, bool) {
		v := gps[tag].nums
		dir := strings.ToUpper(strings.TrimSpace(gps[ref].text))
		if len(v) < 3 || dir != positive && dir != negative {
			return 0, false
		}
		for _, x := range v[:3] {
			if math.IsNaN(x) || math.IsInf(x, 0) || x < 0 {
				return 0, false
			}
		}
		if v[0] > maximum || v[1] >= 60 || v[2] >= 60 || v[0] == maximum && (v[1] != 0 || v[2] != 0) {
			return 0, false
		}
		x := v[0] + v[1]/60 + v[2]/3600
		if dir == negative {
			x = -x
		}
		return x, true
	}
	lat, latOK := coordinate(2, 1, 90, "N", "S")
	lon, lonOK := coordinate(4, 3, 180, "E", "W")
	var coords *exifGPS
	if latOK && lonOK {
		coords = &exifGPS{lat, lon}
	}
	for _, r := range records {
		if len(entries) >= 80 {
			break
		}
		def := exifTags[r.group][r.tag]
		if def.category == "Internal" {
			continue
		}
		if def.label == "" {
			cat := "Image"
			if r.group == "exif" {
				cat = "Capture"
			} else if r.group == "gps" {
				cat = "GPS"
			}
			def = exifTag{fmt.Sprintf("Tag 0x%04X", r.tag), cat}
		}
		v := r.value
		text := v.text
		num := v.num()
		finite := !math.IsNaN(num) && !math.IsInf(num, 0)
		switch r.tag {
		case 0x0112:
			if n := int(num); finite && n >= 1 && n <= 8 {
				text = []string{"Normal", "Mirrored horizontally", "Rotated 180°", "Mirrored vertically", "Mirrored horizontally, rotated 270°", "Rotated 90° clockwise", "Mirrored horizontally, rotated 90° clockwise", "Rotated 270° clockwise"}[n-1]
			}
		case 0x829a:
			if v.fraction != "" {
				text = v.fraction
			}
			text += " s"
		case 0x829d:
			if finite {
				text = "f/" + exifNumber(num, 2)
			}
		case 0x8827:
			text = "ISO " + text
		case 0x8822, 0x0128, 0xa402, 0xa403, 0x9207:
			choices := map[uint16]map[int]string{
				0x8822: {0: "Not defined", 1: "Manual", 2: "Normal program", 3: "Aperture priority", 4: "Shutter priority", 5: "Creative program", 6: "Action program", 7: "Portrait mode", 8: "Landscape mode"},
				0x0128: {1: "No absolute unit", 2: "Inches", 3: "Centimeters"},
				0xa402: {0: "Auto exposure", 1: "Manual exposure", 2: "Auto bracket"},
				0xa403: {0: "Auto white balance", 1: "Manual white balance"},
				0x9207: {0: "Unknown", 1: "Average", 2: "Center-weighted average", 3: "Spot", 4: "Multi-spot", 5: "Pattern", 6: "Partial"},
			}
			if finite && num == math.Trunc(num) {
				if label := choices[r.tag][int(num)]; label != "" {
					text = label
				}
			}
		case 0x920a:
			if finite {
				text = exifNumber(num, 2) + " mm"
			}
		case 0xa405:
			text += " mm"
		case 0x9204:
			if finite {
				text = fmt.Sprintf("%+g EV", math.Round(num*100)/100)
			}
		case 0x9000:
			var raw []byte
			for _, x := range v.ints {
				raw = append(raw, byte(x))
			}
			text = strings.ReplaceAll(string(raw), "\x00", "")
		case 0x9209:
			if finite && int64(num)&1 != 0 {
				text = "Flash fired"
			} else {
				text = "No flash"
			}
		case 0xa001:
			if num == 1 {
				text = "sRGB"
			} else if num == 65535 {
				text = "Uncalibrated"
			}
		}
		if r.group == "gps" && (r.tag == 2 || r.tag == 4) && len(v.nums) >= 3 {
			ref := uint16(1)
			decimal, ok := lat, latOK
			if r.tag == 4 {
				ref = 3
				decimal, ok = lon, lonOK
			}
			if ok {
				text = fmt.Sprintf("%g° %g′ %s″ %s (%.6f°)", v.nums[0], v.nums[1], exifNumber(v.nums[2], 2), gps[ref].text, decimal)
			}
		}
		if r.group == "gps" && r.tag == 6 && finite {
			if gps[5].num() == 1 {
				num = -num
			}
			text = fmt.Sprintf("%.2f m", num)
		}
		if text != "" {
			entries = append(entries, exifEntry{def.label, def.category, text})
		}
	}
	return entries, coords
}
func (s *uploadStore) hostedExif(source string) (exifInfo, int, error) {
	r, status, err := s.openOperationHostedSource(source, s.config.maxUploadSize)
	if err != nil {
		return exifInfo{}, status, err
	}
	defer r.Close()
	return inspectExif(r.(io.ReadSeeker), filepath.Ext(source)), 0, nil
}
func (s *uploadStore) attachExif(result *uploadResult) {
	if result.Kind != "image" {
		return
	}
	info, _, err := s.hostedExif(result.Path)
	if err != nil {
		info = exifInfo{Status: "error", Entries: []exifEntry{}}
	}
	result.Exif = &info
}
func (s *uploadStore) handleMediaExif(w http.ResponseWriter, r *http.Request) {
	info, status, err := s.hostedExif(r.URL.Query().Get("source"))
	if err != nil {
		writeAPIError(w, status, err.Error())
		return
	}
	writeJSON(w, 200, info)
}
