/**
 * Page fingerprint (visual comparison): the screenshot is reduced to a 32×24 cell grid, each cell kept as
 * its average brightness (0–255). The api compares it with the same page's fingerprint from the previous
 * passing run and measures how many cells changed noticeably (@detectline/shared visualDiff).
 *
 * The image itself is uploaded separately (masked; before / after in the dashboard). The PNG is decoded
 * here: the 8-bit, non-interlaced RGB(A) PNGs Playwright produces. Other formats return null (comparison
 * skipped). No dependencies: zlib and row filters.
 */
import { inflateSync } from "node:zlib";
import { FINGERPRINT_COLS, FINGERPRINT_ROWS } from "@detectline/shared";

interface Decoded {
  width: number;
  height: number;
  channels: number;
  data: Buffer;
}

/** 8-bit, non-interlaced RGB / RGBA PNG; null for other formats. */
export function decodePng(png: Buffer): Decoded | null {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) return null;
  let off = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString("latin1", off + 4, off + 8);
    const body = png.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      const color = body[9];
      const interlace = body[12];
      if (depth !== 8 || interlace !== 0) return null;
      channels = color === 6 ? 4 : color === 2 ? 3 : 0;
      if (!channels) return null;
    } else if (type === "IDAT") {
      idat.push(body);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (!width || !height || !idat.length) return null;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[dst + x - channels]! : 0;
      const b = y > 0 ? out[dst - stride + x]! : 0;
      const c = x >= channels && y > 0 ? out[dst - stride + x - channels]! : 0;
      const v = raw[src + x]!;
      let r: number;
      switch (filter) {
        case 0:
          r = v;
          break;
        case 1:
          r = v + a;
          break;
        case 2:
          r = v + b;
          break;
        case 3:
          r = v + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          return null;
      }
      out[dst + x] = r & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

/** The image's grid fingerprint (base64, 32×24 bytes); null if it can't be decoded. */
export function pageFingerprint(png: Buffer): string | null {
  let img: Decoded | null;
  try {
    img = decodePng(png);
  } catch {
    return null;
  }
  if (!img) return null;
  const cells = Buffer.alloc(FINGERPRINT_COLS * FINGERPRINT_ROWS);
  for (let gy = 0; gy < FINGERPRINT_ROWS; gy++) {
    const y0 = Math.floor((gy * img.height) / FINGERPRINT_ROWS);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * img.height) / FINGERPRINT_ROWS));
    for (let gx = 0; gx < FINGERPRINT_COLS; gx++) {
      const x0 = Math.floor((gx * img.width) / FINGERPRINT_COLS);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * img.width) / FINGERPRINT_COLS));
      let sum = 0;
      let n = 0;
      // A sparse sample instead of every pixel in the cell: stays fast on large screens
      const sy = Math.max(1, Math.floor((y1 - y0) / 8));
      const sx = Math.max(1, Math.floor((x1 - x0) / 8));
      for (let y = y0; y < y1; y += sy) {
        for (let x = x0; x < x1; x += sx) {
          const i = (y * img.width + x) * img.channels;
          sum += 0.299 * img.data[i]! + 0.587 * img.data[i + 1]! + 0.114 * img.data[i + 2]!;
          n += 1;
        }
      }
      cells[gy * FINGERPRINT_COLS + gx] = Math.round(sum / Math.max(1, n));
    }
  }
  return cells.toString("base64");
}
