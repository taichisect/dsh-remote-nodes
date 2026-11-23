import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  base64Decode,
  base64ToAscii,
  dataUrlToParts,
  imageDimensions,
  screenshotFromDataUrl,
  sniffMediaType,
} from '../../src/lib/image-meta.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ICON_48 = join(HERE, '..', '..', 'icons', 'icon48.png');

function toBase64(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 63];
    out += alphabet[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? alphabet[triple & 63] : '=';
  }
  return out;
}

test('base64Decode round-trips bytes', () => {
  const bytes = Uint8Array.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
  const decoded = base64Decode(toBase64(bytes));
  assert.deepEqual(Array.from(decoded), Array.from(bytes));
  assert.equal(base64ToAscii('aGVsbG8='), 'hello');
  assert.deepEqual(Array.from(base64Decode('aGVsbG8')), Array.from(Buffer.from('hello')));
  assert.deepEqual(Array.from(base64Decode('aGVs bG8=')), Array.from(Buffer.from('hello')));
  assert.deepEqual(Array.from(base64Decode('')), []);
  assert.throws(() => base64Decode(42), TypeError);
});

test('parses real PNG dimensions from the generated extension icon', () => {
  const png = readFileSync(ICON_48);
  const dims = imageDimensions(png);
  assert.deepEqual(dims, { width: 48, height: 48, media_type: 'image/png' });
  assert.equal(sniffMediaType(png), 'image/png');
});

test('parses JPEG dimensions from a synthetic JFIF header', () => {
  // SOI + APP0(JFIF, length 16) + SOF0 (height 720, width 1280) + fake scan data.
  const bytes = Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  assert.equal(sniffMediaType(bytes), 'image/jpeg');
  assert.deepEqual(imageDimensions(bytes), { width: 1280, height: 720, media_type: 'image/jpeg' });
});

test('rejects unknown image formats', () => {
  assert.equal(imageDimensions(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])), null);
  assert.equal(imageDimensions(null), null);
  assert.equal(sniffMediaType(Uint8Array.from([1, 2, 3])), null);
});

test('dataUrlToParts and screenshotFromDataUrl parse captureVisibleTab output', () => {
  const png = readFileSync(ICON_48);
  const dataUrl = `data:image/png;base64,${toBase64(png)}`;
  const parts = dataUrlToParts(dataUrl);
  assert.equal(parts.media_type, 'image/png');
  assert.equal(parts.b64, toBase64(png));

  const shot = screenshotFromDataUrl(dataUrl);
  assert.equal(shot.media_type, 'image/png');
  assert.equal(shot.width, 48);
  assert.equal(shot.height, 48);
  assert.equal(shot.data_b64, toBase64(png));

  assert.equal(dataUrlToParts('https://example.com/a.png'), null);
  assert.equal(screenshotFromDataUrl('https://example.com/a.png'), null);
});
