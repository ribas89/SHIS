const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const SAFE_RASTER_DATA_URI = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]*$/i;
const FORBIDDEN_ELEMENTS = new Set([
    'script', 'foreignobject', 'iframe', 'object', 'embed',
    'audio', 'video', 'link', 'animate', 'animatemotion', 'animatetransform', 'set'
]);

export function isSvgFile(file) {
    const mime = String(file?.type || '').split(';', 1)[0].trim().toLowerCase();
    return mime === 'image/svg+xml' || /\.svg$/i.test(String(file?.name || ''));
}

function isLocalFragment(value) {
    return /^#[\w:.-]+$/.test(String(value || '').trim());
}

function isSafeReference(value) {
    const target = String(value || '').trim();
    return isLocalFragment(target) || SAFE_RASTER_DATA_URI.test(target);
}

function sanitizeUrlFunctions(value) {
    return String(value || '').replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_match, _quote, target) => {
        const trimmed = String(target || '').trim();
        return isLocalFragment(trimmed) ? `url(${trimmed})` : 'none';
    });
}

export function sanitizeSvgCss(value) {
    return sanitizeUrlFunctions(String(value || '')
        .replace(/@import\b[^;]*;?/gi, '')
        .replace(/@font-face\s*\{[^}]*\}/gi, '')
        .replace(/expression\s*\([^)]*\)/gi, '')
        .replace(/-moz-binding\s*:[^;]+;?/gi, '')
        .replace(/javascript\s*:/gi, ''));
}

export function sanitizeSvgRoot(root) {
    if (!root || String(root.localName || '').toLowerCase() !== 'svg'
        || (root.namespaceURI && root.namespaceURI !== SVG_NAMESPACE)) {
        throw new Error('The selected file is not a valid SVG image.');
    }

    const elements = [root, ...Array.from(root.querySelectorAll?.('*') || [])];
    for (const element of elements) {
        if (FORBIDDEN_ELEMENTS.has(String(element.localName || '').toLowerCase())) {
            element.remove?.();
            continue;
        }

        if (String(element.localName || '').toLowerCase() === 'style') {
            element.textContent = sanitizeSvgCss(element.textContent || '');
        }

        for (const attribute of Array.from(element.attributes || [])) {
            const name = String(attribute.name || '').toLowerCase();
            const value = String(attribute.value || '').trim();

            if (name.startsWith('on') || name === 'xml:base') {
                element.removeAttribute(attribute.name);
                continue;
            }

            if (name === 'href' || name.endsWith(':href') || name === 'src') {
                if (!isSafeReference(value)) element.removeAttribute(attribute.name);
                continue;
            }

            if (name === 'style') {
                const safeStyle = sanitizeSvgCss(value);
                if (safeStyle) element.setAttribute(attribute.name, safeStyle);
                else element.removeAttribute(attribute.name);
                continue;
            }

            if (/url\s*\(/i.test(value)) {
                element.setAttribute(attribute.name, sanitizeUrlFunctions(value));
            }
        }
    }

    if (!root.hasAttribute?.('xmlns')) root.setAttribute('xmlns', SVG_NAMESPACE);
    return root;
}

function parseSvgLength(value) {
    const match = String(value || '').trim().match(/^([0-9]+(?:\.[0-9]+)?)(px|in|cm|mm|pt|pc)?$/i);
    if (!match) return 0;
    const amount = Number(match[1]);
    const unit = String(match[2] || 'px').toLowerCase();
    const scale = {
        px: 1,
        in: 96,
        cm: 96 / 2.54,
        mm: 96 / 25.4,
        pt: 96 / 72,
        pc: 16
    }[unit];
    return Number.isFinite(amount * scale) ? amount * scale : 0;
}

export function getSvgDimensions(root, naturalWidth = 300, naturalHeight = 150) {
    const viewBoxParts = String(root?.getAttribute?.('viewBox') || '')
        .trim().split(/[,\s]+/).map(Number);
    const viewBoxWidth = viewBoxParts.length === 4 && viewBoxParts.every(Number.isFinite)
        ? Math.abs(viewBoxParts[2]) : 0;
    const viewBoxHeight = viewBoxParts.length === 4 && viewBoxParts.every(Number.isFinite)
        ? Math.abs(viewBoxParts[3]) : 0;

    let width = parseSvgLength(root?.getAttribute?.('width')) || viewBoxWidth || Number(naturalWidth) || 300;
    let height = parseSvgLength(root?.getAttribute?.('height')) || viewBoxHeight || Number(naturalHeight) || 150;

    if (!parseSvgLength(root?.getAttribute?.('width')) && viewBoxWidth && viewBoxHeight && parseSvgLength(root?.getAttribute?.('height'))) {
        width = height * viewBoxWidth / viewBoxHeight;
    } else if (parseSvgLength(root?.getAttribute?.('width')) && !parseSvgLength(root?.getAttribute?.('height')) && viewBoxWidth && viewBoxHeight) {
        height = width * viewBoxHeight / viewBoxWidth;
    } else if (!parseSvgLength(root?.getAttribute?.('width')) && !parseSvgLength(root?.getAttribute?.('height')) && viewBoxWidth && viewBoxHeight) {
        width = viewBoxWidth;
        height = viewBoxHeight;
    }

    return {
        width: Math.max(1, Math.round(width)),
        height: Math.max(1, Math.round(height))
    };
}

function decodeImage(image, objectUrl) {
    image.decoding = 'async';
    if (typeof image.decode === 'function') {
        image.src = objectUrl;
        return image.decode();
    }
    return new Promise((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('The SVG could not be rendered by this browser.'));
        image.src = objectUrl;
    });
}

