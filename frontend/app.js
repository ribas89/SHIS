import { dataUrlToFile, readFileAsDataUrl } from './modules/media-controller.js';
import { createDispatchId, escapeAttribute, escapeHtml } from './modules/dispatch-controller.js';
import { createEngineRegistry } from './modules/engine-controller.mjs';
import { normalizeHiddenEngines, visibleEngineIds, toggleEngineVisibility } from './modules/engine-visibility.mjs';
import { loadConfig } from './modules/config-controller.mjs';
import { formatBytes } from './modules/ui-controller.js';
import { formatVideoTime, validateVideoMetadata, videoFrameFilename } from './modules/video-frame-controller.mjs';
import { GifFrameDecoder, gifFrameFilename } from './modules/gif-frame-controller.mjs';
import { detectAnimatedImageFormat, AnimatedWebPFrameDecoder } from './modules/animated-webp-frame-controller.mjs';
import { createImageOperationsRecipe, validateImageOperationsRecipe } from './modules/image-operations-controller.mjs';
import { readImageUrlParameter, buildImageUrlPagePath, clearImageUrlPagePath } from './modules/share-url-controller.mjs';
import { groupPerceptualDuplicates, normalizeThreshold } from './modules/duplicate-controller.js';
import { isSvgFile, rasterizeSvgFile } from './modules/svg-controller.mjs';
import { isSizeControlVisible, revealSizeControl, isSettingsLauncherVisible } from './modules/interface-size-controller.mjs';
import { fitPreviewWidth } from './modules/preview-size-controller.mjs';
import { postWithUploadProgress } from './modules/xhr-upload-controller.mjs';

const Core = window.ImageXpertCore;
const I18n = window.ImageXpertI18n;
const Theme = window.ImageXpertTheme;
const configuration = await loadConfig().catch(error => {
    console.error('Configuration initialization failed:', error);
    const message = document.getElementById('uploadFeedbackTitle');
    if (message) message.textContent = 'Configuration unavailable. Reload the page to retry.';
    document.getElementById('previewStatusCard')?.removeAttribute('hidden');
    throw error;
});
const DEFAULT_SETTINGS = configuration.defaults;
Theme.configureDefault(DEFAULT_SETTINGS.theme);
I18n.configure(configuration.languages, DEFAULT_SETTINGS.defaultLocale);
let activeLocale = I18n.getLocale(localStorage);
I18n.apply(document, activeLocale);
const APP_VERSION = '1.8.99';
const SEARCH_ENGINES = createEngineRegistry(configuration.engines);
const engineIds = Object.keys(SEARCH_ENGINES);
const localeSelect = document.getElementById('localeSelect');
for (const language of configuration.languages) {
    if (!Object.hasOwn(I18n.dictionaries, language.locale)) continue;
    const option = document.createElement('option');
    option.value = language.locale;
    option.dir = 'ltr';
    option.textContent = language.name;
    localeSelect.append(option);
}
localeSelect.value = activeLocale;

const workspaceHeader = document.querySelector('.workspace-shell > .header');
const settingsDrawer = document.getElementById('panel');

// Synchronize the full header height across breakpoints and translated labels.
function syncSettingsHeaderHeight() {
    if (!workspaceHeader || !settingsDrawer) return;
    const height = workspaceHeader.getBoundingClientRect().height;
    if (height > 0) settingsDrawer.style.setProperty('--settings-header-height', `${height}px`);
}

if (workspaceHeader && typeof ResizeObserver === 'function') {
    const headerResizeObserver = new ResizeObserver(syncSettingsHeaderHeight);
    headerResizeObserver.observe(workspaceHeader);
}

function applyRootFontSize(value) {
    const size = Theme.normalizeRootFontSize(value);
    document.documentElement.style.setProperty('--root-font-size', `${size}px`);
    // The visibility guard measures immediately after changing the font size.
    syncSettingsHeaderHeight();

    const input = document.getElementById('rootFontSizeInput');
    if (input) {
        input.value = String(size);
    }
    return size;
}

function getRootFontSizePx() {
    const computed = Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize);
    return Number.isFinite(computed) && computed > 0 ? computed : 16;
}

let currentImageUrl = '';
let currentImageData = null;
// Keep only the active hosted image, not a growing cache of media URLs.
let currentHostedMedia = null;
let hostedUrl = null;
let hostedAt = null;
let hostedExpiresAt = null;
let importedSourceType = null;
let currentBatch = [];
let duplicateGroups = [];
let lastHashes = null;
let imageAnalysisGeneration = 0;
let originalHashes = null;
let roiOriginalSource = '';
let originalImageSnapshot = null;
let currentExifStatus = 'empty';
let currentExifEntries = [];
let currentExifGps = null;
let exifDetailsExpanded = DEFAULT_SETTINGS.expanded.exifInformation;
let imageInfoExpanded = DEFAULT_SETTINGS.expanded.fileInformation;
let exifReadGeneration = 0;
let preprocessUndoStack = [];
let preprocessUndoBytes = 0;
const MAX_PREPROCESS_UNDO_STEPS = 10;
const MAX_PREPROCESS_UNDO_CHARS = 32 * 1024 * 1024;
let preprocessRedoStack = [];
let preprocessRedoBytes = 0;
const PREVIEW_SIZE_STORAGE_KEY = 'imagexpert_preview_size_v1';
const FRAME_PICKER_SIZE_STORAGE_KEY = 'imagexpert_frame_picker_size_v1';
let currentFileMetadata = null;
let lastPreprocessing = [];
let dispatches = [];
let activeOperation = null;
let lastFocusedElement = null;
try {
    localStorage.removeItem('rs_history');
    localStorage.removeItem('imagexpert_gallery');
    localStorage.removeItem('rs_portable_settings_backup');
} catch {
    // Removing legacy history is best-effort when browser storage is restricted.
}
const migratedState = Core.migrateState({
    version: localStorage.getItem('rs_schema_version'),
    settings: localStorage.getItem('rs_settings'),
    engines: null
}, Object.keys(SEARCH_ENGINES), { settings: { rootFontSize: DEFAULT_SETTINGS.rootFontSize, hiddenEngines: DEFAULT_SETTINGS.hiddenEngines }, engines: Object.keys(SEARCH_ENGINES) });
let settings = migratedState.settings;
settings.rootFontSize = applyRootFontSize(Theme.normalizeRootFontSize(settings.rootFontSize, DEFAULT_SETTINGS.rootFontSize));
settings.hiddenEngines = normalizeHiddenEngines(Array.isArray(settings.hiddenEngines) ? settings.hiddenEngines : DEFAULT_SETTINGS.hiddenEngines, engineIds);
function getVisibleEngineIds() {
    return visibleEngineIds(engineIds, settings.hiddenEngines);
}
function getActiveEngines() {
    return getVisibleEngineIds().filter(id => SEARCH_ENGINES[id].state === 'active');
}
let currentUploadPromise = null;
let currentUploadController = null;
let uploadGeneration = 0;
let currentUploadState = '';
let persistentFeedbackError = '';
let persistentFeedbackNotice = '';
let currentImageDimensionsLabel = '';
let currentPreviewSource = '';
let cameraStream = null;
let cameraRequestId = 0;

const dropZone = document.getElementById('dropZone');
const intakeColumn = document.querySelector('.intake-column');
const closePreviewButton = document.getElementById('closePreviewBtn');
const closeVideoPreviewButton = document.getElementById('closeVideoPreviewBtn');
const closeGifPreviewButton = document.getElementById('closeGifPreviewBtn');
const chooseFileBtn = document.getElementById('chooseFileBtn');
const pasteClipboardBtn = document.getElementById('pasteClipboardBtn');
const fileInput = document.getElementById('fileInput');
const cameraDialog = document.getElementById('cameraDialog');
const cameraVideo = document.getElementById('cameraVideo');
const cameraError = document.getElementById('cameraError');
const cameraCaptureBtn = document.getElementById('cameraCaptureBtn');
const previewImage = document.getElementById('previewImage');
const uploadFeedback = document.getElementById('uploadFeedback');
const previewStatusCard = document.getElementById('previewStatusCard');
const uploadFeedbackIcon = document.getElementById('uploadFeedbackIcon');
const uploadFeedbackTitle = document.getElementById('uploadFeedbackTitle');
const uploadFeedbackText = document.getElementById('uploadFeedbackText');
const frameFeedbackProgress = document.getElementById('frameFeedbackProgress');
const frameFeedbackProgressFill = document.getElementById('frameFeedbackProgressFill');
const imageControls = document.getElementById('imageControls');
const fileOperations = document.getElementById('fileOperations');
const fileOperationsContent = document.getElementById('fileOperationsContent');
const fileOperationsToggleBtn = document.getElementById('fileOperationsToggleBtn');
const imageDataPanel = document.getElementById('imageDataPanel');
const exifSummary = document.getElementById('exifSummary');
const exifSection = document.querySelector('.exif-section');
const exifDetails = document.getElementById('exifDetails');
const exifToggleBtn = document.getElementById('exifToggleBtn');
const imageInfoDetails = document.getElementById('imageInfoDetails');
const imageInfoToggleBtn = document.getElementById('imageInfoToggleBtn');
const imageInfoFieldCount = document.getElementById('imageInfoFieldCount');
const exifFieldCount = document.getElementById('exifFieldCount');
const gpsMapSection = document.getElementById('gpsMapSection');
const gpsMapFrame = document.getElementById('gpsMapFrame');
const gpsMapCoordinates = document.getElementById('gpsMapCoordinates');
const gpsMapOpenLink = document.getElementById('gpsMapOpenLink');
const imageLink = document.getElementById('imageLink');
const downloadButton = document.getElementById('downloadBtn');

function setSectionFieldCount(element, count) {
    if (!element) return;
    const safeCount = Math.max(0, Number(count) || 0);
    const formattedCount = I18n.formatNumber(safeCount, activeLocale);
    element.textContent = tr(safeCount === 1 ? 'metadata.fieldCountOne' : 'metadata.fieldCount', {
        count: formattedCount
    });
}

function updateImageInfoFieldCount() {
    const metadataCount = document.querySelectorAll('#fileMetadata .metadata-card').length;
    const hashCount = document.querySelectorAll('#hashGrid .hash-card[data-copy]').length;
    setSectionFieldCount(imageInfoFieldCount, metadataCount + hashCount);
}

function updateExifFieldCount() {
    setSectionFieldCount(exifFieldCount, currentExifEntries.length);
}

function updateImageInfoAccordion() {
    if (!imageInfoDetails || !imageInfoToggleBtn) return;
    updatePanelDisclosure(imageInfoDetails, imageInfoToggleBtn, imageInfoExpanded);
}

if (imageInfoToggleBtn) {
    imageInfoToggleBtn.addEventListener('click', () => {
        imageInfoExpanded = !imageInfoExpanded;
        updateImageInfoAccordion();
    });
    updateImageInfoAccordion();
}

function updateExifAccordion() {
    if (!exifDetails || !exifToggleBtn) return;
    const hasExif = currentExifStatus === 'found';
    updatePanelDisclosure(exifDetails, exifToggleBtn, hasExif && exifDetailsExpanded);
}

if (exifToggleBtn) {
    exifToggleBtn.addEventListener('click', () => {
        if (currentExifStatus !== 'found') return;
        exifDetailsExpanded = !exifDetailsExpanded;
        updateExifAccordion();
    });
    updateExifAccordion();
}

const previewContainer = document.querySelector('.preview-container');
const previewImageWrap = document.querySelector('.preview-image-wrap');
const previewResizeHandle = document.getElementById('previewResizeHandle');
const videoFrameResizeHandle = document.getElementById('videoFrameResizeHandle');
const gifFrameResizeHandle = document.getElementById('gifFrameResizeHandle');
const framePickerResizeHandles = [videoFrameResizeHandle, gifFrameResizeHandle].filter(Boolean);
let previewResizeState = null;
let framePickerResizeState = null;
const enginePicker = document.getElementById('enginePicker');
const enginePickerContent = document.getElementById('enginePickerContent');
const enginePickerToggleBtn = document.getElementById('enginePickerToggleBtn');
const imageOperationsContent = document.getElementById('imageOperationsContent');
const imageOperationsToggleBtn = document.getElementById('imageOperationsToggleBtn');
const controlRail = document.querySelector('.control-rail');
const mainContent = document.getElementById('mainContent');
const expiredUtilityPanel = imageControls?.querySelector('.utility-panel');
const feedbackSelectFrameBtn = document.getElementById('feedbackSelectFrameBtn');
let fileOperationsExpanded = DEFAULT_SETTINGS.expanded.fileOperations;
let enginePickerExpanded = DEFAULT_SETTINGS.expanded.searchEngines;
let imageOperationsExpanded = DEFAULT_SETTINGS.expanded.imageOperations;

function updatePanelDisclosure(content, button, expanded) {
    if (!content || !button) return;
    content.hidden = !expanded;
    button.setAttribute('aria-expanded', String(expanded));
    const icon = button.querySelector('.accordion-chevron');
    if (icon) icon.className = `bi bi-chevron-${expanded ? 'up' : 'down'} accordion-chevron`;
}

function updatePanelDisclosures() {
    updatePanelDisclosure(fileOperationsContent, fileOperationsToggleBtn, fileOperationsExpanded);
    updatePanelDisclosure(enginePickerContent, enginePickerToggleBtn, enginePickerExpanded);
    updatePanelDisclosure(imageOperationsContent, imageOperationsToggleBtn, imageOperationsExpanded);
}

fileOperationsToggleBtn?.addEventListener('click', () => {
    fileOperationsExpanded = !fileOperationsExpanded;
    updatePanelDisclosures();
});
enginePickerToggleBtn?.addEventListener('click', () => {
    enginePickerExpanded = !enginePickerExpanded;
    updatePanelDisclosures();
});
imageOperationsToggleBtn?.addEventListener('click', () => {
    imageOperationsExpanded = !imageOperationsExpanded;
    updatePanelDisclosures();
});
updatePanelDisclosures();
const statusBar = document.getElementById('statusBar');
const statusText = document.getElementById('statusText');
const progressBar = document.getElementById('progressBar');
const progressFill = document.getElementById('progressFill');
const cancelOperationBtn = document.getElementById('cancelOperationBtn');
const headerProgress = document.getElementById('headerProgress');
const headerProgressTasks = new Set();
const videoFramePicker = document.getElementById('videoFramePicker');
const videoFrameControls = document.getElementById('videoFrameControls');
const videoPreview = document.getElementById('videoPreview');
const videoSeek = document.getElementById('videoSeek');
const gifFramePicker = document.getElementById('gifFramePicker');
const gifFrameControls = document.getElementById('gifFrameControls');
const gifFrameCanvas = document.getElementById('gifFrameCanvas');
const gifSeek = document.getElementById('gifSeek');
let activeFrameFeedback = null;
let activeGifFile = null;
let activeGifHostedSource = '';
let frameOperationController = null;
let activeGifDecoder = null;
let activeGifFrame = null;
let gifFrameRenderGeneration = 0;
let activeFrameSelectionKind = null;
const resizeDialog = document.getElementById('resizeDialog');
const resizeForm = document.getElementById('resizeForm');
const resizeWidthInput = document.getElementById('resizeWidthInput');
const resizeHeightInput = document.getElementById('resizeHeightInput');
const resizeAspectLock = document.getElementById('resizeAspectLock');
const resizeDialogError = document.getElementById('resizeDialogError');
let resizeAspectRatio = 1;

function tr(key, values = {}) {
    return I18n.t(key, activeLocale, values);
}

function setFeedbackMessage(msg, _icon = '✓', err = false) {
    if (err) {
        persistentFeedbackError = String(msg);
        persistentFeedbackNotice = '';
    } else {
        persistentFeedbackError = '';
        persistentFeedbackNotice = String(msg);
    }
    updateUploadFeedback();
}

async function readClipboardImageOrUrl() {
    const clipboard = navigator.clipboard;
    if (!clipboard) {
        setFeedbackMessage(tr('paste.unavailable'), '⚠️', true);
        return false;
    }

    let clipboardError = null;
    let readMethodAvailable = false;

    if (typeof clipboard.read === 'function') {
        readMethodAvailable = true;
        try {
            const items = await clipboard.read();
            for (const item of items) {
                const imageType = item.types.find((type) => type.startsWith('image/'));
                if (!imageType) continue;

                const blob = await item.getType(imageType);
                const extension = imageType === 'image/jpeg'
                    ? 'jpg'
                    : (imageType.split('/').pop() || 'png').replace(/\+.*$/, '').replace(/^x-/, '');
                const file = new File([blob], `clipboard-image-${Date.now()}.${extension}`, {
                    type: imageType,
                    lastModified: Date.now()
                });
                await loadFromFile(file);
                return true;
            }
        } catch (error) {
            clipboardError = error;
        }
    }

    if (typeof clipboard.readText === 'function') {
        readMethodAvailable = true;
        try {
            const text = await clipboard.readText();
            const url = extractHttpUrl(text);
            if (url) {
                await loadFromUrl(url);
                return true;
            }
        } catch (error) {
            clipboardError ||= error;
        }
    }

    if (!readMethodAvailable) {
        setFeedbackMessage(tr('paste.unavailable'), '⚠️', true);
    } else if (clipboardError) {
        const denied = ['NotAllowedError', 'SecurityError'].includes(clipboardError.name);
        setFeedbackMessage(tr(denied ? 'paste.blocked' : 'paste.failed'), '⚠️', true);
    } else {
        setFeedbackMessage(tr('paste.empty'), '⚠️', true);
    }
    return false;
}

function stopCameraStream() {
    cameraRequestId += 1;
    if (cameraStream) {
        cameraStream.getTracks().forEach((track) => track.stop());
        cameraStream = null;
    }
    if (cameraVideo) {
        cameraVideo.pause();
        cameraVideo.srcObject = null;
        cameraVideo.hidden = true;
    }
    if (cameraCaptureBtn) cameraCaptureBtn.disabled = true;
}

function getCameraErrorMessage(error) {
    if (error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError' || error?.name === 'SecurityError') {
        return tr('camera.denied');
    }
    if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') {
        return tr('camera.notFound');
    }
    if (error?.name === 'NotReadableError' || error?.name === 'TrackStartError') {
        return tr('camera.busy');
    }
    return tr('camera.failed');
}

async function openCameraCapture() {
    if (!cameraDialog || typeof cameraDialog.showModal !== 'function') {
        setFeedbackMessage(tr('camera.failed'), '⚠️', true);
        return;
    }
    if (cameraDialog.open) return;

    cameraError.textContent = '';
    cameraError.hidden = true;
    cameraVideo.hidden = true;
    cameraCaptureBtn.disabled = true;
    cameraDialog.showModal();

    if (window.isSecureContext === false || !navigator.mediaDevices?.getUserMedia) {
        cameraError.textContent = tr('camera.secure');
        cameraError.hidden = false;
        return;
    }

    const requestId = ++cameraRequestId;
    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: { ideal: 'environment' } }
        });

        if (!cameraDialog.open || requestId !== cameraRequestId) {
            stream.getTracks().forEach((track) => track.stop());
            return;
        }

        cameraStream = stream;
        cameraVideo.srcObject = stream;
        cameraVideo.hidden = false;
        await cameraVideo.play();

        if (cameraVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && cameraVideo.videoWidth > 0) {
            cameraCaptureBtn.disabled = false;
        } else {
            cameraVideo.addEventListener('loadeddata', () => {
                if (cameraDialog.open && cameraStream) cameraCaptureBtn.disabled = false;
            }, { once: true });
        }
    } catch (error) {
        if (!cameraDialog.open || requestId !== cameraRequestId) return;
        cameraVideo.hidden = true;
        cameraError.textContent = getCameraErrorMessage(error);
        cameraError.hidden = false;
    }
}

