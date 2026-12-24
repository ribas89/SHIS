package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type uploadConfig struct {
	dir            string
	ttl            time.Duration
	maxUploadSize  int64
	maxVideoSize   int64
	backend        string
	memoryMaxBytes int64
	trustedHosts   trustedHosts
}

type memoryMedia struct {
	chunks      [][]byte
	size        int64
	allocated   int64
	contentType string
	expiresAt   time.Time
	readers     int
}

type animatedWebPCacheEntry struct {
	filename  string
	expiresAt time.Time
}

type uploadStore struct {
	config              uploadConfig
	client              *http.Client
	mu                  sync.Mutex
	memory              map[string]*memoryMedia
	memoryUsed          int64
	memoryReserved      int64
	animatedWebPCacheMu sync.Mutex
	animatedWebPCache   map[string]animatedWebPCacheEntry
}

const memoryChunkSize int64 = 64 * 1024

var errMemoryCapacity = errors.New("temporary memory storage is full; try again later or increase MEMORY_MAX_MB")
var (
	errImageConverterUnavailable = errors.New("animated WebP conversion is unavailable; install ImageMagick and libwebp-tools (dwebp) in the server image")
	errImageConversionTimeout    = errors.New("animated WebP conversion exceeded the server time limit")
	errAnimatedWebPTooLong       = errors.New("animated WebP is longer than the 30-second conversion limit")
	errAnimatedWebPTooManyFrames = errors.New("animated WebP exceeds the 360-frame conversion limit")
)

const (
	animatedWebPCacheVersion = "imagexpert-animated-webp-gif-v1"
	maxAnimatedWebPFrames    = 360
	maxAnimatedWebPDuration  = 30 * time.Second
	animatedWebPMaxDimension = 640
)

type uploadResult struct {
	ID          string    `json:"id"`
	Path        string    `json:"path"`
	ExpiresAt   time.Time `json:"expiresAt"`
	Kind        string    `json:"kind"`
	ContentType string    `json:"contentType"`
	Size        int64     `json:"size"`
	Name        string    `json:"name"`
	Exif        *exifInfo `json:"exif,omitempty"`
}

type apiError struct {
	Error string `json:"error"`
}

var mediaFilenamePattern = regexp.MustCompile(`^[a-f0-9]{32}\.(?:jpg|png|gif|webp|bmp|tif|avif|heic|mp4|webm|mov|m4v)$`)

func newUploadStore(config uploadConfig) (*uploadStore, error) {
	// An omitted backend preserves disk-mode behavior for direct callers/tests.
	if config.backend == "" {
		config.backend = "disk"
	}
	if config.backend != "memory" && config.backend != "disk" {
		return nil, errors.New("STORAGE_BACKEND must be either 'memory' or 'disk'")
	}
	if config.backend == "disk" && config.dir == "" {
		return nil, errors.New("UPLOAD_DIR cannot be empty when STORAGE_BACKEND=disk")
	}
	if config.ttl <= 0 {
		return nil, errors.New("UPLOAD_TTL_SECONDS must be greater than zero")
	}
	if config.maxUploadSize <= 0 {
		return nil, errors.New("MAX_UPLOAD_MB must be greater than zero")
	}
	if config.maxVideoSize <= 0 {
		config.maxVideoSize = config.maxUploadSize
	}
	if config.backend == "memory" && config.memoryMaxBytes <= 0 {
		return nil, errors.New("MEMORY_MAX_MB must be greater than zero when STORAGE_BACKEND=memory")
	}
	if config.backend == "disk" {
		if err := os.MkdirAll(config.dir, 0o750); err != nil {
			return nil, fmt.Errorf("create upload directory: %w", err)
		}
	}
	store := &uploadStore{
		config:            config,
		client:            newSafeMediaClient(config.trustedHosts),
		animatedWebPCache: make(map[string]animatedWebPCacheEntry),
	}
	if config.backend == "disk" {
		if err := os.MkdirAll(store.animatedWebPCacheDir(), 0o700); err != nil {
			return nil, fmt.Errorf("create animated WebP cache directory: %w", err)
		}
	}
	if config.backend == "memory" {
		store.memory = make(map[string]*memoryMedia)
	}
	return store, nil
}

func (s *uploadStore) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > s.config.maxUploadSize+(1<<20) {
		writeAPIError(w, http.StatusRequestEntityTooLarge, "Upload exceeds the configured size limit")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, s.config.maxUploadSize+(1<<20))
	reader, err := r.MultipartReader()
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, "Expected a multipart upload with a file field")
		return
	}
	part, err := reader.NextPart()
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, "No file was provided")
		return
	}
	defer part.Close()
	if part.FormName() != "file" || part.FileName() == "" {
		writeAPIError(w, http.StatusBadRequest, "The multipart field must be named 'file'")
		return
	}

	result, err := s.storeImageContext(r.Context(), part)
	if err != nil {
		writeAPIError(w, uploadErrorStatus(err), err.Error())
		return
	}
	s.attachExif(&result)
	writeJSON(w, http.StatusCreated, result)
}