/**
 * Remove an SVG's external DOCTYPE without resolving or fetching its DTD.
 * Internal subsets are deliberately rejected because they can declare entities.
 */
export function stripExternalSvgDoctype(markup) {
    const source = String(markup || '');
    const start = source.search(/<!DOCTYPE\b/i);
    if (start < 0) return source;

    let quote = '';
    let hasInternalSubset = false;
    let end = -1;

    for (let index = start + 9; index < source.length; index += 1) {
        const character = source[index];
        if (quote) {
            if (character === quote) quote = '';
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (character === '[') {
            hasInternalSubset = true;
            continue;
        }
        if (character === ']' && hasInternalSubset) continue;
        if (character === '>') {
            end = index;
            break;
        }
    }

    if (end < 0) {
        throw new Error('The SVG contains an incomplete document type declaration.');
    }

    const declaration = source.slice(start, end + 1);
    const rootName = declaration.match(/^<!DOCTYPE\s+([^\s>\[]+)/i)?.[1] || '';
    if (rootName.toLowerCase() !== 'svg') {
        throw new Error('The SVG document type must declare an SVG root.');
    }
    if (hasInternalSubset || /<!ENTITY\b/i.test(declaration)) {
        throw new Error('SVG files containing internal entities are not supported.');
    }

    return `${source.slice(0, start)}${source.slice(end + 1)}`;
}

export async function rasterizeSvgFile(file, options = {}) {
    if (!isSvgFile(file)) throw new Error('Select an SVG file to convert.');
    if (typeof file.text !== 'function') throw new Error('This browser cannot read the selected SVG file.');

    const DOMParserRef = options.DOMParserRef || globalThis.DOMParser;
    const XMLSerializerRef = options.XMLSerializerRef || globalThis.XMLSerializer;
    const BlobRef = options.BlobRef || globalThis.Blob;
    const FileRef = options.FileRef || globalThis.File;
    const ImageRef = options.ImageRef || globalThis.Image;
    const URLRef = options.URLRef || globalThis.URL;
    const documentRef = options.documentRef || globalThis.document;
    const maxDimension = Number(options.maxDimension) || 16_384;

    if (!DOMParserRef || !XMLSerializerRef || !BlobRef || !FileRef || !ImageRef || !URLRef || !documentRef) {
        throw new Error('SVG conversion is not available in this browser.');
    }

    const markup = await file.text();
    // SVG 1.1 exports commonly include an external public DTD. Strip it
    // before parsing so the browser never attempts to resolve external data.
    const safeMarkup = stripExternalSvgDoctype(markup);
    if (/<!ENTITY\b/i.test(safeMarkup)) {
        throw new Error('SVG files containing entity declarations are not supported.');
    }
    const parsed = new DOMParserRef().parseFromString(safeMarkup, 'image/svg+xml');
    if (parsed.querySelector?.('parsererror')) throw new Error('The SVG file contains invalid XML.');

    const root = sanitizeSvgRoot(parsed.documentElement);
    const serialized = new XMLSerializerRef().serializeToString(root);
    const svgBlob = new BlobRef([serialized], { type: 'image/svg+xml' });
    const objectUrl = URLRef.createObjectURL(svgBlob);
    let canvas;

    try {
        const image = new ImageRef();
        try {
            await decodeImage(image, objectUrl);
        } catch {
            throw new Error('The SVG could not be rendered. Check that it contains valid vector artwork.');
        }

        const { width, height } = getSvgDimensions(root, image.naturalWidth, image.naturalHeight);
        if (width > maxDimension || height > maxDimension) {
            throw new Error(`SVG dimensions exceed the ${maxDimension}px limit.`);
        }

        canvas = documentRef.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { alpha: true });
        if (!context) throw new Error('Canvas is unavailable for SVG conversion.');
        context.clearRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);

        const pngBlob = await new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (blob) resolve(blob);
                else reject(new Error('The SVG could not be converted to PNG.'));
            }, 'image/png');
        });

        const baseName = String(file.name || 'image.svg').replace(/\.svg$/i, '') || 'image';
        return new FileRef([pngBlob], `${baseName}.png`, {
            type: 'image/png',
            lastModified: Number(file.lastModified) || Date.now()
        });
    } finally {
        URLRef.revokeObjectURL(objectUrl);
        if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
        }
    }
}