async function captureCameraPhoto() {
    if (!cameraStream || !cameraVideo.videoWidth || !cameraVideo.videoHeight) {
        cameraError.textContent = tr('camera.waiting');
        cameraError.hidden = false;
        return;
    }

    let photoFile;
    try {
        const canvas = document.createElement('canvas');
        canvas.width = cameraVideo.videoWidth;
        canvas.height = cameraVideo.videoHeight;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas is unavailable.');

        context.drawImage(cameraVideo, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
        if (!blob) throw new Error('Photo encoding failed.');

        photoFile = new File([blob], `shis-camera-${Date.now()}.jpg`, {
            type: 'image/jpeg',
            lastModified: Date.now()
        });
    } catch {
        cameraError.textContent = tr('camera.captureFailed');
        cameraError.hidden = false;
        return;
    }

    stopCameraStream();
    if (cameraDialog.open) cameraDialog.close();
    await loadFromFile(photoFile);
}

function setVideoFrameFeedback(state, title, message, progress = null) {
    activeFrameFeedback = { state, title, message, progress };
    if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = state !== 'ready';
    updateUploadFeedback();
}

function setGifFrameFeedback(state, title, message) {
    activeFrameFeedback = { state, title, message, progress: null, hideTitle: state === 'seeking' };
    if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = state !== 'ready';
    updateUploadFeedback();
}


function hasDecodedVideoFrame(video) {
    return Boolean(video && !video.seeking
        && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
        && video.videoWidth > 0 && video.videoHeight > 0);
}

function waitForDecodedVideoFrame(video, signal, timeoutMs = 15_000) {
    if (hasDecodedVideoFrame(video)) return Promise.resolve();
    return new Promise((resolve, reject) => {
        let timeout;
        let poll;
        let frameCallbackId = null;
        const cleanup = () => {
            clearTimeout(timeout);
            clearInterval(poll);
            video.removeEventListener('loadeddata', checkReady);
            video.removeEventListener('canplay', checkReady);
            video.removeEventListener('playing', checkReady);
            video.removeEventListener('timeupdate', checkReady);
            video.removeEventListener('seeked', checkReady);
            video.removeEventListener('error', onError);
            signal?.removeEventListener('abort', onAbort);
            if (frameCallbackId !== null && typeof video.cancelVideoFrameCallback === 'function') {
                video.cancelVideoFrameCallback(frameCallbackId);
            }
        };
        const finishIfReady = () => {
            if (!hasDecodedVideoFrame(video)) return false;
            cleanup();
            resolve();
            return true;
        };
        const checkReady = () => {
            if (finishIfReady()) return;
            if (frameCallbackId === null && typeof video.requestVideoFrameCallback === 'function') {
                frameCallbackId = video.requestVideoFrameCallback(() => {
                    frameCallbackId = null;
                    finishIfReady();
                });
            }
        };
        const onError = () => {
            cleanup();
            reject(new Error('The browser could not decode a video frame.'));
        };
        const onAbort = () => {
            cleanup();
            reject(new DOMException('Video frame wait cancelled.', 'AbortError'));
        };

        video.addEventListener('loadeddata', checkReady);
        video.addEventListener('canplay', checkReady);
        video.addEventListener('playing', checkReady);
        video.addEventListener('timeupdate', checkReady);
        video.addEventListener('seeked', checkReady);
        video.addEventListener('error', onError, { once: true });
        signal?.addEventListener('abort', onAbort, { once: true });
        poll = setInterval(checkReady, 100);
        timeout = setTimeout(() => {
            cleanup();
            reject(new Error('Timed out while waiting for the browser to decode a video frame.'));
        }, timeoutMs);
        checkReady();
        if (signal?.aborted) onAbort();
    });
}

async function ensureVideoFrameDecoded(video, signal, timeoutMs = 15_000) {
    if (hasDecodedVideoFrame(video)) return;
    const readiness = waitForDecodedVideoFrame(video, signal, timeoutMs);
    // Firefox for Android can expose metadata without decoding the first frame
    // when preload=metadata. A muted play request forces a frame decode; pause
    // as soon as the current frame is available so the user can scrub manually.
    if (video.paused) {
        try {
            const playRequest = video.play();
            if (playRequest && typeof playRequest.catch === 'function') playRequest.catch(() => {});
        } catch {
            // Readiness events and the polling fallback may still complete.
        }
    }
    try {
        await readiness;
    } finally {
        video.pause();
    }
}


function renderFileMetadata() {
    const container = document.getElementById('fileMetadata');
    container.replaceChildren();
    if (!currentFileMetadata) {
        updateImageInfoFieldCount();
        return;
    }

    const entries = [
        [tr('metadata.type'), currentFileMetadata.type || tr('value.unknown')],
        [tr('metadata.size'), formatBytes(currentFileMetadata.size, activeLocale)],
        [tr('metadata.dimensions'), currentFileMetadata.width && currentFileMetadata.height ? `${I18n.formatNumber(currentFileMetadata.width, activeLocale)} × ${I18n.formatNumber(currentFileMetadata.height, activeLocale)}` : tr('value.pending')],
        [tr('metadata.modified'), currentFileMetadata.lastModified ? I18n.formatDate(currentFileMetadata.lastModified, activeLocale) : tr('value.unknown')]
    ];
    for (const [label, value] of entries) {
        const card = document.createElement('div');
        card.className = 'metadata-card';
        const heading = document.createElement('strong');
        heading.textContent = label;
        const separator = document.createElement('span');
        separator.className = 'metadata-separator info-separator';
        separator.textContent = ':';
        separator.setAttribute('aria-hidden', 'true');
        const detail = document.createElement('span');
        detail.className = 'metadata-value';
        detail.textContent = String(value);
        card.append(heading, separator, detail);
        container.append(card);
    }
    updateImageInfoFieldCount();
}



function renderExifGpsMap(gps) {
    if (!gpsMapSection || !gpsMapFrame || !gpsMapCoordinates || !gpsMapOpenLink) return;

    const latitude = Number(gps?.latitude);
    const longitude = Number(gps?.longitude);
    const validCoordinates = Number.isFinite(latitude) && Number.isFinite(longitude)
        && latitude >= -90 && latitude <= 90
        && longitude >= -180 && longitude <= 180;

    if (!validCoordinates) {
        gpsMapSection.hidden = true;
        gpsMapFrame.removeAttribute('src');
        gpsMapCoordinates.textContent = '';
        gpsMapOpenLink.removeAttribute('href');
        return;
    }

    const latitudeDirection = latitude < 0 ? 'S' : 'N';
    const longitudeDirection = longitude < 0 ? 'W' : 'E';
    const coordinateLabel = `${Math.abs(latitude).toFixed(6)}° ${latitudeDirection}, ${Math.abs(longitude).toFixed(6)}° ${longitudeDirection}`;
    gpsMapCoordinates.textContent = `${tr('exif.gpsMapCoordinates')}: ${coordinateLabel}`;

    // A small bounding box centers the marker at a useful street-level zoom.
    const latitudeSpan = 0.008;
    const longitudeSpan = 0.008;
    const south = Math.max(-90, latitude - latitudeSpan);
    const north = Math.min(90, latitude + latitudeSpan);
    const west = Math.max(-180, longitude - longitudeSpan);
    const east = Math.min(180, longitude + longitudeSpan);
    const mapQuery = new URLSearchParams({
        bbox: `${west},${south},${east},${north}`,
        layer: 'mapnik',
        marker: `${latitude},${longitude}`
    });
    const embedUrl = `https://www.openstreetmap.org/export/embed.html?${mapQuery.toString()}`;
    if (gpsMapFrame.getAttribute('src') !== embedUrl) gpsMapFrame.src = embedUrl;

    gpsMapFrame.title = `${tr('exif.gpsMapHeading')}: ${coordinateLabel}`;
    gpsMapOpenLink.href = `https://www.google.com/maps?q=${encodeURIComponent(`${latitude},${longitude}`)}`;
    gpsMapSection.hidden = false;
}

function syncExifFeedbackControls() {
    if (!exifSummary) return;
    const controls = exifSummary.closest('.feedback-exif-controls');
    const hasImageFeedbackError = Boolean(persistentFeedbackError) || currentUploadState === 'failed' || currentUploadState === 'expired';
    const frameSelectionOpen = Boolean(videoFramePicker && !videoFramePicker.hidden) || Boolean(gifFramePicker && !gifFramePicker.hidden);
    const frameActionVisible = Boolean(feedbackSelectFrameBtn && !feedbackSelectFrameBtn.hidden);
    if (controls) controls.hidden = hasImageFeedbackError || frameSelectionOpen || currentExifStatus === 'empty' || !currentPreviewSource || exifSummary.childElementCount === 0
        || (frameActionVisible && currentExifStatus === 'none');
}

function renderExifFeedbackControls() {
    if (!exifSummary) return;
    exifSummary.replaceChildren();
    if (['found', 'error'].includes(currentExifStatus) && currentPreviewSource) {
        const deleteButton = document.createElement('button');
        deleteButton.type = 'button';
        deleteButton.className = 'action-btn danger exif-delete-btn';
        deleteButton.id = 'deleteExifBtn';
        deleteButton.title = tr('preprocess.deleteExif');
        deleteButton.setAttribute('aria-label', tr('preprocess.deleteExif'));
        const deleteIcon = document.createElement('i');
        deleteIcon.className = 'bi bi-eraser';
        deleteIcon.setAttribute('aria-hidden', 'true');
        const deleteLabel = document.createElement('span');
        deleteLabel.className = 'exif-delete-label';
        deleteLabel.textContent = tr('preprocess.deleteExif');
        deleteButton.append(deleteIcon, deleteLabel);
        deleteButton.addEventListener('click', () => {
            preprocessCurrentImage('strip-metadata');
        });
        exifSummary.append(deleteButton);
    } else if (['none', 'reading'].includes(currentExifStatus)) {
        const hasNoExif = currentExifStatus === 'none';
        const badge = document.createElement('span');
        badge.className = `exif-status-badge ${hasNoExif ? 'no-exif' : 'exif-pending'}`;
        badge.setAttribute('role', 'status');
        const icon = document.createElement('i');
        icon.className = `bi ${hasNoExif ? 'bi-shield-check' : 'bi-hourglass-split'}`;
        icon.setAttribute('aria-hidden', 'true');
        const message = document.createElement('span');
        if (hasNoExif) {
            message.textContent = tr('exif.summaryNone');
        } else {
            message.textContent = tr('exif.reading');
        }
        badge.append(icon, message);
        exifSummary.append(badge);
    }
    syncExifFeedbackControls();
}

function renderExifInfo() {
    const container = document.getElementById('exifInfo');
    if (!container) return;
    updateExifFieldCount();
    container.replaceChildren();
    const hasExif = currentExifStatus === 'found';
    const hasNoExif = currentExifStatus === 'none';
    const isError = currentExifStatus === 'error';
    if (exifSection) exifSection.hidden = !hasExif;
    updateExifAccordion();
    renderExifFeedbackControls();

    renderExifGpsMap(hasExif ? currentExifGps : null);
    if (!hasExif) {
        if (hasNoExif) {
            const message = document.createElement('p');
            message.className = 'exif-empty';
            message.textContent = tr('exif.none');
            container.append(message);
        } else if (isError) {
            const message = document.createElement('p');
            message.className = 'exif-empty';
            message.textContent = tr('exif.error');
            container.append(message);
        }
        return;
    }

    if (currentExifEntries.length === 0) {
        const message = document.createElement('p');
        message.className = 'exif-empty';
        message.textContent = tr('exif.noFields');
        container.append(message);
        return;
    }

    const grid = document.createElement('div');
    grid.className = 'exif-grid';
    const groups = new Map();

    // Group fields by category so each category is named once, not repeated on every card.
    for (const entry of currentExifEntries) {
        const categoryName = String(entry.category || 'image').trim();
        const categoryKey = categoryName.toLowerCase();
        if (!groups.has(categoryKey)) {
            groups.set(categoryKey, { name: categoryName, entries: [] });
        }
        groups.get(categoryKey).entries.push(entry);
    }

    const createCards = (entries, groupName) => {
        const cards = document.createElement('div');
        cards.className = 'exif-category-cards';

        for (const entry of entries) {
            const card = document.createElement('div');
            card.className = 'exif-card';

            // Remove the category prefix from labels such as "Camera model" and "Image width".
            const rawLabel = String(entry.label || '');
            const categoryPrefix = `${groupName} `;
            const compactLabelRaw = rawLabel.toLowerCase().startsWith(categoryPrefix.toLowerCase())
                ? rawLabel.slice(categoryPrefix.length)
                : rawLabel;
            const compactLabel = compactLabelRaw
                ? compactLabelRaw.charAt(0).toLocaleUpperCase(activeLocale) + compactLabelRaw.slice(1)
                : compactLabelRaw;
            const label = document.createElement('strong');
            label.className = 'exif-label';
            label.textContent = compactLabel;

            // The label already says ISO speed, so keep the value itself concise (400, not ISO 400).
            let compactValue = String(entry.value ?? '');
            if (/^ISO speed$/i.test(rawLabel)) compactValue = compactValue.replace(/^ISO\s+/i, '');
            const separator = document.createElement('span');
            separator.className = 'info-separator exif-separator';
            separator.textContent = ':';
            separator.setAttribute('aria-hidden', 'true');
            const value = document.createElement('span');
            value.className = 'exif-value';
            value.textContent = compactValue;

            card.append(label, separator, value);
            cards.append(card);
        }
        return cards;
    };

    for (const [categoryKey, group] of groups) {
        const section = document.createElement('section');
        section.className = 'exif-category-group';

        const heading = document.createElement('h3');
        heading.className = 'exif-category-heading';
        heading.textContent = `${tr(`exif.category.${categoryKey}`)}:`;

        const tagEntries = group.entries.filter((entry) => /^Tag 0x[0-9a-f]{4,}$/i.test(String(entry.label || '')));
        const regularEntries = group.entries.filter((entry) => !tagEntries.includes(entry));

        section.append(heading);
        if (regularEntries.length) {
            section.append(createCards(regularEntries, group.name));
        }

        // Unknown/raw EXIF tags can contain long byte arrays. Keep them available,
        // but collapsed at the end of their category so they do not dominate the view.
        if (tagEntries.length) {
            const tagsAccordion = document.createElement('details');
            tagsAccordion.className = 'exif-tags-accordion';

            const summary = document.createElement('summary');
            const label = document.createElement('span');
            label.textContent = tr('exif.tags');
            const count = document.createElement('span');
            count.className = 'exif-tags-count';
            count.textContent = `(${tagEntries.length})`;
            summary.append(label, count);

            const tagsContent = document.createElement('div');
            tagsContent.className = 'exif-tags-content';
            tagsContent.append(createCards(tagEntries, group.name));
            tagsAccordion.append(summary, tagsContent);
            section.append(tagsAccordion);
        }

        grid.append(section);
    }
    container.append(grid);
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('Could not preserve the original image bytes'));
        reader.readAsDataURL(blob);
    });
}

async function readImageBlob(src, originalFile = null) {
    if (originalFile && typeof originalFile.arrayBuffer === 'function') return originalFile;
    if (currentHostedMedia && currentHostedMedia.source === src) return currentHostedMedia.blob;
    if (typeof src === 'string' && src.startsWith('data:')) return dataUrlToFile(src);
    const response = await fetch(src, { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) {
        const error = new Error(`Could not read hosted image (HTTP ${response.status})`);
        error.status = response.status;
        throw error;
    }
    const blob = await response.blob();
    if (!blob.size) throw new Error('The uploaded image is empty.');
    return blob;
}

async function prepareHostedImage(source, blob = null) {
    const bytes = blob || await readImageBlob(source);
    return { source, blob: bytes, dataUrl: await blobToDataUrl(bytes) };
}

function applyExifResponse(exif) {
    currentExifStatus = ['found', 'none', 'error'].includes(exif?.status) ? exif.status : 'error';
    currentExifEntries = currentExifStatus === 'found' && Array.isArray(exif.entries) ? exif.entries : [];
    currentExifGps = currentExifStatus === 'found' ? exif.gps || null : null;
    renderExifInfo();
    updatePreprocessControls();
}

// The upload response normally includes EXIF. Only a direct link to an existing
// hosted image needs a separate server lookup; no browser-side metadata parser.
async function loadHostedExif(src, generation) {
    try {
        const query = new URLSearchParams({ source: new URL(src, window.location.origin).pathname });
        const response = await fetch(`/api/media-exif?${query}`, { credentials: 'same-origin' });
        if (!response.ok) throw new Error(`EXIF lookup HTTP ${response.status}`);
        const exif = await response.json();
        if (generation !== exifReadGeneration || currentPreviewSource !== src) return;
        applyExifResponse(exif);
    } catch (error) {
        if (generation !== exifReadGeneration || currentPreviewSource !== src) return;
        console.warn('Server EXIF inspection failed:', error);
        applyExifResponse(null);
    }
}

// Preserve the original bytes for reset/undo/recipes independently of EXIF.
async function preserveOriginalBytes(src, originalFile, generation) {
    if (originalImageSnapshot?.source !== src || originalImageSnapshot.dataUrl) return;
    try {
        const blob = await readImageBlob(src, originalFile);
        const dataUrl = currentHostedMedia?.source === src
            ? currentHostedMedia.dataUrl : await blobToDataUrl(blob);
        if (generation !== exifReadGeneration || currentPreviewSource !== src) return;
        if (originalImageSnapshot?.source !== src) return;
        originalImageSnapshot.dataUrl = dataUrl;
        if (!currentFileMetadata) {
            currentFileMetadata = {
                name: originalFile?.name || 'image', type: blob.type || 'application/octet-stream',
                size: blob.size, lastModified: originalFile?.lastModified || 0,
                width: previewImage.naturalWidth || 0, height: previewImage.naturalHeight || 0
            };
        }
        originalImageSnapshot.metadata = { ...currentFileMetadata };
        renderFileMetadata();
        updatePreprocessControls();
    } catch (error) {
        if (generation === exifReadGeneration && currentPreviewSource === src) console.warn('Original image could not be preserved:', error);
    }
}

function inspectLocalFile(file, dimensions = {}) {
    currentFileMetadata = {
        name: file.name,
        type: file.type,
        size: file.size,
        lastModified: file.lastModified,
        width: dimensions.width,
        height: dimensions.height
    };
    renderFileMetadata();
}

function syncHeaderProgress() {
    if (!headerProgress) return;
    const active = headerProgressTasks.size > 0;
    headerProgress.dataset.mode = active ? 'indeterminate' : 'idle';
    headerProgress.classList.toggle('is-active', active);
}

function setHeaderProgressTask(key, active) {
    if (active) {
        headerProgressTasks.add(key);
    } else {
        headerProgressTasks.delete(key);
    }
    syncHeaderProgress();
}

function beginHeaderProgressTask() {
    const key = Symbol('header-progress-task');
    setHeaderProgressTask(key, true);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        setHeaderProgressTask(key, false);
    };
}

function showStatus(msg, prog = false) {
    setHeaderProgressTask('status-bar', true);
    statusText.textContent = msg;
    statusBar.setAttribute('aria-busy', 'true');
    progressBar.style.display = prog ? 'block' : 'none';
    if (prog) progressBar.setAttribute('aria-valuenow', '0');
    statusBar.classList.add('show');
}

function updateProgress(p) {
    const value = Math.max(0, Math.min(100, Number(p) || 0));
    progressFill.style.width = `${value}%`;
    progressBar.setAttribute('aria-valuenow', String(Math.round(value)));
}
function hideStatus() {
    setHeaderProgressTask('status-bar', false);
    statusBar.classList.remove('show');
    statusBar.setAttribute('aria-busy', 'false');
    progressFill.style.width = '0%';
    progressBar.setAttribute('aria-valuenow', '0');
    cancelOperationBtn.hidden = true;
}

function beginOperation(label) {
    if (activeOperation) activeOperation.abort();
    activeOperation = new AbortController();
    cancelOperationBtn.hidden = false;
    showStatus(label, true);
    return activeOperation;
}

function endOperation(controller) {
    if (activeOperation === controller) activeOperation = null;
    hideStatus();
}

