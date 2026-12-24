package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

const maxHLSPlaylist = 1 << 20
const maxHLSSegments = 2048

type hlsRange struct{ offset, length int64 }
type hlsResource struct {
	uri       string
	byteRange *hlsRange
}
type hlsSegment struct {
	resource      hlsResource
	init          *hlsResource
	duration      float64
	discontinuity bool
}

func isHLS(header []byte) bool {
	return bytes.HasPrefix(bytes.TrimSpace(header), []byte("#EXTM3U"))
}

// Parse a bounded, complete media playlist. Never forward remote playlist text to FFmpeg.
func parseHLSRange(value string, previous *hlsResource, uri string) (*hlsRange, error) {
	pieces := strings.Split(value, "@")
	if len(pieces) > 2 {
		return nil, errors.New("invalid HLS byte range")
	}
	length, err := strconv.ParseInt(pieces[0], 10, 64)
	if err != nil || length <= 0 {
		return nil, errors.New("invalid HLS byte range length")
	}
	var offset int64
	if len(pieces) == 2 {
		offset, err = strconv.ParseInt(pieces[1], 10, 64)
	} else if previous != nil && previous.uri == uri && previous.byteRange != nil {
		offset = previous.byteRange.offset + previous.byteRange.length
	} else {
		return nil, errors.New("HLS implicit byte range requires a preceding range of the same resource")
	}
	if err != nil || offset < 0 || offset > math.MaxInt64-length {
		return nil, errors.New("invalid HLS byte range offset")
	}
	return &hlsRange{offset, length}, nil
}

// Attribute lists allow quoted commas in URIs. Reject malformed or duplicate attributes.
func hlsAttributes(input string) (map[string]string, error) {
	out := map[string]string{}
	for input != "" {
		key, rest, ok := strings.Cut(input, "=")
		if !ok || key == "" || strings.ContainsAny(key, ",\" \t") {
			return nil, errors.New("invalid HLS attribute")
		}
		if _, exists := out[key]; exists {
			return nil, errors.New("duplicate HLS attribute")
		}
		var value string
		if strings.HasPrefix(rest, "\"") {
			end := strings.Index(rest[1:], "\"")
			if end < 0 {
				return nil, errors.New("unterminated HLS attribute")
			}
			end++
			value = rest[1:end]
			rest = rest[end+1:]
		} else {
			value, rest, _ = strings.Cut(rest, ",")
			if len(rest) > 0 {
				rest = "," + rest
			}
		}
		out[key] = value
		if rest == "" {
			break
		}
		if !strings.HasPrefix(rest, ",") || len(rest) == 1 {
			return nil, errors.New("invalid HLS attribute separator")
		}
		input = rest[1:]
	}
	return out, nil
}

