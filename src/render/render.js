// Server-side rendering: nearest-neighbor only, light checkerboard under
// transparency, neutral gray chrome (spec section 8).
import { PNG } from 'pngjs';
import { MAX_RENDER } from '../constants.js';
import { check } from '../errors.js';
import { drawText, textWidth, FONT_H } from './font.js';

/** @typedef {import('../types.js').Img} Img */
/** @typedef {import('../types.js').DocLike} DocLike */
/** @typedef {import('../types.js').Rect} Rect */
/** @typedef {[number, number, number, number]} RGBA */

/** @type {RGBA} */ export const CHROME = [112, 112, 112, 255];
/** @type {RGBA} */ const RULER_BG = [96, 96, 96, 255];
/** @type {RGBA} */ const RULER_TEXT = [235, 235, 235, 255];
/** @type {RGBA} */ const CHECKER_A = [232, 232, 232, 255];
/** @type {RGBA} */ const CHECKER_B = [205, 205, 205, 255];
/** @type {RGBA} */ export const MARK = [255, 40, 40, 255];

/**
 * @param {number} w
 * @param {number} h
 * @param {RGBA} [fill]
 * @returns {Img}
 */
export function mk(w, h, fill) {
  const img = { w, h, data: new Uint8ClampedArray(w * h * 4) };
  if (fill) {
    for (let i = 0; i < w * h; i++) img.data.set(fill, i * 4);
  }
  return img;
}

/**
 * @param {Img} img
 * @param {number} x
 * @param {number} y
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number} a 0..255
 */
export function blendPixel(img, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= img.w || y >= img.h || a === 0) return;
  const i = (y * img.w + x) * 4;
  const d = img.data;
  const sa = a / 255;
  const da = d[i + 3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa === 0) return;
  d[i] = Math.round((r * sa + d[i] * da * (1 - sa)) / oa);
  d[i + 1] = Math.round((g * sa + d[i + 1] * da * (1 - sa)) / oa);
  d[i + 2] = Math.round((b * sa + d[i + 2] * da * (1 - sa)) / oa);
  d[i + 3] = Math.round(oa * 255);
}

/**
 * Source-over blit.
 * @param {Img} dst
 * @param {Img} src
 * @param {number} dx
 * @param {number} dy
 */
export function blit(dst, src, dx, dy) {
  for (let y = 0; y < src.h; y++) {
    for (let x = 0; x < src.w; x++) {
      const i = (y * src.w + x) * 4;
      blendPixel(dst, dx + x, dy + y, src.data[i], src.data[i + 1], src.data[i + 2], src.data[i + 3]);
    }
  }
}

/**
 * Composite visible layers (bottom to top) of one frame into a true-alpha
 * RGBA image at 1x.
 * @param {DocLike} doc
 * @param {number} frameIndex
 * @param {string[]} [layerIds] explicit layer ids (shown even if hidden)
 * @param {{prev?: {frameIndex: number, opacity: number}}} [opts] onion underlay
 * @returns {Img}
 */
export function compositeDoc(doc, frameIndex, layerIds, opts = {}) {
  const img = mk(doc.width, doc.height);
  if (opts.prev) {
    const under = compositeDoc(doc, opts.prev.frameIndex, layerIds);
    for (let i = 0; i < under.data.length; i += 4) {
      blendPixel(
        img, (i / 4) % doc.width, Math.floor(i / 4 / doc.width),
        under.data[i], under.data[i + 1], under.data[i + 2],
        Math.round(under.data[i + 3] * opts.prev.opacity),
      );
    }
  }
  const frame = doc.frames[Math.min(frameIndex, doc.frames.length - 1)];
  for (const layer of doc.layers) {
    if (layerIds ? !layerIds.includes(layer.id) : !layer.visible) continue;
    const cel = doc.cels.get(`${frame.id}/${layer.id}`);
    if (!cel) continue;
    for (let y = 0; y < doc.height; y++) {
      for (let x = 0; x < doc.width; x++) {
        const idx = cel[y * doc.width + x];
        if (idx === 0) continue;
        const c = doc.palette[idx];
        if (!c) continue;
        blendPixel(img, x, y, c.r, c.g, c.b, Math.round((c.a * layer.opacity) / 255));
      }
    }
  }
  return img;
}

/**
 * Topmost non-transparent palette index per pixel across visible layers.
 * @param {DocLike} doc
 * @param {number} frameIndex
 * @param {string[]} [layerIds]
 * @returns {Uint8Array}
 */