function saveSettings(...keys) {
    try {
        localStorage.setItem('rs_schema_version', String(Core.STORAGE_VERSION));
        const saved = Core.safeParse(localStorage.getItem('rs_settings'), {});
        const overrides = {};
        for (const key of ['rootFontSize', 'hiddenEngines']) {
            if (keys.includes(key)) overrides[key] = settings[key];
            else if (saved && Object.hasOwn(saved, key)) overrides[key] = saved[key];
        }
        localStorage.setItem('rs_settings', JSON.stringify(overrides));
    } catch (error) {
        setFeedbackMessage('Settings could not be saved. Browser storage may be full.', '⚠️', true);
    }
}

function updateEngineLinks() {
    document.querySelectorAll('a.engine-button[data-engine]').forEach((link) => {
        const engine = SEARCH_ENGINES[link.dataset.engine];
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        if (engine?.name) {
            link.dataset.engineName = engine.name;
            link.title = engine.name;
            link.setAttribute('aria-label', tr('engine.searchWith', { name: engine.name }));
        }

        if (!engine || engine.state !== 'active') {
            link.removeAttribute('href');
            link.setAttribute('aria-disabled', 'true');
            link.tabIndex = -1;
            return;
        }

        const destination = engine.manualOnly || !hostedUrl
            ? engine.manualUrl
            : engine.url(hostedUrl);
        try {
            const target = new URL(destination, window.location.href);
            if (target.protocol !== 'https:') throw new Error('Search engine links must use HTTPS.');
            link.href = target.href;
            link.removeAttribute('aria-disabled');
            link.removeAttribute('tabindex');
            link.setAttribute('aria-label', tr('engine.searchWith', { name: engine.name }));
        } catch {
            link.removeAttribute('href');
            link.setAttribute('aria-disabled', 'true');
            link.tabIndex = -1;
        }
    });
}

function updateUploadFeedback() {
    if (!uploadFeedback || !uploadFeedbackText) return;

    const videoSelectionOpen = Boolean(videoFramePicker && !videoFramePicker.hidden);
    const gifSelectionOpen = Boolean(gifFramePicker && !gifFramePicker.hidden);
    const isFrameSelectionOpen = videoSelectionOpen || gifSelectionOpen;
    intakeColumn?.classList.toggle('is-frame-selection-open', isFrameSelectionOpen);
    const frameFeedback = isFrameSelectionOpen ? activeFrameFeedback : null;
    const uploadState = currentUploadState || 'empty';
    const frameStateMap = {
        loading: 'checking',
        seeking: 'checking',
        capturing: 'uploading',
        processing: 'checking',
        ready: 'ready',
        error: 'failed'
    };
    const state = frameFeedback ? (frameStateMap[frameFeedback.state] || 'checking') : uploadState;
    const stages = {
        empty: ['bi-cloud-arrow-up', 'stage.emptyTitle'],
        uploading: ['bi-arrow-repeat', 'stage.uploadingTitle'],
        checking: ['bi-hourglass-split', 'stage.checkingTitle'],
        ready: ['bi-check-circle-fill', 'stage.readyTitle'],
        expired: ['bi-clock-history', 'stage.expiredTitle'],
        failed: ['bi-exclamation-triangle-fill', 'stage.failedTitle']
    };
    const [stageIcon, titleKey] = stages[state] || stages.empty;
    // During frame selection, show only frame-specific feedback. General
    // upload notices/errors belong to the image workflow and would duplicate
    // or contradict the frame-ready status above the seek bar.
    const hasPersistentError = !isFrameSelectionOpen && !frameFeedback && Boolean(persistentFeedbackError);
    const hasPersistentNotice = !isFrameSelectionOpen && !frameFeedback && Boolean(persistentFeedbackNotice);
    const isStateError = frameFeedback
        ? frameFeedback.state === 'error'
        : state === 'failed' || state === 'expired';
    const isFeedbackError = hasPersistentError || isStateError;
    const isUploadBusy = uploadState === 'uploading' || uploadState === 'checking';
    const isBusy = frameFeedback
        ? ['loading', 'seeking', 'capturing', 'processing'].includes(frameFeedback.state)
        : isUploadBusy;
    setHeaderProgressTask('workflow-feedback', isBusy);
    const isNoticeOnly = !frameFeedback && state === 'empty' && hasPersistentNotice && !isFeedbackError;
    const feedbackState = isFeedbackError ? 'failed' : (isNoticeOnly ? 'notice' : state);
    const stateErrorDescription = uploadState === 'expired'
        ? tr('stage.expiredDescription')
        : uploadState === 'failed' ? tr('stage.failedDescription') : '';
    const feedbackDescription = frameFeedback
        ? frameFeedback.message
        : hasPersistentError ? persistentFeedbackError
            : isStateError ? stateErrorDescription
                : hasPersistentNotice ? persistentFeedbackNotice : '';
    const shouldShowFeedback = Boolean(frameFeedback) || (
        !isFrameSelectionOpen && (
            state !== 'empty'
            || hasPersistentError
            || hasPersistentNotice
        )
    );

    // Keep the frame-specific status above the seek bar. Only the redundant
    // general upload feedback is suppressed while a frame picker is open.
    if (previewStatusCard) previewStatusCard.hidden = !shouldShowFeedback;
    uploadFeedback.hidden = !shouldShowFeedback;
    uploadFeedback.dataset.state = feedbackState;
    uploadFeedback.setAttribute('role', isFeedbackError ? 'alert' : 'status');
    uploadFeedback.setAttribute('aria-live', isFeedbackError ? 'assertive' : 'polite');
    uploadFeedback.setAttribute('aria-busy', String(isBusy));
    uploadFeedbackIcon.className = `bi ${frameFeedback
        ? ({
            loading: 'bi-hourglass-split',
            seeking: 'bi-arrow-repeat',
            capturing: 'bi-camera',
            processing: 'bi-arrow-repeat',
            ready: 'bi-check-circle-fill',
            error: 'bi-exclamation-triangle-fill'
        }[frameFeedback.state] || stageIcon)
        : isFeedbackError ? 'bi-exclamation-triangle-fill'
            : isNoticeOnly ? 'bi-info-circle' : stageIcon}`;

    uploadFeedbackTitle.hidden = Boolean(frameFeedback && (frameFeedback.state === 'ready' || frameFeedback.hideTitle));
    uploadFeedbackTitle.textContent = frameFeedback
        ? frameFeedback.title
        : tr(isFeedbackError ? 'feedback.errorTitle'
            : isNoticeOnly ? 'feedback.noticeTitle' : titleKey);
    uploadFeedbackText.hidden = !feedbackDescription;
    if (feedbackDescription) uploadFeedbackText.textContent = feedbackDescription;

    if (frameFeedbackProgress) {
        const progress = frameFeedback ? frameFeedback.progress : null;
        frameFeedbackProgress.hidden = progress === null || progress === undefined;
        if (progress !== null && progress !== undefined) {
            const normalizedProgress = Math.max(0, Math.min(100, Number(progress) || 0));
            frameFeedbackProgress.setAttribute('aria-valuenow', String(Math.round(normalizedProgress)));
            if (frameFeedbackProgressFill) frameFeedbackProgressFill.style.width = `${normalizedProgress}%`;
        }
    }

    const isExpired = uploadState === 'expired';
    // A failed or expired hosted image is an intake error, not an active image
    // workspace. Keep the error feedback, but return the drop zone to its
    // normal no-image presentation so another image can be pasted or selected.
    const isUnavailableImageState = !frameFeedback
        && (uploadState === 'failed' || uploadState === 'expired');
    const hasSelectedImage = Boolean(currentPreviewSource) && !isUnavailableImageState;
    const hasVisiblePreview = hasSelectedImage;
    if (fileOperations) fileOperations.hidden = !hasVisiblePreview || isFrameSelectionOpen;

    if (dropZone) {
        dropZone.classList.toggle('is-uploading', isUploadBusy);
        dropZone.classList.toggle('has-image', hasVisiblePreview);
        dropZone.setAttribute('aria-busy', String(isUploadBusy));
    }
    if (imageLink) {
        imageLink.hidden = uploadState !== 'ready' || !hostedUrl;
        if (imageLink.hidden) imageLink.removeAttribute('href');
        else imageLink.href = hostedUrl;
    }
    if (downloadButton) {
        downloadButton.disabled = isExpired || !Boolean(hostedUrl || currentImageUrl || currentImageData);
        downloadButton.hidden = downloadButton.disabled;
    }

    if (imageControls) imageControls.hidden = !hasVisiblePreview || isFrameSelectionOpen;
    if (imageDataPanel) imageDataPanel.hidden = !hasVisiblePreview || isFrameSelectionOpen;
    const hasGifFramesToSelect = Boolean(activeGifFile && activeGifDecoder?.frameCount > 1);
    const hasVideoFramesToSelect = Boolean(activeVideoFile && activeVideoObjectUrl
        && Number.isFinite(videoPreview.duration) && videoPreview.duration > 0
        && videoPreview.videoWidth > 0 && videoPreview.videoHeight > 0);
    const hasReusableFrameSource = ((activeFrameSelectionKind === 'gif' || gifSelectionOpen) && hasGifFramesToSelect)
        || ((activeFrameSelectionKind === 'video' || videoSelectionOpen) && hasVideoFramesToSelect);
    if (feedbackSelectFrameBtn) {
        feedbackSelectFrameBtn.hidden = !hasReusableFrameSource || (!isFrameSelectionOpen && !hasVisiblePreview);
        feedbackSelectFrameBtn.disabled = Boolean(frameOperationController) || !hasReusableFrameSource
            || (isFrameSelectionOpen ? !frameFeedback || !['ready', 'error'].includes(frameFeedback.state) : isUploadBusy);
    }
    // Never render disabled actions in File operations.
    fileOperations?.querySelectorAll('.file-operations-actions button').forEach((button) => {
        button.hidden = button.disabled;
    });
    if (videoSeek) videoSeek.disabled = Boolean(frameOperationController);
    if (gifSeek && activeGifDecoder) gifSeek.disabled = Boolean(frameOperationController) || !(activeGifDecoder.frameCount > 1);
    if (videoFrameControls) videoFrameControls.hidden = !videoSelectionOpen;
    if (gifFrameControls) gifFrameControls.hidden = !gifSelectionOpen;

    const hasSearchableImage = hasSelectedImage && uploadState === 'ready' && Boolean(hostedUrl) && !isFrameSelectionOpen
        && (engineIds.length === 0 || getVisibleEngineIds().length > 0);
    if (enginePicker) enginePicker.hidden = !hasSearchableImage;
    if (expiredUtilityPanel) expiredUtilityPanel.hidden = isExpired;

    const hasVisibleImageControls = Boolean(imageControls && !imageControls.hidden);
    const hasVisibleFileOperations = Boolean(fileOperations && !fileOperations.hidden);
    // The frame picker occupies the full intake width; actions return after extraction.
    const hasSidebarContent = !isFrameSelectionOpen && (hasVisibleFileOperations || hasVisibleImageControls || hasSearchableImage);
    if (controlRail) controlRail.hidden = !hasSidebarContent;
    if (mainContent) mainContent.classList.toggle('no-image', !hasSidebarContent);

    updateEngineLinks();
    syncExifFeedbackControls();
}

function updateImageInfo() {
    updateUploadFeedback();
}

function isSelfHostedMediaUrl(value) {
    try {
        const parsed = new URL(value, window.location.origin);
        return parsed.origin === window.location.origin
            && /^\/media\/[a-f0-9]{32}\.(?:jpg|png|gif|webp|bmp|tif|avif|heic|mp4|webm|mov|m4v)$/i.test(parsed.pathname);
    } catch {
        return false;
    }
}

function isSelfHostedVideoUrl(value) {
    try {
        const parsed = new URL(value, window.location.origin);
        return parsed.origin === window.location.origin
            && /^\/media\/[a-f0-9]{32}\.(?:mp4|webm|mov|m4v)$/i.test(parsed.pathname);
    } catch {
        return false;
    }
}

function selfHostedVideoDetails(value) {
    const parsed = new URL(value, window.location.origin);
    const extension = parsed.pathname.split('.').pop().toLowerCase();
    const mimeTypes = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
    const name = `remote-video.${extension}`;
    return { name, type: mimeTypes[extension] || 'video/mp4', size: 0, lastModified: Date.now() };
}

function setShareableImageUrl(imageUrl) {
    if (!Core.isHttpUrl(imageUrl)) return;
    const pagePath = buildImageUrlPagePath(window.location.href, imageUrl);
    window.history.replaceState(window.history.state, '', pagePath);
}

function clearShareableImageUrl() {
    const pagePath = clearImageUrlPagePath(window.location.href);
    const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (pagePath !== currentPath) {
        window.history.replaceState(window.history.state, '', pagePath);
    }
}

async function parseUploadResponse(response) {
    let payload;
    try {
        payload = await response.json();
    } catch {
        throw new Error(`Server returned HTTP ${response.status} without a valid response`);
    }
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    if (typeof payload.path !== 'string' || !/^\/media\/[a-f0-9]{32}\.(?:jpg|png|gif|webp|bmp|tif|avif|heic|mp4|webm|mov|m4v)$/i.test(payload.path)) {
        throw new Error('Server returned an invalid media path');
    }
    const expiresAt = Date.parse(payload.expiresAt || '');
    const isVideoPath = /\.(?:mp4|webm|mov|m4v)$/i.test(payload.path);
    return {
        id: String(payload.id || ''),
        url: new URL(payload.path, window.location.origin).href,
        kind: payload.kind === 'video' || (!payload.kind && isVideoPath) ? 'video' : 'image',
        contentType: String(payload.contentType || ''),
        size: Number(payload.size) || 0,
        exif: payload.exif,
        name: String(payload.name || payload.path.split('/').pop() || (isVideoPath ? 'remote-video' : 'remote-image')),
        hostedAt: Date.now(),
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + Core.HOSTED_RETENTION_MS
    };
}

async function uploadToServer(file, signal) {
    const formData = new FormData();
    formData.append('file', file, file.name || 'image');
    const response = await postWithUploadProgress('/api/upload', formData, {
        signal
    });
    return parseUploadResponse(response);
}

// Send the original bytes (local files) or an existing server media path.
// The response is an already-hosted image; never upload a browser canvas frame.
async function requestMediaOperation(endpoint, { file = null, source = '', signal, ...params } = {}) {
    const query = new URLSearchParams(params);
    let body;
    if (isSelfHostedMediaUrl(source)) {
        query.set('source', new URL(source, window.location.origin).pathname);
    } else {
        if (!file) file = await readImageBlob(source);
        body = new FormData();
        body.append('file', file, file.name || 'media');
    }
    const response = await postWithUploadProgress(`${endpoint}?${query}`, body || null, { signal });
    return parseUploadResponse(response);
}

function loadProcessedMedia(uploaded, name, preserveOriginal, media) {
    currentFileMetadata = { name, type: uploaded.contentType, size: uploaded.size, lastModified: Date.now() };
    renderFileMetadata();
    loadImage(uploaded.url, false, media.blob, preserveOriginal, uploaded, media);
}

async function importUrlToServer(sourceUrl, signal) {
    const response = await fetch('/api/import-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: sourceUrl }),
        signal
    });
    return parseUploadResponse(response);
}

function startCurrentUpload({ file = null, sourceUrl = '' }) {
    persistentFeedbackError = '';
    persistentFeedbackNotice = '';
    if (currentUploadController) currentUploadController.abort('replaced by a newer image');
    const generation = ++uploadGeneration;
    const controller = new AbortController();
    const finishHeaderProgress = beginHeaderProgressTask();
    currentUploadController = controller;
    currentUploadState = 'uploading';
    updateImageInfo();

    const task = (async () => {
        try {
            const uploaded = file
                ? await uploadToServer(file, controller.signal)
                : await importUrlToServer(sourceUrl, controller.signal);
            if (generation === uploadGeneration) {
                hostedUrl = uploaded.url;
                hostedAt = uploaded.hostedAt;
                hostedExpiresAt = uploaded.expiresAt;
                currentUploadState = 'ready';
                if (currentPreviewSource && uploaded.kind === 'image') applyExifResponse(uploaded.exif);
                setShareableImageUrl(uploaded.url);
                updateImageInfo();
            }
            
            return uploaded;
        } catch (error) {
            if (generation === uploadGeneration) {
                currentUploadState = 'failed';
                updateImageInfo();
                if (error.name !== 'AbortError') {
                    setFeedbackMessage(`Upload to your server failed: ${error.message}`, '⚠️', true);
                }
            }
            if (error.name !== 'AbortError') {
                
            }
            return null;
        } finally {
            finishHeaderProgress();
            if (currentUploadController === controller) currentUploadController = null;
        }
    })();

    currentUploadPromise = task;
    return task;
}


async function ensureCurrentHostedImage() {
    if (!currentImageData && !currentImageUrl && !hostedUrl && !currentUploadPromise) {
        throw new Error('Paste or upload an image first.');
    }

    if (hostedUrl && (!hostedExpiresAt || hostedExpiresAt > Date.now() + 5000)) {
        return {
            url: hostedUrl,
            hostedAt: hostedAt || Date.now(),
            expiresAt: hostedExpiresAt || Date.now() + Core.HOSTED_RETENTION_MS
        };
    }

    if (currentUploadPromise) {
        const uploaded = await currentUploadPromise;
        if (uploaded?.url && uploaded.expiresAt > Date.now() + 5000) return uploaded;
    }

    if (currentImageData) {
        return await startCurrentUpload({ file: fileFromImageData(currentImageData) });
    }

    if (currentImageUrl) {
        if (isSelfHostedMediaUrl(currentImageUrl)) {
            throw new Error('This temporary image has expired. Re-select the original image or paste its original URL.');
        }
        return await startCurrentUpload({ sourceUrl: currentImageUrl });
    }

    throw new Error('The image is not available for upload.');
}

function fileFromImageData(dataUrl) {
    const mimeType = String(dataUrl).match(/^data:(image\/[a-z0-9.+-]+);base64,/i)?.[1] || 'image/png';
    const extension = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/avif': 'avif', 'image/heic': 'heic' })[mimeType.toLowerCase()] || 'img';
    return dataUrlToFile(dataUrl, `image.${extension}`);
}

function queueSelectedEngines(searchUrl, manual = false, sourceId = 'single', append = false) {
    const queued = getActiveEngines().map((engineId) => {
        const engine = SEARCH_ENGINES[engineId];
        const consentRequired = Boolean(engine?.consentNotice);
        const unavailable = engine?.state !== 'active';
        return {
            id: createDispatchId(engineId),
            engineId,
            sourceId,
            target: manual || engine.manualOnly ? engine.manualUrl : engine.url(searchUrl),
            status: unavailable ? 'failed' : consentRequired ? 'consent-required' : (manual || engine.manualOnly ? 'manual-only' : 'queued'),
            timestamp: new Date().toISOString(),
            error: unavailable ? `Engine is ${engine.state}` : consentRequired ? engine.consentNotice : ''
        };
    });
    dispatches = append ? [...dispatches, ...queued] : queued;
    renderDispatchQueue();
    return queued;
}

function openDispatch(dispatch) {
    const engine = SEARCH_ENGINES[dispatch.engineId];
    if (!engine || !Core.isHttpUrl(dispatch.target)) {
        dispatch.status = 'failed';
        dispatch.error = 'Unsafe or missing engine URL';
        dispatch.timestamp = new Date().toISOString();
        
        renderDispatchQueue();
        return;
    }
    if (dispatch.status === 'consent-required') {
        if (!confirm(`${engine.consentNotice}\n\nOpen ${engine.name} now?`)) return;
        dispatch.status = 'manual-only';
    }
    try {
        const opened = window.open(dispatch.target, '_blank', 'noopener,noreferrer');
        dispatch.status = opened ? 'opened' : 'blocked';
        dispatch.error = opened ? '' : 'Browser blocked the tab. Retry this engine after allowing popups.';
    } catch (error) {
        dispatch.status = 'failed';
        dispatch.error = error.message;
    }
    dispatch.timestamp = new Date().toISOString();
    renderDispatchQueue();
}

