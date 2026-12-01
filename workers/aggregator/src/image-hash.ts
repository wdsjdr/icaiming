import { decode as decodeJpeg } from 'jpeg-js';

// 64-bit difference hash (dHash): a 9×8 grayscale thumbnail with one bit per horizontal neighbour.
// It is robust to re-encoding, unlike a byte-for-byte compare (UAPI re-renders the same picture on
// every request, so identical-looking responses rarely share bytes).
export function imageHash(bytes: ArrayBuffer | Uint8Array): string | null {
  try {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const { data, width, height } = decodeJpeg(input, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 40 });
    const gw = 9;
    const gh = 8;
    const gray = new Float64Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      const sy = Math.min(height - 1, Math.floor(((y + 0.5) * height) / gh));
      for (let x = 0; x < gw; x++) {
        const sx = Math.min(width - 1, Math.floor(((x + 0.5) * width) / gw));
        const i = (sy * width + sx) * 4;
        gray[y * gw + x] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
    }
    let bits = '';
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw - 1; x++) bits += gray[y * gw + x] < gray[y * gw + x + 1] ? '1' : '0';
    let hex = '';
    for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return hex;
  } catch {
    return null;
  }
}

// Dimensions straight from the JPEG frame header: the image is already decoded for the hash, but
// decoding again just for width/height would double the CPU cost of every download.
export function jpegSize(bytes: ArrayBuffer | Uint8Array): { width: number; height: number } | null {
  try {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) { offset++; continue; }
      const marker = data[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      if (marker === 0xda) return null; // start of scan without a frame header seen
      const length = (data[offset + 2] << 8) | data[offset + 3];
      if (length < 2) return null;
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) {
        const height = (data[offset + 5] << 8) | data[offset + 6];
        const width = (data[offset + 7] << 8) | data[offset + 8];
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += 2 + length;
    }
    return null;
  } catch {
    return null;
  }
}

export function hashDistance(a: string, b: string): number {
  let distance = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    let diff = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (diff) { distance += diff & 1; diff >>= 1; }
  }
  return distance;
}

const view = (bytes: ArrayBuffer | Uint8Array) => (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));

/** PNG: the IHDR chunk always sits at offset 8, width/height are big-endian there. */
export function pngSize(bytes: ArrayBuffer | Uint8Array): { width: number; height: number } | null {
  const data = view(bytes);
  if (data.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (signature.some((byte, index) => data[index] !== byte)) return null;
  const width = ((data[16] << 24) | (data[17] << 16) | (data[18] << 8) | data[19]) >>> 0;
  const height = ((data[20] << 24) | (data[21] << 16) | (data[22] << 8) | data[23]) >>> 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

/** WebP: VP8X stores 1-based 24-bit canvas size, VP8/VP8L store the bitstream size. */
export function webpSize(bytes: ArrayBuffer | Uint8Array): { width: number; height: number } | null {
  const data = view(bytes);
  if (data.length < 30) return null;
  const ascii = (offset: number, length: number) => String.fromCharCode(...data.subarray(offset, offset + length));
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') return null;
  const chunk = ascii(12, 4);
  const u24le = (offset: number) => data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16);
  if (chunk === 'VP8X') {
    const width = 1 + u24le(24);
    const height = 1 + u24le(27);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
    const width = (data[26] | (data[27] << 8)) & 0x3fff;
    const height = (data[28] | (data[29] << 8)) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && data[20] === 0x2f) {
    const b = (offset: number) => data[offset];
    const width = 1 + (((b(22) & 0x3f) << 8) | b(21));
    const height = 1 + (((b(24) & 0x0f) << 10) | (b(23) << 2) | ((b(22) & 0xc0) >> 6));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/** Real pixel dimensions, sniffed from the file header. Null when the format is unknown. */
export function imageDimensions(bytes: ArrayBuffer | Uint8Array): { width: number; height: number } | null {
  const data = view(bytes);
  if (data.length < 4) return null;
  if (data[0] === 0xff && data[1] === 0xd8) return jpegSize(data);
  if (data[0] === 0x89 && data[1] === 0x50) return pngSize(data);
  if (data[0] === 0x52 && data[1] === 0x49) return webpSize(data);
  return null;
}