export function flattenIndices(doc, frameIndex, layerIds) {
  const out = new Uint8Array(doc.width * doc.height);
  const frame = doc.frames[Math.min(frameIndex, doc.frames.length - 1)];
  for (const layer of doc.layers) {
    if (layerIds ? !layerIds.includes(layer.id) : !layer.visible) continue;
    const cel = doc.cels.get(`${frame.id}/${layer.id}`);
    if (!cel) continue;
    for (let i = 0; i < out.length; i++) {
      if (cel[i] !== 0) out[i] = cel[i];
    }
  }
  return out;
}

/**
 * Put a light checkerboard (one square per canvas pixel) under transparency.
 * @param {Img} img
 * @returns {Img}
 */
export function checkerUnder(img) {
  const out = mk(img.w, img.h);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const c = (x + y) % 2 === 0 ? CHECKER_A : CHECKER_B;
      out.data.set(c, (y * img.w + x) * 4);
      const i = (y * img.w + x) * 4;
      blendPixel(out, x, y, img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]);
    }
  }
  return out;
}

/**
 * @param {Img} img
 * @param {number} scale integer >= 1
 * @returns {Img}
 */
export function scaleNearest(img, scale) {
  check(Number.isInteger(scale) && scale >= 1, `Scale must be a positive integer; got ${scale}.`);
  if (scale === 1) return img;
  const out = mk(img.w * scale, img.h * scale);
  for (let y = 0; y < out.h; y++) {
    const sy = Math.floor(y / scale);
    for (let x = 0; x < out.w; x++) {
      const sx = Math.floor(x / scale);
      const si = (sy * img.w + sx) * 4;
      const di = (y * out.w + x) * 4;
      out.data[di] = img.data[si];
      out.data[di + 1] = img.data[si + 1];
      out.data[di + 2] = img.data[si + 2];
      out.data[di + 3] = img.data[si + 3];
    }
  }
  return out;
}

/**
 * @param {Img} img
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @returns {Img}
 */
export function crop(img, x, y, w, h) {
  const out = mk(w, h);
  for (let yy = 0; yy < h; yy++) {
    const src = ((y + yy) * img.w + x) * 4;
    out.data.set(img.data.subarray(src, src + w * 4), yy * w * 4);
  }
  return out;
}

/**
 * 1px grid lines at 25% opacity, heavier (50%) every 8 canvas pixels.
 * Lines land on canvas-pixel boundaries; offsets keep the 8-grid aligned to
 * absolute canvas coords when rendering a cropped region.
 * @param {Img} img scaled image
 * @param {number} scale
 * @param {number} [ox] absolute canvas x of the image's left edge
 * @param {number} [oy] absolute canvas y of the image's top edge
 */
export function gridOverlay(img, scale, ox = 0, oy = 0) {
  if (scale < 3) return;
  const cw = img.w / scale;
  const ch = img.h / scale;
  for (let k = 1; k < cw; k++) {
    const a = (k + ox) % 8 === 0 ? 128 : 64;
    for (let y = 0; y < img.h; y++) blendPixel(img, k * scale, y, 0, 0, 0, a);
  }
  for (let k = 1; k < ch; k++) {
    const a = (k + oy) % 8 === 0 ? 128 : 64;
    for (let x = 0; x < img.w; x++) blendPixel(img, x, k * scale, 0, 0, 0, a);
  }
}

/**
 * Add coordinate ruler bands (labels every 8 canvas pixels, thinned when the
 * scale is too small for labels to fit) along the top and left edges.
 * @param {Img} img scaled canvas image
 * @param {number} scale
 * @param {number} [ox] absolute canvas x of the left edge
 * @param {number} [oy] absolute canvas y of the top edge
 * @returns {Img}
 */
export function addRulers(img, scale, ox = 0, oy = 0) {
  const cw = img.w / scale;
  const ch = img.h / scale;
  const fs = scale >= 6 ? 2 : 1;
  const maxLabel = String(Math.max(ox + cw, oy + ch)).length;
  const top = FONT_H * fs + 6;
  const left = textWidth('0'.repeat(maxLabel), fs) + 8;
  const out = mk(img.w + left, img.h + top, RULER_BG);
  blit(out, img, left, top);
  let step = 8;
  while (step * scale < textWidth(String(ox + cw), fs) + 6) step += 8;
  for (let k = Math.ceil(ox / step) * step; k < ox + cw; k += step) {
    const x = left + (k - ox) * scale;
    drawText(out, x + 2, 3, String(k), RULER_TEXT, fs);
    for (let t = 0; t < 3; t++) blendPixel(out, x, top - 1 - t, 20, 20, 20, 255);
  }
  for (let k = Math.ceil(oy / step) * step; k < oy + ch; k += step) {
    const y = top + (k - oy) * scale;
    drawText(out, 3, y + 2, String(k), RULER_TEXT, fs);
    for (let t = 0; t < 3; t++) blendPixel(out, left - 1 - t, y, 20, 20, 20, 255);
  }
  return out;
}