func (s *uploadStore) handleImportURL(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		URL string `json:"url"`
	}
	decoder := json.NewDecoder(io.LimitReader(r.Body, 8*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&payload); err != nil {
		writeAPIError(w, http.StatusBadRequest, "Invalid JSON request")
		return
	}
	if len(payload.URL) == 0 || len(payload.URL) > 4096 {
		writeAPIError(w, http.StatusBadRequest, "Media URL must be between 1 and 4096 characters")
		return
	}
	parsed, err := url.ParseRequestURI(payload.URL)
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, "Invalid media URL")
		return
	}
	if err := s.config.trustedHosts.validateRemoteURL(r.Context(), parsed); err != nil {
		writeAPIError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, "Invalid media URL")
		return
	}
	// Ask for browser-playable raster images and video containers. The actual
	// format is always detected from the downloaded bytes, never this header.
	request.Header.Set("Accept", "application/vnd.apple.mpegurl,application/x-mpegURL,video/mp4,video/webm,video/quicktime,image/avif,image/webp,image/apng,image/gif,image/png,image/jpeg,image/x-icon,image/vnd.microsoft.icon,image/*;q=0.8,*/*;q=0.5")
	request.Header.Set("Accept-Encoding", "identity")
	request.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0")
	// Giphy's media CDN may apply hotlink checks to server-side downloads.
	if host := strings.ToLower(parsed.Hostname()); host == "giphy.com" || strings.HasSuffix(host, ".giphy.com") {
		request.Header.Set("Referer", "https://giphy.com/")
	}

	response, err := s.client.Do(request)
	if err != nil {
		writeAPIError(w, http.StatusBadGateway, "Could not download media from that URL: "+safeErrorText(err))
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		writeAPIError(w, http.StatusBadGateway, fmt.Sprintf("Media source returned HTTP %d", response.StatusCode))
		return
	}
	maxRemoteSize := s.config.maxUploadSize
	if s.config.maxVideoSize > maxRemoteSize {
		maxRemoteSize = s.config.maxVideoSize
	}
	if response.ContentLength > maxRemoteSize {
		writeAPIError(w, http.StatusRequestEntityTooLarge, "Remote media exceeds the configured size limit")
		return
	}

	// Peek at the file signature before choosing the image or video size limit.
	header := make([]byte, 512)
	n, readErr := io.ReadFull(response.Body, header)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		writeAPIError(w, http.StatusBadGateway, "Could not read the remote media: "+safeErrorText(readErr))
		return
	}
	header = header[:n]
	if len(header) == 0 {
		writeAPIError(w, http.StatusBadRequest, "The remote URL returned an empty file")
		return
	}
	source := io.MultiReader(bytes.NewReader(header), response.Body)

	var result uploadResult
	var storeErr error
	if isHLS(header) {
		base := parsed
		if response.Request != nil && response.Request.URL != nil {
			base = response.Request.URL
		}
		result, storeErr = s.importHLS(ctx, base, source)
	} else if _, extension := detectVideoFormat(header); extension != "" {
		if response.ContentLength > s.config.maxVideoSize {
			writeAPIError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("Remote video exceeds the %d MB video limit", s.config.maxVideoSize/(1024*1024)))
			return
		}
		result, storeErr = s.storeVideo(source)
	} else if _, extension := detectImageFormat(header); extension != "" {
		if response.ContentLength > s.config.maxUploadSize {
			writeAPIError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("Remote image exceeds the %d MB image limit", s.config.maxUploadSize/(1024*1024)))
			return
		}
		result, storeErr = s.storeImageContext(r.Context(), source)
	} else {
		remoteType := strings.TrimSpace(response.Header.Get("Content-Type"))
		if remoteType == "" {
			remoteType = "not provided"
		}
		writeAPIError(w, http.StatusBadRequest, "Downloaded content is not a supported image or video (remote Content-Type: "+remoteType+")")
		return
	}

	if storeErr != nil {
		message := "Downloaded media could not be stored: " + storeErr.Error()
		writeAPIError(w, uploadErrorStatus(storeErr), message)
		return
	}
	result.Name = remoteMediaDisplayName(parsed, result.Name)
	s.attachExif(&result)
	writeJSON(w, http.StatusCreated, result)
}

func (s *uploadStore) handleMedia(w http.ResponseWriter, r *http.Request) {
	filename := r.PathValue("file")
	if !mediaFilenamePattern.MatchString(filename) {
		http.NotFound(w, r)
		return
	}

	if s.config.backend == "memory" {
		s.handleMemoryMedia(w, r, filename)
		return
	}

	filePath := filepath.Join(s.config.dir, filename)
	info, err := os.Stat(filePath)
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	expiresAt := info.ModTime().Add(s.config.ttl)
	remaining := time.Until(expiresAt)
	if remaining <= 0 {
		_ = os.Remove(filePath)
		http.NotFound(w, r)
		return
	}

	contentType := mediaMIMEForExtension(filepath.Ext(filename))
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", "inline; filename=\""+filename+"\"")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeFile(w, r, filePath)
}

func (s *uploadStore) handleMemoryMedia(w http.ResponseWriter, r *http.Request, filename string) {
	now := time.Now()
	s.mu.Lock()
	item := s.memory[filename]
	if item == nil || !now.Before(item.expiresAt) {
		if item != nil && item.readers == 0 {
			s.deleteMemoryMediaLocked(filename, item)
		}
		s.mu.Unlock()
		http.NotFound(w, r)
		return
	}
	item.readers++
	s.mu.Unlock()

	defer s.releaseMemoryReader(filename, item)

	w.Header().Set("Content-Type", item.contentType)
	w.Header().Set("Content-Disposition", "inline; filename=\""+filename+"\"")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	reader := &memoryChunkReadSeeker{chunks: item.chunks, size: item.size}
	modTime := item.expiresAt.Add(-s.config.ttl)
	http.ServeContent(w, r, filename, modTime, reader)
}

// memoryChunkReadSeeker lets http.ServeContent satisfy byte-range requests
// without copying an entire in-memory video into a second large buffer.
type memoryChunkReadSeeker struct {
	chunks [][]byte
	size   int64
	offset int64
}

func (r *memoryChunkReadSeeker) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.offset >= r.size {
		return 0, io.EOF
	}
	remaining := int64(len(p))
	if available := r.size - r.offset; remaining > available {
		remaining = available
	}
	written := 0
	skip := r.offset
	for _, chunk := range r.chunks {
		if skip >= int64(len(chunk)) {
			skip -= int64(len(chunk))
			continue
		}
		n := copy(p[written:written+int(remaining)], chunk[int(skip):])
		written += n
		r.offset += int64(n)
		remaining -= int64(n)
		skip = 0
		if remaining == 0 {
			break
		}
	}
	if written == 0 {
		return 0, io.EOF
	}
	return written, nil
}

func (r *memoryChunkReadSeeker) Seek(offset int64, whence int) (int64, error) {
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = r.offset + offset
	case io.SeekEnd:
		next = r.size + offset
	default:
		return r.offset, errors.New("invalid seek whence")
	}
	if next < 0 {
		return r.offset, errors.New("negative seek offset")
	}
	r.offset = next
	return next, nil
}

func (s *uploadStore) releaseMemoryReader(filename string, item *memoryMedia) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if item.readers > 0 {
		item.readers--
	}
	if item.readers == 0 && !time.Now().Before(item.expiresAt) {
		s.deleteMemoryMediaLocked(filename, item)
	}
}

