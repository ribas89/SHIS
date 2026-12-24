package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image/png"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Limit simultaneous decoders independently of the hosted-media RAM budget.
var mediaOperationSlots = make(chan struct{}, 2)

// Retain only a bounded prefix of decoder diagnostics for server-side logging.
const mediaDiagnosticLimit = 4096

type mediaDiagnosticBuffer struct {
	bytes.Buffer
	truncated bool
}

func (b *mediaDiagnosticBuffer) Write(p []byte) (int, error) {
	n := len(p)
	remaining := mediaDiagnosticLimit - b.Len()
	if len(p) > remaining {
		p = p[:remaining]
		b.truncated = true
	}
	_, _ = b.Buffer.Write(p)
	return n, nil
}

func (b *mediaDiagnosticBuffer) message(dir string) string {
	text := strings.TrimSpace(strings.ReplaceAll(b.String(), dir, "<processing-dir>"))
	if b.truncated {
		text += " [truncated]"
	}
	return text
}

func (s *uploadStore) handleStripExif(w http.ResponseWriter, r *http.Request) {
	s.handleMediaOperation(w, r, false)
}
func (s *uploadStore) handleExtractFrame(w http.ResponseWriter, r *http.Request) {
	s.handleMediaOperation(w, r, true)
}

// Only accept original file bytes or a strictly validated existing local media path.
// Never fetch a URL or pass user-controlled filenames to an external decoder.
func (s *uploadStore) operationSource(w http.ResponseWriter, r *http.Request, limit int64) (io.ReadCloser, int, error) {
	if source := r.URL.Query().Get("source"); source != "" {
		return s.openOperationHostedSource(source, limit)
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit+(1<<20))
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, 400, errors.New("expected multipart file or hosted media source")
	}
	part, err := reader.NextPart()
	if err != nil {
		return nil, 400, errors.New("missing media file")
	}
	if part.FormName() != "file" || part.FileName() == "" {
		part.Close()
		return nil, 400, errors.New("expected file field")
	}
	return part, 0, nil
}

