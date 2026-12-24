package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
)

// HEIF/AVIF store EXIF as an ISO-BMFF metadata item, not a JPEG segment.
// Read only box headers, item tables and the bounded EXIF payload; never decode pixels.
type bmffBox struct {
	kind       string
	start, end int64
}

func bmffBoxes(r exifReader, start, end int64, visit func(bmffBox) error) error {
	for p, count := start, 0; p < end; count++ {
		if count >= 65536 || end-p < 8 {
			return fmt.Errorf("invalid BMFF box table")
		}
		h := r.at(p, 8)
		if h == nil {
			return fmt.Errorf("unreadable BMFF box")
		}
		n, header := uint64(binary.BigEndian.Uint32(h)), int64(8)
		if n == 1 {
			x := r.at(p+8, 8)
			if x == nil || end-p < 16 {
				return fmt.Errorf("invalid extended box size")
			}
			n = binary.BigEndian.Uint64(x)
			header = 16
		}
		if n == 0 {
			n = uint64(end - p)
		}
		if n < uint64(header) || n > uint64(end-p) {
			return fmt.Errorf("invalid BMFF box size")
		}
		b := bmffBox{string(h[4:]), p + header, p + int64(n)}
		if err := visit(b); err != nil {
			return err
		}
		p = b.end
	}
	return nil
}

type bmffCursor struct {
	r        exifReader
	pos, end int64
	bad      bool
}

func (c *bmffCursor) read(n int) []byte {
	if c.bad || n < 0 || int64(n) > c.end-c.pos {
		c.bad = true
		return nil
	}
	b := c.r.at(c.pos, n)
	if b == nil {
		c.bad = true
		return nil
	}
	c.pos += int64(n)
	return b
}
func (c *bmffCursor) uint(n int) uint64 {
	if n > 8 {
		c.bad = true
		return 0
	}
	var v uint64
	for _, b := range c.read(n) {
		v = v<<8 | uint64(b)
	}
	return v
}
func (c *bmffCursor) version() uint64 { return c.uint(4) >> 24 }