func (s *uploadStore) deleteMemoryMediaLocked(filename string, item *memoryMedia) {
	if current := s.memory[filename]; current != item {
		return
	}
	// Zero the backing chunks before releasing them so expired uploads are not
	// left containing media bytes in reusable Go heap memory.
	for _, chunk := range item.chunks {
		for i := range chunk {
			chunk[i] = 0
		}
	}
	delete(s.memory, filename)
	s.memoryUsed -= item.allocated
	if s.memoryUsed < 0 {
		s.memoryUsed = 0
	}
}

var errUploadTooLarge = errors.New("media exceeds the configured size limit")

func (s *uploadStore) storeImage(source io.Reader) (uploadResult, error) {
	return s.storeImageContext(context.Background(), source)
}

func (s *uploadStore) storeImageContext(ctx context.Context, source io.Reader) (uploadResult, error) {
	// WebP animation is inconsistently exposed by browser decoders. Normalize
	// animated WebP to GIF on the server so the existing GIF frame selector can
	// reliably display and capture every frame. Static WebP remains untouched.
	header := make([]byte, 512)
	n, readErr := io.ReadFull(source, header)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return uploadResult{}, fmt.Errorf("read image: %w", readErr)
	}
	header = header[:n]
	_, extension := detectImageFormat(header)
	if extension == ".ico" {
		return s.storeICOAsPNG(ctx, io.MultiReader(bytes.NewReader(header), source))
	}
	if extension != ".webp" {
		return s.storeMedia(io.MultiReader(bytes.NewReader(header), source), s.config.maxUploadSize, detectImageFormat, "image")
	}

	input, err := os.CreateTemp("", "imagexpert-webp-*.webp")
	if err != nil {
		return uploadResult{}, fmt.Errorf("prepare WebP inspection: %w", err)
	}
	inputPath := input.Name()
	defer os.Remove(inputPath)

	sourceHash := sha256.New()
	written, err := io.Copy(io.MultiWriter(input, sourceHash), io.LimitReader(io.MultiReader(bytes.NewReader(header), source), s.config.maxUploadSize+1))
	if err != nil {
		_ = input.Close()
		return uploadResult{}, fmt.Errorf("read WebP image: %w", err)
	}
	if written > s.config.maxUploadSize {
		_ = input.Close()
		return uploadResult{}, errUploadTooLarge
	}
	if written == 0 {
		_ = input.Close()
		return uploadResult{}, errors.New("empty image")
	}
	if err := input.Close(); err != nil {
		return uploadResult{}, fmt.Errorf("close WebP inspection file: %w", err)
	}

	animated, frameCount, duration, err := inspectAnimatedWebPFile(inputPath)
	if err != nil {
		return uploadResult{}, err
	}
	if !animated {
		staticWebP, err := os.Open(inputPath)
		if err != nil {
			return uploadResult{}, fmt.Errorf("reopen static WebP: %w", err)
		}
		defer staticWebP.Close()
		return s.storeMedia(staticWebP, s.config.maxUploadSize, detectImageFormat, "image")
	}
	if frameCount > maxAnimatedWebPFrames {
		return uploadResult{}, errAnimatedWebPTooManyFrames
	}
	if duration > maxAnimatedWebPDuration {
		return uploadResult{}, errAnimatedWebPTooLong
	}

	cacheKey := animatedWebPCacheKey(sourceHash.Sum(nil))
	// Serialize only animated-WebP normalization. This avoids two simultaneous
	// imports of the same asset running ImageMagick twice while leaving ordinary
	// image and video uploads concurrent.
	s.animatedWebPCacheMu.Lock()
	defer s.animatedWebPCacheMu.Unlock()
	if cached, ok := s.lookupAnimatedWebPCache(cacheKey); ok {
		return cached, nil
	}

	gifPath, err := convertAnimatedWebPToGIF(ctx, inputPath, s.config.maxUploadSize)
	if err != nil {
		return uploadResult{}, err
	}
	defer os.Remove(gifPath)

	gifFile, err := os.Open(gifPath)
	if err != nil {
		return uploadResult{}, fmt.Errorf("open converted GIF: %w", err)
	}
	defer gifFile.Close()
	return s.storeAnimatedWebPCacheResult(cacheKey, gifFile)
}

var (
	errICOConverterUnavailable = errors.New("ICO processing requires ImageMagick; use the supplied SHIS Docker image or install ImageMagick")
	errICOConversionTimeout    = errors.New("ICO conversion exceeded the server time limit")
)

// largestICOImageIndex validates the ICO directory and returns the index of
// the embedded image with the largest pixel area (bit depth breaks ties).
func largestICOImageIndex(path string, fileSize int64) (int, error) {
	file, err := os.Open(path)
	if err != nil {
		return -1, fmt.Errorf("open ICO file: %w", err)
	}
	defer file.Close()

	var header [6]byte
	if _, err := io.ReadFull(file, header[:]); err != nil {
		return -1, errors.New("invalid ICO directory header")
	}
	if binary.LittleEndian.Uint16(header[0:2]) != 0 || binary.LittleEndian.Uint16(header[2:4]) != 1 {
		return -1, errors.New("file is not a valid Windows icon")
	}
	count := int(binary.LittleEndian.Uint16(header[4:6]))
	if count < 1 || count > 256 {
		return -1, errors.New("ICO file contains an invalid number of icon images")
	}

	directoryEnd := int64(6 + count*16)
	if directoryEnd > fileSize {
		return -1, errors.New("ICO directory is truncated")
	}

	bestIndex := -1
	var bestArea uint64
	var bestDepth uint16
	for index := 0; index < count; index++ {
		var entry [16]byte
		offset := int64(6 + index*16)
		if _, err := file.ReadAt(entry[:], offset); err != nil {
			continue
		}
		width := uint64(entry[0])
		height := uint64(entry[1])
		if width == 0 {
			width = 256
		}
		if height == 0 {
			height = 256
		}
		resourceSize := uint64(binary.LittleEndian.Uint32(entry[8:12]))
		resourceOffset := uint64(binary.LittleEndian.Uint32(entry[12:16]))
		resourceEnd := resourceOffset + resourceSize
		if resourceSize == 0 || resourceOffset < uint64(directoryEnd) ||
			resourceEnd < resourceOffset || resourceEnd > uint64(fileSize) {
			continue
		}
		area := width * height
		depth := binary.LittleEndian.Uint16(entry[6:8])
		if bestIndex < 0 || area > bestArea || (area == bestArea && depth > bestDepth) {
			bestIndex = index
			bestArea = area
			bestDepth = depth
		}
	}
	if bestIndex < 0 {
		return -1, errors.New("ICO file does not contain a valid embedded image")
	}
	return bestIndex, nil
}

