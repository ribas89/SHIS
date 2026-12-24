import test from 'node:test';
import assert from 'node:assert/strict';
import { GifFrameDecoder, gifFrameFilename, parseGif } from './gif-frame-controller.mjs';

const ANIMATED_GIF_FIXTURE = Uint8Array.from(Buffer.from(
    'R0lGODlhAgACAPcAAAAAAAAAVQAAqgAA/wAkAAAkVQAkqgAk/wBJAABJVQBJqgBJ/wBtAABtVQBtqgBt/wCSAACSVQCSqgCS/wC2AAC2VQC2qgC2/wDbAADbVQDbqgDb/wD/AAD/VQD/qgD//yQAACQAVSQAqiQA/yQkACQkVSQkqiQk/yRJACRJVSRJqiRJ/yRtACRtVSRtqiRt/ySSACSSVSSSqiSS/yS2ACS2VSS2qiS2/yTbACTbVSTbqiTb/yT/ACT/VST/qiT//0kAAEkAVUkAqkkA/0kkAEkkVUkkqkkk/0lJAElJVUlJqklJ/0ltAEltVUltqklt/0mSAEmSVUmSqkmS/0m2AEm2VUm2qkm2/0nbAEnbVUnbqknb/0n/AEn/VUn/qkn//20AAG0AVW0Aqm0A/20kAG0kVW0kqm0k/21JAG1JVW1Jqm1J/21tAG1tVW1tqm1t/22SAG2SVW2Sqm2S/222AG22VW22qm22/23bAG3bVW3bqm3b/23/AG3/VW3/qm3//5IAAJIAVZIAqpIA/5IkAJIkVZIkqpIk/5JJAJJJVZJJqpJJ/5JtAJJtVZJtqpJt/5KSAJKSVZKSqpKS/5K2AJK2VZK2qpK2/5LbAJLbVZLbqpLb/5L/AJL/VZL/qpL//7YAALYAVbYAqrYA/7YkALYkVbYkqrYk/7ZJALZJVbZJqrZJ/7ZtALZtVbZtqrZt/7aSALaSVbaSqraS/7a2ALa2Vba2qra2/7bbALbbVbbbqrbb/7b/ALb/Vbb/qrb//9sAANsAVdsAqtsA/9skANskVdskqtsk/9tJANtJVdtJqttJ/9ttANttVdttqttt/9uSANuSVduSqtuS/9u2ANu2Vdu2qtu2/9vbANvbVdvbqtvb/9v/ANv/Vdv/qtv///8AAP8AVf8Aqv8A//8kAP8kVf8kqv8k//9JAP9JVf9Jqv9J//9tAP9tVf9tqv9t//+SAP+SVf+Sqv+S//+2AP+2Vf+2qv+2///bAP/bVf/bqv/b////AP//Vf//qv///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgDBCQQXEAAh+QQAFAAAACwAAAAAAgACAAAIBgA5COQQEAA7',
    'base64'
));

function makeAnimatedGif() {
    return ANIMATED_GIF_FIXTURE.slice();
}

test('parses GIF dimensions, frame count and cumulative duration', () => {
    const parsed = parseGif(makeAnimatedGif());
    assert.equal(parsed.width, 2);
    assert.equal(parsed.height, 2);
    assert.equal(parsed.frames.length, 2);
    assert.equal(parsed.durationMs, 300);
    assert.equal(parsed.frames[1].startTime, 100);
});

test('decodes selected frames and supports seeking backwards', () => {
    const decoder = new GifFrameDecoder(makeAnimatedGif());
    const first = decoder.decodeFrame(0);
    assert.deepEqual([...first.pixels.slice(0, 4)], [255, 0, 0, 255]);
    const second = decoder.decodeFrame(1);
    assert.deepEqual([...second.pixels.slice(0, 4)], [0, 255, 0, 255]);
    const firstAgain = decoder.decodeFrame(0);
    assert.deepEqual([...firstAgain.pixels.slice(0, 4)], [255, 0, 0, 255]);
});

test('rejects malformed GIF data and creates safe frame filenames', () => {
    assert.throws(() => parseGif(new Uint8Array([1, 2, 3])), /incomplete/);
    assert.throws(() => parseGif(new TextEncoder().encode('NOTGIF89a00000')), /not a supported GIF/);
    assert.equal(gifFrameFilename('my animation.gif', 0), 'my-animation-frame-0001.png');
    assert.equal(gifFrameFilename('', 9), 'animation-frame-0010.png');
});