/**
 * @param {Img} img
 * @param {number} [pad]
 * @returns {Img}
 */
export function chrome(img, pad = 8) {
  const out = mk(img.w + pad * 2, img.h + pad * 2, CHROME);
  blit(out, img, pad, pad);
  return out;
}

/**
 * Lay out images left to right on chrome background.
 * @param {Img[]} panels
 * @param {number} [gap]
 * @returns {Img}
 */
export function composePanels(panels, gap = 10) {
  const w = panels.reduce((s, p) => s + p.w, 0) + gap * (panels.length - 1);
  const h = Math.max(...panels.map((p) => p.h));
  const out = mk(w, h, CHROME);
  let x = 0;
  for (const p of panels) {
    blit(out, p, x, Math.floor((h - p.h) / 2));
    x += p.w + gap;
  }
  return out;
}

/**
 * @param {Img} img
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {RGBA} color
 * @param {number} [thickness]
 */
export function drawRectOutline(img, x, y, w, h, color, thickness = 1) {
  for (let t = 0; t < thickness; t++) {
    for (let xx = x - t; xx < x + w + t; xx++) {
      blendPixel(img, xx, y - 1 - t, ...color);
      blendPixel(img, xx, y + h + t, ...color);
    }
    for (let yy = y - 1 - t; yy <= y + h + t; yy++) {
      blendPixel(img, x - 1 - t, yy, ...color);
      blendPixel(img, x + w + t, yy, ...color);
    }
  }
}

/**
 * @param {Img} img
 * @returns {Buffer}
 */
export function toPngBuffer(img) {
  const png = new PNG({ width: img.w, height: img.h });
  png.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  return PNG.sync.write(png);
}

/**
 * @param {Img} img
 * @returns {string} base64 PNG
 */
export function toPngB64(img) {
  return toPngBuffer(img).toString('base64');
}

/**
 * Default display scale: longer side lands between 320 and 640 px.
 * @param {number} longSide
 */
export function defaultScale(longSide) {
  return Math.max(1, Math.floor(640 / longSide));
}

/**
 * Clamp a scale so the output stays within MAX_RENDER per side.
 * @param {number} scale
 * @param {number} w
 * @param {number} h
 * @returns {{scale: number, clamped: boolean}}
 */
export function clampScale(scale, w, h) {
  let s = Math.max(1, Math.floor(scale));
  const max = Math.max(w, h);
  let clamped = false;
  while (s > 1 && s * max > MAX_RENDER) {
    s--;
    clamped = true;
  }
  return { scale: s, clamped };
}

/**
 * Primary perception render: optional region crop, grid overlay, rulers.
 * @param {DocLike} doc
 * @param {Object} [opts]
 * @param {number} [opts.frameIndex]
 * @param {Rect} [opts.region]
 * @param {number} [opts.scale]
 * @param {boolean} [opts.grid]
 * @param {boolean} [opts.coords]
 * @param {string[]} [opts.layerIds]
 * @param {{frameIndex: number, opacity: number}} [opts.prev]
 * @returns {{img: Img, scale: number, warning: string | null}}
 */
export function renderView(doc, opts = {}) {
  const frameIndex = opts.frameIndex ?? 0;
  let img = checkerUnder(compositeDoc(doc, frameIndex, opts.layerIds, { prev: opts.prev }));
  let ox = 0;
  let oy = 0;
  if (opts.region) {
    const r = opts.region;
    img = crop(img, r.x, r.y, r.w, r.h);
    ox = r.x;
    oy = r.y;
  }
  const requested = opts.scale ?? defaultScale(Math.max(img.w, img.h));
  const { scale, clamped } = clampScale(requested, img.w, img.h);
  img = scaleNearest(img, scale);
  if (opts.grid) gridOverlay(img, scale, ox, oy);
  if (opts.coords ?? true) img = addRulers(img, scale, ox, oy);
  return {
    img: chrome(img),
    scale,
    warning: clamped ? `Requested scale ${requested} exceeds the ${MAX_RENDER}px render cap; clamped to ${scale}.` : null,
  };
}