function renderDispatchQueue() {
    const panel = document.getElementById('dispatchPanel');
    const list = document.getElementById('dispatchList');
    panel.hidden = dispatches.length === 0;
    list.replaceChildren();
    for (const dispatch of dispatches) {
        const row = document.createElement('div');
        row.className = 'dispatch-item';
        row.setAttribute('role', 'listitem');
        const name = document.createElement('strong');
        name.textContent = SEARCH_ENGINES[dispatch.engineId]?.name || dispatch.engineId;
        const status = document.createElement('span');
        status.className = 'dispatch-status';
        status.dataset.status = dispatch.status;
        status.textContent = dispatch.error ? `${dispatch.status}: ${dispatch.error}` : dispatch.status;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'utility-btn';
        retry.textContent = tr(['opened'].includes(dispatch.status) ? 'dispatch.openAgain' : 'dispatch.openRetry');
        retry.setAttribute('aria-label', `${retry.textContent}: ${name.textContent}`);
        retry.addEventListener('click', () => openDispatch(dispatch));
        row.append(name, status, retry);
        list.append(row);
    }
    const pending = dispatches.filter((item) => ['queued', 'manual-only', 'blocked', 'failed'].includes(item.status)).length;
    document.getElementById('dispatchSummary').textContent = tr(dispatches.length === 1 ? 'dispatch.summaryOne' : 'dispatch.summary', {
        count: I18n.formatNumber(dispatches.length, activeLocale),
        pending: I18n.formatNumber(pending, activeLocale)
    });
    document.getElementById('openQueuedBtn').disabled = pending === 0;
}

async function performSearch(imageUrl, isLocal = false, options = {}) {
    const finishHeaderProgress = beginHeaderProgressTask();
    try {
        if (getActiveEngines().length === 0) { setFeedbackMessage(tr('engine.empty'), '⚠️', true); return; }

        let uploaded = null;
        try {
            if (isLocal) {
                if (imageUrl === currentImageData && currentUploadPromise) {
                    uploaded = await currentUploadPromise;
                    if (!uploaded && options.retryUpload) {
                        uploaded = await startCurrentUpload({ file: fileFromImageData(imageUrl) });
                    }
                } else {
                    uploaded = await uploadToServer(fileFromImageData(imageUrl));
                }
            } else if (isSelfHostedMediaUrl(imageUrl)) {
                uploaded = { url: new URL(imageUrl, window.location.origin).href, hostedAt: hostedAt || Date.now(), expiresAt: hostedExpiresAt || Date.now() + Core.HOSTED_RETENTION_MS };
            } else if (imageUrl === currentImageUrl && currentUploadPromise) {
                uploaded = await currentUploadPromise;
                if (!uploaded && options.retryUpload) {
                    uploaded = await startCurrentUpload({ sourceUrl: imageUrl });
                }
            } else {
                uploaded = await importUrlToServer(imageUrl);
            }
        } catch (error) {
            setFeedbackMessage(`Upload to your server failed: ${error.message}`, '⚠️', true);
            return;
        }

        if (!uploaded?.url) {
            setFeedbackMessage('The image is not hosted yet. Retry the upload before searching.', '⚠️', true);
            return;
        }

        const searchUrl = uploaded.url;
        if (imageUrl === currentImageData || imageUrl === currentImageUrl) {
            hostedUrl = uploaded.url;
            hostedAt = uploaded.hostedAt;
            hostedExpiresAt = uploaded.expiresAt;
            currentUploadState = 'ready';
            updateImageInfo();
        }
        queueSelectedEngines(searchUrl, false, options.sourceId || 'single', options.appendDispatches);
        setFeedbackMessage('Image hosted on your server. Engines are ready to open.');
    } finally {
        finishHeaderProgress();
    }
}


function readStoredPreviewSize() {
    try {
        const saved = JSON.parse(localStorage.getItem(PREVIEW_SIZE_STORAGE_KEY) || 'null');
        if (!saved) return null;
        const rootSize = getRootFontSizePx();
        if (Number.isFinite(saved.widthRem) && Number.isFinite(saved.heightRem)) {
            if (saved.widthRem <= 0 || saved.heightRem < 16.25) return null;
            return { width: saved.widthRem * rootSize, height: saved.heightRem * rootSize };
        }
        // Migrate legacy pixel dimensions using the original 16px root baseline.
        if (!Number.isFinite(saved.width) || !Number.isFinite(saved.height)
            || saved.width < 260 || saved.height < 260) return null;
        return { width: (saved.width / 16) * rootSize, height: (saved.height / 16) * rootSize };
    } catch {
        return null;
    }
}

function persistPreviewSize() {
    if (!previewImageWrap) return;
    const rect = previewImageWrap.getBoundingClientRect();
    const rootSize = getRootFontSizePx();
    const minimum = rootSize * 16.25;
    if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height < minimum) return;
    try {
        localStorage.setItem(PREVIEW_SIZE_STORAGE_KEY, JSON.stringify({
            widthRem: Number((rect.width / rootSize).toFixed(4)),
            heightRem: Number((rect.height / rootSize).toFixed(4))
        }));
    } catch {
        // Preview sizing remains available for the current session if storage is unavailable.
    }
}

function fitReleasedPreview(container) {
    if (!container?.parentElement) return;
    const parent = container.parentElement;
    const style = getComputedStyle(parent);
    const width = container.getBoundingClientRect().width;
    const fitted = fitPreviewWidth(width, parent.clientWidth,
        parseFloat(style.paddingLeft) || 0, parseFloat(style.paddingRight) || 0);
    if (fitted < width) container.style.width = `${fitted / getRootFontSizePx()}rem`;
}

function applyPreviewSize(width, height, { persist = false } = {}) {
    if (!previewImageWrap || !previewContainer) return;
    const rootSize = getRootFontSizePx();
    const minWidth = rootSize * 16.25;
    const minHeight = rootSize * 16.25;
    const maxWidth = Math.max(minWidth, window.innerWidth);
    const maxHeight = Math.min(rootSize * 75, Math.max(minHeight, Math.round(window.innerHeight * 0.88)));
    const nextWidth = Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
    const nextHeight = Math.max(minHeight, Math.min(maxHeight, Math.round(height)));
    previewImageWrap.style.width = `${nextWidth / rootSize}rem`;
    previewImageWrap.style.height = `${nextHeight / rootSize}rem`;
    previewResizeHandle?.setAttribute('aria-valuenow', String(Math.round(nextHeight)));
    if (persist) {
        fitReleasedPreview(previewImageWrap);
        persistPreviewSize();
    }
}

function configuredPreviewSize(size) {
    if (!size) return null; // Keep the existing responsive CSS dimensions.
    const rootSize = getRootFontSizePx();
    return { width: size.widthRem * rootSize, height: size.heightRem * rootSize };
}

function restorePreviewSize() {
    const saved = readStoredPreviewSize() || configuredPreviewSize(DEFAULT_SETTINGS.previewSize);
    if (saved) applyPreviewSize(saved.width, saved.height);
}

function beginPreviewResize(event) {
    if (!previewImageWrap || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = previewImageWrap.getBoundingClientRect();
    previewResizeState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startWidth: rect.width,
        startHeight: rect.height
    };
    dropZone?.classList.add('is-preview-widened');
    previewResizeHandle?.setPointerCapture?.(event.pointerId);
}

function movePreviewResize(event) {
    if (!previewResizeState || previewResizeState.pointerId !== event.pointerId) return;
    event.preventDefault();
    applyPreviewSize(
        previewResizeState.startWidth + (event.clientX - previewResizeState.startX),
        previewResizeState.startHeight + (event.clientY - previewResizeState.startY)
    );
}

function endPreviewResize(event) {
    if (!previewResizeState || (event && previewResizeState.pointerId !== event.pointerId)) return;
    const pointerId = previewResizeState.pointerId;
    previewResizeState = null;
    fitReleasedPreview(previewImageWrap);
    dropZone?.classList.remove('is-preview-widened');
    if (previewResizeHandle?.hasPointerCapture?.(pointerId)) {
        previewResizeHandle.releasePointerCapture(pointerId);
    }
    persistPreviewSize();
}

function resizePreviewWithKeyboard(event) {
    if (!previewImageWrap || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const rect = previewImageWrap.getBoundingClientRect();
    const step = getRootFontSizePx() * (event.shiftKey ? 4 : 1.5);
    const widthDelta = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
    const heightDelta = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0;
    applyPreviewSize(rect.width + widthDelta, rect.height + heightDelta, { persist: true });
}

function readStoredFramePickerSize() {
    try {
        const saved = JSON.parse(localStorage.getItem(FRAME_PICKER_SIZE_STORAGE_KEY) || 'null');
        if (!saved || !Number.isFinite(saved.widthRem) || !Number.isFinite(saved.heightRem)
            || saved.widthRem <= 0 || saved.heightRem < 16.25) return null;
        const rootSize = getRootFontSizePx();
        return { width: saved.widthRem * rootSize, height: saved.heightRem * rootSize };
    } catch {
        return null;
    }
}

function persistFramePickerSize(container) {
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const rootSize = getRootFontSizePx();
    const minimum = rootSize * 16.25;
    if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)
        || rect.width <= 0 || rect.height < minimum) return;
    try {
        localStorage.setItem(FRAME_PICKER_SIZE_STORAGE_KEY, JSON.stringify({
            widthRem: Number((rect.width / rootSize).toFixed(4)),
            heightRem: Number((rect.height / rootSize).toFixed(4))
        }));
    } catch {
        // Frame preview sizing remains available for the current session.
    }
}

function applyFramePickerSize(container, width, height, { persist = false } = {}) {
    if (!container) return;
    const rootSize = getRootFontSizePx();
    const minWidth = rootSize * 16.25;
    const minHeight = rootSize * 16.25;
    const maxWidth = Math.max(minWidth, window.innerWidth);
    const maxHeight = Math.min(rootSize * 75, Math.max(minHeight, Math.round(window.innerHeight * 0.88)));
    const nextWidth = Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
    const nextHeight = Math.max(minHeight, Math.min(maxHeight, Math.round(height)));
    container.style.width = `${nextWidth / rootSize}rem`;
    container.style.height = `${nextHeight / rootSize}rem`;
    container.classList.add('is-resized');
    const media = container.querySelector('.video-frame-player, .gif-frame-canvas');
    if (media) {
        media.style.width = '100%';
        media.style.height = '100%';
        media.style.maxHeight = 'none';
    }
    const handle = container.querySelector('.frame-picker-resize-handle');
    handle?.setAttribute('aria-valuenow', String(Math.round(nextHeight)));
    if (persist) {
        fitReleasedPreview(container);
        persistFramePickerSize(container);
    }
}

function restoreFramePickerSize(container) {
    const saved = readStoredFramePickerSize() || configuredPreviewSize(DEFAULT_SETTINGS.framePickerSize);
    if (saved) applyFramePickerSize(container, saved.width, saved.height);
}

function beginFramePickerResize(event) {
    const handle = event.currentTarget;
    const container = handle.closest('.video-frame-picker, .gif-frame-picker');
    if (!container || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = container.getBoundingClientRect();
    framePickerResizeState = {
        pointerId: event.pointerId,
        handle,
        container,
        startX: event.clientX,
        startY: event.clientY,
        startWidth: rect.width,
        startHeight: rect.height
    };
    dropZone?.classList.add('is-preview-widened');
    handle.setPointerCapture?.(event.pointerId);
}

function moveFramePickerResize(event) {
    if (!framePickerResizeState || framePickerResizeState.pointerId !== event.pointerId) return;
    event.preventDefault();
    applyFramePickerSize(
        framePickerResizeState.container,
        framePickerResizeState.startWidth + (event.clientX - framePickerResizeState.startX),
        framePickerResizeState.startHeight + (event.clientY - framePickerResizeState.startY)
    );
}

function endFramePickerResize(event) {
    if (!framePickerResizeState || (event && framePickerResizeState.pointerId !== event.pointerId)) return;
    const state = framePickerResizeState;
    framePickerResizeState = null;
    fitReleasedPreview(state.container);
    dropZone?.classList.remove('is-preview-widened');
    if (state.handle.hasPointerCapture?.(state.pointerId)) {
        state.handle.releasePointerCapture(state.pointerId);
    }
    persistFramePickerSize(state.container);
}

function resizeFramePickerWithKeyboard(event) {
    const container = event.currentTarget.closest('.video-frame-picker, .gif-frame-picker');
    if (!container || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const rect = container.getBoundingClientRect();
    const step = getRootFontSizePx() * (event.shiftKey ? 4 : 1.5);
    const widthDelta = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
    const heightDelta = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0;
    applyFramePickerSize(container, rect.width + widthDelta, rect.height + heightDelta, { persist: true });
}

function loadImage(src, isLocal = false, originalFile = null, preserveOriginal = false, hostedResult = null, media = null) {
    persistentFeedbackError = '';
    persistentFeedbackNotice = '';
    if (!isLocal && isSelfHostedVideoUrl(src)) return loadFromUrl(src);
    if (!isLocal && !isSelfHostedMediaUrl(src)) {
        return loadFromUrl(src);
    }
    if (!isLocal && media?.source !== src) throw new Error('Hosted image has not been downloaded.');
    currentHostedMedia = isLocal ? null : media;
    const displaySource = media?.dataUrl || src;
    if (!preserveOriginal) {
        originalImageSnapshot = {
            source: src,
            dataUrl: isLocal && typeof src === 'string' && src.startsWith('data:') ? src : null,
            metadata: currentFileMetadata ? { ...currentFileMetadata } : null,
        };
        preprocessUndoStack = [];
        preprocessUndoBytes = 0;
        clearPreprocessRedoHistory();
        lastPreprocessing = [];
        originalHashes = null;
        roiOriginalSource = '';
        updatePreprocessControls();
    }
    importedSourceType = null;
    currentImageUrl = isLocal ? '' : src;
    currentImageData = isLocal ? src : null;
    hostedUrl = null;
    hostedAt = null;
    hostedExpiresAt = null;
    currentImageDimensionsLabel = '';
    currentPreviewSource = src;
    previewImage.alt = tr('preview.alt');
    previewImage.src = displaySource;
    dropZone.classList.add('has-image');
    if (imageControls) imageControls.hidden = false;
    if (imageDataPanel) imageDataPanel.hidden = false;
    currentExifStatus = 'reading';
    exifDetailsExpanded = DEFAULT_SETTINGS.expanded.exifInformation;
    currentExifEntries = [];
    currentExifGps = null;
    const exifGeneration = ++exifReadGeneration;
    renderExifInfo();
    updateUploadFeedback();
    void preserveOriginalBytes(src, originalFile, exifGeneration);

    if (isLocal) {
        clearShareableImageUrl();
        currentUploadPromise = startCurrentUpload({ file: originalFile || fileFromImageData(src) });
    } else if (isSelfHostedMediaUrl(src)) {
        if (currentUploadController) currentUploadController.abort('replaced by an already-hosted image');
        uploadGeneration += 1;
        currentUploadController = null;
        hostedUrl = new URL(src, window.location.origin).href;
        hostedAt = hostedResult?.hostedAt || Date.now();
        hostedExpiresAt = hostedResult?.expiresAt || Date.now() + Core.HOSTED_RETENTION_MS;
        currentUploadState = 'checking';
        currentUploadPromise = Promise.resolve({ ...hostedResult, url: hostedUrl, hostedAt, expiresAt: hostedExpiresAt });
        if (hostedResult) applyExifResponse(hostedResult.exif);
        else void loadHostedExif(src, exifGeneration);
        setShareableImageUrl(hostedUrl);
        updateImageInfo();
    } else {
        currentUploadPromise = startCurrentUpload({ sourceUrl: src });
    }

    updateImageAnalysis(src, isLocal);

    const img = new Image();
    img.onload = () => {
        if (exifGeneration !== exifReadGeneration || currentPreviewSource !== src) return;
        if (!isLocal && isSelfHostedMediaUrl(src)) currentUploadState = 'ready';
        previewImage.alt = tr('preview.alt');
        currentImageDimensionsLabel = `${img.naturalWidth} × ${img.naturalHeight}`;
        if (currentFileMetadata) {
            currentFileMetadata.width = img.naturalWidth;
            currentFileMetadata.height = img.naturalHeight;
            if (originalImageSnapshot?.source === src) originalImageSnapshot.metadata = { ...currentFileMetadata };
            renderFileMetadata();
        }
        if (preserveOriginal && isLocal && typeof src === 'string' && src.startsWith('data:')) {
            updateProcessedFileMetadata(src, img);
        }
        updateImageInfo();
    };
    img.onerror = () => {
        if (exifGeneration !== exifReadGeneration || currentPreviewSource !== src) return;
        if (!isLocal && isSelfHostedMediaUrl(src)) {
            currentUploadState = 'expired';
            currentImageDimensionsLabel = tr('upload.expired');
            previewImage.alt = tr('upload.expired');
            previewImage.removeAttribute('src');
            dropZone.classList.remove('has-image');
            if (imageDataPanel) imageDataPanel.hidden = true;
            if (imageControls) imageControls.hidden = true;
            hostedUrl = null;
            hostedAt = null;
            hostedExpiresAt = null;
            currentUploadPromise = null;
            updatePreprocessControls();
        } else {
            currentImageDimensionsLabel = 'Preview unavailable';
        }
        updateImageInfo();
    };
    img.src = displaySource;

    return currentUploadPromise;
}

function extractHttpUrl(text) {
    const candidates = String(text || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
    return candidates.find((candidate) => Core.isHttpUrl(candidate)) || '';
}

async function openHostedAnimatedImageForFrameSelection(url, blob) {
    const finishHeaderProgress = beginHeaderProgressTask();
    const generation = uploadGeneration;
    try {
        const bytes = await blob.arrayBuffer();
        if (generation !== uploadGeneration) return null;
        const format = detectAnimatedImageFormat(bytes);
        if (!format) return false;

        const extension = format === 'webp' ? 'webp' : 'gif';
        const mimeType = format === 'webp' ? 'image/webp' : 'image/gif';
        const file = new File([bytes], `pasted-image-${Date.now()}.${extension}`, {
            type: mimeType,
            lastModified: Date.now()
        });
        const validation = Core.validateFiles([file]);
        if (validation.rejected.length) throw new Error(validation.rejected[0].reason);

        return await openGifFramePicker(file, format, bytes, url);
    } finally {
        finishHeaderProgress();
    }
}


// One download for a hosted image. Keep its URL for sharing/backend actions,
// and reuse its bytes for the preview, analysis, original snapshot and edits.
async function loadHostedImage(source, hostedResult = null, selectAnimation = true) {
    let generation = uploadGeneration;
    const finish = beginHeaderProgressTask();
    currentUploadState = 'checking';
    updateImageInfo();
    try {
        const blob = await readImageBlob(source);
        if (generation !== uploadGeneration) return null;
        if (selectAnimation) {
            try {
                const selected = await openHostedAnimatedImageForFrameSelection(source, blob);
                if (selected === null) return null;
                if (selected) {
                    return hostedResult || { url: source, hostedAt: Date.now(), expiresAt: Date.now() + Core.HOSTED_RETENTION_MS };
                }
            } catch (error) {
                if (generation !== uploadGeneration) return null;
                console.warn('Animation inspection failed:', error);
            }
        }
        // An animation picker may clear the previous workspace when opening.
        // Use the current generation after its synchronous setup has completed.
        generation = uploadGeneration;
        const media = await prepareHostedImage(source, blob);
        if (generation !== uploadGeneration) return null;
        const result = await loadImage(source, false, media.blob, false, hostedResult, media);
        const previewGeneration = exifReadGeneration;
        try {
            if (typeof previewImage.decode === 'function') await previewImage.decode();
            else if (!previewImage.complete || previewImage.naturalWidth === 0) {
                await new Promise((resolve, reject) => {
                    previewImage.addEventListener('load', resolve, { once: true });
                    previewImage.addEventListener('error', reject, { once: true });
                });
            }
        } catch (error) {
            if (previewGeneration === exifReadGeneration && currentPreviewSource === source) {
                currentUploadState = 'failed';
                updateImageInfo();
                setFeedbackMessage('The image was uploaded but could not be displayed.', '⚠️', true);
            }
            return null;
        }
        if (previewGeneration !== exifReadGeneration || currentPreviewSource !== source) return null;
        currentUploadState = 'ready';
        updateImageInfo();
        return result;
    } catch (error) {
        if (generation === uploadGeneration) {
            currentUploadState = error.status === 404 || error.status === 410 ? 'expired' : 'failed';
            hostedUrl = null;
            currentUploadPromise = null;
            setFeedbackMessage(error.message, '⚠️', true);
        }
        return null;
    } finally {
        finish();
    }
}

async function loadFromUrl(url) {
    const sourceUrl = String(url || '').trim();
    if (!Core.isHttpUrl(sourceUrl)) {
        setFeedbackMessage('Enter a valid HTTP or HTTPS URL', '⚠️', true);
        return null;
    }

    // A previously hosted video can be streamed directly from this server.
    if (isSelfHostedVideoUrl(sourceUrl)) {
        const details = selfHostedVideoDetails(sourceUrl);
        openVideoFramePicker(details, sourceUrl);
        return { url: sourceUrl, kind: 'video', ...details, hostedAt: Date.now(), expiresAt: Date.now() + Core.HOSTED_RETENTION_MS };
    }

    clearImage({ updateAddress: false });
    if (isSelfHostedMediaUrl(sourceUrl)) return loadHostedImage(sourceUrl);

    // Remote media must be imported by the backend before it can be previewed.
    setShareableImageUrl(sourceUrl);
    importedSourceType = 'remote';
    const upload = startCurrentUpload({ sourceUrl });
    const generation = uploadGeneration;
    const uploaded = await upload;
    if (!uploaded?.url || generation !== uploadGeneration) return null;

    if (uploaded.kind === 'video') {
        const videoFile = {
            name: uploaded.name || 'remote-video.mp4',
            type: uploaded.contentType || 'video/mp4',
            size: uploaded.size || 0,
            lastModified: Date.now()
        };
        openVideoFramePicker(videoFile, uploaded.url);
        return uploaded;
    }
    return loadHostedImage(uploaded.url, uploaded);
}

function validateImageDimensions(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const image = new Image();
        image.onload = () => {
            URL.revokeObjectURL(url);
            if (image.naturalWidth > Core.MAX_IMAGE_DIMENSION || image.naturalHeight > Core.MAX_IMAGE_DIMENSION) {
                reject(new Error(`${file.name} exceeds the ${Core.MAX_IMAGE_DIMENSION}px dimension limit`));
            } else {
                resolve({ width: image.naturalWidth, height: image.naturalHeight });
            }
        };
        image.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error(`${file.name} could not be decoded as an image`));
        };
        image.src = url;
    });
}

