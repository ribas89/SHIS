FROM golang:1.23-alpine AS builder

RUN apk add --no-cache ca-certificates

WORKDIR /src
COPY go.mod main.go uploads.go hls.go media_operations.go exif.go exif_bmff.go config.go trusted_hosts.go ./
COPY defaults ./defaults
COPY frontend ./frontend

RUN mkdir -p /out \
    && CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/imagexpert .

FROM alpine:3.21

RUN apk add --no-cache ca-certificates imagemagick libwebp-tools ffmpeg imagemagick-heic \
    && command -v magick >/dev/null \
    && command -v dwebp >/dev/null \
    && command -v ffmpeg >/dev/null \
    && addgroup -g 1000 -S app \
    && adduser -u 1000 -S -D -H -G app app \
    && mkdir -p /data/uploads /config \
    && chown -R app:app /data /config

COPY --from=builder --chown=1000:1000 /out/imagexpert /imagexpert

USER app:app
ENTRYPOINT ["/imagexpert"]
