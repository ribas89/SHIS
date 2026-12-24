const MAX_GIF_DIMENSION = 16_384;
const MAX_GIF_PIXELS = 16_000_000;

function asBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new TypeError('GIF data must be an ArrayBuffer or Uint8Array.');
}

function readSubBlocks(bytes, cursor) {
    const chunks = [];
    let total = 0;
    while (cursor.offset < bytes.length) {
        const length = bytes[cursor.offset++];
        if (length === 0) break;
        if (cursor.offset + length > bytes.length) throw new Error('The GIF contains a truncated data block.');
        const chunk = bytes.subarray(cursor.offset, cursor.offset + length);
        chunks.push(chunk);
        total += length;
        cursor.offset += length;
    }
    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
    }
    return output;
}

function readColorTable(bytes, cursor, entryCount) {
    const length = entryCount * 3;
    if (cursor.offset + length > bytes.length) throw new Error('The GIF contains a truncated color table.');
    const table = bytes.slice(cursor.offset, cursor.offset + length);
    cursor.offset += length;
    return table;
}

function colorAt(table, index) {
    if (!table || index < 0 || index * 3 + 2 >= table.length) return [0, 0, 0, 0];
    const offset = index * 3;
    return [table[offset], table[offset + 1], table[offset + 2], 255];
}

export function parseGif(input) {
    const bytes = asBytes(input);
    if (bytes.length < 13) throw new Error('This GIF file is incomplete.');
    const signature = new TextDecoder().decode(bytes.subarray(0, 6));
    if (signature !== 'GIF87a' && signature !== 'GIF89a') throw new Error('This file is not a supported GIF image.');

    const cursor = { offset: 6 };
    const readByte = () => {
        if (cursor.offset >= bytes.length) throw new Error('The GIF file ended unexpectedly.');
        return bytes[cursor.offset++];
    };
    const readWord = () => readByte() | (readByte() << 8);

    const width = readWord();
    const height = readWord();
    const packed = readByte();
    const backgroundIndex = readByte();
    readByte(); // Pixel aspect ratio.
    if (!width || !height || width > MAX_GIF_DIMENSION || height > MAX_GIF_DIMENSION || width * height > MAX_GIF_PIXELS) {
        throw new Error('The GIF dimensions are too large to decode safely.');
    }

    const globalColorTable = (packed & 0x80)
        ? readColorTable(bytes, cursor, 1 << ((packed & 0x07) + 1))
        : null;
    const backgroundColor = globalColorTable ? colorAt(globalColorTable, backgroundIndex) : [0, 0, 0, 0];
    const frames = [];
    let control = { disposal: 0, delayMs: 100, transparentIndex: -1 };
    let totalDuration = 0;
    let trailerFound = false;

    while (cursor.offset < bytes.length) {
        const marker = readByte();
        if (marker === 0x3b) {
            trailerFound = true;
            break;
        }
        if (marker === 0x21) {
            const label = readByte();
            if (label === 0xf9) {
                const blockSize = readByte();
                if (blockSize !== 4 || cursor.offset + blockSize >= bytes.length) {
                    throw new Error('The GIF contains an invalid graphics control block.');
                }
                const flags = readByte();
                const delay = readWord();
                const transparentIndex = readByte();
                const terminator = readByte();
                if (terminator !== 0) throw new Error('The GIF contains an invalid graphics control terminator.');
                control = {
                    disposal: (flags >> 2) & 0x07,
                    delayMs: Math.max(20, delay * 10),
                    transparentIndex: (flags & 0x01) ? transparentIndex : -1
                };
            } else {
                // Application, comment, and plain-text extensions all use sub-blocks.
                readSubBlocks(bytes, cursor);
            }
            continue;
        }
        if (marker !== 0x2c) throw new Error('The GIF contains an unknown data marker.');

        const left = readWord();
        const top = readWord();
        const frameWidth = readWord();
        const frameHeight = readWord();
        const imageFlags = readByte();
        if (!frameWidth || !frameHeight || frameWidth * frameHeight > MAX_GIF_PIXELS) {
            throw new Error('A GIF frame has invalid or unsafe dimensions.');
        }
        const localColorTable = (imageFlags & 0x80)
            ? readColorTable(bytes, cursor, 1 << ((imageFlags & 0x07) + 1))
            : null;
        const palette = localColorTable || globalColorTable;
        if (!palette) throw new Error('The GIF frame does not contain a color table.');
        const minimumCodeSize = readByte();
        if (minimumCodeSize < 2 || minimumCodeSize > 8) throw new Error('The GIF uses an unsupported LZW code size.');
        const compressed = readSubBlocks(bytes, cursor);
        if (compressed.length === 0) throw new Error('The GIF frame contains no image data.');

        const frame = {
            left, top, width: frameWidth, height: frameHeight,
            interlaced: Boolean(imageFlags & 0x40),
            palette,
            minimumCodeSize,
            compressed,
            disposal: control.disposal,
            delayMs: control.delayMs,
            transparentIndex: control.transparentIndex,
            startTime: totalDuration
        };
        frames.push(frame);
        totalDuration += frame.delayMs;
        control = { disposal: 0, delayMs: 100, transparentIndex: -1 };
        if (frames.length > 20_000) throw new Error('This GIF contains too many frames to inspect safely.');
    }

    if (!trailerFound || frames.length === 0) throw new Error('The GIF does not contain any readable frames.');
    return {
        width,
        height,
        frames,
        durationMs: totalDuration,
        backgroundIndex,
        backgroundColor
    };
}