// storeICOAsPNG extracts the largest resolution embedded in an ICO file. The
// output is normalized to PNG so browsers and the rest of SHIS use the normal
// image pipeline regardless of whether the icon stores PNG or DIB resources.
func (s *uploadStore) storeICOAsPNG(parent context.Context, source io.Reader) (uploadResult, error) {
	input, err := os.CreateTemp("", "imagexpert-ico-*.ico")
	if err != nil {
		return uploadResult{}, fmt.Errorf("prepare ICO inspection: %w", err)
	}
	inputPath := input.Name()
	defer os.Remove(inputPath)

	written, err := io.Copy(input, io.LimitReader(source, s.config.maxUploadSize+1))
	if err != nil {
		_ = input.Close()
		return uploadResult{}, fmt.Errorf("read ICO image: %w", err)
	}
	if err := input.Close(); err != nil {
		return uploadResult{}, fmt.Errorf("close ICO inspection file: %w", err)
	}
	if written == 0 {
		return uploadResult{}, errors.New("empty ICO file")
	}
	if written > s.config.maxUploadSize {
		return uploadResult{}, errUploadTooLarge
	}

	index, err := largestICOImageIndex(inputPath, written)
	if err != nil {
		return uploadResult{}, err
	}
	magick, err := exec.LookPath("magick")
	if err != nil {
		return uploadResult{}, errICOConverterUnavailable
	}

	output, err := os.CreateTemp("", "imagexpert-ico-*.png")
	if err != nil {
		return uploadResult{}, fmt.Errorf("prepare converted ICO image: %w", err)
	}
	outputPath := output.Name()
	if err := output.Close(); err != nil {
		_ = os.Remove(outputPath)
		return uploadResult{}, fmt.Errorf("prepare converted ICO image: %w", err)
	}
	_ = os.Remove(outputPath)
	defer os.Remove(outputPath)

	if err := parent.Err(); err != nil {
		return uploadResult{}, err
	}
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	defer cancel()
	args := []string{
		"-limit", "memory", "128MiB",
		"-limit", "map", "256MiB",
		"-limit", "disk", "512MiB",
		"-limit", "thread", "1",
		"-limit", "time", "15",
		"-limit", "width", "8192",
		"-limit", "height", "8192",
		"-limit", "area", "40MP",
		inputPath + "[" + strconv.Itoa(index) + "]",
		"-strip",
		outputPath,
	}
	command := exec.CommandContext(ctx, magick, args...)
	command.Env = append(os.Environ(), "MAGICK_THREAD_LIMIT=1")
	combined, commandErr := command.CombinedOutput()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return uploadResult{}, errICOConversionTimeout
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return uploadResult{}, context.Canceled
	}
	if commandErr != nil {
		message := strings.TrimSpace(string(combined))
		if message == "" {
			message = commandErr.Error()
		}
		if len(message) > 180 {
			message = message[:180]
		}
		return uploadResult{}, fmt.Errorf("ImageMagick could not extract the largest ICO image: %s", message)
	}

	info, err := os.Stat(outputPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 8 {
		return uploadResult{}, errors.New("ImageMagick did not create a valid PNG from the ICO file")
	}
	if info.Size() > s.config.maxUploadSize {
		return uploadResult{}, errUploadTooLarge
	}
	pngFile, err := os.Open(outputPath)
	if err != nil {
		return uploadResult{}, fmt.Errorf("open converted ICO PNG: %w", err)
	}
	defer pngFile.Close()
	var signature [8]byte
	if _, err := io.ReadFull(pngFile, signature[:]); err != nil ||
		!bytes.Equal(signature[:], []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}) {
		return uploadResult{}, errors.New("ImageMagick output is not a valid PNG")
	}
	if _, err := pngFile.Seek(0, io.SeekStart); err != nil {
		return uploadResult{}, fmt.Errorf("rewind converted ICO PNG: %w", err)
	}
	return s.storeMedia(pngFile, s.config.maxUploadSize, detectImageFormat, "image")
}

func animatedWebPCacheKey(sourceDigest []byte) string {
	h := sha256.New()
	_, _ = io.WriteString(h, animatedWebPCacheVersion+":")
	_, _ = h.Write(sourceDigest)
	return hex.EncodeToString(h.Sum(nil))
}

func (s *uploadStore) animatedWebPCacheDir() string {
	return filepath.Join(s.config.dir, ".webp-cache")
}

func (s *uploadStore) animatedWebPCacheMetadataPath(cacheKey string) string {
	return filepath.Join(s.animatedWebPCacheDir(), cacheKey+".cache")
}