async function loadFromFile(file) {
    if (!file) { setFeedbackMessage('Select an image or video', '⚠️', true); return; }
    const validation = Core.validateFiles([file]);
    if (validation.rejected.length) {
        setFeedbackMessage(`${file.name}: ${validation.rejected[0].reason}`, '⚠️', true);
        return;
    }
    if (file.type.startsWith('video/')) {
        openVideoFramePicker(file);
        return;
    }
    const finishHeaderProgress = beginHeaderProgressTask();
    try {
        const fileType = String(file.type || '').toLowerCase();
        const isICO = /\.ico$/i.test(file.name || '')
            || ['image/x-icon', 'image/vnd.microsoft.icon', 'image/ico'].includes(fileType);
        if (isICO) {
            // Browsers disagree on ICO decoding. Let the server extract the largest
            // embedded icon image and return a regular PNG for preview/search.
            closeVideoFramePicker();
            closeGifFramePicker();
            clearImage({ updateAddress: false });
            inspectLocalFile(file);
            const upload = startCurrentUpload({ file });
            const generation = uploadGeneration;
            const uploaded = await upload;
            if (!uploaded?.url || generation !== uploadGeneration) return;
            await loadHostedImage(uploaded.url, uploaded, false);
            return;
        }
        if (isSvgFile(file)) {
            // SVG is vector XML, not a raster image format accepted by the upload
            // service. Sanitize and rasterize it in-browser before normal upload.
            closeVideoFramePicker();
            closeGifFramePicker();
            try {
                const pngFile = await rasterizeSvgFile(file, { maxDimension: Core.MAX_IMAGE_DIMENSION });
                const dimensions = await validateImageDimensions(pngFile);
                inspectLocalFile(pngFile, dimensions);
                loadImage(await readFileAsDataUrl(pngFile), true, pngFile);
            } catch (error) {
                setFeedbackMessage(`${file.name}: ${error.message}`, '⚠️', true);
            }
            return;
        }
        const isWebP = file.type.toLowerCase() === 'image/webp' || /\\.webp$/i.test(file.name);
        if (isWebP) {
            // Let the backend inspect the RIFF animation chunks and normalize
            // animated WebP to GIF. This avoids browser-specific WebP frame bugs.
            closeVideoFramePicker();
            closeGifFramePicker();
            clearImage({ updateAddress: false });
            const upload = startCurrentUpload({ file });
            const generation = uploadGeneration;
            const uploaded = await upload;
            if (!uploaded?.url || generation !== uploadGeneration) return;
            await loadHostedImage(uploaded.url, uploaded);
            return;
        }
        if (await openAnimatedImageFramePicker(file)) return;
        if (!file.type.startsWith('image/')) { setFeedbackMessage('Select an image', '⚠️', true); return; }
        closeVideoFramePicker();
        closeGifFramePicker();
        try {
            const dimensions = await validateImageDimensions(file);
            inspectLocalFile(file, dimensions);
            loadImage(await readFileAsDataUrl(file), true, file);
        } catch (error) {
            setFeedbackMessage(error.message, '⚠️', true);
        }
    } finally {
        finishHeaderProgress();
    }
}
async function loadFromFiles(fileList) {
    const validation = Core.validateFiles(fileList);
    const files = validation.accepted;
    if (validation.rejected.length) {
        const first = validation.rejected[0];
        setFeedbackMessage(`${validation.rejected.length} file${validation.rejected.length > 1 ? 's were' : ' was'} skipped. ${first.name}: ${first.reason}`, '⚠️', true);
    }
    if (files.length === 0) { setFeedbackMessage('Select an image or video', '⚠️', true); return; }
    if (files.length === 1) { await loadFromFile(files[0]); return; }
    if (files.some((file) => /\.ico$/i.test(file.name || '')
        || ['image/x-icon', 'image/vnd.microsoft.icon', 'image/ico'].includes(String(file.type || '').toLowerCase()))) {
        setFeedbackMessage('Select ICO files individually so SHIS can extract their largest icon image.', '⚠️', true);
        return;
    }
    if (files.some((file) => file.type.startsWith('video/'))) {
        setFeedbackMessage('Choose one video at a time. Select its frame first; image batches can still be selected together.', '⚠️', true);
        return;
    }
    const finishHeaderProgress = beginHeaderProgressTask();
    try {
        for (const file of files) {
            if (!file.type.startsWith('image/') && !/\.(?:gif|webp)$/i.test(file.name)) continue;
            const format = detectAnimatedImageFormat(await file.arrayBuffer());
            if (format) {
                setFeedbackMessage(tr('gif.batchNotice'), '⚠️', true);
                return;
            }
        }

        // A batch of still images replaces any previous animation/video source session.
        closeVideoFramePicker();
        closeGifFramePicker();
        activeFrameSelectionKind = null;
        const controller = beginOperation('Preparing image batch...');
        currentBatch = [];
        duplicateGroups = [];
        try {
            for (let i = 0; i < files.length; i++) {
                if (controller.signal.aborted) throw new DOMException('Batch cancelled', 'AbortError');
                updateProgress(Math.round((i / files.length) * 80));
                const file = files[i];
                const preparedFile = isSvgFile(file)
                    ? await rasterizeSvgFile(file, { maxDimension: Core.MAX_IMAGE_DIMENSION })
                    : file;
                const dimensions = await validateImageDimensions(preparedFile);
                currentBatch.push({
                    id: `${file.name}-${file.lastModified}`,
                    name: file.name,
                    dataUrl: await readFileAsDataUrl(preparedFile, controller.signal),
                    timestamp: null,
                    metadata: {
                        name: preparedFile.name,
                        type: preparedFile.type,
                        size: preparedFile.size,
                        lastModified: preparedFile.lastModified,
                        ...dimensions
                    }
                });
            }
        } catch (error) {
            setFeedbackMessage(error.name === 'AbortError' ? 'Batch preparation cancelled.' : error.message, '⚠️', true);
        } finally {
            endOperation(controller);
        }
        updateProgress(100);
        if (currentBatch.length === 0) { setFeedbackMessage('No images could be loaded', '⚠️', true); return; }
        await dedupeCurrentBatch();
        renderBatch(0);
        currentFileMetadata = currentBatch[0].metadata || null;
        renderFileMetadata();
        loadImage(currentBatch[0].dataUrl, true);
    } finally {
        finishHeaderProgress();
    }
}

function hideImageWorkspaceForFrameSelection() {
    if (imageControls) imageControls.hidden = true;
    if (imageDataPanel) imageDataPanel.hidden = true;
    if (enginePicker) enginePicker.hidden = true;
    // Frame selection has no sidebar controls; keep the intake column full-width.
    if (controlRail) controlRail.hidden = true;
    if (mainContent) mainContent.classList.add('no-image');
}

function resumeFrameSelection() {
    if (activeFrameSelectionKind === 'gif' && activeGifFile && activeGifDecoder) {
        gifFramePicker.hidden = false;
        dropZone.classList.add('has-gif');
        hideImageWorkspaceForFrameSelection();
        if (activeGifFrame) {
            gifSeek.value = String(activeGifFrame.index);
            if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = false;
            setGifFrameFeedback('ready', tr('gif.feedback.readyTitle'), tr('gif.feedback.readyText', { current: activeGifFrame.index + 1, total: activeGifDecoder.frameCount }));
        } else {
            void renderGifFrame(0);
        }
        return true;
    }

    if (activeFrameSelectionKind === 'video' && activeVideoFile && activeVideoObjectUrl) {
        videoFramePicker.hidden = false;
        dropZone.classList.add('has-video');
        videoPreview.pause();
        syncVideoSeekControl();
        hideImageWorkspaceForFrameSelection();
        setVideoFrameFeedback('loading', tr('video.feedback.loadingTitle'), tr('video.feedback.metadataReady'));
        if (videoPreview.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            setVideoFrameFeedback('ready', tr('video.feedback.readyTitle'), tr('video.feedback.readyText', { time: formatVideoTime(videoPreview.currentTime) }));
        }
        return true;
    }

    activeFrameSelectionKind = null;
    updateUploadFeedback();
    setFeedbackMessage('The original animation or video session is no longer available. Import it again to select another frame.', '⚠️', true);
    return false;
}

let activeVideoFile = null;
let activeVideoObjectUrl = '';
let activeVideoObjectUrlOwned = false;
let videoFrameDecodeRequest = 0;

function closeVideoFramePicker() {
    if (activeVideoFile && frameOperationController) { frameOperationController.abort(); frameOperationController = null; }
    videoFrameDecodeRequest += 1;
    if (videoPreview) {
        videoPreview.pause();
        videoPreview.onloadedmetadata = null;
        videoPreview.onloadeddata = null;
        videoPreview.oncanplay = null;
        videoPreview.onplaying = null;
        videoPreview.ontimeupdate = null;
        videoPreview.onseeking = null;
        videoPreview.onseeked = null;
        videoPreview.onerror = null;
        videoPreview.removeAttribute('src');
        videoPreview.load();
    }
    if (activeVideoObjectUrl && activeVideoObjectUrlOwned) URL.revokeObjectURL(activeVideoObjectUrl);
    activeVideoObjectUrl = '';
    activeVideoObjectUrlOwned = false;
    activeVideoFile = null;
    if (activeFrameSelectionKind === 'video') activeFrameSelectionKind = null;
    if (videoFramePicker) videoFramePicker.hidden = true;
    if (videoFrameControls) videoFrameControls.hidden = true;
    activeFrameFeedback = null;
    if (videoSeek) {
        videoSeek.value = '0';
        videoSeek.max = '1';
    }
    dropZone.classList.remove('has-video');
    updateUploadFeedback();
}

function syncVideoSeekControl() {
    if (!activeVideoFile || !Number.isFinite(videoPreview.duration)) return;
    const duration = videoPreview.duration;
    const current = Math.max(0, Math.min(duration, videoPreview.currentTime || 0));
    videoSeek.max = String(duration);
    videoSeek.value = String(current);
}

// Firefox for Android may suppress `loadeddata` when data-saving is enabled.
// `canplay`, `seeked`, and `timeupdate` provide additional signals that the
// current frame has actually been decoded before enabling frame capture.
function markVideoFrameReady(file) {
    if (frameOperationController || activeVideoFile !== file || videoPreview.seeking
        || videoPreview.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
        || videoPreview.videoWidth <= 0 || videoPreview.videoHeight <= 0) {
        return false;
    }
    if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = false;
    syncVideoSeekControl();
    setVideoFrameFeedback('ready', tr('video.feedback.readyTitle'), tr('video.feedback.readyText', { time: formatVideoTime(videoPreview.currentTime) }));
    return true;
}

async function primeVideoPreviewFrame(file) {
    if (activeVideoFile !== file) return false;
    const requestId = ++videoFrameDecodeRequest;
    try {
        await ensureVideoFrameDecoded(videoPreview, null, 15_000);
        if (activeVideoFile !== file || requestId !== videoFrameDecodeRequest) return false;
        syncVideoSeekControl();
        return markVideoFrameReady(file);
    } catch {
        if (activeVideoFile === file && requestId === videoFrameDecodeRequest) {
            if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = true;
            setVideoFrameFeedback('error', tr('video.feedback.errorTitle'), tr('video.feedback.errorText'));
        }
        return false;
    }
}

function openVideoFramePicker(file, hostedSourceUrl = '') {
    clearImage({ updateAddress: !hostedSourceUrl });
    videoPreview.controls = true;
    closeVideoFramePicker();
    if (hostedSourceUrl) setShareableImageUrl(hostedSourceUrl);
    activeVideoFile = file;
    if (hostedSourceUrl) {
        // Server-hosted video is streamed directly. This preserves seeking and
        // avoids downloading a second full copy into browser memory.
        activeVideoObjectUrl = hostedSourceUrl;
        activeVideoObjectUrlOwned = false;
    } else {
        activeVideoObjectUrl = URL.createObjectURL(file);
        activeVideoObjectUrlOwned = true;
    }
    videoFramePicker.hidden = false;
    videoFrameControls.hidden = false;
    activeFrameFeedback = null;
    setVideoFrameFeedback('loading', tr('video.feedback.loadingTitle'), tr('video.feedback.loadingText'));
    dropZone.classList.add('has-video');
    videoPreview.onloadedmetadata = () => {
        if (activeVideoFile !== file) return;
        try {
            validateVideoMetadata({
                duration: videoPreview.duration,
                width: videoPreview.videoWidth,
                height: videoPreview.videoHeight
            }, {
                maxDimension: Core.MAX_IMAGE_DIMENSION
            });
        } catch (error) {
            closeVideoFramePicker();
            setFeedbackMessage(`${file.name}: ${error.message}`, '⚠️', true);
            return;
        }
        videoSeek.min = '0';
        videoSeek.max = String(videoPreview.duration);
        videoSeek.step = '0.01';
        videoSeek.value = '0';
        videoPreview.currentTime = 0;
        syncVideoSeekControl();
        restoreFramePickerSize(videoFramePicker);
        setVideoFrameFeedback('loading', tr('video.feedback.loadingTitle'), tr('video.feedback.metadataReady'));
        void primeVideoPreviewFrame(file);
    };
    videoPreview.onloadeddata = () => { markVideoFrameReady(file); };
    videoPreview.oncanplay = () => { markVideoFrameReady(file); };
    videoPreview.onplaying = () => { markVideoFrameReady(file); };
    videoPreview.ontimeupdate = () => {
        syncVideoSeekControl();
        if (!videoPreview.seeking) markVideoFrameReady(file);
    };
    videoPreview.onseeking = () => {
        if (activeVideoFile !== file) return;
        if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = true;
        setVideoFrameFeedback('seeking', tr('video.feedback.seekingTitle'), tr('video.feedback.seekingText', { time: formatVideoTime(videoPreview.currentTime) }));
    };
    videoPreview.onseeked = () => {
        if (activeVideoFile !== file) return;
        // Firefox mobile can dispatch `seeked` while the new frame is still
        // waiting for decode. Force one muted frame through the decoder.
        if (!markVideoFrameReady(file)) {
            if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = true;
            void primeVideoPreviewFrame(file);
        }
    };
    videoPreview.onerror = () => {
        if (activeVideoFile !== file) return;
        setVideoFrameFeedback('error', tr('video.feedback.errorTitle'), tr('video.feedback.errorText'));
        closeVideoFramePicker();
        setFeedbackMessage(`${file.name} could not be decoded by this browser.`, '⚠️', true);
    };
    videoPreview.src = activeVideoObjectUrl;
    videoPreview.load();
    updateUploadFeedback();
}

async function useCurrentVideoFrame() {
    const file = activeVideoFile;
    if (!file || frameOperationController || !Number.isFinite(videoPreview.currentTime)) return;
    const controller = new AbortController();
    frameOperationController = controller;
    videoPreview.pause();
    const timestamp = videoPreview.currentTime;
    if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = true;
    setVideoFrameFeedback('capturing', tr('video.feedback.capturingTitle'), tr('video.feedback.capturingText', { time: formatVideoTime(timestamp) }));
    const finish = beginHeaderProgressTask();
    try {
        const uploaded = await requestMediaOperation('/api/extract-frame', {
            kind: 'video', time: timestamp, signal: controller.signal,
            ...(activeVideoObjectUrlOwned ? { file } : { source: activeVideoObjectUrl })
        });
        if (controller.signal.aborted || activeVideoFile !== file) return;
        const media = await prepareHostedImage(uploaded.url);
        if (controller.signal.aborted || activeVideoFile !== file) return;
        activeFrameSelectionKind = 'video';
        videoFramePicker.hidden = true;
        dropZone.classList.remove('has-video');
        currentBatch = [];
        duplicateGroups = [];
        loadProcessedMedia(uploaded, videoFrameFilename(file.name, timestamp), false, media);
        setFeedbackMessage(`Video frame at ${formatVideoTime(timestamp)} selected.`);
    } catch (error) {
        if (controller.signal.aborted || activeVideoFile !== file) return;
        if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = false;
        setVideoFrameFeedback('error', tr('video.feedback.errorTitle'), error.message);
        setFeedbackMessage(error.message, '⚠️', true);
    } finally {
        if (frameOperationController === controller) frameOperationController = null;
        finish();
        updateUploadFeedback();
    }
}

function closeGifFramePicker() {
    if (activeGifFile && frameOperationController) { frameOperationController.abort(); frameOperationController = null; }
    gifFrameRenderGeneration++;
    activeGifDecoder?.close?.();
    activeGifFile = null;
    activeGifHostedSource = '';
    activeGifDecoder = null;
    activeGifFrame = null;
    if (activeFrameSelectionKind === 'gif') activeFrameSelectionKind = null;
    if (gifFramePicker) gifFramePicker.hidden = true;
    if (gifFrameControls) gifFrameControls.hidden = true;
    activeFrameFeedback = null;
    if (gifSeek) {
        gifSeek.value = '0';
        gifSeek.max = '0';
        gifSeek.disabled = true;
    }
    if (gifFrameCanvas) {
        const context = gifFrameCanvas.getContext('2d');
        if (context) context.clearRect(0, 0, gifFrameCanvas.width, gifFrameCanvas.height);
        gifFrameCanvas.width = 1;
        gifFrameCanvas.height = 1;
    }
    dropZone.classList.remove('has-gif');
    updateUploadFeedback();
}