function decodeLzw(compressed, minimumCodeSize, expectedPixels) {
    const clearCode = 1 << minimumCodeSize;
    const endCode = clearCode + 1;
    const prefix = new Int16Array(4096);
    const suffix = new Uint8Array(4096);
    const stack = new Uint8Array(4097);
    const output = new Uint8Array(expectedPixels);
    let outputOffset = 0;
    let bitOffset = 0;
    let codeSize = minimumCodeSize + 1;
    let nextCode = endCode + 1;
    let oldCode = -1;
    let first = 0;

    const readCode = () => {
        if (bitOffset + codeSize > compressed.length * 8) return null;
        let value = 0;
        for (let bit = 0; bit < codeSize; bit++) {
            const absoluteBit = bitOffset + bit;
            value |= ((compressed[absoluteBit >>> 3] >>> (absoluteBit & 7)) & 1) << bit;
        }
        bitOffset += codeSize;
        return value;
    };

    while (true) {
        const code = readCode();
        if (code === null) break;
        if (code === clearCode) {
            codeSize = minimumCodeSize + 1;
            nextCode = endCode + 1;
            oldCode = -1;
            continue;
        }
        if (code === endCode) break;

        let currentCode = code;
        let stackLength = 0;
        if (currentCode >= nextCode) {
            if (currentCode !== nextCode || oldCode < 0) throw new Error('The GIF contains invalid LZW data.');
            stack[stackLength++] = first;
            currentCode = oldCode;
        }

        while (currentCode >= clearCode) {
            if (currentCode >= 4096 || stackLength >= stack.length) throw new Error('The GIF contains invalid LZW references.');
            stack[stackLength++] = suffix[currentCode];
            currentCode = prefix[currentCode];
        }
        first = currentCode;
        stack[stackLength++] = first;
        while (stackLength > 0 && outputOffset < expectedPixels) output[outputOffset++] = stack[--stackLength];

        if (oldCode >= 0 && nextCode < 4096) {
            prefix[nextCode] = oldCode;
            suffix[nextCode] = first;
            nextCode++;
            if (nextCode === (1 << codeSize) && codeSize < 12) codeSize++;
        }
        oldCode = code;
        if (outputOffset >= expectedPixels) break;
    }

    if (outputOffset < expectedPixels) throw new Error('The GIF frame could not be fully decoded.');
    return output;
}

function deinterlace(indices, width, height) {
    const output = new Uint8Array(indices.length);
    const passes = [[0, 8], [4, 8], [2, 4], [1, 2]];
    let sourceRow = 0;
    for (const [start, step] of passes) {
        for (let row = start; row < height; row += step) {
            output.set(indices.subarray(sourceRow * width, (sourceRow + 1) * width), row * width);
            sourceRow++;
        }
    }
    return output;
}