func (s *uploadStore) lookupAnimatedWebPCache(cacheKey string) (uploadResult, bool) {
	now := time.Now().UTC()
	if s.config.backend == "memory" {
		entry, ok := s.animatedWebPCache[cacheKey]
		if !ok || !now.Before(entry.expiresAt) {
			delete(s.animatedWebPCache, cacheKey)
			return uploadResult{}, false
		}
		s.mu.Lock()
		item := s.memory[entry.filename]
		if item == nil || !now.Before(item.expiresAt) {
			s.mu.Unlock()
			delete(s.animatedWebPCache, cacheKey)
			return uploadResult{}, false
		}
		item.expiresAt = now.Add(s.config.ttl)
		entry.expiresAt = item.expiresAt
		contentType, size := item.contentType, item.size
		s.mu.Unlock()
		s.animatedWebPCache[cacheKey] = entry
		return uploadResult{
			ID:   strings.TrimSuffix(entry.filename, filepath.Ext(entry.filename)),
			Path: "/media/" + entry.filename, ExpiresAt: entry.expiresAt,
			Kind: "image", ContentType: contentType, Size: size, Name: entry.filename,
		}, true
	}

	metadataPath := s.animatedWebPCacheMetadataPath(cacheKey)
	metadata, err := os.ReadFile(metadataPath)
	if err != nil {
		return uploadResult{}, false
	}
	filename := strings.TrimSpace(string(metadata))
	if !mediaFilenamePattern.MatchString(filename) || !strings.HasSuffix(filename, ".gif") {
		_ = os.Remove(metadataPath)
		return uploadResult{}, false
	}
	mediaPath := filepath.Join(s.config.dir, filename)
	info, err := os.Stat(mediaPath)
	if err != nil || !info.Mode().IsRegular() {
		_ = os.Remove(metadataPath)
		return uploadResult{}, false
	}
	expiresAt := info.ModTime().Add(s.config.ttl)
	if !now.Before(expiresAt) {
		_ = os.Remove(metadataPath)
		_ = os.Remove(mediaPath)
		return uploadResult{}, false
	}
	if err := os.Chtimes(mediaPath, now, now); err != nil {
		return uploadResult{}, false
	}
	_ = os.Chtimes(metadataPath, now, now)
	return uploadResult{
		ID:   strings.TrimSuffix(filename, filepath.Ext(filename)),
		Path: "/media/" + filename, ExpiresAt: now.Add(s.config.ttl),
		Kind: "image", ContentType: "image/gif", Size: info.Size(), Name: filename,
	}, true
}

func (s *uploadStore) storeAnimatedWebPCacheResult(cacheKey string, gif io.Reader) (uploadResult, error) {
	result, err := s.storeMedia(gif, s.config.maxUploadSize, detectImageFormat, "image")
	if err != nil {
		return uploadResult{}, err
	}
	if !strings.HasSuffix(result.Path, ".gif") {
		return uploadResult{}, errors.New("animated WebP conversion did not produce a GIF")
	}

	if s.config.backend == "memory" {
		s.animatedWebPCache[cacheKey] = animatedWebPCacheEntry{filename: result.Name, expiresAt: result.ExpiresAt}
		return result, nil
	}

	metadataPath := s.animatedWebPCacheMetadataPath(cacheKey)
	temporary, err := os.CreateTemp(s.animatedWebPCacheDir(), ".cache-*")
	if err != nil {
		return result, nil // The hosted GIF remains usable; caching is best-effort.
	}
	temporaryPath := temporary.Name()
	_, writeErr := io.WriteString(temporary, result.Name)
	if writeErr == nil {
		writeErr = temporary.Sync()
	}
	closeErr := temporary.Close()
	if writeErr == nil {
		writeErr = closeErr
	}
	if writeErr == nil {
		writeErr = os.Rename(temporaryPath, metadataPath)
	}
	if writeErr != nil {
		_ = os.Remove(temporaryPath)
		return result, nil // Do not fail a successful media import for a cache write.
	}
	return result, nil
}

func uploadErrorStatus(err error) int {
	switch {
	case errors.Is(err, errUploadTooLarge), isRequestTooLarge(err):
		return http.StatusRequestEntityTooLarge
	case errors.Is(err, errAnimatedWebPTooLong), errors.Is(err, errAnimatedWebPTooManyFrames):
		return http.StatusUnprocessableEntity
	case errors.Is(err, errMemoryCapacity), errors.Is(err, errImageConverterUnavailable),
		errors.Is(err, errImageConversionTimeout), errors.Is(err, errICOConverterUnavailable),
		errors.Is(err, errICOConversionTimeout):
		return http.StatusServiceUnavailable
	default:
		return http.StatusBadRequest
	}
}

// inspectAnimatedWebPFile walks the RIFF chunks instead of trusting the URL,
// MIME type, or just the VP8X header. ANIM/ANMF are the animation markers.
func inspectAnimatedWebPFile(path string) (bool, int, time.Duration, error) {
	file, err := os.Open(path)
	if err != nil {
		return false, 0, 0, fmt.Errorf("open WebP for animation inspection: %w", err)
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return false, 0, 0, fmt.Errorf("inspect WebP size: %w", err)
	}
	var riff [12]byte
	if _, err := file.ReadAt(riff[:], 0); err != nil {
		return false, 0, 0, errors.New("invalid WebP RIFF header")
	}
	if string(riff[:4]) != "RIFF" || string(riff[8:12]) != "WEBP" {
		return false, 0, 0, errors.New("invalid WebP RIFF container")
	}
	declaredEnd := int64(binary.LittleEndian.Uint32(riff[4:8])) + 8
	if declaredEnd < 12 || declaredEnd > info.Size() {
		return false, 0, 0, errors.New("invalid WebP RIFF length")
	}

	var frameCount int
	var duration time.Duration
	for offset := int64(12); offset+8 <= declaredEnd; {
		var chunk [8]byte
		if _, err := file.ReadAt(chunk[:], offset); err != nil {
			return false, 0, 0, errors.New("truncated WebP chunk header")
		}
		chunkType := string(chunk[:4])
		chunkSize := int64(binary.LittleEndian.Uint32(chunk[4:8]))
		dataStart := offset + 8
		dataEnd := dataStart + chunkSize
		if dataEnd < dataStart || dataEnd > declaredEnd {
			return false, 0, 0, errors.New("invalid WebP chunk length")
		}
		if chunkType == "ANMF" {
			if chunkSize < 16 {
				return false, 0, 0, errors.New("invalid animated WebP frame chunk")
			}
			var frameHeader [16]byte
			if _, err := file.ReadAt(frameHeader[:], dataStart); err != nil {
				return false, 0, 0, errors.New("truncated animated WebP frame")
			}
			frameDurationMs := uint32(frameHeader[12]) | uint32(frameHeader[13])<<8 | uint32(frameHeader[14])<<16
			duration += time.Duration(frameDurationMs) * time.Millisecond
			frameCount++
		}
		next := dataEnd + (chunkSize & 1)
		if next <= offset || next > declaredEnd {
			return false, 0, 0, errors.New("invalid WebP chunk alignment")
		}
		offset = next
	}
	return frameCount > 1, frameCount, duration, nil
}

