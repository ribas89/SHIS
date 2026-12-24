import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const frontend = resolve(here, '..');
const html = readFileSync(resolve(frontend, 'index.html'), 'utf8');
const css = readFileSync(resolve(frontend, 'app.css'), 'utf8');
const accessibilityCss = readFileSync(resolve(frontend, 'accessibility.css'), 'utf8');
const app = readFileSync(resolve(frontend, 'app.js'), 'utf8');
const core = readFileSync(resolve(frontend, 'app-core.js'), 'utf8');
const languages = ['en', 'es'].map(locale => JSON.parse(readFileSync(resolve(frontend, '..', 'defaults', 'languages', `${locale}.json`), 'utf8')).translations);
const i18n = readFileSync(resolve(frontend, 'i18n.js'), 'utf8') + JSON.stringify(languages, null, 2);
const themeInit = readFileSync(resolve(frontend, 'theme-init.js'), 'utf8');

const main = readFileSync(resolve(frontend, '..', 'main.go'), 'utf8');

function cssRule(cssText, selector, last = false) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = [...cssText.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g'))];
    const match = last ? matches.at(-1) : matches[0];
    return match?.[1] || '';
}

function cssVariable(rule, name, fallback = null) {
    return rule.match(new RegExp(`--${name}\\s*:\\s*(#[0-9a-fA-F]{6})`))?.[1] || fallback;
}

