// gifenc is CJS without an exports map; named ESM imports fail to resolve.
import { createRequire } from 'node:module';
const { GIFEncoder, quantize, applyPalette } = /** @type {typeof import('gifenc')} */ (
  createRequire(import.meta.url)('gifenc')
);

/** @typedef {import('../types.js').Img} Img */

/**
 * Encode frames to an animated GIF. Builds an exact palette from the pixel
 * data (our sources are indexed, so well under 256 colors); falls back to
 * gifenc quantization if that ever overflows.
 * @param {Img[]} frames all the same size
 * @param {number[]} delaysMs per-frame delay
 * @param {{loop?: boolean, transparent?: boolean}} [opts] transparent: map
 *   alpha < 128 to a reserved transparent index 0
 * @returns {Uint8Array}
 */
export function encodeGif(frames, delaysMs, opts = {}) {
  const loop = opts.loop ?? true;
  const transparent = opts.transparent ?? false;
  /** @type {number[][]} */
  const palette = transparent ? [[0, 0, 0]] : [];
  /** @type {Map<number, number>} */
  const lookup = new Map();
  /** @type {Uint8Array[] | null} */
  let indexed = [];
  for (const f of frames) {
    const idx = new Uint8Array(f.w * f.h);
    for (let i = 0; i < f.w * f.h; i++) {
      const r = f.data[i * 4];
      const g = f.data[i * 4 + 1];
      const b = f.data[i * 4 + 2];
      const a = f.data[i * 4 + 3];
      if (transparent && a < 128) {
        idx[i] = 0;
        continue;
      }
      const key = (r << 16) | (g << 8) | b;
      let pi = lookup.get(key);
      if (pi === undefined) {
        pi = palette.length;
        palette.push([r, g, b]);
        lookup.set(key, pi);
      }
      idx[i] = pi;
    }
    if (palette.length > 256) {
      indexed = null;
      break;
    }
    indexed.push(idx);
  }

  const gif = GIFEncoder();
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    /** @type {{palette: number[][], delay: number, repeat?: number, transparent?: boolean, transparentIndex?: number, dispose?: number}} */
    const frameOpts = { palette, delay: delaysMs[i] };
    if (i === 0) frameOpts.repeat = loop ? 0 : -1;
    if (transparent) {
      frameOpts.transparent = true;
      frameOpts.transparentIndex = 0;
      frameOpts.dispose = 2;
    }
    if (indexed) {
      gif.writeFrame(indexed[i], f.w, f.h, frameOpts);
    } else {
      const q = quantize(new Uint8Array(f.data.buffer, f.data.byteOffset, f.data.byteLength), 256);
      const data = applyPalette(new Uint8Array(f.data.buffer, f.data.byteOffset, f.data.byteLength), q);
      gif.writeFrame(data, f.w, f.h, { ...frameOpts, palette: q });
    }
  }
  gif.finish();
  return gif.bytes();
}