async function renderGifFrame(index) {
    const file = activeGifFile;
    const decoder = activeGifDecoder;
    if (frameOperationController || !file || !decoder) return;
    const generation = ++gifFrameRenderGeneration;
    if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = true;
    setGifFrameFeedback('seeking', '', tr('gif.feedback.seekingText'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (generation !== gifFrameRenderGeneration || activeGifFile !== file) return;

    try {
        const frame = await decoder.decodeFrame(index);
        if (generation !== gifFrameRenderGeneration || activeGifFile !== file) return;
        gifFrameCanvas.width = frame.width;
        gifFrameCanvas.height = frame.height;
        const context = gifFrameCanvas.getContext('2d');
        if (!context) throw new Error('Could not prepare the selected GIF frame.');
        context.putImageData(new ImageData(frame.pixels, frame.width, frame.height), 0, 0);
        activeGifFrame = frame;
        gifSeek.value = String(frame.index);
        if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = false;
        setGifFrameFeedback('ready', tr('gif.feedback.readyTitle'), tr('gif.feedback.readyText', { current: frame.index + 1, total: decoder.frameCount }));
    } catch (error) {
        if (generation !== gifFrameRenderGeneration || activeGifFile !== file) return;
        setGifFrameFeedback('error', tr('gif.feedback.errorTitle'), error.message || tr('gif.feedback.errorText'));
        setFeedbackMessage(error.message || tr('gif.feedback.errorText'), '⚠️', true);
    }
}

async function openAnimatedImageFramePicker(file, bytes = null) {
    const data = bytes || await file.arrayBuffer();
    const format = detectAnimatedImageFormat(data);
    if (!format) return false;
    return await openGifFramePicker(file, format, data);
}

async function openGifFramePicker(file, format = 'gif', bytes = null, hostedSource = '') {
    clearImage();
    closeVideoFramePicker();
    closeGifFramePicker();
    activeGifFile = file;
    activeGifHostedSource = hostedSource;
    gifFramePicker.hidden = false;
    gifFrameControls.hidden = false;
    activeFrameFeedback = null;
    setGifFrameFeedback('loading', tr('gif.feedback.loadingTitle'), tr('gif.feedback.loadingText'));
    dropZone.classList.add('has-gif');
    updateUploadFeedback();

    try {
        const data = bytes || await file.arrayBuffer();
        const decoder = format === 'webp'
            ? new AnimatedWebPFrameDecoder(data)
            : new GifFrameDecoder(data);
        activeGifDecoder = decoder;
        await decoder.ready;
        if (activeGifFile !== file) return true;
        if (decoder.frameCount <= 1 || decoder.animated === false) {
            closeGifFramePicker();
            return false;
        }
        gifSeek.min = '0';
        gifSeek.max = String(decoder.frameCount - 1);
        gifSeek.step = '1';
        gifSeek.value = '0';
        gifSeek.disabled = false;
        await renderGifFrame(0);
        restoreFramePickerSize(gifFramePicker);
        return true;
    } catch (error) {
        if (activeGifFile !== file) return true;
        closeGifFramePicker();
        setFeedbackMessage(`${file.name}: ${tr('gif.feedback.fallback')}`, '⚠️', true);
        return false;
    }
}

async function useCurrentGifFrame() {
    const file = activeGifFile;
    const frame = activeGifFrame;
    if (!file || !frame || frameOperationController) return;
    const controller = new AbortController();
    frameOperationController = controller;
    if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = true;
    setGifFrameFeedback('capturing', tr('gif.feedback.capturingTitle'), tr('gif.feedback.capturingText'));
    const finish = beginHeaderProgressTask();
    try {
        const uploaded = await requestMediaOperation('/api/extract-frame', {
            kind: 'animation', index: frame.index, signal: controller.signal,
            ...(activeGifHostedSource ? { source: activeGifHostedSource } : { file })
        });
        if (controller.signal.aborted || activeGifFile !== file) return;
        const media = await prepareHostedImage(uploaded.url);
        if (controller.signal.aborted || activeGifFile !== file) return;
        activeFrameSelectionKind = 'gif';
        gifFramePicker.hidden = true;
        dropZone.classList.remove('has-gif');
        currentBatch = [];
        duplicateGroups = [];
        loadProcessedMedia(uploaded, gifFrameFilename(file.name, frame.index), false, media);
        setFeedbackMessage(tr('gif.feedback.selectedNotice', { frame: frame.index + 1 }));
    } catch (error) {
        if (controller.signal.aborted || activeGifFile !== file) return;
        if (feedbackSelectFrameBtn) feedbackSelectFrameBtn.disabled = false;
        setGifFrameFeedback('error', tr('gif.feedback.errorTitle'), error.message);
        setFeedbackMessage(error.message, '⚠️', true);
    } finally {
        if (frameOperationController === controller) frameOperationController = null;
        finish();
        updateUploadFeedback();
    }
}

function renderBatch(activeIndex = 0) {
    const strip = document.getElementById('batchStrip');
    strip.replaceChildren();
    renderDuplicateReview();
    if (currentBatch.length <= 1) return;
    currentBatch.forEach((item, idx) => {
        if (!Core.isApprovedImageSource(item.dataUrl)) return;
        if (typeof item.selected !== 'boolean') item.selected = true;
        if (!item.status) item.status = 'ready';
        const card = document.createElement('article');
        card.className = `batch-item ${idx === activeIndex ? 'active' : ''}`;
        card.setAttribute('role', 'listitem');
        card.dataset.batchIndex = String(idx);
        const image = document.createElement('img');
        image.src = item.dataUrl;
        image.alt = '';
        const label = document.createElement('span');
        const time = Number.isFinite(item.timestamp) ? ` at ${item.timestamp.toFixed(1)}s` : '';
        label.textContent = `${item.name}${time} • ${item.status}`;
        const choose = document.createElement('button');
        choose.type = 'button';
        choose.className = 'utility-btn';
        choose.textContent = tr('batch.preview');
        choose.setAttribute('aria-label', `${choose.textContent}: ${item.name}`);
        choose.addEventListener('click', () => {
            renderBatch(idx);
            currentFileMetadata = currentBatch[idx].metadata || null;
            renderFileMetadata();
            loadImage(currentBatch[idx].dataUrl, true);
        });
        const selection = document.createElement('label');
        selection.className = 'dispatch-status';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = item.selected;
        checkbox.addEventListener('change', () => { item.selected = checkbox.checked; });
        selection.append(checkbox, ` ${tr('batch.include', { name: item.name })}`);
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'utility-btn';
        retry.textContent = tr(item.status === 'processing' ? 'batch.cancel' : 'batch.retry');
        retry.setAttribute('aria-label', `${retry.textContent}: ${item.name}`);
        retry.hidden = !['processing', 'failed', 'cancelled'].includes(item.status);
        retry.addEventListener('click', async () => {
            if (item.status === 'processing') {
                activeOperation?.abort('user');
                item.status = 'cancelled';
                renderBatch(idx);
                return;
            }
            item.selected = true;
            item.status = 'retrying';
            renderBatch(idx);
            await performSearch(item.dataUrl, true, { sourceId: item.id, appendDispatches: true });
            item.status = 'queued';
            renderBatch(idx);
        });
        card.append(image, label, choose, selection, retry);
        strip.append(card);
    });
}

async function analyzeBatchDuplicates() {
    for (const item of currentBatch) {
        if (!item.visualHashes) {
            try {
                item.visualHashes = await computeVisualHashes(item.dataUrl);
            } catch {
                item.visualHashes = null;
            }
        }
    }
    const phashThreshold = normalizeThreshold(document.getElementById('phashThreshold').value, DEFAULT_SETTINGS.duplicateThresholds.phash);
    const dhashThreshold = normalizeThreshold(document.getElementById('dhashThreshold').value, DEFAULT_SETTINGS.duplicateThresholds.dhash);
    document.getElementById('phashThreshold').value = String(phashThreshold);
    document.getElementById('dhashThreshold').value = String(dhashThreshold);
    duplicateGroups = groupPerceptualDuplicates(currentBatch, { phashThreshold, dhashThreshold });
    renderDuplicateReview();
    return duplicateGroups;
}

function renderDuplicateReview() {
    const review = document.getElementById('duplicateReview');
    const container = document.getElementById('duplicateGroups');
    review.hidden = currentBatch.length <= 1;
    container.replaceChildren();
    if (review.hidden) return;
    if (duplicateGroups.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'duplicate-group';
        empty.setAttribute('role', 'listitem');
        empty.textContent = tr('duplicates.none');
        container.append(empty);
        return;
    }
    duplicateGroups.forEach((group, index) => {
        const row = document.createElement('div');
        row.className = 'duplicate-group';
        row.setAttribute('role', 'listitem');
        const closestP = Math.min(...group.pairs.map((pair) => pair.phashDistance));
        const closestD = Math.min(...group.pairs.map((pair) => pair.dhashDistance));
        row.textContent = `${tr('duplicates.group', { number: index + 1 })}: ${I18n.formatList(group.members.map((item) => item.name), activeLocale)} • pHash Δ${closestP} • dHash Δ${closestD}`;
        container.append(row);
    });
}

async function dedupeCurrentBatch() {
    const finishHeaderProgress = beginHeaderProgressTask();
    try {
        const unique = [];
        const seen = new Set();
        let removed = 0;
        for (const item of currentBatch) {
            item.hash = item.hash || await sha256FromDataUrl(item.dataUrl);
            if (seen.has(item.hash)) {
                removed += 1;
                continue;
            }
            seen.add(item.hash);
            unique.push(item);
        }
        currentBatch = unique;
        await analyzeBatchDuplicates();
        if (removed) setFeedbackMessage(`${removed} duplicate batch item${removed === 1 ? '' : 's'} removed.`, '↺');
    } finally {
        finishHeaderProgress();
    }
}


async function performBatchSearch() {
    const finishHeaderProgress = beginHeaderProgressTask();
    try {
        if (currentBatch.length === 0) return;
        dispatches = [];
        const selected = currentBatch.filter((item) => item.selected !== false);
        if (selected.length === 0) {
            setFeedbackMessage('Select at least one batch item.', '⚠️', true);
            return;
        }
        for (let i = 0; i < selected.length; i++) {
            const item = selected[i];
            item.status = 'processing';
            renderBatch(currentBatch.indexOf(item));
            try {
                await performSearch(item.dataUrl, true, { sourceId: item.id, appendDispatches: true });
                item.status = 'queued';
            } catch (error) {
                item.status = error.name === 'AbortError' ? 'cancelled' : 'failed';
            }
            renderBatch(currentBatch.indexOf(item));
        }
        setFeedbackMessage(`${selected.length} batch item${selected.length === 1 ? '' : 's'} reviewed and queued.`);
    } finally {
        finishHeaderProgress();
    }
}


function loadImageElement(src) {
    if (currentHostedMedia && currentHostedMedia.source === src) src = currentHostedMedia.dataUrl;
    return new Promise((resolve, reject) => {
        const img = new Image();
        if (!src.startsWith('data:')) img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
    });
}

async function sha256FromDataUrl(dataUrl) {
    const file = dataUrlToFile(dataUrl);
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function grayscaleFromImage(img, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    const gray = [];
    for (let i = 0; i < data.length; i += 4) gray.push((data[i] * 0.299) + (data[i + 1] * 0.587) + (data[i + 2] * 0.114));
    return gray;
}

function bitsToHex(bits) {
    let hex = '';
    for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4).join(''), 2).toString(16);
    return hex;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function dctCoefficient(gray, size, u, v) {
    let sum = 0;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            sum += gray[(y * size) + x] * Math.cos(((2 * x + 1) * u * Math.PI) / (2 * size)) * Math.cos(((2 * y + 1) * v * Math.PI) / (2 * size));
        }
    }
    const cu = u === 0 ? 1 / Math.sqrt(2) : 1;
    const cv = v === 0 ? 1 / Math.sqrt(2) : 1;
    return 0.25 * cu * cv * sum;
}

async function computeVisualHashes(src) {
    const img = await loadImageElement(src);
    const dGray = grayscaleFromImage(img, 9, 8);
    const dBits = [];
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) dBits.push(dGray[(y * 9) + x] > dGray[(y * 9) + x + 1] ? 1 : 0);
    }

    const pGray = grayscaleFromImage(img, 32, 32);
    const coeffs = [];
    for (let v = 0; v < 8; v++) {
        for (let u = 0; u < 8; u++) coeffs.push(dctCoefficient(pGray, 32, u, v));
    }
    const pMedian = median(coeffs.slice(1));
    return {
        dhash: bitsToHex(dBits),
        phash: bitsToHex(coeffs.map((value, idx) => (idx === 0 ? 0 : value > pMedian ? 1 : 0)))
    };
}

async function updateImageAnalysis(src, isLocal) {
    const finishHeaderProgress = beginHeaderProgressTask();
    const generation = ++imageAnalysisGeneration;
    const hashGrid = document.getElementById('hashGrid');
    hashGrid.innerHTML = '<div class="hash-card"><strong>Hashes</strong><span class="info-separator" aria-hidden="true">:</span><code>Calculating...</code></div>';
    updateImageInfoFieldCount();
    lastHashes = null;
    try {
        const hashes = await computeVisualHashes(src);
        if (generation !== imageAnalysisGeneration || currentPreviewSource !== src) return;
        if (isLocal && src.startsWith('data:')) hashes.sha256 = await sha256FromDataUrl(src);
        if (generation !== imageAnalysisGeneration || currentPreviewSource !== src) return;
        lastHashes = hashes;
        renderHashes(hashes);
    } catch (err) {
        if (generation !== imageAnalysisGeneration || currentPreviewSource !== src) return;
        console.warn('Hashing failed:', err);
        hashGrid.innerHTML = '<div class="hash-card"><strong>Hashes</strong><span class="info-separator" aria-hidden="true">:</span><code>Unavailable for this image</code></div>';
        updateImageInfoFieldCount();
    } finally {
        finishHeaderProgress();
    }
}

function renderHashes(hashes) {
    const hashGrid = document.getElementById('hashGrid');
    const entries = [
        ['SHA-256', hashes.sha256 || 'Local file only'],
        ['pHash', hashes.phash],
        ['dHash', hashes.dhash]
    ];
    hashGrid.innerHTML = entries.map(([label, value]) => `
            <button class="hash-card" data-copy="${escapeAttribute(value)}" type="button">
            <strong>${label}</strong>
            <span class="info-separator" aria-hidden="true">:</span>
            <code>${escapeHtml(value)}</code>
        </button>
    `).join('');
    updateImageInfoFieldCount();
}

function imageElementToDataUrl(image) {
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas is unavailable');
    context.drawImage(image, 0, 0);
    return canvas.toDataURL('image/png');
}

function pushPreprocessUndoSnapshot(image, source) {
    // Data URLs already contain the exact bytes used for the current preview.
    // The original hosted response is preserved byte-for-byte for undo/reset.
    const dataUrl = source === originalImageSnapshot?.source && originalImageSnapshot?.dataUrl
        ? originalImageSnapshot.dataUrl
        : typeof source === 'string' && source.startsWith('data:')
            ? source
            : imageElementToDataUrl(image);
    pushDataUrlUndoSnapshot(dataUrl, [...lastPreprocessing]);
}

function pushDataUrlUndoSnapshot(dataUrl, preprocessing, metadata = currentFileMetadata) {
    clearPreprocessRedoHistory();
    pushPreprocessHistorySnapshot(preprocessUndoStack, 'undo', {
        dataUrl,
        preprocessing: [...preprocessing],
        metadata: metadata ? { ...metadata } : null
    });
    updatePreprocessControls();
}

function updateProcessedFileMetadata(dataUrl, image) {
    try {
        const file = dataUrlToFile(dataUrl, 'processed-image');
        currentFileMetadata = {
            name: currentFileMetadata?.name || 'processed-image',
            type: file.type || 'image/png',
            size: file.size,
            lastModified: currentFileMetadata?.lastModified || Date.now(),
            width: image.naturalWidth,
            height: image.naturalHeight
        };
        renderFileMetadata();
    } catch (error) {
        console.warn('Could not update processed image details:', error);
    }
}

function updatePreprocessControls() {
    const undoButton = document.getElementById('undoPreprocessBtn');
    const resetButton = document.getElementById('resetImageBtn');
    const redoButton = document.getElementById('redoPreprocessBtn');
    const importButton = document.getElementById('importOperationsBtn');
    const saveButton = document.getElementById('saveOperationsBtn');
    const hasEditsToRestore = preprocessUndoStack.length > 0;
    if (undoButton) undoButton.disabled = !hasEditsToRestore;
    if (resetButton) resetButton.disabled = !hasEditsToRestore;
    if (redoButton) redoButton.disabled = preprocessRedoStack.length === 0;
    if (importButton) importButton.disabled = !originalImageSnapshot?.dataUrl;
    if (saveButton) saveButton.disabled = lastPreprocessing.length === 0;
}

function pushPreprocessHistorySnapshot(stack, direction, snapshot) {
    stack.push(snapshot);
    if (direction === 'undo') preprocessUndoBytes += snapshot.dataUrl.length;
    else preprocessRedoBytes += snapshot.dataUrl.length;

    let bytes = direction === 'undo' ? preprocessUndoBytes : preprocessRedoBytes;
    while (stack.length > MAX_PREPROCESS_UNDO_STEPS || (bytes > MAX_PREPROCESS_UNDO_CHARS && stack.length > 1)) {
        const discarded = stack.shift();
        bytes -= discarded.dataUrl.length;
    }
    if (direction === 'undo') preprocessUndoBytes = Math.max(0, bytes);
    else preprocessRedoBytes = Math.max(0, bytes);
}

function clearPreprocessRedoHistory() {
    preprocessRedoStack = [];
    preprocessRedoBytes = 0;
}

function currentPreprocessSnapshot() {
    const dataUrl = typeof currentImageData === 'string' && currentImageData.startsWith('data:')
        ? currentImageData
        : imageElementToDataUrl(previewImage);
    return {
        dataUrl,
        preprocessing: [...lastPreprocessing],
        metadata: currentFileMetadata ? { ...currentFileMetadata } : null
    };
}

function restorePreprocessSnapshot(snapshot, message) {
    lastPreprocessing = [...snapshot.preprocessing];
    currentFileMetadata = snapshot.metadata ? { ...snapshot.metadata } : null;
    roiOriginalSource = '';
    const roiCanvas = document.getElementById('roiCanvas');
    if (roiCanvas) {
        roiCanvas.hidden = true;
        roiCanvas.getContext('2d')?.clearRect(0, 0, roiCanvas.width, roiCanvas.height);
    }
    loadImage(snapshot.dataUrl, true, null, true);
    updatePreprocessControls();
    setFeedbackMessage(message);
}

function undoLastPreprocess() {
    const previous = preprocessUndoStack.pop();
    if (!previous) return;
    preprocessUndoBytes = Math.max(0, preprocessUndoBytes - previous.dataUrl.length);

    try {
        pushPreprocessHistorySnapshot(preprocessRedoStack, 'redo', currentPreprocessSnapshot());
    } catch (error) {
        preprocessUndoStack.push(previous);
        preprocessUndoBytes += previous.dataUrl.length;
        setFeedbackMessage(`Could not prepare redo history: ${error.message}`, '⚠️', true);
        updatePreprocessControls();
        return;
    }

    restorePreprocessSnapshot(previous, 'Last image operation undone.');
}

function redoLastPreprocess() {
    const next = preprocessRedoStack.pop();
    if (!next) return;
    preprocessRedoBytes = Math.max(0, preprocessRedoBytes - next.dataUrl.length);

    try {
        pushPreprocessHistorySnapshot(preprocessUndoStack, 'undo', currentPreprocessSnapshot());
    } catch (error) {
        preprocessRedoStack.push(next);
        preprocessRedoBytes += next.dataUrl.length;
        setFeedbackMessage(`Could not prepare undo history: ${error.message}`, '⚠️', true);
        updatePreprocessControls();
        return;
    }

    restorePreprocessSnapshot(next, 'Image operation redone.');
}