function contrastRatio(foreground, background) {
    const luminance = (hex) => {
        const channels = [0, 2, 4].map((offset) => parseInt(hex.slice(1 + offset, 3 + offset), 16) / 255);
        const linear = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (lighter + 0.05) / (darker + 0.05);
}

test('loads Bootstrap and Bootstrap Icons only from local assets', () => {
    assert.match(html, /assets\/bootstrap\.min\.css/);
    assert.match(html, /assets\/bootstrap-icons\.min\.css/);
    assert.match(html, /assets\/bootstrap\.bundle\.min\.js/);
    assert.match(css, /font-family:\s*var\(--bs-font-sans-serif/);
    assert.ok(existsSync(resolve(frontend, 'assets/bootstrap.min.css')));
    assert.ok(existsSync(resolve(frontend, 'assets/bootstrap-icons.min.css')));
    assert.ok(existsSync(resolve(frontend, 'assets/bootstrap-icons.woff2')));
    assert.ok(existsSync(resolve(frontend, 'assets/bootstrap.bundle.min.js')));
    assert.doesNotMatch(html, /fonts\.googleapis\.com|cdn\.jsdelivr\.net|unpkg\.com/i);
});


test('hides feedback and sidebar in the empty state, and reveals them only when relevant', () => {
    assert.match(html, /class="preview-status-card" id="previewStatusCard" hidden/);
    assert.match(html, /<aside class="control-rail"[^>]*hidden>/);
    assert.match(html, /<section class="file-operations" id="fileOperations" hidden/);
    const controlRailIndex = html.indexOf('<aside class="control-rail"');
    const fileOperationsIndex = html.indexOf('id="fileOperations"');
    const enginePickerIndex = html.indexOf('id="enginePicker"');
    assert.ok(html.indexOf('id="previewStatusCard"') < html.indexOf('id="videoFrameControls"'));
    assert.ok(fileOperationsIndex > controlRailIndex && fileOperationsIndex < enginePickerIndex,
        'File operations should lead the right rail, above Search engines');
    assert.ok(html.indexOf('id="dropZone"') < html.indexOf('id="imageDataPanel"'));
    assert.match(app, /if \(fileOperations\) fileOperations\.hidden = !hasVisiblePreview \|\| isFrameSelectionOpen/);
    assert.match(app, /const shouldShowFeedback = Boolean\(frameFeedback\) \|\| \([\s\S]*?!isFrameSelectionOpen[\s\S]*?state !== 'empty'[\s\S]*?hasPersistentError[\s\S]*?hasPersistentNotice/);
    assert.match(app, /previewStatusCard\.hidden = !shouldShowFeedback/);
    assert.match(app, /uploadFeedback\.hidden = !shouldShowFeedback/);
    assert.match(app, /const isUnavailableImageState = !frameFeedback[\s\S]*?uploadState === 'failed'[\s\S]*?uploadState === 'expired'/);
    assert.match(app, /const hasSelectedImage = Boolean\(currentPreviewSource\) && !isUnavailableImageState/);
    assert.match(app, /const hasVisibleFileOperations = Boolean\(fileOperations && !fileOperations\.hidden\)/);
    assert.match(app, /const hasSidebarContent = !isFrameSelectionOpen && \(hasVisibleFileOperations \|\| hasVisibleImageControls \|\| hasSearchableImage\)/);
    assert.match(app, /if \(controlRail\) controlRail\.hidden = !hasSidebarContent/);
    assert.match(app, /mainContent\.classList\.toggle\('no-image', !hasSidebarContent\)/);
    assert.match(app, /const hasUsableImage = Boolean\(currentPreviewSource\)[\s\S]*?!\['failed', 'expired'\]\.includes\(currentUploadState\)/);
    assert.match(app, /const isUploadBusy = currentUploadState === 'uploading' \|\| currentUploadState === 'checking'/);
    assert.doesNotMatch(app, /tr\('action\.backToStart'\)/);
    assert.match(css, /\.main\.no-image\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)[^}]*grid-template-areas:\s*"intake"/s);
});

test('routes ICO files through server normalization and accepts ICO file pickers', () => {
    assert.match(html, /id="fileInput" accept="image\/\*,\.svg,\.ico,image\/svg\+xml,image\/x-icon/);
    assert.ok(app.includes('const isICO = /\\.ico$/i'));
    assert.match(app, /if \(isICO\)[\s\S]*?startCurrentUpload\(\{ file \}\)[\s\S]*?loadHostedImage\(uploaded\.url, uploaded, false\)/);
    assert.match(app, /Select ICO files individually so SHIS can extract their largest icon image/);
    assert.match(app, /state === 'failed' \|\| state === 'expired'/);
    assert.match(app, /currentUploadState === 'expired'/);
});

test('normalizes SVG uploads to PNG before the standard upload pipeline', () => {
    assert.match(app, /import \{ isSvgFile, rasterizeSvgFile \} from '\.\/modules\/svg-controller\.mjs'/);
    assert.match(app, /if \(isSvgFile\(file\)\)/);
    assert.match(app, /rasterizeSvgFile\(file, \{ maxDimension: Core\.MAX_IMAGE_DIMENSION \}\)/);
    assert.match(app, /loadImage\(await readFileAsDataUrl\(pngFile\), true, pngFile\)/);
    assert.match(app, /const preparedFile = isSvgFile\(file\)/);
    assert.match(html, /accept="image\/\*,\.svg,\.ico,image\/svg\+xml/);
    assert.ok(core.includes("&& !/\\.(?:ico|svg)$/i.test(file.name || '')"));
});

test('shows feedback descriptions only when they provide an action or explain an error', () => {
    assert.doesNotMatch(html, /class="drop-subtitle"|drop\.subtitle/);
    assert.match(html, /id="uploadFeedbackText" hidden/);
    assert.doesNotMatch(html, /stage\.emptyDescription|stage\.uploadingDescription|stage\.checkingDescription|stage\.readyDescription/);
    assert.ok(languages.some(dict => dict["stage.expiredDescription"] === "Upload the file again to continue."));
    assert.ok(languages.some(dict => dict["stage.failedDescription"] === "Check the file URL or try another file."));
    assert.ok(languages.some(dict => dict["stage.expiredDescription"] === "Vuelve a subir el archivo para continuar."));
    assert.ok(languages.some(dict => dict["stage.failedDescription"] === "Comprueba la URL del archivo o prueba con otro archivo."));
    assert.doesNotMatch(app, /uploadingPanelText/);
});

test('shows SHIS vector branding in the header and keeps live feedback above the preview', () => {
    assert.match(html, /class="logo header-brand"[^>]*aria-label="SHIS: Self-Hosted Image Search"/);
    assert.match(html, /class="logo-icon" src="\.\/assets\/shis-logo\.svg"/);
    assert.match(html, /<h1>SHIS<\/h1>/);
    assert.match(html, /class="brand-description">Self-Hosted Image Search<\/p>/);
    assert.ok(existsSync(resolve(frontend, 'assets/shis-logo.svg')));
    assert.match(html, /class="preview-status-card" id="previewStatusCard" hidden/);
    const previewCardStart = html.indexOf('class="preview-status-card"');
    const dropZoneStart = html.indexOf('<div class="drop-zone" id="dropZone"');
    const previewContainerStart = html.indexOf('<div class="preview-container">');
    const previewImageStart = html.indexOf('class="preview-image-wrap"', previewContainerStart);
    assert.ok(previewCardStart >= 0 && previewCardStart < dropZoneStart);
    assert.ok(dropZoneStart < previewContainerStart && previewContainerStart < previewImageStart);
    assert.doesNotMatch(html.slice(dropZoneStart, previewContainerStart), /preview-status-card/);
    assert.match(html, /class="workflow-stage" id="uploadFeedback"/);
    assert.match(html, /id="uploadFeedbackIcon"/);
    assert.match(html, /id="uploadFeedbackTitle"/);
    assert.match(html, /id="uploadFeedbackText"/);
    assert.match(html, /id="settingsBtn"/);
    assert.match(html, /data-i18n-aria-label="nav\.settings"/);
    assert.doesNotMatch(html, /<h1 class="visually-hidden">ImageXpert<\/h1>/);
    assert.doesNotMatch(html, /VISUAL SEARCH WORKSPACE|header-context|Image analysis/i);
    assert.doesNotMatch(html, /workspace-heading|workspace\.kicker|workspace\.title|workspace\.description/);
    assert.doesNotMatch(i18n, /workspace\.(?:kicker|title|description)/);
    assert.doesNotMatch(i18n, /drop\.subtitle|stage\.(?:empty|uploading|checking|ready)Description/);
});

test('routes success, warning and error messages into one persistent feedback card', () => {
    assert.match(app, /let persistentFeedbackError = ''/);
    assert.match(app, /let persistentFeedbackNotice = ''/);
    assert.match(app, /function setFeedbackMessage\(msg, _icon = '✓', err = false\)/);
    assert.match(app, /persistentFeedbackError = String\(msg\)/);
    assert.match(app, /persistentFeedbackNotice = String\(msg\)/);
    assert.match(app, /uploadFeedback\.setAttribute\('role', isFeedbackError \? 'alert' : 'status'\)/);
    assert.match(app, /uploadFeedback\.setAttribute\('aria-live', isFeedbackError \? 'assertive' : 'polite'\)/);
    assert.match(app, /uploadFeedbackText\.hidden = !feedbackDescription/);
    assert.doesNotMatch(app, /showToast\(|getElementById\('toast'\)|toastMessage|toastIcon/);
    assert.doesNotMatch(html, /id="toast"|class="toast"/);
    assert.doesNotMatch(css, /\.toast/);
    assert.ok(languages.some(dict => dict["feedback.errorTitle"] === "Operation failed"));
    assert.ok(languages.some(dict => dict["feedback.errorTitle"] === "La operación ha fallado"));
    assert.ok(languages.some(dict => dict["feedback.noticeTitle"] === "Update"));
    assert.ok(languages.some(dict => dict["feedback.noticeTitle"] === "Aviso"));
});

test('does not announce a GIF frame as uploading after the image may already be ready', () => {
    assert.match(app, /gif\.feedback\.selectedNotice/);
    assert.doesNotMatch(i18n, /selectedToast|selectedNotice[^\n]*Uploading image|selectedNotice[^\n]*Subiendo imagen/);
    assert.match(app, /setFeedbackMessage\(`Video frame at \$\{formatVideoTime\(timestamp\)\} selected\.`\)/);
});

test('removes the URL address bar and imports pasted or dropped URLs directly', () => {
    assert.doesNotMatch(html, /url-card|urlInput|urlUploadBtn|Paste image URL/);
    assert.match(html, /data-i18n="drop\.title">Paste or Drop an image or video<\/h2>/);
    assert.match(html, /id="pasteClipboardBtn"/);
    assert.match(app, /pasteClipboardBtn/);
    assert.doesNotMatch(app, /urlInput|urlUploadBtn/);
    assert.match(app, /function extractHttpUrl\(text\)/);
    assert.match(app, /void loadFromUrl\(url\)/);
    assert.match(app, /async function openHostedAnimatedImageForFrameSelection\(url, blob\)/);
    assert.match(app, /detectAnimatedImageFormat\(bytes\)/);
    assert.match(app, /return loadHostedImage\(uploaded\.url, uploaded\)/);
    assert.doesNotMatch(i18n, /url\.(?:heading|label|placeholder|upload)/);
    assert.doesNotMatch(i18n, /stage\.video(?:Title|Description)/);
});

test('keeps an explicit clipboard button and stacks the two intake buttons on mobile', () => {
    assert.doesNotMatch(html, /drop\.file|Drop a file/);
    assert.match(html, /data-i18n="drop\.title">Paste or Drop an image or video<\/h2>/);
    assert.match(html, /id="pasteClipboardBtn"/);
    assert.doesNotMatch(html, /clipboardPasteTarget|contenteditable="true"/);
    assert.match(css, /\.drop-title\s*\{[^}]*margin-bottom:\s*var\(--space-3\)/s);
    assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.drop-methods\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)[\s\S]*?width:\s*min\(100%,\s*18rem\)/);
    assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.drop-method\s*\{[^}]*width:\s*100%/);
});

test('supports direct image-or-URL clipboard reads from the Clipboard button', () => {
    assert.match(app, /async function readClipboardImageOrUrl\(\)/);
    assert.match(app, /navigator\.clipboard/);
    assert.match(app, /if \(typeof clipboard\.read === 'function'\)/);
    assert.match(app, /clipboard\.read\(\)/);
    assert.match(app, /if \(typeof clipboard\.readText === 'function'\)/);
    assert.match(app, /clipboard\.readText\(\)/);
    assert.match(app, /await loadFromFile\(file\)/);
    assert.match(app, /await loadFromUrl\(url\)/);
    assert.match(app, /pasteClipboardBtn\?\.addEventListener\('click', \(\) => \{\s*if \(canUseEmptyDropZone\(\)\) void readClipboardImageOrUrl\(\);/);
    assert.match(app, /pasteClipboardBtn/);
    assert.match(app, /document\.addEventListener\('paste'/);
    assert.doesNotMatch(app, /clipboardPasteTarget/);
});

test('opens a live camera, captures a JPEG and releases the camera stream', () => {
    assert.match(html, /<dialog[^>]*id="cameraDialog"/);
    assert.match(html, /id="cameraVideo"[^>]*autoplay[^>]*muted[^>]*playsinline/);
    assert.match(html, /id="cameraCaptureBtn"[^>]*disabled/);
    assert.doesNotMatch(html, /id="cameraInput"/);
    assert.match(app, /navigator\.mediaDevices\?\.getUserMedia/);
    assert.match(app, /facingMode:\s*\{\s*ideal:\s*'environment'\s*\}/);
    assert.match(app, /canvas\.toBlob\(resolve, 'image\/jpeg', 0\.92\)/);
    assert.match(app, /new File\(\[blob\], `shis-camera-/);
    assert.match(app, /cameraStream\.getTracks\(\)\.forEach\(\(track\) => track\.stop\(\)\)/);
    assert.match(app, /cameraDialog\?\.addEventListener\('close', stopCameraStream\)/);
    assert.match(app, /await loadFromFile\(photoFile\)/);
});

test('compacts the mobile header and joins the stacked workspace', () => {
    assert.match(css, /@media \(max-width: 640px\)[\s\S]*?\.header-middle\s*\{[^}]*padding:\s*\.25rem \.5rem/);
    assert.match(css, /@media \(max-width: 640px\)[\s\S]*?\.logo-icon\s*\{[^}]*width:\s*2rem/);
    assert.match(css, /@media \(max-width: 900px\)\s*\{\s*\.control-rail\s*\{[^}]*border-inline-start:\s*0[^}]*border-top:\s*\.0625rem solid var\(--border\)/s);
});

test('centers the camera dialog as a viewport-sized flex shell on mobile', () => {
    assert.match(css, /\.camera-dialog\[open\]\s*\{[\s\S]*?position:\s*fixed[\s\S]*?inset:\s*0[\s\S]*?display:\s*flex[\s\S]*?align-items:\s*center[\s\S]*?justify-content:\s*center/s);
    assert.match(css, /\.camera-dialog-content\s*\{[\s\S]*?width:\s*min\(42rem, 100%\)[\s\S]*?max-height:\s*calc\(100dvh - 2rem\)/s);
});

test('primes and confirms decoded video frames for Firefox mobile', () => {
    assert.match(app, /function hasDecodedVideoFrame\(video\)/);
    assert.match(app, /function waitForDecodedVideoFrame\(video, signal, timeoutMs = 15_000\)/);
    assert.match(app, /typeof video\.requestVideoFrameCallback === 'function'/);
    assert.match(app, /poll = setInterval\(checkReady, 100\)/);
    assert.match(app, /async function ensureVideoFrameDecoded\(video, signal, timeoutMs = 15_000\)/);
    assert.match(app, /async function primeVideoPreviewFrame\(file\)/);
    assert.match(app, /void primeVideoPreviewFrame\(file\)/);
    assert.match(app, /videoPreview\.onseeked = \(\) => \{[\s\S]*?void primeVideoPreviewFrame\(file\)/);
    assert.match(app, /await ensureVideoFrameDecoded\(videoPreview, null, 15_000\)/);
    assert.doesNotMatch(app, /ensureVideoFrameDecoded\(video, signal, 30_000\)/);
});

test('routes animated GIF and WebP URLs into frame selection based on file bytes', () => {
    const loadFromUrlStart = app.indexOf('async function loadFromUrl(url)');
    const loadFromUrlEnd = app.indexOf('function validateImageDimensions', loadFromUrlStart);
    assert.ok(loadFromUrlStart >= 0 && loadFromUrlEnd > loadFromUrlStart);
    const loadFromUrl = app.slice(loadFromUrlStart, loadFromUrlEnd);
    assert.match(app, /async function openHostedAnimatedImageForFrameSelection\(url, blob\)/);
    assert.match(app, /detectAnimatedImageFormat\(bytes\)/);
    assert.match(app, /async function openAnimatedImageFramePicker\(file, bytes = null\)/);
    assert.match(app, /new AnimatedWebPFrameDecoder\(data\)/);
    assert.match(app, /const response = await fetch\(src, \{ cache: 'no-store', credentials: 'same-origin' \}\)/);
    assert.match(loadFromUrl, /loadHostedImage\(uploaded\.url, uploaded\)/);
    const sharedLoader = app.slice(app.indexOf('async function loadHostedImage('), loadFromUrlStart);
    assert.ok(sharedLoader.indexOf('openHostedAnimatedImageForFrameSelection(source, blob)') < sharedLoader.indexOf('loadImage(source, false, media.blob, false, hostedResult, media)'));
    assert.match(loadFromUrl, /loadHostedImage\(sourceUrl\)/);
    assert.doesNotMatch(app, /pathname\.toLowerCase\(\)\.endsWith\('\.gif'\)/);
});

test('uses the feedback card as the only upload status surface', () => {
    assert.doesNotMatch(html, /uploadingPanel|uploading-panel/);
    assert.doesNotMatch(app, /uploadingPanel|uploading-panel/);
    assert.doesNotMatch(css, /uploading-panel|upload-progress-sweep/);
    assert.match(app, /dropZone\.setAttribute\('aria-busy', String\(isUploadBusy\)\)/);
    assert.match(app, /uploadFeedback\.setAttribute\('aria-busy', String\(isBusy\)\)/);
    assert.match(app, /uploadFeedback\.dataset\.state = feedbackState/);
    assert.match(app, /void loadFromUrl\(initialImageParameter\.value\)/);
    assert.doesNotMatch(i18n, /stage\.(?:empty|uploading|checking|ready)Description/);
});

test('removes browser provider management and retains dynamic language selection', () => {
    assert.doesNotMatch(html, /importEnginesBtn|exportEnginesBtn|undoEnginesBtn|customEngineSummary|engineManifestInput/);
    assert.doesNotMatch(app, /rs_custom_engines|rs_engines|installCustomEngineManifest/);
    assert.match(html, /<select class="locale-select" id="localeSelect" dir="ltr"><\/select>/);
    assert.match(app, /option.textContent = language.name/);
    assert.doesNotMatch(html, /source-manager|historyList|historySearch|diagnosticsList|copyDiagnosticsBtn|clearHistoryBtn/);
    assert.doesNotMatch(app, /saveHistoryData|renderHistory|recordDiagnostic|renderDiagnostics/);
    assert.doesNotMatch(i18n, /history\.|diagnostics\./);
});

test('allows local blob video playback without loosening other CSP directives', () => {
    assert.match(html, /media-src\s+['"]self['"]\s+blob:/);
    assert.match(html, /script-src ['"]self['"]/);
    assert.match(html, /object-src ['"]none['"]/);
});

test('uses a separate full-width seekbar card and a clean video preview card', () => {
    assert.match(html, /id="videoFramePicker"/);
    assert.match(html, /<video[^>]+id="videoPreview"[^>]+playsinline[^>]+controls[^>]+preload="metadata"/);
    assert.match(html.match(/<video[^>]+id="videoPreview"[^>]*>/)?.[0] || '', /\scontrols(?:\s|>)/);
    assert.doesNotMatch(html.match(/<video[^>]+id="videoPreview"[^>]*>/)?.[0] || '', /\smuted(?:\s|>)/);
    assert.match(html, /id="videoFrameControls"/);
    assert.match(html, /id="videoSeek"/);
    assert.match(html, /id="feedbackSelectFrameBtn"/);
    assert.doesNotMatch(html, /id="useVideoFrameBtn"/);
    assert.match(app, /const targetTime = Number\(videoSeek\.value\)[\s\S]*?videoPreview\.currentTime = targetTime/);
    assert.match(app, /canvas\.toBlob/);
    assert.match(app, /loadProcessedMedia\(uploaded, videoFrameFilename/);
    assert.doesNotMatch(app, /extractVideoFrames|loadVideoFrames|MAX_VIDEO_FRAMES/);
});

test('shows Select Frame only when multiple frames are available and closes the preview from its corner', () => {
    const header = html.slice(html.indexOf('<header class="header">'), html.indexOf('</header>'));
    assert.doesNotMatch(header, /id="selectFrameBtn"|id="imageLink"|id="downloadBtn"|id="closePreviewBtn"/);
    const fileOpsStart = html.indexOf('<section class="file-operations"');
    const fileOpsEnd = html.indexOf('</section>', fileOpsStart);
    const fileOps = html.slice(fileOpsStart, fileOpsEnd);
    assert.doesNotMatch(fileOps, /id="(?:feedbackSelectFrameBtn|selectFrameBtn)"/);
    assert.ok(fileOps.indexOf('id="imageLink"') < fileOps.indexOf('id="downloadBtn"'));
    assert.doesNotMatch(fileOps, /id="clearBtn"|Reset Image/);
    assert.match(html, /id="closePreviewBtn"[^>]*data-i18n-aria-label="preview\.close"/);
    assert.match(app, /\[closePreviewButton, closeVideoPreviewButton, closeGifPreviewButton\]\.forEach/);
    assert.match(app, /function closeActivePreview\(event\)[\s\S]*?event\.stopPropagation\(\)[\s\S]*?clearImage\(\)/);
    assert.match(css, /\.drop-zone\.has-image \.preview-close-btn[\s\S]*?\.drop-zone\.has-video \.preview-close-btn/);
    assert.doesNotMatch(app, /clearButton|clearBtn/);
    const toolsStart = html.indexOf('<div class="preprocess-tools"');
    const toolsEnd = html.indexOf('</div>', toolsStart);
    const tools = html.slice(toolsStart, toolsEnd);
    assert.doesNotMatch(tools, /id="selectFrameBtn"/);
    assert.match(app, /let activeFrameSelectionKind = null/);
    assert.match(app, /function resumeFrameSelection\(\)/);
    assert.match(app, /gifFramePicker\.hidden = false/);
    assert.match(app, /videoFramePicker\.hidden = false/);
    assert.match(app, /activeFrameSelectionKind = 'gif'/);
    assert.match(app, /activeFrameSelectionKind = 'video'/);
    assert.match(app, /const hasGifFramesToSelect = Boolean\(activeGifFile && activeGifDecoder\?\.frameCount > 1\)/);
    assert.match(app, /const hasVideoFramesToSelect = Boolean\(activeVideoFile && activeVideoObjectUrl[\s\S]*?videoPreview\.videoWidth > 0 && videoPreview\.videoHeight > 0\)/);
    assert.match(app, /\(activeFrameSelectionKind === 'gif' \|\| gifSelectionOpen\) && hasGifFramesToSelect/);
    assert.match(app, /\(activeFrameSelectionKind === 'video' \|\| videoSelectionOpen\) && hasVideoFramesToSelect/);
    assert.match(app, /feedbackSelectFrameBtn\.hidden = !hasReusableFrameSource \|\| \(!isFrameSelectionOpen && !hasVisiblePreview\)/);
    assert.match(app, /loadProcessedMedia\(uploaded, gifFrameFilename/);
    assert.match(app, /loadProcessedMedia\(uploaded, videoFrameFilename/);
    assert.match(app, /feedbackSelectFrameBtn\?\.addEventListener\('click', \(\) => \{/);
    assert.match(app, /useCurrentVideoFrame\(\)/);
    assert.match(app, /useCurrentGifFrame\(\)/);
    assert.match(app, /resumeFrameSelection\(\)/);
});

test('caches animated WebP normalization by source content on disk and in memory', () => {
    const uploads = readFileSync(resolve(frontend, '..', 'uploads.go'), 'utf8');
    assert.match(uploads, /animatedWebPCacheVersion/);
    assert.match(uploads, /animatedWebPCacheMu\.Lock\(\)/);
    assert.match(uploads, /lookupAnimatedWebPCache\(cacheKey\)/);
    assert.match(uploads, /storeAnimatedWebPCacheResult\(cacheKey, gifFile\)/);
    assert.match(uploads, /\.webp-cache/);
    const backendTests = readFileSync(resolve(frontend, '..', 'main_test.go'), 'utf8');
    assert.match(backendTests, /TestAnimatedWebPCacheReusesMemoryHostedGIF/);
    assert.match(backendTests, /TestAnimatedWebPCachePersistsAcrossDiskStoreRestart/);
});

test('uses supplied SVG logos for all built-in search providers', () => {
    const icons = {
        google: 'google-lens.svg',
        yandex: 'yandex.svg',
        bing: 'bing.svg',
        tineye: 'tineye.svg',
        saucenao: 'saucenao.svg',
        ascii2d: 'ascii2d.svg',
        tracemoe: 'tracemoe.svg',
        iqdb: 'iqdb.svg',
        iqdb_danbooru: 'danbooru.svg',
        iqdb_gelbooru: 'gelbooru.svg',
        iqdb_sankaku: 'sankaku.svg',
        pimeyes: 'pimeyes.svg'
    };
    for (const [engineId, filename] of Object.entries(icons)) {
        const engine = JSON.parse(readFileSync(resolve(frontend, '..', 'defaults', 'engines', `${engineId}.json`), 'utf8'));
        assert.equal(engine.icon, filename);
        assert.ok(existsSync(resolve(frontend, 'assets', 'source-icons', filename)));
    }
    assert.doesNotMatch(html, /data-engine="[a-z_]+"/);
    assert.match(app, /link.append\(createEngineIcon\(engine.icon\)\)/);
    assert.doesNotMatch(html, /bi-search engine-icon/);
    assert.doesNotMatch(html, /<span class="engine-name">/);
    assert.match(css, /\.engine-icon\s*\{[^}]*object-fit:\s*contain/s);
    assert.match(accessibilityCss, /\.engine-button\s*\{[^}]*aspect-ratio:\s*1\s*\/\s*1;[^}]*padding:\s*var\(--space-half\)/s);
    assert.match(accessibilityCss, /\.engine-button \.engine-icon\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*max-width:\s*100%;[^}]*max-height:\s*100%;[^}]*padding:\s*var\(--space-half\);[^}]*object-fit:\s*contain/s);
});

test('uses local interface glyphs and supports Base64 custom provider icons', () => {
    assert.match(html, /class="bi bi-gear"/);
    assert.match(app, /function createEngineIcon\(iconDataUrl = ''\)/);
    assert.match(app, /createEngineIcon\(engine\.icon\)/);
    assert.doesNotMatch(html, /custom\.iconHelp|Optional icon: Base64/);
    assert.doesNotMatch(i18n, /custom\.iconHelp|Optional icon: Base64/);
    assert.match(app, /image\.src = iconDataUrl\.startsWith/);
    assert.match(app, /image\.replaceWith\(fallback\)/);
    assert.match(html, /bi-link-45deg/);
    assert.match(html, /bi-x-circle/);
});

test('keeps the release version in sync', () => {
    assert.match(app, /const APP_VERSION = '1\.8\.99';/);
    assert.match(html, /app\.css\?v=1\.8\.99/);
    assert.match(html, /accessibility\.css\?v=1\.8\.99/);
});



test('applies the accessibility baseline across the entire frontend', () => {
    assert.match(html, /accessibility\.css\?v=1\.8\.99/);
    assert.match(css, /--focus-ring:\s*#ffffff/);
    assert.match(css, /--focus-ring:\s*#005fcc/);
    assert.match(accessibilityCss, /button,\s*\[role=\"button\"\],\s*summary\s*\{[^}]*min-height:\s*2\.75rem/s);
    assert.match(accessibilityCss, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(accessibilityCss, /@media \(forced-colors: active\)/);
    assert.match(accessibilityCss, /@media \(prefers-contrast: more\)/);
    assert.match(css, /--space-1:\s*0\.5rem/);
    assert.match(css, /--space-2:\s*1rem/);
    assert.match(css, /--space-3:\s*1\.5rem/);
    assert.match(css, /--space-half:\s*0\.25rem/);
    assert.match(css, /--skip-bg:\s*#005fcc/);
    assert.match(css, /--skip-bg:\s*#ffffff/);
    assert.match(html, /id=\"settingsBtn\"[^>]*aria-controls=\"panel\"[^>]*aria-expanded=\"false\"/);
    assert.match(html, /id=\"progressBar\"[^>]*role=\"progressbar\"/);
    assert.match(html, /<h2[^>]*id=\"imageDataHeading\"/);
    assert.match(html, /<h2[^>]*id=\"exifHeading\"/);
    assert.match(html, /<h2[^>]*id=\"engineHeading\"/);
    assert.match(html, /<h3 class=\"settings-section-title\"/);
    assert.match(html, /id=\"videoPreview\"[^>]*aria-label=\"Video preview\"/);
    assert.match(app, /resizeWidthInput\.setAttribute\('aria-invalid', 'true'\)/);
    assert.match(app, /setAttribute\('aria-expanded', 'true'\)/);
});



test('uses the 8pt spacing grid across both frontend stylesheets', () => {
    const spacingProperties = /(?:scroll-(?:margin|padding)(?:-(?:top|right|bottom|left|inline|inline-start|inline-end|block|block-start|block-end))?|margin(?:-(?:top|right|bottom|left|inline|inline-start|inline-end|block|block-start|block-end))?|padding(?:-(?:top|right|bottom|left|inline|inline-start|inline-end|block|block-start|block-end))?|gap|row-gap|column-gap|inset(?:-(?:top|right|bottom|left|inline|inline-start|inline-end|block|block-start|block-end))?|top|right|bottom|left)/;
    const spacingTokens = new Set([
        '--space-half', '--space-1', '--space-2', '--space-3', '--space-4',
        '--space-5', '--space-6', '--space-7', '--space-8', '--space-9',
        '--space-10', '--space-11', '--space-12', '--space-13', '--space-14',
        '--space-15', '--space-16', '--space-18', '--space-20', '--space-24'
    ]);
    for (const [name, stylesheet] of [['app.css', css], ['accessibility.css', accessibilityCss]]) {
        const declarations = [...stylesheet.matchAll(new RegExp(`(?<![\\w-])(${spacingProperties.source})\\s*:\\s*([^;{}]+);`, 'g'))];
        for (const [, property, value] of declarations) {
            assert.doesNotMatch(value, /(?<![\w.-])-?\d+(?:\.\d+)?px\b/,
                `${name} ${property} dimensions must use rem rather than px`);
            const tokenRefs = [...value.matchAll(/var\((--space-[\w-]+)/g)].map((match) => match[1]);
            for (const token of tokenRefs) {
                assert.ok(spacingTokens.has(token), `${name} uses a defined spacing token: ${token}`);
            }
        }
    }
    for (const token of spacingTokens) {
        if (token === '--space-half') assert.match(css, /--space-half:\s*0\.25rem/);
        else {
            const value = Number(token.match(/--space-(\d+)/)?.[1]) / 2;
            assert.match(css, new RegExp(`${token}:\\s*${value}rem`));
        }
    }
});


test('uses rem for frontend dimensions and keeps viewport breakpoints in pixels', () => {
    for (const [name, stylesheet] of [['app.css', css], ['accessibility.css', accessibilityCss]]) {
        for (const line of stylesheet.split(/\r?\n/)) {
            if (/^\s*@media\b/.test(line)) continue;
            assert.doesNotMatch(line, /(?<![\w.-])-?\d+(?:\.\d+)?px\b/,
                `${name} should use rem for component dimensions: ${line.trim()}`);
        }
    }
    assert.match(accessibilityCss, /html\s*\{[^}]*font-size:\s*var\(--root-font-size,\s*100%\)/s);
    assert.match(accessibilityCss, /body\s*\{[^}]*font-size:\s*1rem/s);
    assert.match(css, /--space-1:\s*0\.5rem/);
});

test('provides a persistent accessible root font-size setting with a simple pixel value', () => {
    assert.match(html, /<input[^>]*type="number"[^>]*id="rootFontSizeInput"[^>]*min="1"[^>]*step="1"/);
    assert.doesNotMatch(html.match(/<input[^>]*id="rootFontSizeInput"[^>]*>/)[0], /\bmax=/);
    assert.match(html, /for="rootFontSizeInput"[^>]*data-i18n="settings\.fontSize"/);
    assert.doesNotMatch(html, /rootFontSizeDescription/);
    assert.doesNotMatch(html, /rootFontSizeUnit/);
    assert.match(html, /id="rootFontSizeDecrease"/);
    assert.match(html, /id="rootFontSizeIncrease"/);
    assert.doesNotMatch(html, /id="rootFontSizeValue"/);
    assert.doesNotMatch(html, /1rem|1 rem/);
    assert.doesNotMatch(app, /1rem|1 rem/);
    const generalSettingsStart = html.indexOf('<div class="settings-section">');
    const customProvidersStart = html.indexOf('<div class="settings-section">', generalSettingsStart + 1);
    assert.doesNotMatch(html.slice(generalSettingsStart, customProvidersStart), /settings-desc/);
    assert.doesNotMatch(i18n, /settings\.(?:language|theme|fontSize)Description/);
    const logoRules = [...css.matchAll(/\.logo-icon\s*\{([^}]*)\}/g)];
    assert.ok(logoRules.length > 0);
    assert.ok(logoRules.every((match) => !/background(?:-color|-image)?\s*:/.test(match[1])));
    assert.match(app, /const DEFAULT_SETTINGS = configuration\.defaults/);
    assert.match(app, /document\.documentElement\.style\.setProperty\('--root-font-size', `\$\{size\}px`\)/);
    assert.doesNotMatch(app, /rootFontSizeInput\.addEventListener\('input'/);
    assert.match(app, /rootFontSizeInput\.addEventListener\('change', commitRootFontSize\)/);
    assert.match(app, /rootFontSizeInput\.addEventListener\('blur', commitRootFontSize\)/);
    assert.match(app, /rootFontSizeInput\.addEventListener\('keydown'[\s\S]*?event\.key === 'Enter'[\s\S]*?commitRootFontSize\(\)/);
    assert.match(app, /if \(!isSizeControlVisible\(settingsPanel, rootFontSizeControl\)\)/);
    assert.match(app, /if \(id === 'panel'\)\s*\{\s*syncSettingsHeaderHeight\(\);\s*recoverRootFontSize\(target\)/);
    assert.ok(languages.some(dict => dict["settings.fontSize"] === "Interface size"));
    assert.ok(languages.some(dict => dict["settings.fontSize"] === "Tamaño de interfaz"));
    assert.match(themeInit, /SETTINGS_STORAGE_KEY = 'rs_settings'/);
    assert.match(themeInit, /applyRootFontSize\(\)/);
});


test('uses high-contrast component boundaries and keyboard focus indicators in both themes', () => {
    assert.match(css, /--control-border:\s*#6b808b/);
    assert.equal(cssVariable(cssRule(css, ':root', true), 'control-border'), '#6b808b');
    assert.match(accessibilityCss, /\.drop-zone:focus-visible/);
    assert.match(accessibilityCss, /\.exif-tags-accordion > summary:focus-visible/);
    assert.match(accessibilityCss, /outline:\s*\.1875rem solid var\(--focus-ring\)/);
    assert.match(accessibilityCss, /\.engine-button,[^{}]*\{[^}]*border-color:\s*var\(--control-border\)/s);
});


test('theme text and control colors meet WCAG AA contrast thresholds on app surfaces', () => {
    const darkApp = cssRule(css, ':root', true);
    const lightApp = cssRule(css, ':root[data-bs-theme="light"]') + darkApp;
    const darkAccess = darkApp;
    const lightAccess = lightApp;

    for (const [name, appRule, accessRule] of [
        ['dark', darkApp, darkAccess],
        ['light', lightApp, lightAccess]
    ]) {
        const backgrounds = ['bg', 'surface', 'surface-raised', 'surface-soft', 'preview-bg', 'button-bg']
            .map((variable) => cssVariable(appRule, variable))
            .filter(Boolean);
        const foregrounds = ['text', 'text-dim', 'text-muted', 'accent-text', 'attention', 'status-error', 'link-color']
            .map((variable) => cssVariable(accessRule, variable, cssVariable(appRule, variable)))
            .filter(Boolean);
        assert.ok(backgrounds.length >= 5, `${name} theme backgrounds should be defined`);
        assert.ok(foregrounds.length === 7, `${name} theme text and link colors should be defined`);
        for (const foreground of foregrounds) {
            for (const background of backgrounds) {
                assert.ok(contrastRatio(foreground, background) >= 4.5,
                    `${name} text contrast ${foreground} on ${background} must be at least 4.5:1`);
            }
        }
        assert.equal(cssVariable(accessRule, 'accent'), '#DDAE4C',
            `${name} visual brand accent should remain the supplied SHIS gold`);
        const controlBorder = cssVariable(accessRule, 'control-border');
        const focusRing = cssVariable(accessRule, 'focus-ring');
        for (const background of backgrounds) {
            assert.ok(contrastRatio(controlBorder, background) >= 3,
                `${name} control boundary ${controlBorder} on ${background} must be at least 3:1`);
            assert.ok(contrastRatio(focusRing, background) >= 3,
                `${name} focus indicator ${focusRing} on ${background} must be at least 3:1`);
        }
        const skipForeground = name === 'light' ? '#ffffff' : '#071015';
        const skipBackground = name === 'light' ? '#005fcc' : '#ffffff';
        assert.ok(contrastRatio(skipForeground, skipBackground) >= 4.5,
            `${name} skip-link contrast must be at least 4.5:1`);
        const dangerHoverBg = cssVariable(accessRule, 'status-error-bg');
        assert.ok(contrastRatio('#ffffff', dangerHoverBg) >= 4.5,
            `${name} danger hover text must be at least 4.5:1`);
    }
});

test('keeps image details below the preview and reset controls aligned with undo', () => {
    assert.ok(html.indexOf('id="previewImage"') < html.indexOf('id="imageDataPanel"'));
    assert.ok(html.indexOf('id="imageDataPanel"') < html.indexOf('class="control-rail"'));
    assert.match(html, /id="previewResizeHandle"/);
    assert.match(html, /class="image-data-section(?: is-collapsed)?"/);
    assert.match(html, /class="exif-section(?: is-collapsed)?"/);
    assert.doesNotMatch(html, /id="imageInfo"/);
    assert.match(app, /resetButton\.disabled = !hasEditsToRestore/);
    assert.match(app, /undoButton\.disabled = !hasEditsToRestore/);
    assert.match(css, /\.preview-resize-handle/);
});



test('persists the draggable preview dimensions between visits', () => {
    assert.match(app, /const PREVIEW_SIZE_STORAGE_KEY = 'imagexpert_preview_size_v1'/);
    assert.match(app, /localStorage\.setItem\(PREVIEW_SIZE_STORAGE_KEY/);
    assert.match(app, /localStorage\.getItem\(PREVIEW_SIZE_STORAGE_KEY/);
    assert.match(app, /restorePreviewSize\(\)/);
});

test('places EXIF status and Delete EXIF in the feedback bar, outside the live region', () => {
    const feedback = html.slice(html.indexOf('id="previewStatusCard"'), html.indexOf('id="videoFrameControls"'));
    assert.match(feedback, /class="feedback-exif-controls" hidden/);
    assert.match(feedback, /id="exifSummary"/);
    const fileOperations = html.slice(html.indexOf('<section class="file-operations"'), html.indexOf('<section class="engine-picker"'));
    assert.doesNotMatch(fileOperations, /exifSummary|deleteExifBtn/);
    assert.match(app, /function renderExifFeedbackControls\(\)/);
    assert.match(app, /if \(\['found', 'error'\]\.includes\(currentExifStatus\) && currentPreviewSource\)/);
    assert.match(app, /exifSummary\.append\(deleteButton\)/);
    assert.match(app, /deleteButton\.id = 'deleteExifBtn'/);
    assert.match(app, /deleteButton\.setAttribute\('aria-label', tr\('preprocess\.deleteExif'\)\)/);
    assert.match(app, /preprocessCurrentImage\('strip-metadata'\)/);
    assert.match(app, /exifSummary\.append\(badge\)/);
    assert.match(app, /exifSection\.hidden = !hasExif/);
    assert.match(css, /\.feedback-exif-controls\s*\{[^}]*margin-inline-start:\s*auto/s);
    assert.match(accessibilityCss, /\.workflow-stage\[data-state="ready"\] \.workflow-stage-icon[\s\S]*?color:\s*var\(--status-success\)/);
    assert.match(accessibilityCss, /\.exif-status-badge\.no-exif[\s\S]*?color:\s*var\(--status-success\)/);
    assert.match(css, /\.exif-status-badge\.no-exif[\s\S]*?color:\s*var\(--status-success\)/);

    const darkSurface = cssVariable(cssRule(css, ':root', true), 'surface-raised');
    const lightSurface = cssVariable(cssRule(css, ':root[data-bs-theme="light"]'), 'surface-raised');
    const darkSuccess = cssVariable(cssRule(css, ':root', true), 'status-success');
    const lightSuccess = cssVariable(cssRule(css, ':root[data-bs-theme="light"]'), 'status-success');
    assert.ok(contrastRatio(darkSuccess, darkSurface) >= 4.5);
    assert.ok(contrastRatio(lightSuccess, lightSurface) >= 4.5);
});

test('hides EXIF controls during failed uploads, frame selection or empty intake', () => {
    assert.match(app, /const hasImageFeedbackError = Boolean\(persistentFeedbackError\) \|\| currentUploadState === 'failed'/);
    assert.match(app, /controls\.hidden = hasImageFeedbackError \|\| frameSelectionOpen \|\| currentExifStatus === 'empty' \|\| !currentPreviewSource/);
    assert.match(app, /function syncExifFeedbackControls\(\)/);
    assert.match(app, /syncExifFeedbackControls\(\);/);
});

test('File operations starts collapsed and uses the shared disclosure controller', () => {
    assert.match(html, /id="fileOperationsToggleBtn"[\s\S]*?aria-controls="fileOperationsContent" aria-expanded="false"/);
    assert.match(html, /id="fileOperationsContent" hidden/);
    assert.match(app, /let fileOperationsExpanded = DEFAULT_SETTINGS\.expanded\.fileOperations/);
    assert.match(app, /fileOperationsToggleBtn\?\.addEventListener\('click', \(\) => \{\s*fileOperationsExpanded = !fileOperationsExpanded/);
    assert.match(app, /updatePanelDisclosure\(fileOperationsContent, fileOperationsToggleBtn, fileOperationsExpanded\)/);
    assert.match(app, /function clearImage[\s\S]*?fileOperationsExpanded = DEFAULT_SETTINGS\.expanded\.fileOperations/);
});

test('allows heading text and counts to wrap without moving the disclosure control to another row', () => {
    assert.match(css, /\.image-data-heading-row,\s*\.exif-heading-row,\s*\.file-operations-heading,\s*\.engine-picker-heading,\s*\.preprocess-heading-row\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto/s);
    assert.match(css, /\.image-data-heading-row \.image-data-heading,\s*\.exif-heading-row \.image-data-heading,\s*\.file-operations-heading h2\s*\{[^}]*flex-wrap:\s*wrap/s);
    assert.match(css, /\.image-data-heading \.section-field-count\s*\{[^}]*white-space:\s*normal/s);
    assert.match(app, /function applyLocale[\s\S]*?updatePanelDisclosures\(\);\s*updateImageInfoAccordion\(\);\s*updateExifAccordion\(\);\s*renderExifFeedbackControls\(\);/);
});

test('uses a shared metadata hierarchy and palette-driven text in both themes', () => {
    assert.match(accessibilityCss, /\.metadata-card \.metadata-value,[^{}]*\{[^}]*color:\s*var\(--metadata-value\)/s);
    assert.match(accessibilityCss, /\.exif-card \.exif-value\s*\{[^}]*font-weight:\s*600/s);
    assert.match(accessibilityCss, /\.exif-card strong\s*\{[^}]*font-weight:\s*500/s);
    assert.match(cssRule(css, ':root[data-bs-theme="light"]'), /--metadata-value:\s*var\(--text\)/);
});


test('initializes a persisted system-aware light or dark theme before CSS', () => {
    assert.ok(html.indexOf('theme-init.js') < html.indexOf('bootstrap.min.css'));
    assert.match(html, /id="themeSelect"/);
    assert.match(html, /value="system"/);
    assert.match(html, /value="light"/);
    assert.match(html, /value="dark"/);
    assert.match(app, /Theme\.apply\(event\.target\.value, true\)/);
    assert.match(css, /:root\[data-bs-theme="light"\]/);
    assert.match(css, /--button-bg:/);
});


test('keeps GIF seeking feedback subtitle-only without changing the card height', () => {
    assert.match(app, /function setGifFrameFeedback\(state, title, message\)[\s\S]*?hideTitle: state === 'seeking'/);
    assert.match(app, /uploadFeedbackTitle\.hidden = Boolean\(frameFeedback && \(frameFeedback\.state === 'ready' \|\| frameFeedback\.hideTitle\)\)/);
    assert.match(app, /setGifFrameFeedback\('seeking', '', tr\('gif\.feedback\.seekingText'\)\)/);
    assert.match(app, /const feedbackDescription = frameFeedback[\s\S]*?frameFeedback\.message/);
    assert.match(app, /uploadFeedbackText\.hidden = !feedbackDescription/);
    assert.doesNotMatch(i18n, /gif\.feedback\.seekingTitle/);
});

test('orders frame selection as feedback, preview and seeker without the sidebar', () => {
    for (const id of ['previewStatusCard', 'dropZone', 'videoFrameControls', 'gifFrameControls', 'fileOperations']) {
        assert.ok(html.includes(`id="${id}"`), `${id} should exist in the layout`);
    }
    assert.match(app, /intakeColumn\?\.classList\.toggle\('is-frame-selection-open', isFrameSelectionOpen\)/);
    assert.match(css, /\.intake-column\.is-frame-selection-open #previewStatusCard\s*\{\s*order:\s*1/);
    assert.match(css, /\.intake-column\.is-frame-selection-open #dropZone\s*\{\s*order:\s*2/);
    assert.match(css, /\.intake-column\.is-frame-selection-open #videoFrameControls,[\s\S]*?#gifFrameControls\s*\{\s*order:\s*3/);
    assert.doesNotMatch(css, /\.intake-column\.is-frame-selection-open #fileOperations/);
    assert.match(html, /<aside class="control-rail"[\s\S]*?id="fileOperations"[\s\S]*?id="enginePicker"/);
    assert.match(app, /const hasVisibleFileOperations = Boolean\(fileOperations && !fileOperations\.hidden\)/);
    assert.match(app, /const hasSidebarContent = !isFrameSelectionOpen && \(hasVisibleFileOperations \|\| hasVisibleImageControls \|\| hasSearchableImage\)/);
    assert.match(app, /const shouldShowFeedback = Boolean\(frameFeedback\)/);
    assert.match(app, /previewStatusCard\.hidden = !shouldShowFeedback/);
    assert.match(app, /imageLink\.hidden = uploadState !== 'ready' \|\| !hostedUrl/);
    assert.match(app, /downloadButton\.hidden = downloadButton\.disabled/);
    assert.match(app, /button\.hidden = button\.disabled/);
    assert.match(app, /feedbackSelectFrameBtn\.hidden = !hasReusableFrameSource \|\| \(!isFrameSelectionOpen && !hasVisiblePreview\)/);
});

test('keeps frame-specific ready feedback visible and File operations above Search engines', () => {
    const feedbackIndex = html.indexOf('id="previewStatusCard"');
    const videoSeekIndex = html.indexOf('id="videoFrameControls"');
    const fileOperationsIndex = html.indexOf('id="fileOperations"');
    const enginePickerIndex = html.indexOf('id="enginePicker"');
    assert.ok(feedbackIndex >= 0 && videoSeekIndex > feedbackIndex && fileOperationsIndex > videoSeekIndex);
    assert.ok(enginePickerIndex > fileOperationsIndex);
    assert.match(css, /#previewStatusCard \{ order: 1; \}[\s\S]*?#dropZone \{ order: 2; \}[\s\S]*?#videoFrameControls,[\s\S]*?#gifFrameControls \{ order: 3; \}/);
    assert.match(app, /const hasPersistentError = !isFrameSelectionOpen && !frameFeedback/);
    assert.match(app, /const hasPersistentNotice = !isFrameSelectionOpen && !frameFeedback/);
    assert.match(app, /const shouldShowFeedback = Boolean\(frameFeedback\)/);
    assert.match(app, /uploadFeedbackText\.hidden = !feedbackDescription/);
    assert.match(app, /frameFeedback\.state === 'ready' \|\| frameFeedback\.hideTitle/);
});

test('removes the redundant timestamp footer below the frame seek bar', () => {
    assert.doesNotMatch(html, /video-frame-footer|videoTimeDisplay|class="video-time"/);
    assert.doesNotMatch(css, /\.video-frame-footer|\.video-time/);
    assert.doesNotMatch(accessibilityCss, /\.video-time/);
    assert.match(app, /function syncVideoSeekControl\(\)[\s\S]*?videoSeek\.max = String\(duration\)[\s\S]*?videoSeek\.value = String\(current\)/);
    assert.doesNotMatch(app, /videoTimeDisplay/);
});

test('uses concise upload action labels in English and Spanish', () => {
    assert.match(html, /id="pasteClipboardBtn"[^>]*data-i18n-aria-label="paste\.button"[^>]*>[\s\S]*?data-i18n="drop\.clipboard">Clipboard</);
    assert.match(html, /id="cameraBtn"[^>]*data-i18n-aria-label="camera\.open"[^>]*>[\s\S]*?data-i18n="drop\.camera">Take Photo</);
    assert.ok(languages.some(dict => dict["drop.clipboard"] === "Clipboard"));
    assert.ok(languages.some(dict => dict["drop.camera"] === "Take Photo"));
    assert.ok(languages.some(dict => dict["camera.open"] === "Take Photo"));
    assert.ok(languages.some(dict => dict["drop.clipboard"] === "Portapapeles"));
    assert.ok(languages.some(dict => dict["drop.camera"] === "Tomar foto"));
    assert.ok(languages.some(dict => dict["camera.open"] === "Tomar foto"));
});

test('does not reserve the sidebar grid column during video or GIF frame selection', () => {
    const start = app.indexOf('const hasSidebarContent =');
    const end = app.indexOf(';', start);
    const sidebarLogic = app.slice(start, end);
    assert.ok(sidebarLogic.includes('hasVisibleImageControls'));
    assert.ok(sidebarLogic.includes('hasSearchableImage'));
    assert.match(sidebarLogic, /!isFrameSelectionOpen/);
    assert.doesNotMatch(sidebarLogic, /hasReusableFrameSource/);
    assert.ok(app.includes('if (controlRail) controlRail.hidden = true;'));
    assert.ok(app.includes('Frame selection has no sidebar controls'));
    assert.ok(app.includes("mainContent.classList.add('no-image')"));
});

test('keeps animated GIF and video frame selection without video-to-GIF conversion', () => {
    assert.ok(html.includes('id="gifFramePicker"'));
    assert.ok(html.includes('id="gifFrameCanvas"'));
    assert.ok(html.includes('id="gifSeek"'));
    assert.ok(html.includes('id="gifFrameControls"'));
    assert.ok(html.includes('id="videoFrameControls"'));
    assert.doesNotMatch(html, /videoTimeDisplay|video-frame-footer|class="video-time"/);
    assert.ok(html.includes('video/*'));
    assert.doesNotMatch(html, /videoGifTools|createVideoGifBtn|cancelVideoGifBtn|videoGifFrameRate|videoGifDimension/);
    assert.doesNotMatch(app, /createGifFromVideo|validateGifExportSettings|videoGifFilename|GifEncoder|GIF_EXPORT_LIMITS|videoGif/);
    assert.doesNotMatch(i18n, /video\.gif\./);
    assert.doesNotMatch(css, /video-gif/);
    assert.match(app, /new GifFrameDecoder\(data\)/);
    assert.match(app, /function useCurrentGifFrame\(\)/);
    assert.match(app, /function useCurrentVideoFrame\(\)/);
    assert.ok(languages.some(dict => dict["gif.feedback.readyTitle"] === "Frame ready"));
    assert.ok(languages.every(dict => Object.hasOwn(dict, 'gif.feedback.fallback')));
    assert.match(css, /\.gif-frame-picker/);
});

test('shows the app version as a quiet label at the bottom of Settings', () => {
    const panelStart = html.indexOf('<div class="panel" id="panel"');
    const panelEnd = html.indexOf('<input type="file" id="fileInput"', panelStart);
    const panel = html.slice(panelStart, panelEnd);
    assert.match(panel, /id="settingsVersion">SHIS · v1\.8\.99</);
    assert.doesNotMatch(panel, /importSettingsBtn|exportSettingsBtn|rollbackSettingsBtn|portable\./);
    assert.match(css, /\.settings-version\s*\{[^}]*margin-top:\s*auto/s);
});


test('routes EXIF removal and final frame extraction through the backend', () => {
    assert.match(app, /requestMediaOperation\('\/api\/strip-exif'/);
    assert.match(app, /requestMediaOperation\('\/api\/extract-frame', \{/);
    assert.doesNotMatch(app, /stripExifMetadata|removeExifFromDataUrl|gifFrameCanvas\.toBlob/);
    const video = app.slice(app.indexOf('async function useCurrentVideoFrame()'), app.indexOf('function closeGifFramePicker()'));
    assert.doesNotMatch(video, /canvas|drawImage|toBlob|ensureVideoFrameDecoded/);
    assert.match(video, /time: timestamp/);
    assert.match(app, /index: frame.index/);
});

test('suppresses stale EXIF and hash failures after the current image changes', () => {
    assert.match(app, /generation !== exifReadGeneration \|\| currentPreviewSource !== src/);
    assert.match(app, /let imageAnalysisGeneration = 0/);
    assert.match(app, /generation !== imageAnalysisGeneration \|\| currentPreviewSource !== src/);
});

test('shows the shared frontend and server release version only once in Settings', () => {
    assert.match(main, /const appVersion = "1\.8\.99"/);
    assert.match(html, /id="settingsVersion">SHIS · v1\.8\.99</);
    assert.match(app, /settingsVersion\.textContent = `SHIS · v\$\{APP_VERSION\}`/);
    assert.doesNotMatch(app, /Server v\$\{serverVersion\}|Server version unknown|Server version unavailable/);
    assert.equal(app.includes("fetch('/api/version'"), false);
});


test('imports direct remote video URLs through the server and opens the existing video picker', () => {
    assert.match(app, /kind: payload\.kind === 'video'/);
    assert.match(app, /if \(uploaded\.kind === 'video'\)/);
    assert.match(app, /openVideoFramePicker\(videoFile, uploaded\.url\)/);
    assert.match(app, /function openVideoFramePicker\(file, hostedSourceUrl = ''\)/);
    assert.match(app, /clearImage\(\{ updateAddress: !hostedSourceUrl \}\)/);
    assert.match(app, /if \(hostedSourceUrl\) setShareableImageUrl\(hostedSourceUrl\)/);
    assert.match(app, /activeVideoObjectUrlOwned = false/);
    assert.match(app, /videoPreview\.src = activeVideoObjectUrl/);
    assert.match(app, /isSelfHostedVideoUrl\(sourceUrl\)/);
});

test('accepts hosted video media paths in the frontend response parser', () => {
    assert.match(app, /mp4\|webm\|mov\|m4v/);
    assert.match(app, /function isSelfHostedVideoUrl/);
});


test('normalizes local WebP files on the server before choosing an animation frame', () => {
    const loadFromFileStart = app.indexOf('async function loadFromFile(file)');
    const loadFromFileEnd = app.indexOf('async function loadFromFiles', loadFromFileStart);
    assert.ok(loadFromFileStart >= 0 && loadFromFileEnd > loadFromFileStart);
    const loadFromFile = app.slice(loadFromFileStart, loadFromFileEnd);
    assert.match(loadFromFile, /const isWebP = file\.type\.toLowerCase\(\) === 'image\/webp' \|\| \/\^?\\\\\.webp/);
    assert.match(loadFromFile, /const upload = startCurrentUpload\(\{ file \}\)/);
    assert.match(loadFromFile, /loadHostedImage\(uploaded\.url, uploaded\)/);
    assert.ok(loadFromFile.indexOf('startCurrentUpload({ file })') < loadFromFile.indexOf('loadHostedImage(uploaded.url, uploaded)'));
});

test('makes the cloud icon and empty drop area upload-picker targets', () => {
    assert.match(html, /<button class="drop-icon" id="chooseFileBtn" type="button"/);
    assert.match(html, /class="drop-zone" id="dropZone" role="region"/);
    assert.doesNotMatch(html, /id="browseFilesBtn"/);
    assert.match(app, /const chooseFileBtn = document\.getElementById\('chooseFileBtn'\)/);
    assert.match(app, /function openDropZoneFilePicker\(\) \{\s*if \(canUseEmptyDropZone\(\)\) fileInput\.click\(\);/);
    assert.match(app, /chooseFileBtn\.addEventListener\('click', openDropZoneFilePicker\)/);
    assert.match(app, /dropZone\.addEventListener\('click', \(event\) => \{[\s\S]*?openDropZoneFilePicker\(\);/);
    assert.match(app, /void readClipboardImageOrUrl\(\);/);
    assert.doesNotMatch(app, /dropZone\.addEventListener\('keydown'/);
    assert.match(app, /dropZone\.addEventListener\('drop'/);
    assert.match(css, /\.drop-icon:focus-visible/);
    assert.match(css, /\.drop-zone\s*\{[^}]*cursor:\s*default/s);
});


test('removes Reset Image from File operations and uses an accessible preview Close button', () => {
    assert.doesNotMatch(html, /id="resetFailedUploadBtn"|id="clearBtn"|Reset Image/);
    assert.doesNotMatch(app, /resetFailedUploadBtn|clearButton|clearBtn/);
    assert.match(html, /id="closePreviewBtn"[^>]*aria-label="Close preview"/);
    assert.ok(languages.some(dict => dict["preview.close"] === "Close preview"));
    assert.ok(languages.some(dict => dict["preview.close"] === "Cerrar vista previa"));
    assert.match(html, /id="cancelOperationBtn"/);
    assert.doesNotMatch(css, /\.workflow-stage-reset/);
});

test('anchors Close controls to each preview and retains native video controls with the seek bar', () => {
    assert.match(html, /<div class="preview-image-wrap">[\s\S]*?id="closePreviewBtn"[\s\S]*?id="previewResizeHandle"/);
    assert.match(html, /<div class="video-frame-picker"[^>]*>[\s\S]*?id="closeVideoPreviewBtn"[\s\S]*?id="videoPreview"[^>]*\bcontrols\b/);
    assert.match(html, /<div class="gif-frame-picker"[^>]*>[\s\S]*?id="closeGifPreviewBtn"[\s\S]*?id="gifFrameCanvas"/);
    assert.match(app, /\[closePreviewButton, closeVideoPreviewButton, closeGifPreviewButton\]\.forEach/);
    assert.match(app, /videoPreview\.controls = true/);
    assert.match(html, /id="videoFrameControls"/);
    assert.match(html, /id="videoSeek" type="range"/);
    assert.match(css, /--preview-control-inset:\s*var\(--space-half\)/);
    assert.match(css, /\.preview-close-btn\s*\{[^}]*top:\s*var\(--preview-control-inset\)[^}]*right:\s*var\(--preview-control-inset\)/s);
    assert.match(css, /\.preview-resize-handle\s*\{[^}]*right:\s*var\(--preview-control-inset\)[^}]*bottom:\s*var\(--preview-control-inset\)/s);
});


test('uses a three-layer workspace header with a square, permanently mounted loading bevel', () => {
    assert.match(html, /<div class="workspace-shell">\s*<header class="header"[^>]*>\s*<div class="header-top"[^>]*><\/div>\s*<div class="header-middle">[\s\S]*?<div class="header-progress" id="headerProgress" data-mode="idle"[^>]*>\s*<span class="header-progress-fill"><\/span>/);
    assert.match(html, /<\/main>\s*<\/div>\s*<dialog class="resize-dialog"/);
    assert.match(css, /\.workspace-shell\s*\{[^}]*width:\s*min\(100%,\s*103\.75rem\)/s);
    assert.match(css, /\.header-top\s*\{[^}]*border-radius:\s*0;/s);
    assert.match(css, /\.header-middle\s*\{[^}]*border-left:\s*\.0625rem solid var\(--border\)[^}]*border-right:\s*\.0625rem solid var\(--border\)/s);
    assert.match(css, /\.header\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s);
    assert.match(css, /\.header\s*\{[^}]*background:\s*transparent[^}]*box-shadow:\s*none/s);
    assert.match(css, /\.header-middle\s*\{[^}]*display:\s*flex[^}]*justify-content:\s*space-between/s);
    assert.match(html, /<div class="logo header-brand"[\s\S]*?<div class="header-actions">[\s\S]*?id="settingsBtn"/);
    assert.match(css, /\.header-btn\s*\{[^}]*border:\s*0 solid transparent[^}]*background:\s*transparent/s);
    assert.match(css, /@media \(max-width: 430px\)[\s\S]*?\.header-btn\s*>\s*span\s*\{\s*display:\s*none/s);
    assert.doesNotMatch(css, /html\[data-bs-theme="light"\] \.header\s*\{/);
    assert.equal([...css.matchAll(/\.header\s*\{/g)].length, 1);
    assert.doesNotMatch(css, /\.header\s*\{[^}]*grid-template-/s);
    assert.match(css, /\.header-top\s*\{[^}]*border-bottom:\s*0[^}]*background:\s*var\(--header-bg\)/s);
    assert.match(css, /\.header-progress\s*\{[^}]*border-left:\s*\.0625rem solid var\(--border\)[^}]*border-right:\s*\.0625rem solid var\(--border\)[^}]*border-bottom:\s*\.0625rem solid var\(--border\)[^}]*background:\s*var\(--border\)/s);
    assert.match(css, /\.header-progress\s*\{[^}]*border-radius:\s*0;/s);
    assert.match(css, /linear-gradient\(-45deg,\s*var\(--accent\) 25%, transparent 25%, transparent 50%,/);
    assert.match(css, /@keyframes header-progress-stripes/);
    assert.match(css, /animation:\s*header-progress-stripes \.8s linear infinite/);
    assert.match(css, /\.header-progress\.is-active \.header-progress-fill\s*\{[^}]*animation-play-state:\s*running/s);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.header-progress-fill\s*\{[^}]*animation-duration:\s*1\.6s !important;[^}]*animation-iteration-count:\s*infinite !important/s);
    assert.doesNotMatch(css, /\.header-progress-fill\s*\{[^}]*animation:\s*none/s);
    assert.doesNotMatch(css, /--header-progress-value|header-progress-sweep/);
    assert.doesNotMatch(css, /scaleX\(\.88\)/);
    assert.match(app, /function beginHeaderProgressTask\(\)/);
    assert.match(app, /function syncHeaderProgress\(\)/);
    assert.match(app, /setHeaderProgressTask\('workflow-feedback', isBusy\)/);
    assert.match(app, /setHeaderProgressTask\('status-bar', true\)/);
    assert.match(app, /finishHeaderProgress\(\)/);
    assert.doesNotMatch(app, /finishHeaderProgress\.update|--header-progress-value/);
    assert.match(app, /const headerProgressTasks = new Set\(\)/);
    assert.match(app, /headerProgress\.classList\.toggle\('is-active', active\)/);
    assert.match(app, /postWithUploadProgress\('\/api\/upload'/);
});

test('compacts the desktop header and joins workspace sections with dividers', () => {
    assert.match(css, /\.header-middle\s*\{[^}]*min-height:\s*3\.5rem/s);
    assert.match(css, /\.main\s*\{\s*gap:\s*0;\s*padding:\s*0;/s);
    assert.match(css, /\.intake-column,\s*\.control-rail,\s*\.image-data-panel\s*\{\s*gap:\s*0;/s);
    assert.match(css, /\.control-rail\s*\{\s*border-inline-start:\s*\.0625rem solid var\(--border\)/s);
});


test('installs the WebP command-line decoder required by ImageMagick', () => {
    const dockerfile = readFileSync(resolve(frontend, '..', 'Dockerfile'), 'utf8');
    const uploads = readFileSync(resolve(frontend, '..', 'uploads.go'), 'utf8');
    assert.match(dockerfile, /imagemagick libwebp-tools/);
    assert.match(dockerfile, /command -v dwebp/);
    assert.match(uploads, /exec\.LookPath\("dwebp"\)/);
    assert.match(uploads, /context\.WithTimeout\(parent, 35\*time\.Second\)/);
});


test('renders file metadata as compact Property: value rows', () => {
    assert.match(app, /metadata-separator info-separator/);
    assert.match(app, /separator\.textContent = ':'/);
    assert.match(app, /card\.append\(heading, separator, detail\)/);
    assert.match(css, /\.metadata-card\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.metadata-card \.metadata-value\s*\{[^}]*display:\s*inline/s);
});

test('groups EXIF fields under categories and moves raw tags into collapsed accordions', () => {
    assert.match(app, /const groups = new Map\(\)/);
    assert.match(app, /groups\.set\(categoryKey, \{ name: categoryName, entries: \[\] \}\)/);
    assert.match(app, /exif-category-group/);
    assert.match(app, /exif-category-heading/);
    assert.match(app, /exif-category-cards/);
    assert.match(app, /heading\.textContent = `\$\{tr\(`exif\.category\.\$\{categoryKey\}`\)\}:`/);
    assert.match(app, /card\.append\(label, separator, value\)/);
    assert.match(app, /\^Tag 0x\[0-9a-f\]\{4,\}\$\/i/);
    assert.match(app, /tagsAccordion\.className = 'exif-tags-accordion'/);
    assert.doesNotMatch(app, /tagsAccordion\.open\s*=\s*true/);
    assert.match(app, /section\.append\(tagsAccordion\)/);
    assert.match(app, /tagsContent\.append\(createCards\(tagEntries, group\.name\)\)/);
    assert.match(app, /compactLabelRaw\.charAt\(0\)\.toLocaleUpperCase\(activeLocale\)/);
    assert.match(app, /if \(\/\^ISO speed\$\/i\.test\(rawLabel\)\) compactValue = compactValue\.replace\(\/\^ISO\\s\+\/i, ''\)/);
    assert.match(app, /info-separator exif-separator/);
    assert.match(css, /\.exif-category-group\s*\{/);
    assert.match(css, /\.exif-category-cards\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.exif-card\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.exif-section \.image-data-heading\s*\{[^}]*font-size:\s*1rem/s);
    assert.match(css, /\.exif-category-heading\s*\{[^}]*font-size:\s*1rem/s);
    assert.match(css, /\.exif-card strong\s*\{[^}]*font-size:\s*1rem/s);
    assert.match(css, /\.exif-card \.exif-value\s*\{[^}]*font-size:\s*1rem/s);
    assert.match(css, /\.exif-category-cards\s*\{[^}]*flex-wrap:\s*wrap/s);
});

test('keeps hash labels and values inline as Property: value with safe wrapping', () => {
    assert.match(app, /<span class="info-separator" aria-hidden="true">:<\/span>/);
    assert.match(css, /\.hash-card\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.hash-card code\s*\{[^}]*overflow-wrap:\s*anywhere/s);
});


test('renders a GPS map only when EXIF contains valid decimal coordinates', () => {
    assert.match(html, /id="gpsMapSection"[^>]*hidden/);
    assert.match(html, /id="gpsMapFrame"/);
    assert.match(html, /id="gpsMapCoordinates"/);
    assert.match(html, /id="gpsMapOpenLink"/);
    assert.match(app, /let currentExifGps = null/);
    assert.match(app, /currentExifGps = currentExifStatus === 'found' \? exif\.gps \|\| null : null/);
    assert.match(app, /renderExifGpsMap\(hasExif \? currentExifGps : null\)/);
    assert.match(app, /latitude >= -90 && latitude <= 90/);
    assert.match(app, /longitude >= -180 && longitude <= 180/);
    assert.match(app, /openstreetmap\.org\/export\/embed\.html/);
    assert.match(app, /google\.com\/maps\?q=/);
    assert.match(css, /\.gps-map-frame iframe\s*\{/);
    assert.match(css, /\.gps-map-section\s*\{/);
});

test('keeps GPS map hidden and unloads its iframe when the image has no valid GPS data', () => {
    assert.match(app, /gpsMapSection\.hidden = true/);
    assert.match(app, /gpsMapFrame\.removeAttribute\('src'\)/);
    assert.match(app, /currentExifGps = null/);
});


test('allows only the OpenStreetMap host required by the EXIF GPS iframe', () => {
    assert.match(html, /frame-src ['"]self['"] https:\/\/www\.openstreetmap\.org/);
    assert.match(html, /default-src ['"]self['"]/);
    assert.match(html, /script-src ['"]self['"]/);
    assert.match(html, /object-src ['"]none['"]/);
    assert.doesNotMatch(html, /frame-src\s+https:/);
});


test('routes clipboard paste through the dedicated button instead of the empty surface', () => {
    assert.match(html, /id="pasteClipboardBtn"/);
    assert.match(app, /pasteClipboardBtn/);
    assert.doesNotMatch(html, /clipboardPasteTarget|contenteditable="true"/);
    assert.match(app, /pasteClipboardBtn\?\.addEventListener\('click', \(\) => \{\s*if \(canUseEmptyDropZone\(\)\) void readClipboardImageOrUrl\(\);/);
    assert.match(app, /if \(typeof clipboard\.read === 'function'\)/);
    assert.match(app, /if \(typeof clipboard\.readText === 'function'\)/);
    assert.match(app, /setFeedbackMessage\(tr\(denied \? 'paste\.blocked' : 'paste\.failed'\), '⚠️', true\)/);
    assert.match(css, /@media \(max-width: 640px\)[\s\S]*?\.drop-methods\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
});


test('keeps EXIF status badges to short status-only labels', () => {
    assert.doesNotMatch(app, /tr\('exif\.summaryDetected'\)/);
    assert.match(app, /message\.textContent = tr\('exif\.summaryNone'\)/);
    assert.doesNotMatch(app, /exif\.summaryCount|currentExifEntries\.length\}\s*fields/);
    assert.ok(languages.every(dict => !Object.hasOwn(dict, "exif.summaryDetected")));
    assert.ok(languages.some(dict => dict["exif.summaryNone"] === "No EXIF"));
    assert.ok(languages.some(dict => dict["exif.summaryNone"] === "Sin EXIF"));
    assert.doesNotMatch(i18n, /summaryCount|EXIF detected · \{count\}|EXIF detectado · \{count\}/);
});


test('shows image and EXIF field counts beside their section titles', () => {
    assert.match(html, /id="imageDataHeading"[\s\S]*?id="imageInfoFieldCount"/);
    assert.match(html, /id="exifHeading"[\s\S]*?id="exifFieldCount"/);
    assert.match(app, /const metadataCount = document\.querySelectorAll\('#fileMetadata \.metadata-card'\)\.length/);
    assert.match(app, /const hashCount = document\.querySelectorAll\('#hashGrid \.hash-card\[data-copy\]'\)\.length/);
    assert.match(app, /setSectionFieldCount\(imageInfoFieldCount, metadataCount \+ hashCount\)/);
    assert.match(app, /setSectionFieldCount\(exifFieldCount, currentExifEntries\.length\)/);
    assert.match(app, /hashGrid\.innerHTML = '<div class="hash-card">[\s\S]*?updateImageInfoFieldCount\(\);/);
    assert.match(app, /function applyLocale\(locale, persist = true\)[\s\S]*?updateExifFieldCount\(\);/);
    assert.match(app, /updateImageInfoFieldCount\(\);/);
    assert.match(app, /updateExifFieldCount\(\);/);
    assert.match(css, /\.section-field-count\s*\{[^}]*color:\s*var\(--text-dim\)/s);
    assert.ok(languages.some(dict => dict["metadata.fieldCountOne"] === "1 field"));
    assert.ok(languages.some(dict => dict["metadata.fieldCount"] === "{count} fields"));
    assert.ok(languages.some(dict => dict["metadata.fieldCountOne"] === "1 campo"));
    assert.ok(languages.some(dict => dict["metadata.fieldCount"] === "{count} campos"));
});


test('shows the shared SHIS release version once in settings', () => {
    assert.match(app, /settingsVersion\.textContent = `SHIS · v\$\{APP_VERSION\}`/);
    assert.doesNotMatch(app, /Server v\$\{serverVersion\}|Server version unknown|Server version unavailable/);
    assert.equal(app.includes("fetch('/api/version'"), false);
});


test('keeps preview corner controls square and adds resizable video/GIF frame previews', () => {
    assert.match(html, /id="previewResizeHandle"/);
    assert.match(html, /id="videoFrameResizeHandle"/);
    assert.match(html, /id="gifFrameResizeHandle"/);
    assert.match(app, /function applyFramePickerSize\(container, width, height/);
    assert.match(app, /function beginFramePickerResize\(event\)/);
    assert.match(app, /function moveFramePickerResize\(event\)/);
    assert.match(app, /function resizeFramePickerWithKeyboard\(event\)/);
    assert.match(app, /framePickerResizeHandles\.forEach\(\(handle\) =>/);
    assert.match(app, /restoreFramePickerSize\(videoFramePicker\)/);
    assert.match(app, /restoreFramePickerSize\(gifFramePicker\)/);
    assert.match(css, /\.video-frame-picker\.is-resized[\s\S]*?\.gif-frame-picker\.is-resized/);
    assert.match(accessibilityCss, /\.preview-resize-handle,\s*\.preview-close-btn\s*\{[\s\S]*?width:\s*2\.75rem;[\s\S]*?height:\s*2\.75rem;[\s\S]*?aspect-ratio:\s*1;/);
});

test('uses a distinct rounded EXIF feedback action with accessible destructive styling', () => {
    assert.match(app, /deleteIcon\.className = 'bi bi-eraser'/);
    const rule = cssRule(accessibilityCss, '.feedback-exif-controls .exif-delete-btn');
    assert.match(rule, /min-height:\s*2\.75rem/);
    assert.match(rule, /border-radius:\s*62\.4375rem/);
    assert.match(rule, /color:\s*var\(--status-error\)/);
    assert.match(rule, /white-space:\s*normal/);
    assert.match(accessibilityCss, /\.feedback-exif-controls \.exif-delete-btn > \.bi\s*\{[^}]*color:\s*currentColor/s);
});

test('keeps header contents close to the edges without shrinking the Settings hit target', () => {
    assert.match(cssRule(css, '.header-middle'), /padding:\s*\.25rem \.75rem/);
    assert.match(cssRule(css, '.header-btn'), /min-width:\s*2\.75rem;[^}]*min-height:\s*2\.75rem;[^}]*padding:\s*\.5rem \.375rem/s);
    assert.match(cssRule(css, '.panel-header'), /padding:\s*0 \.75rem/);
});

test('places Image operations directly after File operations and before Search engines', () => {
    const file = html.indexOf('id="fileOperations"');
    const image = html.indexOf('id="imageControls"');
    const engines = html.indexOf('id="enginePicker"');
    assert.ok(file >= 0 && file < image && image < engines);
});


test('uses ghost styles for all five accordion toggle buttons', () => {
    assert.equal([...html.matchAll(/class="info-toggle-btn[^"]*"/g)].length, 5);
    assert.doesNotMatch(html, /class="action-btn info-toggle-btn/);
    assert.match(css, /\.info-toggle-btn\s*\{[^}]*min-height:\s*2\.75rem;[^}]*border:\s*0 solid transparent;[^}]*background:\s*transparent;/s);
    assert.match(css, /\.info-toggle-btn:active:not\(:disabled\)\s*\{[^}]*background:\s*var\(--accent-soft\)/s);
});

test('keeps workspace columns fixed while allowing preview overflow only during drag', () => {
    assert.match(css, /\.intake-column,\s*\.control-rail,\s*\.image-data-panel\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s);
    assert.match(css, /\.drop-zone\.is-preview-widened\s+:is\([^)]*\)\s*\{[^}]*max-width:\s*none/s);
    for (const [move, end, target] of [
        ['movePreviewResize', 'endPreviewResize', 'previewImageWrap'],
        ['moveFramePickerResize', 'endFramePickerResize', 'state.container']
    ]) {
        const moveBody = app.slice(app.indexOf(`function ${move}(`), app.indexOf(`function ${end}(`));
        const endBody = app.slice(app.indexOf(`function ${end}(`), app.indexOf('\nfunction ', app.indexOf(`function ${end}(`) + 1));
        assert.doesNotMatch(moveBody, /fitReleasedPreview/);
        assert.ok(endBody.includes(`fitReleasedPreview(${target})`));
        assert.ok(endBody.indexOf('fitReleasedPreview(') < endBody.indexOf("classList.remove('is-preview-widened')"));
        assert.match(endBody, /persist(?:Preview|FramePicker)Size\(/);
    }
});


test('uses flat backgrounds except for the animated barber pole and removes decorative drop-zone borders', () => {
    const gradients = [...css.matchAll(/(?:repeating-)?(?:linear|radial|conic)-gradient\(/g)];
    assert.equal(gradients.length, 1);
    assert.match(css, /\.header-progress-fill\s*\{[^}]*background-image:\s*linear-gradient\(-45deg,/s);
    assert.doesNotMatch(accessibilityCss, /(?:linear|radial|conic)-gradient\(/);
    assert.doesNotMatch(css, /--(?:drop|drop-hover|card)-gradient|filter:\s*drop-shadow/);
    assert.match(css, /\.drop-zone\s*\{[^}]*background:\s*var\(--surface\)/s);
    assert.match(css, /\.preview-resize-handle::before\s*\{[^}]*clip-path:\s*polygon/s);
    assert.doesNotMatch(css, /\.drop-zone::(?:before|after)/);
    assert.doesNotMatch(css, /outline:\s*[^;{}]*dashed/);
    assert.match(css, /\.drop-zone:not\(\.has-image\):not\(\.has-video\):not\(\.has-gif\):not\(\.is-uploading\)\s*\{[^}]*cursor:\s*pointer/);
});


test('theme selectors only define color tokens and native color scheme; feedback layout is shared', () => {
    const sources = css + '\n' + accessibilityCss;
    const stripped = sources.replace(/\/\*[\s\S]*?\*\//g, '');
    const themeRules = [...stripped.matchAll(/([^{}]*data-bs-theme[^{}]*)\{([^{}]*)\}/g)];
    assert.equal(themeRules.length, 1);
    for (const [, selector, declarations] of themeRules) {
        assert.equal(selector.trim(), ':root[data-bs-theme="light"]');
        for (const declaration of declarations.split(';').map(x => x.trim()).filter(Boolean)) {
            assert.match(declaration, /^(?:color-scheme:\s*light|--[\w-]+:\s*(?:#[\da-f]{6}|rgba?\([^)]*\)|var\(--[\w-]+\)))$/i);
        }
    }
    assert.match(css, /(?:^|[}])\s*(?:\/\*[^]*?\*\/\s*)?\.workflow-stage\s*\{[^}]*display:\s*flex/s);
});

test('settings selectors are LTR and settings controls are stacked at all widths', () => {
    assert.match(html, /id="localeSelect" dir="ltr"/);
    assert.match(app, /option\.dir = 'ltr'/);
    assert.match(css, /\.settings-row\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch/s);
    assert.match(accessibilityCss, /\.locale-select\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;[^}]*direction:\s*ltr;[^}]*text-align:\s*left/s);
    assert.match(accessibilityCss, /\.settings-font-size-control\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*stretch/s);
});

test('engine visibility chips are keyboard-accessible, persistent and update the engine panel', () => {
    assert.match(html, /id="engineSettingsChips" role="group" aria-labelledby="engineSettingsHeading"/);
    assert.match(app, /chip\.type = 'button'/);
    assert.match(app, /chip\.setAttribute\('aria-pressed', String\(selected\)\)/);
    assert.match(app, /settings\.hiddenEngines = toggleEngineVisibility[\s\S]*?saveSettings\('hiddenEngines'\);\s*renderEngineControls\(\);\s*updateUploadFeedback\(\);/);
    assert.match(app, /function renderEngineControls\(\)[\s\S]*?for \(const id of getVisibleEngineIds\(\)\)/);
    assert.match(app, /getActiveEngines\(\)\.map/);
    assert.match(css, /\.engine-settings-chip\s*\{[^}]*color:\s*var\(--status-error\)/s);
    assert.match(css, /\.engine-settings-chip\[aria-pressed="true"\]\s*\{[^}]*color:\s*var\(--status-success\)/s);
});


test('mobile empty intake uses the dynamic viewport and grows below header and feedback only without a preview', () => {
    const mobileLayout = css.slice(css.lastIndexOf('/* Mobile empty intake'));
    assert.match(css, /@media \(max-width: 768px\)\s*\{\s*body\s*\{[^}]*min-height:\s*100dvh/s);
    assert.match(css, /\.workspace-shell\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*min-height:\s*100dvh/s);
    assert.match(mobileLayout, /@media \(max-width: 768px\)/);
    const empty = '.main.no-image:has(#dropZone:not(.has-image):not(.has-video):not(.has-gif))';
    assert.match(cssRule(mobileLayout, '.workspace-shell > ' + empty), /flex:\s*1 0 auto;[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s);
    assert.match(cssRule(mobileLayout, empty + ' > .intake-column'), /flex:\s*1 0 auto;[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s);
    assert.match(cssRule(mobileLayout, '.main.no-image #dropZone:not(.has-image):not(.has-video):not(.has-gif)'), /flex:\s*1 0 auto;[^}]*min-height:\s*0/s);
});

test('closed Settings drawer and other surfaces have no decorative shadow or blur', () => {
    assert.match(css, /\.panel\s*\{[^}]*box-shadow:\s*none/s);
    const shadows = [...css.matchAll(/box-shadow:\s*([^;]+);/g)].map(m => m[1]);
    assert.ok(shadows.every(v => v === 'none' || v.startsWith('inset ')));
    assert.doesNotMatch(css, /backdrop-filter:\s*blur\(/);
    assert.match(accessibilityCss, /box-shadow:\s*0 0 0/);
});


test('settings header follows the actual workspace header height and uses mobile fallback', () => {
    assert.match(cssRule(css, '.panel-header'), /flex:\s*0 0 auto;[^}]*height:\s*var\(--settings-header-height, 4\.125rem\)/s);
    assert.match(css, /@media \(max-width: 640px\)\s*\{\s*\.panel-header\s*\{[^}]*height:\s*var\(--settings-header-height, 3\.8125rem\)/s);
    assert.match(app, /workspaceHeader\.getBoundingClientRect\(\)\.height/);
    assert.match(app, /settingsDrawer\.style\.setProperty\('--settings-header-height'/);
    assert.match(app, /new ResizeObserver\(syncSettingsHeaderHeight\)/);
    assert.match(app, /setProperty\('--root-font-size', `\$\{size\}px`\);[\s\S]*?syncSettingsHeaderHeight\(\);/);
    assert.match(app, /syncSettingsHeaderHeight\(\);\s*recoverRootFontSize\(target\);/);
});

test('settings drawer and overlay use ease-out with reduced motion respected', () => {
    assert.match(cssRule(css, '.panel'), /transition:\s*transform 0\.3s ease-out/);
    assert.match(cssRule(css, '.overlay'), /transition:\s*opacity 0\.3s ease-out/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?transition-duration:\s*0\.01ms !important/);
});


test('desktop empty intake centers a responsive near-square workspace without changing active media or mobile layout', () => {
    const desktopLayout = css.slice(css.lastIndexOf('/* Center the desktop intake'), css.lastIndexOf('/* Mobile empty intake'));
    assert.match(desktopLayout, /@media \(width > 768px\)/);
    const empty = '.workspace-shell:has(> .main.no-image #dropZone:not(.has-image):not(.has-video):not(.has-gif))';
    const shell = cssRule(desktopLayout, empty);
    assert.match(shell, /flex:\s*0 0 auto;[^}]*width:\s*min\(100%, max\(48rem, 100vh\)\);[^}]*width:\s*min\(100%, max\(48rem, 100dvh\)\);[^}]*margin-block:\s*auto;[^}]*padding:\s*1rem/s);
    assert.match(cssRule(desktopLayout, '.main.no-image #dropZone:not(.has-image):not(.has-video):not(.has-gif)'), /min-height:\s*max\(24rem, 75dvh\)/);
});


test('loaded desktop workspace fills available width and preview release uses parent bounds', () => {
    const desktopLayout = css.slice(css.lastIndexOf('/* Center the desktop intake'), css.lastIndexOf('/* Mobile empty intake'));
    assert.match(cssRule(desktopLayout, '.workspace-shell'), /width:\s*100%;[^}]*padding-inline:\s*1rem/s);
    assert.doesNotMatch(css, /is-preview-extended|--preview-offset/);
    assert.doesNotMatch(app, /fitPreviewGeometry|requestedPreviewWidths|layoutPreviewWidth/);
    assert.match(app, /fitPreviewWidth\(width, parent\.clientWidth/);
});

test('keeps accordion heading icons separate from translated text', () => {
    assert.match(html, /<h2[^>]*id="preprocessHeading"[^>]*><button[^>]*>\s*<span class="accordion-title"><i class="bi bi-sliders" aria-hidden="true"><\/i><span data-i18n="preprocess.heading">Image operations<\/span><\/span>/);
    assert.match(html, /<h2[^>]*id="engineHeading"[^>]*><button[^>]*>\s*<span class="accordion-title"><i class="bi bi-search" aria-hidden="true"><\/i><span data-i18n="engines.summary">Search engines<\/span><\/span>/);
    assert.match(html, /data-i18n="preprocess.dataHeading">File information<\/span>/);
    assert.equal(languages[0]['preprocess.dataHeading'], 'File information');
    assert.equal(languages[1]['preprocess.dataHeading'], 'Información del archivo');
});


test('Image Link is a native new-tab anchor with the current hosted URL only while ready', () => {
    const tag = html.match(/<a[^>]+id="imageLink"[^>]*>/)?.[0] || '';
    assert.match(tag, /target="_blank"/);
    assert.match(tag, /rel="noopener noreferrer"/);
    assert.match(tag, /hidden/);
    assert.doesNotMatch(tag, /href=|disabled|onclick=/);
    assert.match(html, /data-i18n="action.imageLink">Image Link/);
    assert.doesNotMatch(app, /copyLinkBtn|Self-hosted image link copied|imageLink\.addEventListener/);
    const block = app.match(/    if \(imageLink\) \{[\s\S]*?\n    \}/)?.[0];
    assert.ok(block);
    const update = new Function('imageLink', 'uploadState', 'hostedUrl', block);
    const anchor = {hidden: true, removeAttribute(name) { delete this[name]; }};
    update(anchor, 'ready', 'https://example.com/media/a.jpg');
    assert.equal(anchor.hidden, false);
    assert.equal(anchor.href, 'https://example.com/media/a.jpg');
    update(anchor, 'ready', 'https://example.com/media/b.jpg');
    assert.equal(anchor.href, 'https://example.com/media/b.jpg');
    for (const state of ['uploading', 'checking', 'expired', 'failed', 'empty']) {
        update(anchor, 'ready', 'https://example.com/media/a.jpg');
        update(anchor, state, 'https://example.com/media/a.jpg');
        assert.equal(anchor.hidden, true);
        assert.equal(anchor.href, undefined);
    }
    update(anchor, 'ready', null);
    assert.equal(anchor.hidden, true);
    assert.equal(anchor.href, undefined);
});

test('all accordion titles are inside native full-row buttons with chevrons and no action text', () => {
    for (const id of ['imageInfoToggleBtn','exifToggleBtn','fileOperationsToggleBtn','imageOperationsToggleBtn','enginePickerToggleBtn']) {
        const control = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>[\\s\\S]*?<\\/button>`))?.[0];
        assert.ok(control,id);
        assert.match(control,/class="info-toggle-btn accordion-header"/);
        assert.match(control,/class="accordion-title"/);
        assert.match(control,/class="bi bi-chevron-(?:up|down) accordion-chevron"/);
        assert.doesNotMatch(control,/exif\.(?:expand|collapse)|>Expand<|>Collapse</);
    }
    const settings = html.match(/<button[^>]*id="settingsBtn"[^>]*>[\s\S]*?<\/button>/)[0];
    assert.match(settings,/data-i18n-aria-label="nav.settings"/);
    assert.doesNotMatch(settings,/<span|>Settings</);
    assert.match(css,/\.info-toggle-btn\.accordion-header\s*\{[^}]*width:\s*100%/s);
    assert.doesNotMatch(css,/\.is-collapsed/);
    assert.match(css,/\.image-data-panel\s*\{\s*grid-auto-rows:\s*min-content;\s*align-self:\s*start;/s);
});


test('uses file terminology for shared workflow feedback and preserves image-specific labels', () => {
    const dir = resolve(frontend, '..', 'defaults', 'languages');
    const locales = readdirSync(dir).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(resolve(dir, name), 'utf8')));
    const english = locales.find(lang => lang.locale === 'en').translations;
    assert.equal(english['stage.uploadingTitle'], 'Uploading file…');
    assert.equal(english['stage.checkingTitle'], 'Checking file');
    assert.equal(english['stage.emptyTitle'], 'Ready for a file');
    assert.equal(english['stage.expiredTitle'], 'File expired');
    assert.equal(english['status.progress'], 'File processing progress');
    assert.equal(english['stage.readyTitle'], 'Image ready');
    assert.equal(english['action.imageLink'], 'Image Link');
    assert.equal(english['preprocess.heading'], 'Image operations');
    assert.equal(english['batch.heading'], 'Image batch');
    assert.equal(english['drop.title'], 'Paste or Drop an image or video');
    assert.match(html, /data-i18n="stage.emptyTitle">Ready for a file/);
    assert.match(html, /aria-label="File processing progress" data-i18n-aria-label="status.progress"/);
    for (const {locale, translations: t} of locales) {
        assert.equal(t['stage.expiredTitle'], t['upload.expired'], locale);
        assert.notEqual(t['stage.uploadingTitle'], t['stage.readyTitle'], locale);
    }
    assert.equal(locales.find(lang => lang.locale === 'pt-BR').translations['stage.uploadingTitle'], 'Enviando arquivo…');
    assert.equal(locales.find(lang => lang.locale === 'pt-PT').translations['stage.uploadingTitle'], 'A enviar ficheiro…');
});