// convertAnimatedWebPToGIF uses ImageMagick's WebP animation decoder and
// coalesces partial frame rectangles before producing a browser-friendly GIF.
func convertAnimatedWebPToGIF(parent context.Context, inputPath string, maxOutputBytes int64) (string, error) {
	magick, err := exec.LookPath("magick")
	if err != nil {
		return "", errImageConverterUnavailable
	}
	if _, err := exec.LookPath("dwebp"); err != nil {
		return "", errImageConverterUnavailable
	}
	output, err := os.CreateTemp("", "imagexpert-animated-*.gif")
	if err != nil {
		return "", fmt.Errorf("prepare GIF output: %w", err)
	}
	outputPath := output.Name()
	if err := output.Close(); err != nil {
		_ = os.Remove(outputPath)
		return "", fmt.Errorf("prepare GIF output: %w", err)
	}
	_ = os.Remove(outputPath)

	if err := parent.Err(); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(parent, 35*time.Second)
	defer cancel()
	args := []string{
		"-limit", "memory", "128MiB",
		"-limit", "map", "256MiB",
		"-limit", "disk", "512MiB",
		"-limit", "thread", "1",
		"-limit", "time", "30",
		"-limit", "list-length", fmt.Sprintf("%d", maxAnimatedWebPFrames),
		"-limit", "width", "8192",
		"-limit", "height", "8192",
		"-limit", "area", "40MP",
		inputPath,
		"-coalesce",
		"-resize", fmt.Sprintf("%dx%d>", animatedWebPMaxDimension, animatedWebPMaxDimension),
		"-strip",
		"-colors", "256",
		"-loop", "0",
		outputPath,
	}
	command := exec.CommandContext(ctx, magick, args...)
	command.Env = append(os.Environ(), "MAGICK_THREAD_LIMIT=1")
	combined, commandErr := command.CombinedOutput()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		_ = os.Remove(outputPath)
		return "", errImageConversionTimeout
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		_ = os.Remove(outputPath)
		return "", context.Canceled
	}
	if commandErr != nil {
		_ = os.Remove(outputPath)
		message := strings.TrimSpace(string(combined))
		if message == "" {
			message = commandErr.Error()
		}
		if len(message) > 180 {
			message = message[:180]
		}
		return "", fmt.Errorf("ImageMagick could not convert animated WebP: %s", message)
	}

	info, err := os.Stat(outputPath)
	if err != nil {
		_ = os.Remove(outputPath)
		return "", fmt.Errorf("ImageMagick did not create a GIF: %w", err)
	}
	if info.Size() <= 0 {
		_ = os.Remove(outputPath)
		return "", errors.New("ImageMagick created an empty GIF")
	}
	if info.Size() > maxOutputBytes {
		_ = os.Remove(outputPath)
		return "", errUploadTooLarge
	}
	gifFile, err := os.Open(outputPath)
	if err != nil {
		_ = os.Remove(outputPath)
		return "", fmt.Errorf("verify converted GIF: %w", err)
	}
	var signature [6]byte
	_, readErr := io.ReadFull(gifFile, signature[:])
	_ = gifFile.Close()
	if readErr != nil || (string(signature[:]) != "GIF87a" && string(signature[:]) != "GIF89a") {
		_ = os.Remove(outputPath)
		return "", errors.New("ImageMagick output is not a valid GIF")
	}
	return outputPath, nil
}

func (s *uploadStore) storeVideo(source io.Reader) (uploadResult, error) {
	return s.storeMedia(source, s.config.maxVideoSize, detectVideoFormat, "video")
}

func (s *uploadStore) storeMedia(source io.Reader, maxSize int64, detect func([]byte) (string, string), kind string) (uploadResult, error) {
	header := make([]byte, 512)
	n, readErr := io.ReadFull(source, header)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return uploadResult{}, fmt.Errorf("read %s: %w", kind, readErr)
	}
	header = header[:n]
	contentType, extension := detect(header)
	if extension == "" {
		return uploadResult{}, fmt.Errorf("file content is not a supported %s", kind)
	}

	if s.config.backend == "memory" {
		return s.storeMediaInMemory(header, source, contentType, extension, maxSize, kind)
	}
	return s.storeMediaOnDisk(header, source, contentType, extension, maxSize, kind)
}

func (s *uploadStore) storeMediaInMemory(header []byte, source io.Reader, contentType, extension string, maxSize int64, kind string) (uploadResult, error) {
	reader := io.MultiReader(bytes.NewReader(header), source)
	chunks := make([][]byte, 0, 1)
	var size int64
	var reserved int64
	committed := false
	defer func() {
		if !committed {
			for _, chunk := range chunks {
				for i := range chunk {
					chunk[i] = 0
				}
			}
			if reserved > 0 {
				s.releaseMemoryReservation(reserved)
			}
		}
	}()

	for {
		remaining := maxSize - size
		if remaining < 0 {
			return uploadResult{}, errUploadTooLarge
		}
		chunkCapacity := memoryChunkSize
		if remaining+1 < chunkCapacity {
			chunkCapacity = remaining + 1
		}
		if chunkCapacity < 1 {
			chunkCapacity = 1
		}
		if !s.reserveMemory(chunkCapacity) {
			return uploadResult{}, errMemoryCapacity
		}
		reserved += chunkCapacity

		chunk := make([]byte, int(chunkCapacity))
		n, err := io.ReadFull(reader, chunk)
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			for i := range chunk {
				chunk[i] = 0
			}
			return uploadResult{}, fmt.Errorf("read %s into memory: %w", kind, err)
		}
		if n == 0 {
			s.releaseMemoryReservation(chunkCapacity)
			reserved -= chunkCapacity
			break
		}

		chunks = append(chunks, chunk[:n])
		size += int64(n)
		if size > maxSize {
			return uploadResult{}, errUploadTooLarge
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			break
		}
	}

	if size == 0 {
		return uploadResult{}, errors.New("empty media")
	}

	id, err := randomMediaID()
	if err != nil {
		return uploadResult{}, err
	}
	now := time.Now().UTC()
	filename := id + extension
	item := &memoryMedia{
		chunks:      chunks,
		size:        size,
		allocated:   reserved,
		contentType: contentType,
		expiresAt:   now.Add(s.config.ttl),
	}

	s.mu.Lock()
	s.memoryReserved -= reserved
	s.memoryUsed += reserved
	s.memory[filename] = item
	s.mu.Unlock()
	committed = true
	reserved = 0

	return uploadResult{
		ID: id, Path: "/media/" + filename, ExpiresAt: item.expiresAt,
		Kind: kind, ContentType: contentType, Size: size, Name: filename,
	}, nil
}