/**
 * Whole-canvas thumbnail, optionally with a highlight box.
 * @param {DocLike} doc
 * @param {number} frameIndex
 * @param {number} [maxSide]
 * @param {Rect} [highlight]
 * @returns {Img}
 */
export function renderThumb(doc, frameIndex, maxSide = 96, highlight) {
  const scale = Math.max(1, Math.floor(maxSide / Math.max(doc.width, doc.height)));
  const img = scaleNearest(checkerUnder(compositeDoc(doc, frameIndex)), scale);
  if (highlight) {
    drawRectOutline(img, highlight.x * scale, highlight.y * scale, highlight.w * scale, highlight.h * scale, MARK);
  }
  return img;
}

/**
 * Post-edit render: changed bbox expanded by 4px of context plus a
 * whole-canvas thumbnail (spec section 8).
 * @param {DocLike} doc
 * @param {number} frameIndex
 * @param {Rect} bbox
 * @returns {Img}
 */
export function renderPatch(doc, frameIndex, bbox) {
  const x = Math.max(0, bbox.x - 4);
  const y = Math.max(0, bbox.y - 4);
  const w = Math.min(doc.width, bbox.x + bbox.w + 4) - x;
  const h = Math.min(doc.height, bbox.y + bbox.h + 4) - y;
  const { scale } = clampScale(Math.min(32, Math.max(4, Math.floor(320 / Math.max(w, h)))), w, h);
  let patch = scaleNearest(crop(checkerUnder(compositeDoc(doc, frameIndex)), x, y, w, h), scale);
  if (scale >= 6) gridOverlay(patch, scale, x, y);
  patch = addRulers(patch, scale, x, y);
  return chrome(composePanels([patch, renderThumb(doc, frameIndex, 96, bbox)]));
}

/**
 * Side-by-side before/after plus a changed-pixels highlight panel.
 * @param {DocLike} before
 * @param {DocLike} after
 * @param {number} frameIndex
 * @returns {Img}
 */
export function renderDiff(before, after, frameIndex) {
  const a = compositeDoc(before, Math.min(frameIndex, before.frames.length - 1));
  const b = compositeDoc(after, frameIndex);
  const { scale } = clampScale(Math.max(1, Math.floor(320 / Math.max(b.w, b.h))), b.w, b.h);
  const diff = mk(b.w, b.h);
  for (let y = 0; y < b.h; y++) {
    for (let x = 0; x < b.w; x++) {
      const i = (y * b.w + x) * 4;
      const inA = x < a.w && y < a.h;
      const ai = (y * a.w + x) * 4;
      const same = inA
        && a.data[ai] === b.data[i] && a.data[ai + 1] === b.data[i + 1]
        && a.data[ai + 2] === b.data[i + 2] && a.data[ai + 3] === b.data[i + 3];
      if (same) {
        const g = Math.round((b.data[i] + b.data[i + 1] + b.data[i + 2]) / 3 / 2) + 64;
        diff.data.set([g, g, g, 255], i);
      } else {
        diff.data.set(MARK, i);
      }
    }
  }
  return chrome(composePanels([
    scaleNearest(checkerUnder(a), scale),
    scaleNearest(checkerUnder(b), scale),
    scaleNearest(diff, scale),
  ]));
}

/**
 * Horizontal frame strip, optionally with onion-skin underlay.
 * @param {DocLike} doc
 * @param {number[]} frameIndexes
 * @param {boolean} onion
 * @returns {Img}
 */
export function renderStrip(doc, frameIndexes, onion) {
  const n = frameIndexes.length;
  const gap = 6;
  const scale = Math.max(1, Math.floor((MAX_RENDER - gap * (n - 1)) / (n * doc.width)));
  const panels = frameIndexes.map((fi) => {
    const prev = onion && fi > 0 ? { frameIndex: fi - 1, opacity: 0.4 } : undefined;
    return scaleNearest(checkerUnder(compositeDoc(doc, fi, undefined, { prev })), scale);
  });
  return chrome(composePanels(panels, gap));
}

/**
 * Zoomed window plus a full-canvas context thumbnail with the window marked.
 * @param {DocLike} doc
 * @param {number} frameIndex
 * @param {number} cx
 * @param {number} cy
 * @param {16|32} size
 * @returns {{img: Img, window: Rect}}
 */