function resetImageToOriginal() {
    const original = originalImageSnapshot?.dataUrl;
    if (!original) {
        setFeedbackMessage('The original image is not available yet.', '⚠️', true);
        return;
    }
    if (!window.confirm(tr('preprocess.resetConfirm'))) return;

    preprocessUndoStack = [];
    preprocessUndoBytes = 0;
    clearPreprocessRedoHistory();
    lastPreprocessing = [];
    currentFileMetadata = originalImageSnapshot?.metadata ? { ...originalImageSnapshot.metadata } : currentFileMetadata;
    originalHashes = null;
    roiOriginalSource = '';
    const roiCanvas = document.getElementById('roiCanvas');
    if (roiCanvas) {
        roiCanvas.hidden = true;
        roiCanvas.getContext('2d')?.clearRect(0, 0, roiCanvas.width, roiCanvas.height);
    }

    loadImage(original, true, null, true);
    updatePreprocessControls();
    setFeedbackMessage('Original image restored.');
}

function outputMimeForImage(source) {
    const dataMime = typeof source === 'string' ? source.match(/^data:([^;,]+)/i)?.[1] : '';
    const url = typeof source === 'string' ? source : '';
    const mime = String(dataMime || currentFileMetadata?.type || (
        /\.jpe?g(?:$|[?#])/i.test(url) ? 'image/jpeg' : ''
    )).toLowerCase();
    return mime === 'image/jpeg' || mime === 'image/jpg' ? 'image/jpeg' : 'image/png';
}

async function applyImageOperationToDataUrl(source, operation) {
    const finishHeaderProgress = beginHeaderProgressTask();
    try {
        return await applyImageOperationToDataUrlInternal(source, operation);
    } finally {
        finishHeaderProgress();
    }
}

async function applyImageOperationToDataUrlInternal(source, operation) {
    const mode = operation.mode;
    if (mode === 'strip-metadata') {
        const uploaded = await requestMediaOperation('/api/strip-exif', { source });
        return blobToDataUrl(await readImageBlob(uploaded.url));
    }
    const image = await loadImageElement(source);
    let sx = 0;
    let sy = 0;
    let sw = image.naturalWidth;
    let sh = image.naturalHeight;
    let outputWidth = sw;
    let outputHeight = sh;

    if (mode === 'crop') {
        const size = Math.max(1, Math.floor(Math.min(sw, sh) * 0.86));
        sx = Math.floor((sw - size) / 2);
        sy = Math.floor((sh - size) / 2);
        sw = size;
        sh = size;
        outputWidth = sw;
        outputHeight = sh;
    } else if (mode === 'trim') {
        sh = Math.max(1, Math.floor(sh * 0.88));
        outputHeight = sh;
    } else if (mode === 'region') {
        sx = Math.max(0, Math.min(sw - 1, Math.round(Number(operation.x) * sw)));
        sy = Math.max(0, Math.min(sh - 1, Math.round(Number(operation.y) * sh)));
        sw = Math.max(1, Math.min(image.naturalWidth - sx, Math.round(Number(operation.width) * image.naturalWidth)));
        sh = Math.max(1, Math.min(image.naturalHeight - sy, Math.round(Number(operation.height) * image.naturalHeight)));
        outputWidth = sw;
        outputHeight = sh;
    } else if (mode === 'resize') {
        outputWidth = Number(operation.width);
        outputHeight = Number(operation.height);
        if (!Number.isInteger(outputWidth) || !Number.isInteger(outputHeight)
            || outputWidth < 1 || outputHeight < 1
            || outputWidth > Core.MAX_IMAGE_DIMENSION || outputHeight > Core.MAX_IMAGE_DIMENSION
            || outputWidth * outputHeight > 64_000_000) {
            throw new Error('Resize dimensions must be positive integers within the image limits.');
        }
    } else if (!['rotate', 'flip-horizontal', 'flip-vertical'].includes(mode)) {
        throw new Error(`Unsupported image operation: ${mode}`);
    }

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas is unavailable');

    if (mode === 'rotate') {
        canvas.width = sh;
        canvas.height = sw;
        context.translate(canvas.width, 0);
        context.rotate(Math.PI / 2);
        context.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
    } else {
        canvas.width = outputWidth;
        canvas.height = outputHeight;
        if (mode === 'flip-horizontal') {
            context.translate(canvas.width, 0);
            context.scale(-1, 1);
        } else if (mode === 'flip-vertical') {
            context.translate(0, canvas.height);
            context.scale(1, -1);
        }
        context.drawImage(image, sx, sy, sw, sh, 0, 0, outputWidth, outputHeight);
    }

    // Canvas re-encoding removes embedded EXIF/XMP/IPTC metadata. PNG output
    // preserves transparency; JPEG input stays JPEG to avoid unnecessary bloat.
    const mime = outputMimeForImage(source);
    return canvas.toDataURL(mime, mime === 'image/jpeg' ? 0.95 : undefined);
}

async function preprocessCurrentImage(mode, options = {}) {
    const source = currentImageData || currentImageUrl;
    if (!source) { setFeedbackMessage('Load an image first', '⚠️', true); return; }
    try {
        const operation = { mode, ...options };
        if (mode === 'strip-metadata') {
            const hostedSource = hostedUrl;
            if (!isSelfHostedMediaUrl(hostedSource)) throw new Error('The hosted image is not available.');
            const finish = beginHeaderProgressTask();
            const button = document.getElementById('deleteExifBtn');
            if (button) button.disabled = true;
            try {
                const original = await readImageBlob(source);
                const undoData = await blobToDataUrl(original);
                if (originalImageSnapshot?.source === source && !originalImageSnapshot.dataUrl) originalImageSnapshot.dataUrl = undoData;
                if (currentPreviewSource !== source || hostedUrl !== hostedSource) return;
                const uploaded = await requestMediaOperation('/api/strip-exif', { source: hostedSource });
                if (currentPreviewSource !== source) return;
                const media = await prepareHostedImage(uploaded.url);
                if (currentPreviewSource !== source || hostedUrl !== hostedSource) return;
                pushDataUrlUndoSnapshot(undoData, lastPreprocessing);
                lastPreprocessing.push({ ...operation, timestamp: new Date().toISOString() });
                currentBatch = [];
                duplicateGroups = [];
                renderBatch();
                const name = (currentFileMetadata?.name || 'image').replace(/\.[^.]+$/, '') + '.png';
                loadProcessedMedia(uploaded, name, true, media);
                updatePreprocessControls();
                return;
            } finally {
                finish();
                if (button) button.disabled = false;
            }
        }
        const transformedDataUrl = await applyImageOperationToDataUrl(source, operation);
        const image = await loadImageElement(source);
        if (source === originalImageSnapshot?.source && !originalImageSnapshot.dataUrl) {
            const originalBlob = await readImageBlob(source);
            originalImageSnapshot.dataUrl = await blobToDataUrl(originalBlob);
        }
        pushPreprocessUndoSnapshot(image, source);
        lastPreprocessing.push({ ...operation, timestamp: new Date().toISOString() });
        // Every canvas-based edit re-encodes the pixels and drops embedded metadata.
        currentBatch = [];
        duplicateGroups = [];
        renderBatch();
        loadImage(transformedDataUrl, true, null, true);
        updatePreprocessControls();
        setFeedbackMessage('Preprocessed image ready');
    } catch (error) {
        console.warn('Image operation failed:', error);
        setFeedbackMessage(`Could not apply image operation: ${error.message}`, '⚠️', true);
    }
}

function openResizeDialog() {
    const width = Number(currentFileMetadata?.width || previewImage.naturalWidth);
    const height = Number(currentFileMetadata?.height || previewImage.naturalHeight);
    if (!width || !height) {
        setFeedbackMessage('Load an image before resizing it.', '⚠️', true);
        return;
    }
    resizeAspectRatio = width / height;
    resizeWidthInput.value = String(width);
    resizeHeightInput.value = String(height);
    resizeAspectLock.checked = DEFAULT_SETTINGS.resizeAspectLock;
    resizeDialogError.hidden = true;
    resizeDialogError.textContent = '';
    resizeWidthInput.removeAttribute('aria-invalid');
    resizeHeightInput.removeAttribute('aria-invalid');
    resizeDialog.showModal();
    resizeWidthInput.focus();
    resizeWidthInput.select();
}

function syncResizeDimensions(changedField) {
    if (!resizeAspectLock.checked || !Number.isFinite(resizeAspectRatio) || resizeAspectRatio <= 0) return;
    if (changedField === 'width') {
        const width = Number(resizeWidthInput.value);
        if (Number.isFinite(width) && width > 0) resizeHeightInput.value = String(Math.max(1, Math.round(width / resizeAspectRatio)));
    } else {
        const height = Number(resizeHeightInput.value);
        if (Number.isFinite(height) && height > 0) resizeWidthInput.value = String(Math.max(1, Math.round(height * resizeAspectRatio)));
    }
}

function submitResizeDialog(event) {
    event.preventDefault();
    const width = Number(resizeWidthInput.value);
    const height = Number(resizeHeightInput.value);
    const valid = Number.isInteger(width) && Number.isInteger(height)
        && width >= 1 && height >= 1
        && width <= Core.MAX_IMAGE_DIMENSION && height <= Core.MAX_IMAGE_DIMENSION
        && width * height <= 64_000_000;
    if (!valid) {
        resizeWidthInput.setAttribute('aria-invalid', 'true');
        resizeHeightInput.setAttribute('aria-invalid', 'true');
        resizeDialogError.textContent = `Enter whole-number dimensions up to ${Core.MAX_IMAGE_DIMENSION}px per side and no more than 64 megapixels total.`;
        resizeDialogError.hidden = false;
        resizeWidthInput.focus();
        return;
    }
    resizeWidthInput.removeAttribute('aria-invalid');
    resizeHeightInput.removeAttribute('aria-invalid');
    resizeDialog.close();
    void preprocessCurrentImage('resize', { width, height });
}

function downloadJsonFile(filename, payload) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function saveImageOperations() {
    if (lastPreprocessing.length === 0) {
        setFeedbackMessage('There are no image operations to save yet.', '⚠️', true);
        return;
    }
    try {
        const recipe = createImageOperationsRecipe(lastPreprocessing, { appVersion: APP_VERSION });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        downloadJsonFile(`imagexpert-operations-${stamp}.json`, recipe);
        setFeedbackMessage(`${lastPreprocessing.length} image operation(s) saved as JSON.`);
    } catch (error) {
        setFeedbackMessage(`Could not save operations: ${error.message}`, '⚠️', true);
    }
}

function metadataForDataUrl(dataUrl, image, previous = currentFileMetadata) {
    const file = dataUrlToFile(dataUrl, 'processed-image');
    return {
        name: previous?.name || 'processed-image',
        type: file.type || 'image/png',
        size: file.size,
        lastModified: previous?.lastModified || Date.now(),
        width: image.naturalWidth,
        height: image.naturalHeight
    };
}

async function importImageOperations(file) {
    if (!file) return;
    if (file.size > 64 * 1024) {
        setFeedbackMessage('Operations JSON exceeds the 64 KB limit.', '⚠️', true);
        return;
    }
    if (!originalImageSnapshot?.dataUrl) {
        setFeedbackMessage('Load an image and wait until it is ready before importing operations.', '⚠️', true);
        return;
    }

    const previousState = {
        undoStack: [...preprocessUndoStack],
        undoBytes: preprocessUndoBytes,
        redoStack: [...preprocessRedoStack],
        redoBytes: preprocessRedoBytes,
        preprocessing: [...lastPreprocessing],
        metadata: currentFileMetadata ? { ...currentFileMetadata } : null,
    };
    let importStarted = false;
    try {
        const recipe = validateImageOperationsRecipe(await file.text());
        if (lastPreprocessing.length > 0 && !confirm(
            `Import ${recipe.operations.length} operation(s)? This resets the current edits to the original image, then applies the imported operations.`
        )) return;

        let workingDataUrl = originalImageSnapshot.dataUrl;
        importStarted = true;
        preprocessUndoStack = [];
        preprocessUndoBytes = 0;
        clearPreprocessRedoHistory();
        lastPreprocessing = [];
        currentFileMetadata = originalImageSnapshot.metadata ? { ...originalImageSnapshot.metadata } : currentFileMetadata;

        for (const operation of recipe.operations) {
            pushDataUrlUndoSnapshot(workingDataUrl, lastPreprocessing);
            workingDataUrl = await applyImageOperationToDataUrl(workingDataUrl, operation);
            lastPreprocessing.push({ ...operation, timestamp: new Date().toISOString() });
            const processedImage = await loadImageElement(workingDataUrl);
            currentFileMetadata = metadataForDataUrl(workingDataUrl, processedImage, currentFileMetadata);
            }

        currentBatch = [];
        duplicateGroups = [];
        renderBatch();
        loadImage(workingDataUrl, true, null, true);
        updatePreprocessControls();
        setFeedbackMessage(`Applied ${recipe.operations.length} imported image operation(s).`);
    } catch (error) {
        if (importStarted) {
            preprocessUndoStack = previousState.undoStack;
            preprocessUndoBytes = previousState.undoBytes;
            preprocessRedoStack = previousState.redoStack;
            preprocessRedoBytes = previousState.redoBytes;
            lastPreprocessing = previousState.preprocessing;
            currentFileMetadata = previousState.metadata;
            updatePreprocessControls();
            renderFileMetadata();
        }
        console.warn('Could not import image operations:', error);
        setFeedbackMessage(`Could not import operations: ${error.message}`, '⚠️', true);
    }
}

function beginRegionSelection() {
    const source = currentImageData || currentImageUrl;
    if (!source) {
        setFeedbackMessage('Load an image before selecting a region.', '⚠️', true);
        return;
    }
    const canvas = document.getElementById('roiCanvas');
    const wrap = canvas.parentElement;
    canvas.width = wrap.clientWidth;
    canvas.height = wrap.clientHeight;
    canvas.hidden = false;
    canvas.dataset.source = source;
    roiOriginalSource = source;
    canvas.focus();
    setFeedbackMessage('Drag to choose a region, or use arrow keys and Enter.', '↘');
}

async function applyRegionSelection(start, end) {
    const canvas = document.getElementById('roiCanvas');
    const source = canvas.dataset.source;
    const imageRect = previewImage.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    const left = Math.max(imageRect.left, Math.min(start.x, end.x) + canvasRect.left);
    const top = Math.max(imageRect.top, Math.min(start.y, end.y) + canvasRect.top);
    const right = Math.min(imageRect.right, Math.max(start.x, end.x) + canvasRect.left);
    const bottom = Math.min(imageRect.bottom, Math.max(start.y, end.y) + canvasRect.top);
    if (right - left < 12 || bottom - top < 12) {
        setFeedbackMessage('Selected region is too small.', '⚠️', true);
        return;
    }
    try {
        const image = await loadImageElement(source);
        const scaleX = image.naturalWidth / imageRect.width;
        const scaleY = image.naturalHeight / imageRect.height;
        const sx = Math.round((left - imageRect.left) * scaleX);
        const sy = Math.round((top - imageRect.top) * scaleY);
        const sw = Math.round((right - left) * scaleX);
        const sh = Math.round((bottom - top) * scaleY);
        const operation = {
            mode: 'region',
            x: sx / image.naturalWidth,
            y: sy / image.naturalHeight,
            width: sw / image.naturalWidth,
            height: sh / image.naturalHeight
        };
        const croppedDataUrl = await applyImageOperationToDataUrl(source, operation);
        originalHashes = originalHashes || (lastHashes ? { ...lastHashes } : null);
        if (source === originalImageSnapshot?.source && !originalImageSnapshot.dataUrl) {
            const originalBlob = await readImageBlob(source);
            originalImageSnapshot.dataUrl = await blobToDataUrl(originalBlob);
        }
        pushPreprocessUndoSnapshot(image, source);
        lastPreprocessing.push({ ...operation, timestamp: new Date().toISOString() });
        loadImage(croppedDataUrl, true, null, true);
        updatePreprocessControls();
        setFeedbackMessage('Selected region is ready; use Undo to restore the previous image.');
    } catch (error) {
        setFeedbackMessage('Region selection requires a local image or CORS-enabled URL.', '⚠️', true);
    } finally {
        canvas.hidden = true;
        canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    }
}

function clearImage({ updateAddress = true } = {}) {
    fileOperationsExpanded = DEFAULT_SETTINGS.expanded.fileOperations;
    imageOperationsExpanded = DEFAULT_SETTINGS.expanded.imageOperations;
    enginePickerExpanded = DEFAULT_SETTINGS.expanded.searchEngines;
    imageInfoExpanded = DEFAULT_SETTINGS.expanded.fileInformation;
    exifDetailsExpanded = DEFAULT_SETTINGS.expanded.exifInformation;
    updatePanelDisclosures();
    updateImageInfoAccordion();
    persistentFeedbackError = '';
    persistentFeedbackNotice = '';
    closeVideoFramePicker();
    closeGifFramePicker();
    if (updateAddress) clearShareableImageUrl();
    if (currentUploadController) currentUploadController.abort('image cleared');
    uploadGeneration += 1;
    currentUploadController = null;
    currentUploadPromise = null;
    currentUploadState = '';
    currentImageDimensionsLabel = '';
    currentPreviewSource = '';
    currentImageUrl = '';
    currentImageData = null;
    currentHostedMedia = null;
    hostedUrl = null;
    hostedAt = null;
    hostedExpiresAt = null;
    importedSourceType = null;
    currentBatch = [];
    duplicateGroups = [];
    lastHashes = null;
    originalHashes = null;
    roiOriginalSource = '';
    originalImageSnapshot = null;
    exifReadGeneration += 1;
    imageAnalysisGeneration += 1;
    currentExifStatus = 'empty';
    currentExifEntries = [];
    currentExifGps = null;
    renderExifInfo();
    preprocessUndoStack = [];
    preprocessUndoBytes = 0;
    clearPreprocessRedoHistory();
    currentFileMetadata = null;
    lastPreprocessing = [];
    dispatches = [];
    previewImage.removeAttribute('src');
    previewImage.alt = tr('preview.alt');
    dropZone.classList.remove('has-image', 'has-video', 'has-gif');
    if (imageControls) imageControls.hidden = true;
    if (imageDataPanel) imageDataPanel.hidden = true;
    updateUploadFeedback();
    updatePreprocessControls();
    document.getElementById('hashGrid').innerHTML = '';
    renderFileMetadata();
    renderBatch();
    renderDispatchQueue();
}

function openPanel(id) {
    const target = document.getElementById(id);
    lastFocusedElement = document.activeElement;
    target.classList.add('open');
    target.inert = false;
    target.setAttribute('aria-hidden', 'false');
    if (id === 'panel') document.getElementById('settingsBtn')?.setAttribute('aria-expanded', 'true');
    document.getElementById('overlay').classList.add('show');
    if (id === 'panel') {
        syncSettingsHeaderHeight();
        recoverRootFontSize(target);
    }
    target.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')?.focus({ preventScroll: true });
}

function closePanel() {
    document.querySelectorAll('.panel').forEach((panel) => {
        panel.classList.remove('open');
        panel.setAttribute('aria-hidden', 'true');
        panel.inert = true;
    });
    document.getElementById('overlay').classList.remove('show');
    document.getElementById('settingsBtn')?.setAttribute('aria-expanded', 'false');
    lastFocusedElement?.focus?.();
    lastFocusedElement = null;
}


function applyLocale(locale, persist = true) {
    activeLocale = persist ? I18n.persistLocale(localStorage, locale) : I18n.resolveLocale(locale);
    I18n.apply(document, activeLocale);
    updatePanelDisclosures();
    updateImageInfoAccordion();
    updateExifAccordion();
    renderExifFeedbackControls();
    updateUploadFeedback();
    updateExifFieldCount();
    const select = document.getElementById('localeSelect');
    if (select) select.value = activeLocale;
    renderFileMetadata();
    renderBatch();
    renderDispatchQueue();
    updateEngineLinks();
    const empty = document.getElementById('engineEmpty');
    if (empty) empty.textContent = tr('engine.empty');
}

function createEngineIcon(iconDataUrl = '') {
    if (iconDataUrl) {
        const image = document.createElement('img');
        image.className = 'engine-icon';
        image.alt = '';
        image.setAttribute('aria-hidden', 'true');
        image.decoding = 'async';
        image.referrerPolicy = 'no-referrer';
        image.src = iconDataUrl.startsWith('data:') ? iconDataUrl : `./assets/source-icons/${iconDataUrl}`;
        image.addEventListener('error', () => {
            const fallback = document.createElement('i');
            fallback.className = 'bi bi-globe2 engine-icon';
            fallback.setAttribute('aria-hidden', 'true');
            image.replaceWith(fallback);
        }, { once: true });
        return image;
    }

    const fallback = document.createElement('i');
    fallback.className = 'bi bi-globe2 engine-icon';
    fallback.setAttribute('aria-hidden', 'true');
    return fallback;
}

function renderEngineControls() {
    const bar = document.querySelector('.engines-bar');
    bar.replaceChildren();
    for (const id of getVisibleEngineIds()) {
        const engine = SEARCH_ENGINES[id];
        const link = document.createElement('a');
        link.className = 'engine-button';
        link.dataset.engine = engine.id;
        link.href = engine.manualUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.dataset.engineName = engine.name;
        link.title = engine.name;
        link.setAttribute('aria-label', tr('engine.searchWith', { name: engine.name }));
        link.append(createEngineIcon(engine.icon));
        bar.append(link);
    }
    document.getElementById('engineEmpty').hidden = engineIds.length !== 0;
    updateEngineLinks();
}

function renderEngineSettings() {
    const container = document.getElementById('engineSettingsChips');
    const visible = new Set(getVisibleEngineIds());
    container.replaceChildren();
    for (const id of engineIds) {
        const engine = SEARCH_ENGINES[id];
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'engine-settings-chip';
        chip.setAttribute('aria-pressed', String(visible.has(id)));
        const indicator = document.createElement('i');
        indicator.className = visible.has(id) ? 'bi bi-check-circle-fill' : 'bi bi-x-circle-fill';
        indicator.setAttribute('aria-hidden', 'true');
        const name = document.createElement('span');
        name.dir = 'auto';
        name.textContent = engine.name;
        chip.append(indicator, name);
        chip.addEventListener('click', () => {
            settings.hiddenEngines = toggleEngineVisibility(engineIds, settings.hiddenEngines, id);
            const selected = !settings.hiddenEngines.includes(id);
            chip.setAttribute('aria-pressed', String(selected));
            indicator.className = selected ? 'bi bi-check-circle-fill' : 'bi bi-x-circle-fill';
            saveSettings('hiddenEngines');
            renderEngineControls();
            updateUploadFeedback();
        });
        container.append(chip);
    }
    document.getElementById('engineSettingsEmpty').hidden = engineIds.length !== 0;
}

document.addEventListener('keydown', (event) => {
    const panel = document.querySelector('.panel.open');
    if (!panel) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        closePanel();
        return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...panel.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
});

renderEngineControls();
renderEngineSettings();
updateUploadFeedback();

// The empty intake surface and cloud icon open the native picker. Clipboard
// reads keep their own explicit user gesture for browser permission prompts.
function canUseEmptyDropZone() {
    const hasUsableImage = Boolean(currentPreviewSource)
        && !['failed', 'expired'].includes(currentUploadState);
    const isUploadBusy = currentUploadState === 'uploading' || currentUploadState === 'checking';
    const isFrameSelectionActive = Boolean(
        (videoFramePicker && !videoFramePicker.hidden)
        || (gifFramePicker && !gifFramePicker.hidden)
    );
    return !hasUsableImage && !isUploadBusy && !isFrameSelectionActive;
}
function openDropZoneFilePicker() {
    if (canUseEmptyDropZone()) fileInput.click();
}
chooseFileBtn.addEventListener('click', openDropZoneFilePicker);
dropZone.addEventListener('click', (event) => {
    if (event.target.closest('button, a, input, select, textarea, video, [role="separator"]')) return;
    openDropZoneFilePicker();
});
pasteClipboardBtn?.addEventListener('click', () => {
    if (canUseEmptyDropZone()) void readClipboardImageOrUrl();
});
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    const files = e.dataTransfer.files;
    if (files && files.length) loadFromFiles(files);
    else {
        const url = extractHttpUrl(e.dataTransfer.getData('text/uri-list'))
            || extractHttpUrl(e.dataTransfer.getData('text/plain'));
        if (url) void loadFromUrl(url);
    }
});