func (s *uploadStore) storeMediaOnDisk(header []byte, source io.Reader, contentType, extension string, maxSize int64, kind string) (uploadResult, error) {
	temporary, err := os.CreateTemp(s.config.dir, ".upload-*")
	if err != nil {
		return uploadResult{}, fmt.Errorf("create temporary upload: %w", err)
	}
	temporaryPath := temporary.Name()
	keep := false
	defer func() {
		_ = temporary.Close()
		if !keep {
			_ = os.Remove(temporaryPath)
		}
	}()

	written, err := io.Copy(temporary, io.LimitReader(io.MultiReader(bytes.NewReader(header), source), maxSize+1))
	if err != nil {
		return uploadResult{}, fmt.Errorf("save %s: %w", kind, err)
	}
	if written > maxSize {
		return uploadResult{}, errUploadTooLarge
	}
	if written == 0 {
		return uploadResult{}, errors.New("empty media")
	}
	if err := temporary.Sync(); err != nil {
		return uploadResult{}, fmt.Errorf("sync %s: %w", kind, err)
	}
	if err := temporary.Close(); err != nil {
		return uploadResult{}, fmt.Errorf("close %s: %w", kind, err)
	}

	now := time.Now().UTC()
	if err := os.Chtimes(temporaryPath, now, now); err != nil {
		return uploadResult{}, fmt.Errorf("set media timestamp: %w", err)
	}
	id, err := randomMediaID()
	if err != nil {
		return uploadResult{}, err
	}
	filename := id + extension
	finalPath := filepath.Join(s.config.dir, filename)
	if err := os.Rename(temporaryPath, finalPath); err != nil {
		return uploadResult{}, fmt.Errorf("publish media: %w", err)
	}
	keep = true
	return uploadResult{
		ID: id, Path: "/media/" + filename, ExpiresAt: now.Add(s.config.ttl),
		Kind: kind, ContentType: contentType, Size: written, Name: filename,
	}, nil
}

func (s *uploadStore) reserveMemory(amount int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if amount <= 0 || s.memoryUsed+s.memoryReserved+amount > s.config.memoryMaxBytes {
		return false
	}
	s.memoryReserved += amount
	return true
}

func (s *uploadStore) releaseMemoryReservation(amount int64) {
	s.mu.Lock()
	s.memoryReserved -= amount
	if s.memoryReserved < 0 {
		s.memoryReserved = 0
	}
	s.mu.Unlock()
}

func (s *uploadStore) cleanupExpired() {
	if s.config.backend == "memory" {
		now := time.Now()
		s.mu.Lock()
		for filename, item := range s.memory {
			if !now.Before(item.expiresAt) && item.readers == 0 {
				s.deleteMemoryMediaLocked(filename, item)
			}
		}
		s.mu.Unlock()
		s.animatedWebPCacheMu.Lock()
		for key, entry := range s.animatedWebPCache {
			if !now.Before(entry.expiresAt) {
				delete(s.animatedWebPCache, key)
			}
		}
		s.animatedWebPCacheMu.Unlock()
		return
	}

	entries, err := os.ReadDir(s.config.dir)
	if err != nil {
		return
	}
	now := time.Now()
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		age := now.Sub(info.ModTime())
		if strings.HasPrefix(entry.Name(), ".upload-") {
			if age > time.Hour {
				_ = os.Remove(filepath.Join(s.config.dir, entry.Name()))
			}
			continue
		}
		if mediaFilenamePattern.MatchString(entry.Name()) && age > s.config.ttl {
			_ = os.Remove(filepath.Join(s.config.dir, entry.Name()))
		}
	}
	cacheEntries, err := os.ReadDir(s.animatedWebPCacheDir())
	if err != nil {
		return
	}
	for _, entry := range cacheEntries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err == nil && now.Sub(info.ModTime()) > s.config.ttl {
			_ = os.Remove(filepath.Join(s.animatedWebPCacheDir(), entry.Name()))
		}
	}
}

func (s *uploadStore) runCleanup(ctx context.Context) {
	s.cleanupExpired()
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.cleanupExpired()
		}
	}
}

func randomMediaID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(id[:]), nil
}

func detectImageFormat(header []byte) (string, string) {
	switch {
	case len(header) >= 6 && binary.LittleEndian.Uint16(header[:2]) == 0 &&
		binary.LittleEndian.Uint16(header[2:4]) == 1 &&
		binary.LittleEndian.Uint16(header[4:6]) > 0:
		return "image/x-icon", ".ico"
	case len(header) >= 3 && bytes.Equal(header[:3], []byte{0xff, 0xd8, 0xff}):
		return "image/jpeg", ".jpg"
	case len(header) >= 8 && bytes.Equal(header[:8], []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}):
		return "image/png", ".png"
	case len(header) >= 6 && (string(header[:6]) == "GIF87a" || string(header[:6]) == "GIF89a"):
		return "image/gif", ".gif"
	case len(header) >= 12 && string(header[:4]) == "RIFF" && string(header[8:12]) == "WEBP":
		return "image/webp", ".webp"
	case len(header) >= 2 && string(header[:2]) == "BM":
		return "image/bmp", ".bmp"
	case len(header) >= 4 && (bytes.Equal(header[:4], []byte{'I', 'I', 42, 0}) || bytes.Equal(header[:4], []byte{'M', 'M', 0, 42}) || bytes.Equal(header[:4], []byte{'I', 'I', 43, 0}) || bytes.Equal(header[:4], []byte{'M', 'M', 0, 43})):
		return "image/tiff", ".tif"
	case len(header) >= 12 && string(header[4:8]) == "ftyp":
		brand := string(header[8:12])
		switch brand {
		case "avif", "avis":
			return "image/avif", ".avif"
		case "heic", "heix", "hevc", "hevx", "mif1", "msf1":
			return "image/heic", ".heic"
		}
	}
	return "", ""
}