function clearFrameArea(canvas, screenWidth, frame, backgroundColor) {
    const useBackground = frame.transparentIndex < 0 && backgroundColor[3] > 0;
    const color = useBackground ? backgroundColor : [0, 0, 0, 0];
    const left = Math.max(0, frame.left);
    const top = Math.max(0, frame.top);
    const right = Math.min(screenWidth, frame.left + frame.width);
    const bottom = Math.min(canvas.length / (screenWidth * 4), frame.top + frame.height);
    for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
            const offset = (y * screenWidth + x) * 4;
            canvas[offset] = color[0];
            canvas[offset + 1] = color[1];
            canvas[offset + 2] = color[2];
            canvas[offset + 3] = color[3];
        }
    }
}

export class GifFrameDecoder {
    constructor(input) {
        this.gif = parseGif(input);
        this.width = this.gif.width;
        this.height = this.gif.height;
        this.frameCount = this.gif.frames.length;
        this.durationMs = this.gif.durationMs;
        this.canvas = new Uint8ClampedArray(this.width * this.height * 4);
        this.currentIndex = -1;
        this.previousFrame = null;
        this.previousRestore = null;
    }

    reset() {
        this.canvas.fill(0);
        this.currentIndex = -1;
        this.previousFrame = null;
        this.previousRestore = null;
    }

    decodeFrame(index) {
        const target = Math.max(0, Math.min(this.frameCount - 1, Math.round(Number(index) || 0)));
        if (target < this.currentIndex) this.reset();

        for (let frameIndex = this.currentIndex + 1; frameIndex <= target; frameIndex++) {
            const frame = this.gif.frames[frameIndex];
            if (this.previousFrame) {
                if (this.previousFrame.disposal === 2) {
                    clearFrameArea(this.canvas, this.width, this.previousFrame, this.gif.backgroundColor);
                } else if (this.previousFrame.disposal === 3 && this.previousRestore) {
                    this.canvas.set(this.previousRestore);
                }
            }

            const restoreBeforeDraw = frame.disposal === 3 ? new Uint8ClampedArray(this.canvas) : null;
            let indices = decodeLzw(frame.compressed, frame.minimumCodeSize, frame.width * frame.height);
            if (frame.interlaced) indices = deinterlace(indices, frame.width, frame.height);

            for (let y = 0; y < frame.height; y++) {
                const screenY = frame.top + y;
                if (screenY < 0 || screenY >= this.height) continue;
                for (let x = 0; x < frame.width; x++) {
                    const screenX = frame.left + x;
                    if (screenX < 0 || screenX >= this.width) continue;
                    const paletteIndex = indices[y * frame.width + x];
                    if (paletteIndex === frame.transparentIndex) continue;
                    const paletteOffset = paletteIndex * 3;
                    if (paletteOffset + 2 >= frame.palette.length) continue;
                    const targetOffset = (screenY * this.width + screenX) * 4;
                    this.canvas[targetOffset] = frame.palette[paletteOffset];
                    this.canvas[targetOffset + 1] = frame.palette[paletteOffset + 1];
                    this.canvas[targetOffset + 2] = frame.palette[paletteOffset + 2];
                    this.canvas[targetOffset + 3] = 255;
                }
            }

            this.previousFrame = frame;
            this.previousRestore = restoreBeforeDraw;
            this.currentIndex = frameIndex;
        }

        const frame = this.gif.frames[target];
        return {
            index: target,
            width: this.width,
            height: this.height,
            pixels: new Uint8ClampedArray(this.canvas),
            startTimeMs: frame.startTime,
            delayMs: frame.delayMs
        };
    }
}

export function gifFrameFilename(originalName, frameIndex) {
    const base = String(originalName || 'animation')
        .replace(/\.[^.]*$/, '')
        .replace(/[^a-z0-9_-]+/gi, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 72) || 'animation';
    return `${base}-frame-${String(Math.max(0, Math.round(Number(frameIndex) || 0)) + 1).padStart(4, '0')}.png`;
}