func parseHLSPlaylist(data []byte) ([]hlsSegment, error) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 4096), maxHLSPlaylist)
	if !scanner.Scan() || strings.TrimSpace(scanner.Text()) != "#EXTM3U" {
		return nil, errors.New("invalid HLS playlist header")
	}
	var segments []hlsSegment
	var init, previous *hlsResource
	var duration float64
	var pendingDuration, end, discontinuity bool
	var rangeText string
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if end {
			return nil, errors.New("unexpected content after HLS ENDLIST")
		}
		switch {
		case line == "#EXT-X-ENDLIST":
			end = true
		case strings.HasPrefix(line, "#EXT-X-STREAM-INF:"), strings.HasPrefix(line, "#EXT-X-I-FRAME-STREAM-INF:"), strings.HasPrefix(line, "#EXT-X-MEDIA:"):
			return nil, errors.New("HLS master playlists are not supported; use a media playlist URL")
		case strings.HasPrefix(line, "#EXT-X-KEY:"):
			attrs, err := hlsAttributes(strings.TrimPrefix(line, "#EXT-X-KEY:"))
			if err != nil || attrs["METHOD"] != "NONE" {
				return nil, errors.New("encrypted HLS is not supported")
			}
		case strings.HasPrefix(line, "#EXT-X-MAP:"):
			attrs, err := hlsAttributes(strings.TrimPrefix(line, "#EXT-X-MAP:"))
			if err != nil || attrs["URI"] == "" {
				return nil, errors.New("invalid HLS initialization map")
			}
			resource := hlsResource{uri: attrs["URI"]}
			if v, ok := attrs["BYTERANGE"]; ok {
				resource.byteRange, err = parseHLSRange(v, nil, resource.uri)
				if err != nil {
					return nil, err
				}
			}
			init = &resource
		case strings.HasPrefix(line, "#EXTINF:"):
			if pendingDuration {
				return nil, errors.New("missing HLS segment URI")
			}
			value, _, _ := strings.Cut(strings.TrimPrefix(line, "#EXTINF:"), ",")
			var err error
			duration, err = strconv.ParseFloat(value, 64)
			if err != nil || math.IsNaN(duration) || math.IsInf(duration, 0) || duration <= 0 || duration > 86400 {
				return nil, errors.New("invalid HLS segment duration")
			}
			pendingDuration = true
		case strings.HasPrefix(line, "#EXT-X-BYTERANGE:"):
			if rangeText != "" {
				return nil, errors.New("duplicate HLS byte range")
			}
			rangeText = strings.TrimPrefix(line, "#EXT-X-BYTERANGE:")
			if rangeText == "" {
				return nil, errors.New("empty HLS byte range")
			}
		case line == "#EXT-X-DISCONTINUITY":
			discontinuity = true
		case strings.HasPrefix(line, "#EXT-X-GAP"), strings.HasPrefix(line, "#EXT-X-PART:"), strings.HasPrefix(line, "#EXT-X-SKIP:"), strings.HasPrefix(line, "#EXT-X-DEFINE:"):
			return nil, errors.New("unsupported HLS playlist feature")
		case strings.HasPrefix(line, "#"): // Other tags are not needed in our local playlist.
		default:
			if !pendingDuration || len(segments) >= maxHLSSegments {
				return nil, errors.New("invalid or excessive HLS segments")
			}
			resource := hlsResource{uri: line}
			if rangeText != "" {
				var err error
				resource.byteRange, err = parseHLSRange(rangeText, previous, line)
				if err != nil {
					return nil, err
				}
			}
			segments = append(segments, hlsSegment{resource, init, duration, discontinuity})
			previous = &resource
			pendingDuration = false
			rangeText = ""
			discontinuity = false
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if !end || pendingDuration || rangeText != "" || len(segments) == 0 {
		return nil, errors.New("HLS requires a complete, non-live media playlist with ENDLIST")
	}
	return segments, nil
}

// Every external resource is fetched using the same SSRF-protected client as normal imports.
func (s *uploadStore) downloadHLSResource(ctx context.Context, base *url.URL, resource hlsResource, destination string, budget int64) (int64, error) {
	target, err := base.Parse(resource.uri)
	if err != nil {
		return 0, errors.New("invalid HLS resource URL")
	}
	if err = s.config.trustedHosts.validateRemoteURL(ctx, target); err != nil {
		return 0, err
	}
	if budget <= 0 || (resource.byteRange != nil && resource.byteRange.length > budget) {
		return 0, errUploadTooLarge
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0")
	if r := resource.byteRange; r != nil {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", r.offset, r.offset+r.length-1))
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, errors.New("HLS resource download failed")
	}
	defer resp.Body.Close()
	if r := resource.byteRange; r != nil {
		expected := fmt.Sprintf("bytes %d-%d/", r.offset, r.offset+r.length-1)
		if resp.StatusCode != http.StatusPartialContent || !strings.HasPrefix(resp.Header.Get("Content-Range"), expected) {
			return 0, errors.New("HLS server did not honor the requested byte range")
		}
		budget = r.length
	} else if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("HLS resource returned HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > budget {
		return 0, errUploadTooLarge
	}
	f, err := os.Create(destination)
	if err != nil {
		return 0, err
	}
	n, copyErr := io.Copy(f, io.LimitReader(resp.Body, budget+1))
	closeErr := f.Close()
	if copyErr != nil {
		return 0, copyErr
	}
	if closeErr != nil {
		return 0, closeErr
	}
	if n > budget {
		return 0, errUploadTooLarge
	}
	if n == 0 || (resource.byteRange != nil && n != resource.byteRange.length) {
		return 0, errors.New("incomplete HLS resource")
	}
	return n, nil
}

func verifyHLSSegment(path string, fragmented, init bool) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var header [8]byte
	if _, err = io.ReadFull(f, header[:]); err != nil {
		return err
	}
	if fragmented {
		typ := string(header[4:])
		if (init && typ == "ftyp") || (!init && (typ == "styp" || typ == "moof" || typ == "sidx" || typ == "emsg" || typ == "prft" || typ == "free")) {
			return nil
		}
	} else if header[0] == 0x47 {
		return nil
	}
	return errors.New("HLS resource is not a supported fragmented MP4 or MPEG-TS segment")
}

