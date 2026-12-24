import test from 'node:test';
import assert from 'node:assert/strict';
import { formatVideoTime, validateVideoMetadata, videoFrameFilename } from './video-frame-controller.mjs';

test('formats selected video time for the frame picker', () => {
    assert.equal(formatVideoTime(0), '00:00.00');
    assert.equal(formatVideoTime(65.239), '01:05.23');
});

test('accepts long videos and rejects invalid or oversized metadata', () => {
    assert.deepEqual(
        validateVideoMetadata({ duration: 120, width: 1920, height: 1080 }),
        { duration: 120, width: 1920, height: 1080 }
    );
    assert.deepEqual(validateVideoMetadata({ duration: 3600, width: 1920, height: 1080 }), { duration: 3600, width: 1920, height: 1080 });
    assert.throws(() => validateVideoMetadata({ duration: 301, width: 1920, height: 1080 }, { maxSeconds: 300 }), /300-second limit/);
    assert.throws(() => validateVideoMetadata({ duration: 12, width: 20_000, height: 1080 }), /16384px dimension limit/);
    assert.throws(() => validateVideoMetadata({ duration: 0, width: 1920, height: 1080 }), /no readable duration/);
});

test('creates a safe filename containing the chosen frame timestamp', () => {
    assert.equal(videoFrameFilename('clip one.mp4', 12.5), 'clip-one-frame-00-12-50.png');
});