func inspectBMFFExif(r exifReader) (exifInfo, error) {
	none := exifInfo{Status: "none", Entries: []exifEntry{}}
	var meta bmffBox
	if err := bmffBoxes(r, 0, r.size, func(b bmffBox) error {
		if b.kind == "meta" {
			if meta.kind != "" {
				return fmt.Errorf("multiple top-level meta boxes")
			}
			meta = b
		}
		return nil
	}); err != nil {
		return none, err
	}
	if meta.kind == "" || meta.end-meta.start < 4 {
		return none, fmt.Errorf("missing HEIF metadata box")
	}
	if v := r.at(meta.start, 4); v == nil || v[0] != 0 {
		return none, fmt.Errorf("unsupported HEIF metadata box version")
	}
	var iinf, iloc, idat bmffBox
	if err := bmffBoxes(r, meta.start+4, meta.end, func(b bmffBox) error {
		switch b.kind {
		case "iinf":
			iinf = b
		case "iloc":
			iloc = b
		case "idat":
			idat = b
		}
		return nil
	}); err != nil {
		return none, err
	}
	if iinf.kind == "" {
		return none, fmt.Errorf("missing HEIF item information")
	}
	c := bmffCursor{r: r, pos: iinf.start, end: iinf.end}
	version := c.version()
	countSize := 2
	if version == 1 {
		countSize = 4
	} else if version != 0 {
		return none, fmt.Errorf("unsupported item information version")
	}
	count := c.uint(countSize)
	if c.bad || count > 65536 {
		return none, fmt.Errorf("invalid item information count")
	}
	ids := map[uint64]bool{}
	var actual uint64
	if err := bmffBoxes(r, c.pos, iinf.end, func(b bmffBox) error {
		if b.kind != "infe" {
			return nil
		}
		actual++
		x := bmffCursor{r: r, pos: b.start, end: b.end}
		v := x.version()
		idSize := 2
		if v == 3 {
			idSize = 4
		} else if v != 2 {
			return fmt.Errorf("unsupported HEIF item entry version")
		}
		id := x.uint(idSize)
		x.uint(2)
		typ := string(x.read(4))
		if x.bad {
			return fmt.Errorf("truncated HEIF item entry")
		}
		if typ == "Exif" {
			ids[id] = true
		}
		return nil
	}); err != nil {
		return none, err
	}
	if actual != count {
		return none, fmt.Errorf("HEIF item count mismatch")
	}
	if len(ids) == 0 {
		return none, nil
	}
	if iloc.kind == "" {
		return none, fmt.Errorf("missing HEIF item locations")
	}
	c = bmffCursor{r: r, pos: iloc.start, end: iloc.end}
	version = c.version()
	if version > 2 {
		return none, fmt.Errorf("unsupported item location version")
	}
	sizes := c.uint(2)
	osz, lsz, bsz, isz := int(sizes>>12), int(sizes>>8&15), int(sizes>>4&15), int(sizes&15)
	if version == 0 {
		isz = 0
	}
	for _, n := range []int{osz, lsz, bsz, isz} {
		if n > 8 {
			return none, fmt.Errorf("invalid item location field size")
		}
	}
	idSize := 2
	if version == 2 {
		idSize = 4
	}
	count = c.uint(idSize)
	if c.bad || count > 65536 {
		return none, fmt.Errorf("invalid item location count")
	}
	found := exifInfo{Status: "found", Entries: []exifEntry{}}
	located := map[uint64]bool{}
	const maxExifBytes = 4 << 20
	var totalBytes, totalExtents uint64
	for i := uint64(0); i < count; i++ {
		id := c.uint(idSize)
		method := uint64(0)
		if version > 0 {
			method = c.uint(2) & 15
		}
		ref := c.uint(2)
		base := c.uint(bsz)
		extents := c.uint(2)
		totalExtents += extents
		if totalExtents > 65536 {
			return none, fmt.Errorf("too many HEIF item extents")
		}
		if c.bad {
			return none, fmt.Errorf("truncated item location")
		}
		wanted := ids[id]
		var data []byte
		if wanted && (ref != 0 || method > 1 || method == 1 && idat.kind == "") {
			return none, fmt.Errorf("unsupported EXIF item storage")
		}
		for j := uint64(0); j < extents; j++ {
			if version > 0 {
				c.uint(isz)
			}
			off, n := c.uint(osz), c.uint(lsz)
			if c.bad {
				return none, fmt.Errorf("truncated item extent")
			}
			if !wanted {
				continue
			}
			start, end := int64(0), r.size
			if method == 1 {
				start, end = idat.start, idat.end
			}
			capacity := uint64(end - start)
			if base > capacity || off > capacity-base || n > capacity-base-off || n > maxExifBytes-totalBytes || n == 0 {
				return none, fmt.Errorf("invalid or oversized EXIF extent")
			}
			totalBytes += n
			p := start + int64(base+off)
			for n > 0 {
				take := n
				if take > 32768 {
					take = 32768
				}
				b := r.at(p, int(take))
				if b == nil {
					return none, fmt.Errorf("unreadable EXIF extent")
				}
				data = append(data, b...)
				p += int64(take)
				n -= take
			}
		}
		if !wanted {
			continue
		}
		if located[id] {
			return none, fmt.Errorf("duplicate EXIF item location")
		}
		located[id] = true
		if len(data) < 12 {
			return none, fmt.Errorf("truncated HEIF EXIF payload")
		}
		off := uint64(binary.BigEndian.Uint32(data[:4])) + 4
		if off > uint64(len(data)-8) {
			return none, fmt.Errorf("invalid HEIF TIFF offset")
		}
		tiff := data[off:]
		if !bytes.HasPrefix(tiff, []byte{'I', 'I', 42, 0}) && !bytes.HasPrefix(tiff, []byte{'M', 'M', 0, 42}) {
			return none, fmt.Errorf("invalid HEIF TIFF header")
		}
		entries, gps := parseExifTIFF(exifReader{bytes.NewReader(tiff), 0, int64(len(tiff))})
		found.Entries = append(found.Entries, entries...)
		if found.GPS == nil {
			found.GPS = gps
		}
	}
	if len(located) != len(ids) {
		return none, fmt.Errorf("missing EXIF item location")
	}
	return found, nil
}
