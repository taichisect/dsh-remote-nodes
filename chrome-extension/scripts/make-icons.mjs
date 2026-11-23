// PNG icon generator for the extension. No dependencies: raw RGBA pixels encoded
// with node:zlib deflate + hand-rolled CRC32 (see scripts/make-icons.mjs).
//
// Run from the repo:  node chrome-extension/scripts/make-icons.mjs
// Generates real PNG files at icons/icon16.png, icon32.png, icon48.png, icon128.png.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ICON_DIR = join(HERE, '..', 'icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

/** Encode an RGBA pixel buffer (width*height*4 bytes) as a PNG file buffer. */
export function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0; // filter type 0
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- drawing helpers (simple anti-aliased shapes) ----------

function makeCanvas(size) {
  return { size, data: Buffer.alloc(size * size * 4) };
}

function blend(canvas, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= canvas.size || y >= canvas.size || a <= 0) return;
  const i = (y * canvas.size + x) * 4;
  const dstA = canvas.data[i + 3] / 255;
  const srcA = Math.min(1, a);
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  canvas.data[i] = Math.round((r * srcA + canvas.data[i] * dstA * (1 - srcA)) / outA);
  canvas.data[i + 1] = Math.round((g * srcA + canvas.data[i + 1] * dstA * (1 - srcA)) / outA);
  canvas.data[i + 2] = Math.round((b * srcA + canvas.data[i + 2] * dstA * (1 - srcA)) / outA);
  canvas.data[i + 3] = Math.round(outA * 255);
}

/** Super-sampled coverage for a shape predicate f(px, py) with px,py in [0,1). */
function paintShape(canvas, samples, f, r, g, b) {
  for (let y = 0; y < canvas.size; y += 1) {
    for (let x = 0; x < canvas.size; x += 1) {
      let hits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = (x + (sx + 0.5) / samples) / canvas.size;
          const py = (y + (sy + 0.5) / samples) / canvas.size;
          if (f(px, py)) hits += 1;
        }
      }
      if (hits > 0) blend(canvas, x, y, r, g, b, hits / (samples * samples));
    }
  }
}

const BG_TOP = [32, 108, 239];
const BG_BOTTOM = [18, 58, 145];
const WHITE = [255, 255, 255];

function insideRoundedRect(px, py, x0, y0, x1, y1, radius) {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  const rx = radius;
  const cx = px < x0 + rx ? x0 + rx : px > x1 - rx ? x1 - rx : px;
  const cy = py < y0 + rx ? y0 + rx : py > y1 - rx ? y1 - rx : py;
  return (px - cx) ** 2 + (py - cy) ** 2 <= rx * rx;
}

function drawBackground(canvas) {
  const gradient = (py) => {
    const t = Math.min(1, Math.max(0, py));
    return BG_TOP.map((c, i) => Math.round(c + (BG_BOTTOM[i] - c) * t));
  };
  const samples = canvas.size <= 32 ? 4 : 2;
  for (let y = 0; y < canvas.size; y += 1) {
    for (let x = 0; x < canvas.size; x += 1) {
      let hits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = (x + (sx + 0.5) / samples) / canvas.size;
          const py = (y + (sy + 0.5) / samples) / canvas.size;
          if (insideRoundedRect(px, py, 0.04, 0.04, 0.96, 0.96, 0.22)) hits += 1;
        }
      }
      if (!hits) continue;
      const [r, g, b] = gradient((y + 0.5) / canvas.size);
      blend(canvas, x, y, r, g, b, hits / (samples * samples));
    }
  }
}

function drawBrowserGlyph(canvas) {
  const s = canvas.size <= 32 ? 3 : 2;
  // White window outline.
  paintShape(
    canvas,
    s,
    (px, py) => {
      const outer = insideRoundedRect(px, py, 0.2, 0.24, 0.8, 0.76, 0.08);
      const inner = insideRoundedRect(px, py, 0.26, 0.31, 0.74, 0.7, 0.05);
      return outer && !inner;
    },
    ...WHITE,
  );
  // Window top bar (title strip).
  paintShape(canvas, s, (px, py) => px > 0.22 && px < 0.78 && py > 0.27 && py < 0.35, ...WHITE);
  // Three status dots.
  const dots = [
    [0.27, 0.31],
    [0.34, 0.31],
    [0.41, 0.31],
  ];
  const radius = canvas.size <= 16 ? 0.045 : 0.035;
  for (const [cx, cy] of dots) {
    paintShape(canvas, s, (px, py) => (px - cx) ** 2 + (py - cy) ** 2 <= radius ** 2, 32, 108, 239);
  }
  // Bridge link: two nodes connected by an arc through the window body.
  paintShape(
    canvas,
    s,
    (px, py) => {
      const dx = px - 0.5;
      const dy = py - 0.55;
      const ring = Math.abs(Math.hypot(dx * 1.25, dy) - 0.15) < 0.035;
      return ring && px > 0.34 && px < 0.66 && py > 0.48;
    },
    ...WHITE,
  );
  paintShape(canvas, s, (px, py) => (px - 0.35) ** 2 + (py - 0.55) ** 2 <= 0.028 ** 2, ...WHITE);
  paintShape(canvas, s, (px, py) => (px - 0.65) ** 2 + (py - 0.55) ** 2 <= 0.028 ** 2, ...WHITE);
}

export function makeIcon(size) {
  const canvas = makeCanvas(size);
  drawBackground(canvas);
  drawBrowserGlyph(canvas);
  return canvas.data;
}

export function generateIcons(outDir = ICON_DIR) {
  mkdirSync(outDir, { recursive: true });
  const sizes = [16, 32, 48, 128];
  const results = [];
  for (const size of sizes) {
    const rgba = makeIcon(size);
    const png = encodePng(size, size, rgba);
    const path = join(outDir, `icon${size}.png`);
    writeFileSync(path, png);
    results.push({ size, path, bytes: png.length });
  }
  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const results = generateIcons();
  for (const r of results) console.log(`${r.path} ${r.size}x${r.size} ${r.bytes} bytes`);
}
