// Image metadata helpers for tab.screenshot results.
// Pure byte/base64 handling so the parsing is unit-testable outside a browser.
// Supported formats: PNG (IHDR) and JPEG (SOF markers). No external deps.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) table[BASE64_ALPHABET.charCodeAt(i)] = i;
  table['='.charCodeAt(0)] = -2;
  // URL-safe variant accepted as well.
  table['-'.charCodeAt(0)] = 62;
  table['_'.charCodeAt(0)] = 63;
  return table;
})();

/** Decode a base64 string into a Uint8Array. Environment independent (no atob/Buffer). */
export function base64Decode(input) {
  if (typeof input !== 'string') throw new TypeError('base64Decode expects a string');
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) continue; // whitespace
    const value = BASE64_LOOKUP[code & 0xff];
    if (value === -2) break; // '=' padding: rest is padding
    if (value < 0) continue; // skip invalid characters defensively
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

/** Decode a base64 string into an ASCII/latin1 string (used for signature checks). */
export function base64ToAscii(input) {
  const bytes = base64Decode(input);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

/** Split a data: URL into {media_type, b64} or return null when it is not one. */
export function dataUrlToParts(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  return { media_type: match[1] || 'application/octet-stream', b64: match[2] };
}

function readU16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32BE(bytes, offset) {
  return ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

/** Detect the image media type from magic bytes. */
export function sniffMediaType(bytes) {
  if (!bytes || bytes.length < 4) return null;
  if (bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes.length >= 12 && String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function pngDimensions(bytes) {
  if (bytes.length < 24) return null;
  if (!PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return null;
  // 8-byte signature, 4-byte length, "IHDR", then width/height.
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk !== 'IHDR') return null;
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  if (!width || !height) return null;
  return { width, height, media_type: 'image/png' };
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function jpegDimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    if (offset + 4 > bytes.length) return null;
    const length = readU16BE(bytes, offset + 2);
    if (length < 2) return null;
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (offset + 9 > bytes.length) return null;
      const height = readU16BE(bytes, offset + 5);
      const width = readU16BE(bytes, offset + 7);
      if (!width || !height) return null;
      return { width, height, media_type: 'image/jpeg' };
    }
    offset += 2 + length;
  }
  return null;
}

/** Dimensions of a PNG/JPEG byte buffer; null when the format is not understood. */
export function imageDimensions(bytes) {
  if (!bytes || bytes.length < 8) return null;
  return pngDimensions(bytes) || jpegDimensions(bytes);
}

/** Convenience: parse a complete data: URL into {data_b64, media_type, width, height}. */
export function screenshotFromDataUrl(dataUrl) {
  const parts = dataUrlToParts(dataUrl);
  if (!parts) return null;
  const bytes = base64Decode(parts.b64);
  const sniffed = sniffMediaType(bytes);
  const dims = imageDimensions(bytes) || {};
  const mediaType = parts.media_type && parts.media_type.startsWith('image/') ? parts.media_type : sniffed || dims.media_type || 'image/png';
  return {
    data_b64: parts.b64,
    media_type: mediaType,
    width: dims.width || 0,
    height: dims.height || 0,
  };
}
