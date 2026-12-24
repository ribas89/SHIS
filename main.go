package main

import (
	"context"
	"embed"
	"errors"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path"
	"strconv"
	"strings"
	"syscall"
	"time"
)

//go:embed frontend
var embeddedFrontend embed.FS

const appVersion = "1.8.99"

func main() {
	bindIP := envOr("APP_BIND_IP", "0.0.0.0")
	port := envOr("APP_PORT", "8787")
	uploadDir := envOr("UPLOAD_DIR", "/data/uploads")
	storageBackend := strings.ToLower(envOr("STORAGE_BACKEND", "memory"))
	ttlSeconds := envIntOr("UPLOAD_TTL_SECONDS", 3600)
	maxUploadMB := envIntOr("MAX_UPLOAD_MB", 25)
	maxVideoMB := envIntOr("MAX_VIDEO_MB", 50)
	memoryMaxMB := envIntOr("MEMORY_MAX_MB", 64)
	hosts, err := parseTrustedHosts(os.Getenv("TRUSTED_HOSTS"))
	if err != nil {
		log.Fatalf("[CONFIG] %v", err)
	}
	if len(hosts) == 0 {
		log.Print("[CONFIG] Trusted media hosts: none (public IPs only)")
	} else {
		log.Printf("[CONFIG] Trusted media hosts (private IPs allowed): %s", strings.Join(hosts, ", "))
	}

	if net.ParseIP(bindIP) == nil {
		log.Fatalf("APP_BIND_IP must be an IP address; got %q", bindIP)
	}
	portNumber, err := strconv.Atoi(port)
	if err != nil || portNumber < 1 || portNumber > 65535 {
		log.Fatalf("APP_PORT must be between 1 and 65535; got %q", port)
	}
	if ttlSeconds < 60 {
		log.Fatalf("UPLOAD_TTL_SECONDS must be at least 60; got %d", ttlSeconds)
	}
	if maxUploadMB < 1 || maxUploadMB > 250 {
		log.Fatalf("MAX_UPLOAD_MB must be between 1 and 250; got %d", maxUploadMB)
	}
	if maxVideoMB < 1 || maxVideoMB > 500 {
		log.Fatalf("MAX_VIDEO_MB must be between 1 and 500; got %d", maxVideoMB)
	}
	if storageBackend != "memory" && storageBackend != "disk" {
		log.Fatalf("STORAGE_BACKEND must be 'memory' or 'disk'; got %q", storageBackend)
	}
	if memoryMaxMB < 1 || memoryMaxMB > 8192 {
		log.Fatalf("MEMORY_MAX_MB must be between 1 and 8192; got %d", memoryMaxMB)
	}

	frontend, err := fs.Sub(embeddedFrontend, "frontend")
	if err != nil {
		log.Fatalf("prepare embedded frontend: %v", err)
	}
	store, err := newUploadStore(uploadConfig{
		dir:            uploadDir,
		ttl:            time.Duration(ttlSeconds) * time.Second,
		maxUploadSize:  int64(maxUploadMB) * 1024 * 1024,
		maxVideoSize:   int64(maxVideoMB) * 1024 * 1024,
		backend:        storageBackend,
		memoryMaxBytes: int64(memoryMaxMB) * 1024 * 1024,
		trustedHosts:   hosts,
	})
	if err != nil {
		log.Fatalf("prepare upload storage: %v", err)
	}

	config, err := InitializeConfig(envOr("CONFIG_DIR", "/config"))
	if err != nil {
		log.Fatalf("[CONFIG] Initialization failed: %v", err)
	}

	addr := net.JoinHostPort(bindIP, port)
	server := &http.Server{
		Addr:              addr,
		Handler:           newHandler(frontend, store, config),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		WriteTimeout:      5 * time.Minute,
	}

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("listen on %s: %v", addr, err)
	}
	log.Printf("SHIS is serving its embedded frontend and upload API on http://%s", addr)
	if storageBackend == "memory" {
		log.Printf("Temporary media: RAM only (TTL %s, per-image maximum %d MB, total image-memory budget %d MB)", store.config.ttl, maxUploadMB, memoryMaxMB)
	} else {
		log.Printf("Temporary media: disk at %s (TTL %s, per-image maximum %d MB)", uploadDir, store.config.ttl, maxUploadMB)
	}

	shutdown := make(chan os.Signal, 1)
	signal.Notify(shutdown, os.Interrupt, syscall.SIGTERM)
	cleanupContext, stopCleanup := context.WithCancel(context.Background())
	go store.runCleanup(cleanupContext)
	go func() {
		<-shutdown
		stopCleanup()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			log.Printf("graceful shutdown: %v", err)
		}
	}()

	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("HTTP server: %v", err)
	}
}

func newHandler(frontend fs.FS, store *uploadStore, config *ConfigCache) http.Handler {
	mux := http.NewServeMux()
	if config != nil {
		mux.HandleFunc("GET /config/languages", config.languages.serve)
		mux.HandleFunc("GET /config/engines", config.engines.serve)
		mux.HandleFunc("GET /config/settings", config.settings.serve)
	}
	mux.HandleFunc("GET /api/version", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, struct {
			Version string `json:"version"`
		}{Version: appVersion})
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte("ok\n"))
	})
	if store != nil {
		mux.HandleFunc("POST /api/upload", store.handleUpload)
		mux.HandleFunc("POST /api/import-url", store.handleImportURL)
		mux.HandleFunc("GET /api/media-exif", store.handleMediaExif)
		mux.HandleFunc("POST /api/strip-exif", store.handleStripExif)
		mux.HandleFunc("POST /api/extract-frame", store.handleExtractFrame)
		mux.HandleFunc("GET /media/{file}", store.handleMedia)
	}
	mux.Handle("/", http.FileServer(http.FS(frontend)))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		w.Header().Set("X-Frame-Options", "DENY")

		if r.Method != http.MethodGet && r.Method != http.MethodHead && !(r.Method == http.MethodPost && (r.URL.Path == "/api/upload" || r.URL.Path == "/api/import-url" || r.URL.Path == "/api/strip-exif" || r.URL.Path == "/api/extract-frame")) {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}

		cleanPath := path.Clean("/" + r.URL.Path)
		if cleanPath != r.URL.Path && r.URL.Path != "/" {
			http.Redirect(w, r, cleanPath, http.StatusMovedPermanently)
			return
		}

		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		} else if r.URL.Path != "/healthz" && !strings.HasPrefix(r.URL.Path, "/media/") {
			w.Header().Set("Cache-Control", "no-cache")
		}

		switch strings.ToLower(path.Ext(r.URL.Path)) {
		case ".js", ".mjs":
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		case ".css":
			w.Header().Set("Content-Type", "text/css; charset=utf-8")
		case ".svg":
			w.Header().Set("Content-Type", "image/svg+xml")
		case ".json":
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
		default:
			if contentType := mime.TypeByExtension(path.Ext(r.URL.Path)); contentType != "" {
				w.Header().Set("Content-Type", contentType)
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func envOr(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func envIntOr(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		log.Fatalf("%s must be an integer; got %q", key, value)
	}
	return parsed
}