export function renderWindow(doc, frameIndex, cx, cy, size) {
  const w = Math.min(size, doc.width);
  const h = Math.min(size, doc.height);
  const x = Math.max(0, Math.min(doc.width - w, cx - Math.floor(w / 2)));
  const y = Math.max(0, Math.min(doc.height - h, cy - Math.floor(h / 2)));
  const zoom = size === 16 ? 32 : 16;
  let win = scaleNearest(crop(checkerUnder(compositeDoc(doc, frameIndex)), x, y, w, h), zoom);
  gridOverlay(win, zoom, x, y);
  win = addRulers(win, zoom, x, y);
  const thumb = renderThumb(doc, frameIndex, 128, { x, y, w, h });
  return { img: chrome(composePanels([win, thumb])), window: { x, y, w, h } };
}

/**
 * Render the canvas repeated reps x reps so tiling seams are visible, with
 * faint red lines marking the tile boundaries. The perception tool for
 * seamless-texture work: a tile only reads as seamless when you see it tiled.
 * @param {DocLike} doc
 * @param {number} frameIndex
 * @param {number} reps repetitions per side (2 or 3)
 * @param {number} [scale]
 * @returns {{img: Img, scale: number, warning: string | null}}
 */
export function renderTiled(doc, frameIndex, reps, scale) {
  const base = compositeDoc(doc, frameIndex);
  const tw = doc.width * reps;
  const th = doc.height * reps;
  const tiled = mk(tw, th);
  for (let ry = 0; ry < reps; ry++) {
    for (let rx = 0; rx < reps; rx++) blit(tiled, base, rx * doc.width, ry * doc.height);
  }
  const requested = scale ?? defaultScale(Math.max(tw, th));
  const { scale: s, clamped } = clampScale(requested, tw, th);
  const img = scaleNearest(checkerUnder(tiled), s);
  for (let k = 1; k < reps; k++) {
    const gx = k * doc.width * s;
    const gy = k * doc.height * s;
    for (let y = 0; y < img.h; y++) blendPixel(img, gx, y, MARK[0], MARK[1], MARK[2], 110);
    for (let x = 0; x < img.w; x++) blendPixel(img, x, gy, MARK[0], MARK[1], MARK[2], 110);
  }
  return {
    img: chrome(img),
    scale: s,
    warning: clamped ? `Requested scale ${requested} exceeds the ${MAX_RENDER}px render cap; clamped to ${s}.` : null,
  };
}

/**
 * Canvas render with lint findings circled in red.
 * @param {DocLike} doc
 * @param {number} frameIndex
 * @param {Array<{x: number | null, y: number | null}>} findings
 * @returns {Img}
 */
export function renderLint(doc, frameIndex, findings) {
  const { scale } = clampScale(defaultScale(Math.max(doc.width, doc.height)), doc.width, doc.height);
  const img = scaleNearest(checkerUnder(compositeDoc(doc, frameIndex)), scale);
  let marks = 0;
  for (const f of findings) {
    if (f.x === null || f.y === null) continue;
    if (++marks > 200) break;
    drawRectOutline(img, f.x * scale - 1, f.y * scale - 1, scale + 2, scale + 2, MARK);
  }
  return chrome(addRulers(img, scale));
}

/**
 * Build an RGBA image from raw palette indices (used to preview quantization
 * results that are not part of a document yet).
 * @param {Uint8Array} data
 * @param {number} w
 * @param {number} h
 * @param {import('../types.js').Color[]} palette
 * @returns {Img}
 */
export function imgFromIndices(data, w, h, palette) {
  const img = mk(w, h);
  for (let i = 0; i < w * h; i++) {
    const c = palette[data[i]];
    if (c && data[i] !== 0) img.data.set([c.r, c.g, c.b, c.a], i * 4);
  }
  return img;
}

/**
 * Reference image, optionally beside the current canvas at matched height.
 * @param {import('../types.js').Reference} ref
 * @param {DocLike} [doc]
 * @param {number} [frameIndex]
 * @returns {Img}
 */
export function renderReference(ref, doc, frameIndex = 0) {
  /** @type {Img} */
  const refImg = { w: ref.w, h: ref.h, data: new Uint8ClampedArray(ref.rgba) };
  const { scale: rs } = clampScale(Math.max(1, Math.floor(384 / Math.max(ref.w, ref.h))), ref.w, ref.h);
  const panels = [scaleNearest(checkerUnder(refImg), rs)];
  if (doc) {
    const target = panels[0].h;
    const cs = Math.max(1, Math.round(target / doc.height));
    const { scale } = clampScale(cs, doc.width, doc.height);
    panels.push(scaleNearest(checkerUnder(compositeDoc(doc, frameIndex)), scale));
  }
  return chrome(composePanels(panels));
}