fileInput.addEventListener('change', (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (files.length) loadFromFiles(files);
});
function seekVideoPreviewFromControl() {
    if (frameOperationController || !activeVideoFile || !Number.isFinite(videoPreview.duration)) return;
    const targetTime = Number(videoSeek.value);
    if (!Number.isFinite(targetTime)) return;
    videoPreview.pause();
    if (!videoPreview.seeking && Math.abs(videoPreview.currentTime - targetTime) < 0.001) {
        syncVideoSeekControl();
        markVideoFrameReady(activeVideoFile);
        return;
    }
    videoPreview.currentTime = targetTime;
    syncVideoSeekControl();
    setVideoFrameFeedback('seeking', tr('video.feedback.seekingTitle'), tr('video.feedback.seekingText', { time: formatVideoTime(targetTime) }));
}
videoSeek.addEventListener('input', seekVideoPreviewFromControl);
// `change` is also fired when a touch-based range control is committed. This
// catches mobile browsers that coalesce or omit intermediate `input` events.
videoSeek.addEventListener('change', seekVideoPreviewFromControl);
feedbackSelectFrameBtn?.addEventListener('click', () => {
    if (videoFramePicker && !videoFramePicker.hidden) {
        useCurrentVideoFrame().catch((error) => setFeedbackMessage(error.message, '⚠️', true));
        return;
    }
    if (gifFramePicker && !gifFramePicker.hidden) {
        useCurrentGifFrame().catch((error) => setFeedbackMessage(error.message, '⚠️', true));
        return;
    }
    resumeFrameSelection();
});
gifSeek?.addEventListener('input', () => { void renderGifFrame(Number(gifSeek.value)); });

document.getElementById('cameraBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    void openCameraCapture();
});
document.getElementById('cameraCloseBtn')?.addEventListener('click', () => cameraDialog.close());
document.getElementById('cameraCancelBtn')?.addEventListener('click', () => cameraDialog.close());
cameraCaptureBtn?.addEventListener('click', () => { void captureCameraPhoto(); });
cameraDialog?.addEventListener('close', stopCameraStream);
cameraDialog?.addEventListener('click', (event) => {
    if (event.target === cameraDialog) cameraDialog.close();
});

// Accept clipboard images and URLs from keyboard shortcuts and native mobile paste menus.
document.addEventListener('paste', (e) => {
    const target = e.target;
    if (target instanceof HTMLElement && (
        target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]')
    )) return;

    const clipboard = e.clipboardData;
    if (!clipboard) return;

    const pastedImage = Array.from(clipboard.files || []).find((file) => file.type.startsWith('image/'))
        || Array.from(clipboard.items || [])
            .filter((item) => item.type.startsWith('image/'))
            .map((item) => item.getAsFile())
            .find(Boolean);
    if (pastedImage) {
        e.preventDefault();
        loadFromFile(pastedImage);
        return;
    }

    const url = extractHttpUrl(clipboard.getData('text/uri-list'))
        || extractHttpUrl(clipboard.getData('text/plain'))
        || extractHttpUrl(clipboard.getData('text'));
    if (url) {
        e.preventDefault();
        void loadFromUrl(url);
        return;
    }

});

// Drag the lower-right grip to resize the image preview window.
previewResizeHandle?.addEventListener('pointerdown', beginPreviewResize);
previewResizeHandle?.addEventListener('pointermove', movePreviewResize);
previewResizeHandle?.addEventListener('pointerup', endPreviewResize);
previewResizeHandle?.addEventListener('pointercancel', endPreviewResize);
previewResizeHandle?.addEventListener('lostpointercapture', endPreviewResize);
previewResizeHandle?.addEventListener('keydown', resizePreviewWithKeyboard);
framePickerResizeHandles.forEach((handle) => {
    handle.addEventListener('pointerdown', beginFramePickerResize);
    handle.addEventListener('pointermove', moveFramePickerResize);
    handle.addEventListener('pointerup', endFramePickerResize);
    handle.addEventListener('pointercancel', endFramePickerResize);
    handle.addEventListener('lostpointercapture', (event) => {
        if (framePickerResizeState?.handle === handle) endFramePickerResize(event);
    });
    handle.addEventListener('keydown', resizeFramePickerWithKeyboard);
});
restorePreviewSize();

// Actions
document.getElementById('downloadBtn').addEventListener('click', () => {
    const url = hostedUrl || currentImageUrl || currentImageData;
    if (url) { const link = document.createElement('a'); link.href = url; link.download = `image_${Date.now()}.jpg`; link.click(); setFeedbackMessage('Download started'); }
});

document.getElementById('rotateBtn').addEventListener('click', () => preprocessCurrentImage('rotate'));
document.getElementById('cropBtn').addEventListener('click', () => preprocessCurrentImage('crop'));
document.getElementById('trimBtn').addEventListener('click', () => preprocessCurrentImage('trim'));
document.getElementById('flipHorizontalBtn').addEventListener('click', () => preprocessCurrentImage('flip-horizontal'));
document.getElementById('flipVerticalBtn').addEventListener('click', () => preprocessCurrentImage('flip-vertical'));
document.getElementById('resizeImageBtn').addEventListener('click', openResizeDialog);
resizeWidthInput.addEventListener('input', () => syncResizeDimensions('width'));
resizeHeightInput.addEventListener('input', () => syncResizeDimensions('height'));
resizeForm.addEventListener('submit', submitResizeDialog);
document.getElementById('cancelResizeDialogBtn').addEventListener('click', () => resizeDialog.close());
document.getElementById('closeResizeDialogBtn').addEventListener('click', () => resizeDialog.close());
document.getElementById('roiBtn').addEventListener('click', beginRegionSelection);
document.getElementById('undoPreprocessBtn').addEventListener('click', undoLastPreprocess);
document.getElementById('resetImageBtn').addEventListener('click', resetImageToOriginal);
document.getElementById('redoPreprocessBtn').addEventListener('click', redoLastPreprocess);
document.getElementById('saveOperationsBtn').addEventListener('click', saveImageOperations);
document.getElementById('importOperationsBtn').addEventListener('click', () => {
    document.getElementById('operationsInput').click();
});
document.getElementById('operationsInput').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    await importImageOperations(file);
});
{
    const roiCanvas = document.getElementById('roiCanvas');
    let roiStart = null;
    let keyboardRegion = null;
    const drawKeyboardRegion = () => {
        const context = roiCanvas.getContext('2d');
        context.clearRect(0, 0, roiCanvas.width, roiCanvas.height);
        context.strokeStyle = '#00ff88';
        context.lineWidth = 3;
        context.strokeRect(keyboardRegion.x, keyboardRegion.y, keyboardRegion.width, keyboardRegion.height);
    };
    roiCanvas.addEventListener('focus', () => {
        keyboardRegion = {
            x: roiCanvas.width * 0.25,
            y: roiCanvas.height * 0.25,
            width: roiCanvas.width * 0.5,
            height: roiCanvas.height * 0.5
        };
        drawKeyboardRegion();
    });
    roiCanvas.addEventListener('keydown', (event) => {
        if (!keyboardRegion) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            roiCanvas.hidden = true;
            roiCanvas.getContext('2d').clearRect(0, 0, roiCanvas.width, roiCanvas.height);
            document.getElementById('roiBtn').focus();
            setFeedbackMessage('Region selection cancelled.', '↩');
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            applyRegionSelection(
                { x: keyboardRegion.x, y: keyboardRegion.y },
                { x: keyboardRegion.x + keyboardRegion.width, y: keyboardRegion.y + keyboardRegion.height }
            );
            return;
        }
        const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        if (!directions[event.key]) return;
        event.preventDefault();
        const [horizontal, vertical] = directions[event.key];
        const step = Math.max(4, Math.round(Math.min(roiCanvas.width, roiCanvas.height) * 0.03));
        if (event.shiftKey) {
            keyboardRegion.width = Math.max(24, Math.min(roiCanvas.width - keyboardRegion.x, keyboardRegion.width + horizontal * step));
            keyboardRegion.height = Math.max(24, Math.min(roiCanvas.height - keyboardRegion.y, keyboardRegion.height + vertical * step));
        } else {
            keyboardRegion.x = Math.max(0, Math.min(roiCanvas.width - keyboardRegion.width, keyboardRegion.x + horizontal * step));
            keyboardRegion.y = Math.max(0, Math.min(roiCanvas.height - keyboardRegion.height, keyboardRegion.y + vertical * step));
        }
        drawKeyboardRegion();
    });
    roiCanvas.addEventListener('pointerdown', (event) => {
        roiCanvas.setPointerCapture(event.pointerId);
        const rect = roiCanvas.getBoundingClientRect();
        roiStart = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    });
    roiCanvas.addEventListener('pointermove', (event) => {
        if (!roiStart) return;
        const rect = roiCanvas.getBoundingClientRect();
        const end = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        const context = roiCanvas.getContext('2d');
        context.clearRect(0, 0, roiCanvas.width, roiCanvas.height);
        context.strokeStyle = '#00ff88';
        context.lineWidth = 3;
        context.strokeRect(roiStart.x, roiStart.y, end.x - roiStart.x, end.y - roiStart.y);
    });
    roiCanvas.addEventListener('pointerup', (event) => {
        if (!roiStart) return;
        const rect = roiCanvas.getBoundingClientRect();
        const end = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        const start = roiStart;
        roiStart = null;
        applyRegionSelection(start, end);
    });
}
document.getElementById('hashGrid').addEventListener('click', (e) => {
    const card = e.target.closest('[data-copy]');
    if (!card) return;
    navigator.clipboard.writeText(card.dataset.copy);
    setFeedbackMessage('Hash copied');
});
function closeActivePreview(event) {
    event.preventDefault();
    event.stopPropagation();
    clearImage();
}
[closePreviewButton, closeVideoPreviewButton, closeGifPreviewButton].forEach((button) => {
    button?.addEventListener('click', closeActivePreview);
});
document.getElementById('openQueuedBtn').addEventListener('click', () => {
    dispatches
        .filter((dispatch) => ['queued', 'manual-only', 'blocked', 'failed'].includes(dispatch.status))
        .forEach(openDispatch);
});
cancelOperationBtn.addEventListener('click', () => activeOperation?.abort('user'));
document.getElementById('recheckDuplicatesBtn').addEventListener('click', async (event) => {
    event.currentTarget.disabled = true;
    try {
        await analyzeBatchDuplicates();
    } finally {
        event.currentTarget.disabled = false;
    }
});

// Panels

const settingsVersion = document.getElementById('settingsVersion');
if (settingsVersion) {
    // Frontend and server are released together, so show the shared version once.
    settingsVersion.textContent = `SHIS · v${APP_VERSION}`;
}

document.getElementById('settingsBtn').addEventListener('click', () => openPanel('panel'));
document.getElementById('panelClose').addEventListener('click', closePanel);
document.getElementById('overlay').addEventListener('click', closePanel);
// Settings
document.getElementById('localeSelect').addEventListener('change', (event) => applyLocale(event.target.value));
const themeSelect = document.getElementById('themeSelect');
themeSelect.value = Theme.getPreference();
themeSelect.addEventListener('change', (event) => {
    Theme.apply(event.target.value, true);
});

const rootFontSizeInput = document.getElementById('rootFontSizeInput');
const rootFontSizeControl = document.getElementById('rootFontSizeControl');
const settingsPanel = document.getElementById('panel');

function restoreDefaultRootFontSize(panel = null) {
    settings.rootFontSize = applyRootFontSize(DEFAULT_SETTINGS.rootFontSize);
    const fits = panel ? revealSizeControl(panel, rootFontSizeControl) : isSettingsLauncherVisible(document.getElementById('settingsBtn'));
    if (!fits) {
        // An administrator-selected default may itself be inaccessible on a small screen.
        settings.rootFontSize = applyRootFontSize(16);
        if (panel) revealSizeControl(panel, rootFontSizeControl);
    }
}

function recoverRootFontSize(panel) {
    if (revealSizeControl(panel, rootFontSizeControl)) return;
    const previous = settings.rootFontSize;
    restoreDefaultRootFontSize(panel);
    if (settings.rootFontSize !== previous) saveSettings('rootFontSize');
}

function tryRootFontSize(value) {
    const previous = settings.rootFontSize;
    const next = Theme.normalizeRootFontSize(value, previous);
    if (next === previous) {
        rootFontSizeInput.value = String(previous);
        return;
    }
    // Measure the requested size after applying it. An inaccessible control
    // must recover to the default, not to another potentially clipped size.
    settings.rootFontSize = applyRootFontSize(next);
    if (!isSizeControlVisible(settingsPanel, rootFontSizeControl)) {
        restoreDefaultRootFontSize(settingsPanel);
    }
    saveSettings('rootFontSize');
}

if (rootFontSizeInput) {
    rootFontSizeInput.value = String(settings.rootFontSize);
    const commitRootFontSize = () => {
        tryRootFontSize(rootFontSizeInput.validity.valid
            ? rootFontSizeInput.valueAsNumber : settings.rootFontSize);
    };
    rootFontSizeInput.addEventListener('change', commitRootFontSize);
    rootFontSizeInput.addEventListener('blur', commitRootFontSize);
    rootFontSizeInput.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Enter') {
            event.preventDefault();
            commitRootFontSize();
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            tryRootFontSize(settings.rootFontSize + (event.key === 'ArrowUp' ? 1 : -1));
        }
    });
    document.getElementById('rootFontSizeDecrease').addEventListener('click', () => tryRootFontSize(settings.rootFontSize - 1));
    document.getElementById('rootFontSizeIncrease').addEventListener('click', () => tryRootFontSize(settings.rootFontSize + 1));
}

// Init
document.getElementById('localeSelect').value = activeLocale;
if (!isSettingsLauncherVisible(document.getElementById('settingsBtn'))) {
    restoreDefaultRootFontSize();
    saveSettings('rootFontSize');
}
document.getElementById('phashThreshold').value = String(DEFAULT_SETTINGS.duplicateThresholds.phash);
document.getElementById('dhashThreshold').value = String(DEFAULT_SETTINGS.duplicateThresholds.dhash);
resizeAspectLock.checked = DEFAULT_SETTINGS.resizeAspectLock;

const initialImageParameter = readImageUrlParameter(window.location.search);
if (initialImageParameter.value && Core.isHttpUrl(initialImageParameter.value)) {
    if (initialImageParameter.autoLoad) {
        // ?url=<external URL> imports through the existing server-side, SSRF-protected endpoint.
        // A same-origin /media/<id> URL is recognized by loadFromUrl and is never uploaded again.
        void loadFromUrl(initialImageParameter.value);
    }
} else if (initialImageParameter.autoLoad) {
    setFeedbackMessage('The file URL in the page address is not a valid HTTP or HTTPS URL.', '⚠️', true);
}

if (['127.0.0.1', 'localhost'].includes(location.hostname)) {
    Object.defineProperty(window, '__ImageXpertTest', {
        value: Object.freeze({
            loadFromUrl,
            loadFromFile,
            loadFromFiles,
            performSearch,
            performBatchSearch,



            openDispatch,
            setSettings: (next) => {
                const { noUpload, externalUploadConsent, ...persistable } = next;
                settings = { ...settings, ...persistable };
            },
            getState: () => ({
                dispatches: structuredClone(dispatches),
                settings: structuredClone(settings),
                source: hostedUrl || currentImageUrl || '',
                sourceType: importedSourceType || (currentImageData ? 'local' : 'remote'),
                hashes: structuredClone(lastHashes),
                duplicateGroups: structuredClone(duplicateGroups),
                currentBatch: currentBatch.map(({ dataUrl, ...item }) => ({ ...item, hasData: Boolean(dataUrl) }))
            })
        })
    });
}