func detectVideoFormat(header []byte) (string, string) {
	switch {
	case len(header) >= 12 && string(header[4:8]) == "ftyp":
		brand := string(header[8:12])
		switch brand {
		case "qt  ":
			return "video/quicktime", ".mov"
		case "M4V ":
			return "video/mp4", ".m4v"
		case "3gp1", "3gp2", "3gp4", "3gp5", "3gp6":
			return "video/mp4", ".mp4"
		case "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "MSNV", "dash", "F4V ", "M4VH", "M4VP", "av01":
			return "video/mp4", ".mp4"
		}
	case len(header) >= 4 && bytes.Equal(header[:4], []byte{0x1a, 0x45, 0xdf, 0xa3}) && bytes.Contains(header, []byte("webm")):
		return "video/webm", ".webm"
	}
	return "", ""
}

func remoteMediaDisplayName(target *url.URL, fallback string) string {
	name := filepath.Base(target.Path)
	if name == "." || name == "/" || name == "" {
		return fallback
	}
	name = strings.TrimSpace(name)
	name = strings.Map(func(r rune) rune {
		if r < 32 || r == 127 || r == '/' || r == '\\' {
			return -1
		}
		return r
	}, name)
	if name == "" {
		return fallback
	}
	// The URL suffix may lie (for example, a video served from a .webp URL).
	// Keep the original base name but always use the extension detected from bytes.
	detectedExtension := filepath.Ext(fallback)
	if detectedExtension != "" {
		name = strings.TrimSuffix(name, filepath.Ext(name)) + detectedExtension
	}
	if len(name) > 120 {
		name = name[:120]
	}
	return name
}

func mediaMIMEForExtension(extension string) string {
	switch strings.ToLower(extension) {
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	}
	return imageMIMEForExtension(extension)
}

func imageMIMEForExtension(extension string) string {
	if value := mime.TypeByExtension(extension); value != "" {
		return value
	}
	switch strings.ToLower(extension) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".tif", ".tiff":
		return "image/tiff"
	case ".avif":
		return "image/avif"
	case ".heic":
		return "image/heic"
	default:
		return "application/octet-stream"
	}
}

func isRequestTooLarge(err error) bool {
	var maxBytesError *http.MaxBytesError
	return errors.As(err, &maxBytesError)
}

func writeAPIError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, apiError{Error: message})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func safeErrorText(err error) string {
	message := strings.TrimSpace(err.Error())
	if len(message) > 180 {
		message = message[:180]
	}
	return message
}

func newSafeMediaClient(hosts trustedHosts) *http.Client {
	transport := &http.Transport{
		DialContext:           hosts.safeMediaDialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 12 * time.Second,
		IdleConnTimeout:       20 * time.Second,
		MaxIdleConns:          4,
		MaxIdleConnsPerHost:   1,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   3 * time.Minute,
		CheckRedirect: func(request *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("too many redirects")
			}
			return hosts.validateRemoteURL(request.Context(), request.URL)
		},
	}
}

func (hosts trustedHosts) validateRemoteURL(ctx context.Context, target *url.URL) error {
	if target == nil || (target.Scheme != "http" && target.Scheme != "https") || target.Hostname() == "" || target.User != nil {
		return errors.New("only public HTTP and HTTPS media URLs are allowed")
	}
	port := target.Port()
	if port != "" && !((target.Scheme == "http" && port == "80") || (target.Scheme == "https" && port == "443")) {
		return errors.New("media URLs may only use standard HTTP or HTTPS ports")
	}
	host := strings.TrimSuffix(strings.TrimSpace(target.Hostname()), ".")
	ips, err := hosts.resolveMediaIPs(ctx, host)
	if err != nil {
		return err
	}
	if len(ips) == 0 {
		return errors.New("media host did not resolve to an allowed IP address")
	}
	return nil
}

func (hosts trustedHosts) safeMediaDialContext(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	if port != "80" && port != "443" {
		return nil, errors.New("only standard HTTP or HTTPS ports are allowed")
	}
	ips, err := hosts.resolveMediaIPs(ctx, strings.TrimSuffix(host, "."))
	if err != nil {
		return nil, err
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 15 * time.Second}
	var lastErr error
	for _, ip := range ips {
		connection, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if dialErr == nil {
			return connection, nil
		}
		lastErr = dialErr
	}
	if lastErr == nil {
		lastErr = errors.New("no allowed address available")
	}
	return nil, lastErr
}

func (hosts trustedHosts) resolveMediaIPs(ctx context.Context, host string) ([]net.IP, error) {
	if host == "" {
		return nil, errors.New("media URL has no hostname")
	}
	if parsed := net.ParseIP(host); parsed != nil {
		if !hosts.allowsIP(host, parsed) {
			return nil, errors.New("private, local, and reserved IP addresses are not allowed")
		}
		return []net.IP{parsed}, nil
	}
	resolved, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, errors.New("could not resolve media host")
	}
	ips := make([]net.IP, 0, len(resolved))
	for _, item := range resolved {
		if !hosts.allowsIP(host, item.IP) {
			return nil, errors.New("media host resolves to a private, local, or reserved IP address")
		}
		ips = append(ips, item.IP)
	}
	return ips, nil
}

func isPublicIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	address, err := netip.ParseAddr(ip.String())
	if err != nil {
		return false
	}
	address = address.Unmap()
	if !address.IsGlobalUnicast() || address.IsPrivate() || address.IsLoopback() || address.IsLinkLocalUnicast() || address.IsLinkLocalMulticast() || address.IsMulticast() || address.IsUnspecified() {
		return false
	}
	blocked := []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("198.18.0.0/15"),
		netip.MustParsePrefix("198.51.100.0/24"),
		netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("240.0.0.0/4"),
		netip.MustParsePrefix("64:ff9b::/96"),
		netip.MustParsePrefix("64:ff9b:1::/48"),
		netip.MustParsePrefix("100::/64"),
		netip.MustParsePrefix("2001::/23"),
		netip.MustParsePrefix("2001:db8::/32"),
		netip.MustParsePrefix("2002::/16"),
	}
	for _, prefix := range blocked {
		if prefix.Contains(address) {
			return false
		}
	}
	return true
}
