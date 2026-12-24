# GitHub repositories are now mirror only

Due to recent changes in GitHub's direction, development has migrated to: https://git.ribas89.co.uk/

Have a issue/question? https://link.ribas89.co.uk/ask


Thank you for your support ❤️!

<p align="center">
  <img src="frontend/assets/shis-logo.svg" alt="SHIS logo" width="150">
</p>

<h1 align="center">SHIS - Self-Hosted Image Search</h1>

<p align="center">
  Search for images across the web, extract frames from videos and animations, inspect and remove EXIF data.
</p>

## What can you do with SHIS?

SHIS gives you one place to inspect media, protect image privacy and prepare images for reverse image search.

- **Search the web for an image.** Send an image to multiple reverse-image-search engines, including Google Lens, Bing, Yandex, TinEye, SauceNAO, ASCII2D, IQDB, TraceMoe and PimEyes.
- **Inspect EXIF metadata.** See available camera details, timestamps, software information and other embedded metadata.
- **Visualize GPS information.** When an image contains GPS coordinates, view its location on a map.
- **Remove EXIF metadata.** Strip embedded metadata on the server and receive a cleaned image. Processing does not depend on the browser's image or canvas implementation.
- **Extract a frame from a video.** Select a moment from supported videos and use the extracted frame for reverse image search.
- **Choose a frame from an animation.** Browse GIF and animated WebP frames and extract the one you want to search.
- **Edit an image before searching.** Crop, rotate, flip and resize the image using the built-in image tools.
- **Import media from your device or a URL.** SHIS accepts local uploads and remote media links.

## Screenshots

![Screenshot 1](screenshots/screenshot-1.png)
![Screenshot 2](screenshots/screenshot-2.png)
![Screenshot 3](screenshots/screenshot-3.png)
![Screenshot 4](screenshots/screenshot-4.png)
![Screenshot 4](screenshots/screenshot-5.png)

## How it works

The browser handles the interface, preview and image-selection tools. **Uploaded or imported media is sent to the SHIS backend**, where it is inspected and temporarily stored.

SHIS serves the hosted media from its own `/media/` endpoint. Reverse-image-search engines receive that hosted URL, so they can retrieve the image themselves. This removes the need to depend on a separate image-hosting service.

```text
Your device or a media URL
          |
          v
     SHIS frontend
          |
          v
      Go backend
      |       |
      |       +--> Inspect or remove EXIF
      |       +--> Extract video / animation frames
      |       +--> Temporarily host the media
      |
      v
  Hosted media URL
          |
          v
 Reverse image-search engines
```

Media is temporary:

- The default storage backend keeps uploads in RAM.
- You can switch to disk storage if you want media written to a mounted directory.
- Hosted media is automatically removed after the configured retention period.
- The default upload lifetime is one hour.

The search engines must be able to access the hosted media URL. If SHIS is behind a reverse proxy, make sure the `/media/` route is reachable by the search engines.

## Supported media

**Images**

JPEG, PNG, GIF, WebP, BMP, TIFF, AVIF, HEIC and ICO.

**Animations**

- GIF frame selection and extraction.
- Animated WebP normalization and frame selection.

**Video**

- MP4, M4V, MOV and WebM.
- HLS media playlists (`.m3u8`)

## Reverse image-search engines

SHIS includes configuration for these engines:

| Engine | Search type |
|---|---|
| Google Lens | General and product search |
| Bing | General, product and text-context search |
| Yandex | General and similar images |
| TinEye | Exact matches |
| SauceNAO | Image source search |
| ASCII2D | Artwork search |
| IQDB | Similar artwork |
| IQDB Danbooru | Artwork search |
| IQDB Gelbooru | Artwork search |
| IQDB Sankaku | Artwork search |
| TraceMoe | Anime frame search |
| PimEyes | Face search (manual submission) |

## Quick start with Docker Compose

Create a `compose.yaml` with the following content:

