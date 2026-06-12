import { PNG } from 'pngjs';
import { UserError } from './errors.js';

/** @typedef {import('./types.js').Color} Color */

/**
 * @param {Uint8Array | Buffer} bytes
 * @returns {{w: number, h: number, rgba: Uint8ClampedArray}}
 */
export function decodePng(bytes) {
  try {
    const png = PNG.sync.read(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    return { w: png.width, h: png.height, rgba: new Uint8ClampedArray(png.data) };
  } catch (e) {
    throw new UserError(
      `Could not decode the image as PNG (${e instanceof Error ? e.message : e}). Only PNG input is supported.`,
    );
  }
}

/**
 * Box-filter downsample with alpha-weighted color averaging.
 * @param {Uint8ClampedArray} rgba
 * @param {number} sw
 * @param {number} sh
 * @param {number} tw
 * @param {number} th
 * @returns {Uint8ClampedArray}
 */
export function boxResample(rgba, sw, sh, tw, th) {
  const out = new Uint8ClampedArray(tw * th * 4);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor((ty * sh) / th);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * sh) / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor((tx * sw) / tw);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * sw) / tw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * sw + x) * 4;
          const pa = rgba[i + 3];
          r += rgba[i] * pa;
          g += rgba[i + 1] * pa;
          b += rgba[i + 2] * pa;
          a += pa;
          n++;
        }
      }
      const o = (ty * tw + tx) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / n);
    }
  }
  return out;
}

/**
 * Median-cut palette extraction over opaque pixels.
 * @param {Uint8ClampedArray} rgba
 * @param {number} k max colors
 * @returns {Array<[number, number, number]>}
 */
export function medianCut(rgba, k) {
  /** @type {Array<[number, number, number]>} */
  const pixels = [];
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] >= 128) pixels.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
  }
  if (pixels.length === 0) return [];
  /** @type {Array<Array<[number, number, number]>>} */
  let boxes = [pixels];
  while (boxes.length < k) {
    let bestBox = -1;
    let bestRange = 0;
    let bestChannel = 0;
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi];
      if (box.length < 2) continue;
      for (let ch = 0; ch < 3; ch++) {
        let lo = 255, hi = 0;
        for (const p of box) {
          if (p[ch] < lo) lo = p[ch];
          if (p[ch] > hi) hi = p[ch];
        }
        if (hi - lo > bestRange) {
          bestRange = hi - lo;
          bestBox = bi;
          bestChannel = ch;
        }
      }
    }
    if (bestBox < 0) break;
    const box = boxes[bestBox];
    box.sort((p, q) => p[bestChannel] - q[bestChannel]);
    const mid = Math.floor(box.length / 2);
    boxes.splice(bestBox, 1, box.slice(0, mid), box.slice(mid));
  }
  /** @type {Map<string, [number, number, number]>} */
  const unique = new Map();
  for (const box of boxes) {
    let r = 0, g = 0, b = 0;
    for (const p of box) { r += p[0]; g += p[1]; b += p[2]; }
    const c = /** @type {[number, number, number]} */ (
      [Math.round(r / box.length), Math.round(g / box.length), Math.round(b / box.length)]
    );
    unique.set(c.join(','), c);
  }
  return [...unique.values()];
}

/**
 * Extract a representative palette from an image's opaque pixels. When the
 * image has no more distinct colors than `maxColors`, the exact colors are
 * returned (most frequent first); otherwise median-cut reduces to `maxColors`.
 * The shared core behind both `open_document` and `extract_palette`.
 * @param {Uint8ClampedArray} rgba
 * @param {number} maxColors
 * @returns {{colors: Array<[number, number, number]>, distinct: number}}
 */
export function extractPalette(rgba, maxColors) {
  /** @type {Map<string, number>} color -> frequency */
  const freq = new Map();
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < 128) continue;
    const key = `${rgba[i]},${rgba[i + 1]},${rgba[i + 2]}`;
    freq.set(key, (freq.get(key) ?? 0) + 1);
  }
  const distinct = freq.size;
  /** @type {Array<[number, number, number]>} */
  let colors;
  if (distinct === 0) {
    colors = [];
  } else if (distinct <= maxColors) {
    colors = [...freq.entries()]
      .sort((x, y) => y[1] - x[1])
      .map(([k]) => /** @type {[number, number, number]} */ (k.split(',').map(Number)));
  } else {
    colors = medianCut(rgba, maxColors);
  }
  return { colors, distinct };
}

const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

/**
 * Map RGBA pixels onto a document palette (indices 1..n-1; alpha < 128 maps
 * to 0), with optional 4x4 ordered dithering.
 * @param {Uint8ClampedArray} rgba
 * @param {number} w
 * @param {number} h
 * @param {Color[]} palette full document palette including transparent at 0
 * @param {{dither?: 'none' | 'ordered'}} [opts]
 * @returns {Uint8Array}
 */
export function mapToPalette(rgba, w, h, palette, opts = {}) {
  const out = new Uint8Array(w * h);
  const spread = 22;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (rgba[i + 3] < 128) continue;
      let r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      if (opts.dither === 'ordered') {
        const t = (BAYER4[y % 4][x % 4] / 16 - 0.5) * spread;
        r = Math.max(0, Math.min(255, r + t));
        g = Math.max(0, Math.min(255, g + t));
        b = Math.max(0, Math.min(255, b + t));
      }
      let best = 1;
      let bestD = Infinity;
      for (let p = 1; p < palette.length; p++) {
        const c = palette[p];
        const d = (c.r - r) ** 2 + (c.g - g) ** 2 + (c.b - b) ** 2;
        if (d < bestD) { bestD = d; best = p; }
      }
      out[y * w + x] = best;
    }
  }
  return out;
}