func (s *uploadStore) openOperationHostedSource(source string, limit int64) (io.ReadCloser, int, error) {
	name := strings.TrimPrefix(source, "/media/")
	if source != "/media/"+name || !mediaFilenamePattern.MatchString(name) {
		return nil, 400, errors.New("invalid hosted media path")
	}
	if s.config.backend == "memory" {
		s.mu.Lock()
		item := s.memory[name]
		if item == nil || !time.Now().Before(item.expiresAt) {
			s.mu.Unlock()
			return nil, 404, errors.New("hosted media has expired")
		}
		if item.size > limit {
			s.mu.Unlock()
			return nil, 413, errUploadTooLarge
		}
		item.readers++
		s.mu.Unlock()
		return &operationReader{ReadSeeker: &memoryChunkReadSeeker{chunks: item.chunks, size: item.size}, close: func() { s.releaseMemoryReader(name, item) }}, 0, nil
	}
	f, err := os.Open(filepath.Join(s.config.dir, name))
	if err != nil {
		return nil, 404, errors.New("hosted media has expired")
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !time.Now().Before(info.ModTime().Add(s.config.ttl)) {
		f.Close()
		return nil, 404, errors.New("hosted media has expired")
	}
	if info.Size() > limit {
		f.Close()
		return nil, 413, errUploadTooLarge
	}
	return f, 0, nil
}

type operationReader struct {
	io.ReadSeeker
	close func()
}

func (r *operationReader) Close() error { r.close(); return nil }

func (s *uploadStore) handleMediaOperation(w http.ResponseWriter, r *http.Request, frame bool) {
	kind := r.URL.Query().Get("kind")
	limit := s.config.maxUploadSize
	var timestamp float64
	var index int
	var err error
	if frame {
		switch kind {
		case "video":
			limit = s.config.maxVideoSize
			timestamp, err = strconv.ParseFloat(r.URL.Query().Get("time"), 64)
			if err != nil || math.IsNaN(timestamp) || math.IsInf(timestamp, 0) || timestamp < 0 {
				writeAPIError(w, 400, "invalid frame timestamp")
				return
			}
		case "animation":
			index, err = strconv.Atoi(r.URL.Query().Get("index"))
			if err != nil || index < 0 || index >= 1000 {
				writeAPIError(w, 400, "invalid animation frame index (0–999)")
				return
			}
		default:
			writeAPIError(w, 400, "invalid frame kind")
			return
		}
	}
	select {
	case mediaOperationSlots <- struct{}{}:
		defer func() { <-mediaOperationSlots }()
	default:
		writeAPIError(w, 503, "media processor is busy; try again")
		return
	}
	src, status, err := s.operationSource(w, r, limit)
	if err != nil {
		writeAPIError(w, status, err.Error())
		return
	}
	defer src.Close()
	dir, err := os.MkdirTemp("", "shis-operation-*")
	if err != nil {
		writeAPIError(w, 500, "could not prepare media processing")
		return
	}
	defer os.RemoveAll(dir)
	input := filepath.Join(dir, "input")
	f, err := os.Create(input)
	if err != nil {
		writeAPIError(w, 500, "could not prepare media input")
		return
	}
	n, err := io.Copy(f, io.LimitReader(src, limit+1))
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		writeAPIError(w, uploadErrorStatus(err), "could not read media input")
		return
	}
	if n > limit {
		writeAPIError(w, 413, errUploadTooLarge.Error())
		return
	}
	header := make([]byte, 512)
	f, err = os.Open(input)
	if err != nil {
		writeAPIError(w, 500, "could not read media input")
		return
	}
	nHeader, _ := io.ReadFull(f, header)
	f.Close()
	header = header[:nHeader]
	output := filepath.Join(dir, "output.png")
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	operation := "strip-exif"
	if frame {
		operation = "extract-frame"
	}
	var format string
	if frame && kind == "video" {
		_, ext := detectVideoFormat(header)
		format = ext
		demux := "mov"
		if ext == ".webm" {
			demux = "matroska"
		} else if ext == "" {
			writeAPIError(w, 400, "unsupported video format")
			return
		}
		cmd = exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-max_alloc", "134217728", "-threads", "1", "-ss", strconv.FormatFloat(timestamp, 'f', 6, 64), "-f", demux, "-i", input, "-map", "0:V:0", "-frames:v", "1", "-map_metadata", "-1", "-an", "-sn", "-dn", "-threads", "1", "-filter_threads", "1", "-c:v", "png", "-f", "image2", "-fs", strconv.FormatInt(s.config.maxUploadSize, 10), output)
	} else {
		_, ext := detectImageFormat(header)
		format = ext
		coders := map[string]string{".jpg": "jpeg", ".png": "png", ".gif": "gif", ".webp": "webp", ".bmp": "bmp", ".tif": "tiff", ".avif": "avif", ".heic": "heic"}
		coder := coders[ext]
		if coder == "" || (frame && ext != ".gif" && ext != ".webp") {
			writeAPIError(w, 400, "unsupported image format for this operation")
			return
		}
		args := []string{"-limit", "memory", "128MiB", "-limit", "map", "256MiB", "-limit", "disk", "512MiB", "-limit", "thread", "1", "-limit", "time", "40", "-limit", "list-length", "1000", "-limit", "width", "8192", "-limit", "height", "8192", "-limit", "area", "64MP"}
		if frame {
			args = append(args, coder+":"+input, "-coalesce", "(", "-clone", strconv.Itoa(index), ")", "-delete", "0--2")
		} else {
			args = append(args, coder+":"+input+"[0]", "-auto-orient")
		}
		args = append(args, "-strip", "-define", "png:exclude-chunks=all", "png:"+output)
		cmd = exec.CommandContext(ctx, "magick", args...)
	}
	// Decoder diagnostics are not sent to clients (may contain internal paths).
	cmd.Stdout = io.Discard
	var diagnostics mediaDiagnosticBuffer
	cmd.Stderr = &diagnostics
	processor := filepath.Base(cmd.Args[0])
	if err := cmd.Run(); err != nil {
		log.Printf("[MEDIA] operation=%s format=%s processor=%s inputBytes=%d error=%q stderr=%q", operation, format, processor, n, err, diagnostics.message(dir))
		switch {
		case ctx.Err() != nil:
			writeAPIError(w, 503, operation+": processing interrupted or timed out; see server logs")
		case errors.Is(err, exec.ErrNotFound):
			writeAPIError(w, 503, operation+": "+processor+" is unavailable; see server logs")
		default:
			writeAPIError(w, 422, operation+": "+processor+" could not process "+format+" media; see server logs")
		}
		return
	}
	out, err := os.Open(output)
	if err != nil {
		log.Printf("[MEDIA] operation=%s format=%s processor=%s produced no readable output: %q stderr=%q", operation, format, processor, strings.ReplaceAll(err.Error(), dir, "<processing-dir>"), diagnostics.message(dir))
		writeAPIError(w, 422, operation+": no output was produced; see server logs")
		return
	}
	defer out.Close()
	info, err := out.Stat()
	if err != nil || info.Size() > s.config.maxUploadSize {
		writeAPIError(w, 413, "processed image exceeds the configured size limit")
		return
	}
	if err = verifyOperationPNG(out); err != nil {
		log.Printf("[MEDIA] operation=%s format=%s PNG verification failed: %q", operation, format, err)
		writeAPIError(w, 422, operation+": processed PNG did not pass verification; see server logs")
		return
	}
	if _, err = out.Seek(0, io.SeekStart); err != nil {
		writeAPIError(w, 500, "could not read processed image")
		return
	}
	result, err := s.storeImageContext(r.Context(), out)
	if err != nil {
		writeAPIError(w, uploadErrorStatus(err), err.Error())
		return
	}
	s.attachExif(&result)
	writeJSON(w, 201, result)
}

// Verify the output is a valid bounded PNG and has no embedded EXIF or text metadata.
func verifyOperationPNG(f *os.File) error {
	cfg, err := png.DecodeConfig(f)
	if err != nil {
		return err
	}
	if cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 8192 || cfg.Height > 8192 || int64(cfg.Width)*int64(cfg.Height) > 64000000 {
		return errors.New("output dimensions exceed limit")
	}
	if _, err = f.Seek(8, io.SeekStart); err != nil {
		return err
	}
	for {
		var h [8]byte
		if _, err = io.ReadFull(f, h[:]); err != nil {
			return err
		}
		size := binary.BigEndian.Uint32(h[:4])
		typ := string(h[4:])
		if typ == "eXIf" || typ == "tEXt" || typ == "zTXt" || typ == "iTXt" {
			return fmt.Errorf("unexpected metadata chunk %s", typ)
		}
		if _, err = io.CopyN(io.Discard, f, int64(size)+4); err != nil {
			return err
		}
		if typ == "IEND" {
			break
		}
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	_, err = png.Decode(f)
	return err
}