func (s *uploadStore) importHLS(ctx context.Context, base *url.URL, source io.Reader) (uploadResult, error) {
	select {
	case mediaOperationSlots <- struct{}{}:
		defer func() { <-mediaOperationSlots }()
	default:
		return uploadResult{}, errors.New("media processor is busy; try again")
	}
	data, err := io.ReadAll(io.LimitReader(source, maxHLSPlaylist+1))
	if err != nil {
		return uploadResult{}, err
	}
	if len(data) > maxHLSPlaylist {
		return uploadResult{}, errors.New("HLS playlist exceeds 1 MiB")
	}
	segments, err := parseHLSPlaylist(data)
	if err != nil {
		return uploadResult{}, err
	}
	dir, err := os.MkdirTemp("", "shis-hls-*")
	if err != nil {
		return uploadResult{}, err
	}
	defer os.RemoveAll(dir)
	budget := s.config.maxVideoSize
	var playlist strings.Builder
	targetDuration := 1
	for _, seg := range segments {
		if v := int(math.Ceil(seg.duration)); v > targetDuration {
			targetDuration = v
		}
	}
	fmt.Fprintf(&playlist, "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:0\n", targetDuration)
	var previousMap *hlsResource
	for i, seg := range segments {
		if seg.discontinuity {
			playlist.WriteString("#EXT-X-DISCONTINUITY\n")
		}
		if seg.init != nil && seg.init != previousMap {
			name := fmt.Sprintf("init-%d.mp4", i)
			path := filepath.Join(dir, name)
			n, err := s.downloadHLSResource(ctx, base, *seg.init, path, budget)
			if err != nil {
				return uploadResult{}, fmt.Errorf("HLS initialization: %w", err)
			}
			budget -= n
			if err = verifyHLSSegment(path, true, true); err != nil {
				return uploadResult{}, err
			}
			fmt.Fprintf(&playlist, "#EXT-X-MAP:URI=\"%s\"\n", name)
			previousMap = seg.init
		}
		ext := "ts"
		if seg.init != nil {
			ext = "m4s"
		}
		name := fmt.Sprintf("segment-%d.%s", i, ext)
		path := filepath.Join(dir, name)
		n, err := s.downloadHLSResource(ctx, base, seg.resource, path, budget)
		if err != nil {
			return uploadResult{}, fmt.Errorf("HLS segment %d: %w", i+1, err)
		}
		budget -= n
		if err = verifyHLSSegment(path, seg.init != nil, false); err != nil {
			return uploadResult{}, err
		}
		fmt.Fprintf(&playlist, "#EXTINF:%.6f,\n%s\n", seg.duration, name)
	}
	playlist.WriteString("#EXT-X-ENDLIST\n")
	manifest := filepath.Join(dir, "local.m3u8")
	if err = os.WriteFile(manifest, []byte(playlist.String()), 0600); err != nil {
		return uploadResult{}, err
	}
	output := filepath.Join(dir, "output.mp4")
	// Remux only; no network access and no original manifest or URLs reach FFmpeg.
	cmd := exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-protocol_whitelist", "file", "-format_whitelist", "hls,mov,mpegts", "-allowed_extensions", "m4s,mp4,ts", "-max_alloc", "134217728", "-f", "hls", "-i", manifest, "-map", "0:V:0", "-map_metadata", "-1", "-an", "-sn", "-dn", "-c:v", "copy", "-movflags", "+faststart", "-f", "mp4", "-fs", strconv.FormatInt(s.config.maxVideoSize+1, 10), output)
	var diagnostics mediaDiagnosticBuffer
	cmd.Stderr = &diagnostics
	cmd.Stdout = io.Discard
	if err = cmd.Run(); err != nil {
		log.Printf("[MEDIA] operation=import-hls segments=%d error=%q stderr=%q", len(segments), err, diagnostics.message(dir))
		return uploadResult{}, errors.New("HLS remux failed; see server logs")
	}
	f, err := os.Open(output)
	if err != nil {
		return uploadResult{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return uploadResult{}, err
	}
	if info.Size() >= s.config.maxVideoSize {
		return uploadResult{}, errUploadTooLarge
	}
	result, err := s.storeVideo(f)
	if err == nil {
		log.Printf("[MEDIA] operation=import-hls segments=%d outputBytes=%d", len(segments), result.Size)
	}
	return result, err
}