```yaml
services:
  shis:
    image: ghcr.io/ribas89/shis:latest
    container_name: shis
    restart: unless-stopped
    ports:
      - "8787:8787"
    environment:
      APP_BIND_IP: "0.0.0.0"
      APP_PORT: "8787"

      # Temporary media storage: memory (default) or disk.
      STORAGE_BACKEND: "memory"
      UPLOAD_TTL_SECONDS: "3600"
      MAX_UPLOAD_MB: "25"
      MAX_VIDEO_MB: "50"
      MEMORY_MAX_MB: "64"

      # Optional: allow URL imports from these hosts and their subdomains.
      TRUSTED_HOSTS: ""

    volumes:
      # SHIS creates its default settings, language and engine files here.
      - ./config:/config

      # If STORAGE_BACKEND is "disk", also mount persistent media storage:
      # - ./uploads:/data/uploads
```

On first startup, SHIS creates the configuration files inside `./config`.

You can mount this directory to change default settings, languages and engine configurations.

### Using disk storage

The default is RAM-only storage. To write uploaded media to disk, change:

```yaml
STORAGE_BACKEND: "disk"
```

Then enable the media volume:

```yaml
volumes:
  - ./config:/config
  - ./uploads:/data/uploads
```

The configured upload lifetime still applies to disk-stored media.

## Environment variables

All variables are optional. The values below are the application defaults.

| Variable | Default | Description |
|---|---:|---|
| `APP_BIND_IP` | `0.0.0.0` | IP address the server listens on inside the container. |
| `APP_PORT` | `8787` | HTTP port. |
| `CONFIG_DIR` | `/config` | Directory containing settings, language and engine JSON files. |
| `STORAGE_BACKEND` | `memory` | Temporary media storage: `memory` or `disk`. |
| `UPLOAD_DIR` | `/data/uploads` | Media directory used when storage is set to `disk`. |
| `UPLOAD_TTL_SECONDS` | `3600` | How long hosted media is retained before automatic cleanup. Minimum: 60 seconds. |
| `MAX_UPLOAD_MB` | `25` | Maximum size of an uploaded image or other non-video file. |
| `MAX_VIDEO_MB` | `50` | Maximum size of an uploaded or imported video. |
| `MEMORY_MAX_MB` | `64` | Total media-memory budget when using `STORAGE_BACKEND=memory`. |
| `TRUSTED_HOSTS` | *(empty)* | Comma-separated hostnames allowed to resolve to private IP addresses during remote media imports. Each entry also trusts its subdomains. |

Example trusted hosts:

```dotenv
TRUSTED_HOSTS=example.com,media.example.net
```

Leave `TRUSTED_HOSTS` empty to allow public IP addresses only. Only add domains you control or explicitly trust.

## Configuration files

SHIS initializes its configuration on startup and keeps the validated configuration in memory. The files are stored under `CONFIG_DIR` ( `/config` in the Docker example):

```text
config/
├── default_settings.json
├── engines/
│   ├── ascii2d.json
│   ├── bing.json
│   ├── google.json
│   └── ...
└── languages/
    ├── en.json
    ├── es.json
    └── ...
```

- `default_settings.json` controls the initial interface defaults.
- `languages/` contains the language names and translation dictionaries.
- `engines/` contains the search-engine definitions and their settings.

Edit these files to customize the installation. Restart the container after changing them so SHIS reloads the configuration.

## Notes on privacy and hosting

- Media imported into SHIS is stored by your own SHIS server for processing and search-engine access.
- In RAM mode, media is lost when the container stops or restarts.
- In disk mode, media is written to `UPLOAD_DIR` and removed by the expiration cleanup.
- When you submit a search, the selected third-party search engine receives the hosted media URL. Its handling of that URL is governed by that provider's own policies.
- EXIF removal creates a cleaned output; it does not change the original source file on your device.
- Use HTTPS and appropriate access controls when exposing SHIS outside your private network.

## License

SHIS is distributed under the MIT License. See [LICENSE](LICENSE).
