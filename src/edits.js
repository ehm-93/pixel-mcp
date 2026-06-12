import { MAX_DIM, MAX_LAYERS, MAX_PALETTE } from './constants.js';
import { UserError, check, must } from './errors.js';
import {
  parseHex, generateRamp, mixColors, adjustColor,
  rgbToHsl, hslToRgb, luminance, deltaE,
} from './color.js';
import { mulberry32, weightedPick } from './rng.js';
import { decodePng, boxResample, medianCut, mapToPalette } from './quantize.js';
import { parseGrid } from './grid.js';
import {
  linePoints, pixelPerfect, rectPoints, ellipsePoints, floodPoints,
  resolveRegion, maskBBox, unionRect,
} from './geometry.js';
import { celKey, getCel, celForWrite, resolveLayer, resolveFrame, checkFrameCount } from './store.js';

/** @typedef {import('./types.js').Doc} Doc */
/** @typedef {import('./types.js').Color} Color */
/** @typedef {import('./types.js').Layer} Layer */
/** @typedef {import('./types.js').Rect} Rect */
/** @typedef {import('./types.js').Write} Write */
/** @typedef {import('./types.js').RegionSpec} RegionSpec */
/** @typedef {{clip?: boolean, ignoreSymmetry?: boolean}} WriteOpts */
/** @typedef {{changed: number, bbox: Rect | null}} EditResult */

// Ordered-dither threshold matrices (normalized by their cell count).
const BAYER2 = [[0, 2], [3, 1]];
const BAYER4 = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];

/**
 * @param {Doc} doc
 * @param {Layer} layer
 */
function checkUnlocked(doc, layer) {
  if (layer.locked) {
    throw new UserError(`Layer "${layer.name}" is locked. Unlock it with set_layer_lock before editing.`);
  }
}

/**
 * Expand writes across the document symmetry axis.
 * @param {Doc} doc
 * @param {Write[]} writes
 * @param {boolean} [ignore]
 * @returns {Write[]}
 */
function mirrorWrites(doc, writes, ignore) {
  if (ignore || doc.symmetry === 'none') return writes;
  const v = doc.symmetry === 'vertical' || doc.symmetry === 'both';
  const h = doc.symmetry === 'horizontal' || doc.symmetry === 'both';
  /** @type {Write[]} */
  const out = [];
  for (const p of writes) {
    out.push(p);
    if (v) out.push({ x: doc.width - 1 - p.x, y: p.y, index: p.index });
    if (h) out.push({ x: p.x, y: doc.height - 1 - p.y, index: p.index });
    if (v && h) out.push({ x: doc.width - 1 - p.x, y: doc.height - 1 - p.y, index: p.index });
  }
  return out;
}

/**
 * Validate and apply a list of pixel writes to one cel. Respects layer locks,
 * symmetry mode, and bounds policy; reports the bounding box of pixels that
 * actually changed value.
 * @param {Doc} doc
 * @param {number} frameIndex
 * @param {Layer} layer
 * @param {Write[]} writes
 * @param {WriteOpts} [opts]
 * @returns {EditResult}
 */
export function applyWrites(doc, frameIndex, layer, writes, opts = {}) {
  checkUnlocked(doc, layer);
  const { width: w, height: h } = doc;
  for (const p of writes) {
    if (!Number.isInteger(p.index) || p.index < 0 || p.index >= doc.palette.length) {
      throw new UserError(
        `Palette index ${p.index} is invalid; the palette has ${doc.palette.length} entries (0-${doc.palette.length - 1}).`,
      );
    }
  }
  // Tile mode: wrap writes that fall off a tiling edge to the opposite edge so
  // a stroke drawn across a seam continues on the other side. Non-tiling axes
  // still honor the bounds/clip policy below.
  let placed = writes;
  if (doc.tileMode && doc.tileMode !== 'none') {
    const wrapX = doc.tileMode === 'horizontal' || doc.tileMode === 'both';
    const wrapY = doc.tileMode === 'vertical' || doc.tileMode === 'both';
    placed = writes.map((p) => ({
      x: wrapX ? ((p.x % w) + w) % w : p.x,
      y: wrapY ? ((p.y % h) + h) % h : p.y,
      index: p.index,
    }));
  }
  let inBounds = placed;
  if (opts.clip) {
    inBounds = placed.filter((p) => p.x >= 0 && p.y >= 0 && p.x < w && p.y < h);
  } else {
    const bad = placed.find((p) => p.x < 0 || p.y < 0 || p.x >= w || p.y >= h);
    if (bad) {
      throw new UserError(
        `Pixel (${bad.x},${bad.y}) is out of bounds for the ${w}x${h} canvas. Pass clip:true to discard out-of-bounds pixels instead.`,
      );
    }
  }
  const final = mirrorWrites(doc, inBounds, opts.ignoreSymmetry);
  if (final.length === 0) return { changed: 0, bbox: null };
  const cel = celForWrite(doc, frameIndex, layer.id);
  let changed = 0;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (const p of final) {
    const i = p.y * w + p.x;
    if (cel[i] !== p.index) {
      cel[i] = p.index;
      changed++;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return {
    changed,
    bbox: changed ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
  };
}

// ---------------------------------------------------------------------------
// Drawing primitives
// ---------------------------------------------------------------------------

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, pixels: Write[]} & WriteOpts} p
 * @returns {EditResult}
 */
export function opSetPixels(doc, p) {
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), p.pixels, p);
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, x1: number, y1: number, x2: number, y2: number, index: number, noDoubles?: boolean} & WriteOpts} p
 * @returns {EditResult}
 */
export function opLine(doc, p) {
  let pts = linePoints(p.x1, p.y1, p.x2, p.y2);
  if (p.noDoubles) pts = pixelPerfect(pts);
  const writes = pts.map((pt) => ({ ...pt, index: p.index }));
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, x: number, y: number, w: number, h: number, index: number, filled: boolean} & WriteOpts} p
 * @returns {EditResult}
 */
export function opRect(doc, p) {
  const writes = rectPoints(p.x, p.y, p.w, p.h, p.filled).map((pt) => ({ ...pt, index: p.index }));
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, cx: number, cy: number, rx: number, ry: number, index: number, filled: boolean} & WriteOpts} p
 * @returns {EditResult}
 */
export function opEllipse(doc, p) {
  const writes = ellipsePoints(p.cx, p.cy, p.rx, p.ry, p.filled).map((pt) => ({ ...pt, index: p.index }));
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, x: number, y: number, index: number, contiguous?: boolean} & WriteOpts} p
 * @returns {EditResult}
 */
export function opFloodFill(doc, p) {
  check(
    p.x >= 0 && p.y >= 0 && p.x < doc.width && p.y < doc.height,
    `Fill seed (${p.x},${p.y}) is out of bounds for the ${doc.width}x${doc.height} canvas.`,
  );
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  const cel = getCel(doc, frame, layer.id);
  const pts = floodPoints(cel, doc.width, doc.height, p.x, p.y, p.contiguous ?? true);
  const writes = pts.map((pt) => ({ ...pt, index: p.index }));
  return applyWrites(doc, frame, layer, writes, p);
}

/**
 * Draw a 1px border around all non-transparent pixels of a layer (or of the
 * part of it inside a region).
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region?: RegionSpec, index: number, mode: 'outside'|'inside'} & WriteOpts} p
 * @returns {EditResult}
 */
export function opOutline(doc, p) {
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  const cel = getCel(doc, frame, layer.id);
  const { width: w, height: h } = doc;
  const mask = p.region ? resolveRegion(doc, p.region).mask : null;
  /** @param {number} x @param {number} y */
  const inShape = (x, y) =>
    x >= 0 && y >= 0 && x < w && y < h && cel[y * w + x] !== 0 && (!mask || mask[y * w + x] === 1);
  /** @type {Write[]} */
  const writes = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const shape = inShape(x, y);
      const edgeNeighbor =
        !inShape(x + 1, y) || !inShape(x - 1, y) || !inShape(x, y + 1) || !inShape(x, y - 1);
      const shapeNeighbor =
        inShape(x + 1, y) || inShape(x - 1, y) || inShape(x, y + 1) || inShape(x, y - 1);
      if (p.mode === 'outside' && !shape && shapeNeighbor) writes.push({ x, y, index: p.index });
      if (p.mode === 'inside' && shape && edgeNeighbor) writes.push({ x, y, index: p.index });
    }
  }
  if (writes.length === 0) {
    throw new UserError('Nothing to outline: the layer (or region) has no non-transparent pixels.');
  }
  return applyWrites(doc, frame, layer, writes, p);
}

/**
 * Bulk-write a region from grid text.
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, x: number, y: number, gridText: string, skipTransparent?: boolean} & WriteOpts} p
 * @returns {EditResult & {w: number, h: number}}
 */
export function opPasteGrid(doc, p) {
  const { w, h, data } = parseGrid(p.gridText, doc.palette.length - 1);
  if (!p.clip && (p.x < 0 || p.y < 0 || p.x + w > doc.width || p.y + h > doc.height)) {
    throw new UserError(
      `The ${w}x${h} grid pasted at (${p.x},${p.y}) extends outside the ${doc.width}x${doc.height} canvas. Move it or pass clip:true.`,
    );
  }
  /** @type {Write[]} */
  const writes = [];
  for (let gy = 0; gy < h; gy++) {
    for (let gx = 0; gx < w; gx++) {
      const index = data[gy * w + gx];
      if (index === 0 && p.skipTransparent) continue;
      writes.push({ x: p.x + gx, y: p.y + gy, index });
    }
  }
  const res = applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
  return { ...res, w, h };
}

/**
 * Pixel-level color replace; the palette is untouched.
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, from: number, to: number, region?: RegionSpec}} p
 * @returns {EditResult}
 */
export function opReplaceColor(doc, p) {
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  const cel = getCel(doc, frame, layer.id);
  const mask = p.region ? resolveRegion(doc, p.region).mask : null;
  /** @type {Write[]} */
  const writes = [];
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      const i = y * doc.width + x;
      if (cel[i] === p.from && (!mask || mask[i])) writes.push({ x, y, index: p.to });
    }
  }
  // Derived from existing pixels, so symmetry expansion would clobber the
  // mirror side; apply as-is.
  return applyWrites(doc, frame, layer, writes, { ignoreSymmetry: true });
}

// ---------------------------------------------------------------------------
// Shading and texture
// ---------------------------------------------------------------------------

/**
 * Group palette entries by ramp tag, each ordered dark -> light by luminance,
 * and report each member's position so a pixel can be stepped along its ramp.
 * @param {Doc} doc
 * @returns {Map<number, {ramp: number[], pos: number}>} palette index -> info
 */
function rampPositions(doc) {
  /** @type {Map<string, number[]>} */
  const byTag = new Map();
  for (let i = 1; i < doc.palette.length; i++) {
    const tag = doc.palette[i].ramp;
    if (!tag) continue;
    const arr = byTag.get(tag) ?? [];
    arr.push(i);
    byTag.set(tag, arr);
  }
  /** @type {Map<number, {ramp: number[], pos: number}>} */
  const out = new Map();
  for (const arr of byTag.values()) {
    arr.sort((a, b) => luminance(doc.palette[a]) - luminance(doc.palette[b]) || a - b);
    arr.forEach((idx, pos) => out.set(idx, { ramp: arr, pos }));
  }
  return out;
}

/**
 * Nearest palette index to `fromIndex`'s color shifted in lightness by
 * `deltaSteps` ramp-steps (~0.13 L each), restricted to colors that actually
 * lie in that direction. Returns `fromIndex` when nothing lies that way.
 * @param {Doc} doc
 * @param {number} fromIndex
 * @param {number} deltaSteps signed; negative darkens
 * @returns {number}
 */
function nearestShade(doc, fromIndex, deltaSteps) {
  const base = doc.palette[fromIndex];
  const { h, s, l } = rgbToHsl(base.r, base.g, base.b);
  const rgb = hslToRgb(h, s, Math.max(0, Math.min(1, l + 0.13 * deltaSteps)));
  /** @type {Color} */
  const target = { ...rgb, a: 255 };
  const lb = luminance(base);
  let best = fromIndex;
  let bestD = Infinity;
  for (let p = 1; p < doc.palette.length; p++) {
    if (p === fromIndex) continue;
    const cand = doc.palette[p];
    const lc = luminance(cand);
    if (deltaSteps < 0 && lc >= lb) continue;
    if (deltaSteps > 0 && lc <= lb) continue;
    const d = deltaE(cand, target);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
}

/**
 * Darken or lighten existing pixels. In `ramp`/`auto` mode a pixel whose color
 * belongs to a ramp moves along it; otherwise (`nearest`/`auto`) the pixel
 * snaps to the closest palette color in the requested direction.
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region?: RegionSpec, direction: 'darker'|'lighter', steps?: number, mode?: 'ramp'|'nearest'|'auto'}} p
 * @returns {EditResult & {skipped: number}}
 */
export function opShade(doc, p) {
  const steps = p.steps ?? 1;
  check(Number.isInteger(steps) && steps >= 1 && steps <= 16, `shade steps must be 1-16; got ${steps}.`);
  const sign = p.direction === 'lighter' ? 1 : -1;
  const mode = p.mode ?? 'auto';
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  const cel = getCel(doc, frame, layer.id);
  const mask = p.region ? resolveRegion(doc, p.region).mask : null;
  const ramps = mode === 'nearest' ? null : rampPositions(doc);
  /** @type {Write[]} */
  const writes = [];
  let skipped = 0;
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      const i = y * doc.width + x;
      const c = cel[i];
      if (c === 0 || (mask && !mask[i])) continue;
      let target = -1;
      const info = ramps?.get(c);
      if (info) {
        target = info.ramp[Math.max(0, Math.min(info.ramp.length - 1, info.pos + sign * steps))];
      } else if (mode !== 'ramp') {
        target = nearestShade(doc, c, sign * steps);
      }
      if (target < 0 || target === c) { skipped++; continue; }
      writes.push({ x, y, index: target });
    }
  }
  // Derived from existing pixels; symmetry expansion would clobber mirrors.
  const res = applyWrites(doc, frame, layer, writes, { ignoreSymmetry: true });
  return { ...res, skipped };
}

/**
 * Fill a region with an ordered-dither gradient between two palette indices.
 * `t` runs 0 (from) to 1 (to) along the chosen axis; a Bayer threshold map
 * turns the continuous ramp into a stable two-tone dither.
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region: RegionSpec, from: number, to: number, axis?: 'horizontal'|'vertical'|'radial', pattern?: 'bayer'|'checker'} & WriteOpts} p
 * @returns {EditResult}
 */
export function opDitherGradient(doc, p) {
  checkPaletteIndex(doc, p.from, true);
  checkPaletteIndex(doc, p.to, true);
  const { mask, bbox } = resolveRegion(doc, p.region);
  const axis = p.axis ?? 'horizontal';
  const matrix = p.pattern === 'checker' ? BAYER2 : BAYER4;
  const m = matrix.length;
  const denom = m * m;
  const cx = bbox.x + (bbox.w - 1) / 2;
  const cy = bbox.y + (bbox.h - 1) / 2;
  const maxR = Math.max(1e-6, Math.hypot((bbox.w - 1) / 2, (bbox.h - 1) / 2));
  /** @type {Write[]} */
  const writes = [];
  for (let y = bbox.y; y < bbox.y + bbox.h; y++) {
    for (let x = bbox.x; x < bbox.x + bbox.w; x++) {
      if (!mask[y * doc.width + x]) continue;
      let t;
      if (axis === 'vertical') t = bbox.h > 1 ? (y - bbox.y) / (bbox.h - 1) : 0;
      else if (axis === 'radial') t = Math.hypot(x - cx, y - cy) / maxR;
      else t = bbox.w > 1 ? (x - bbox.x) / (bbox.w - 1) : 0;
      const threshold = (matrix[y % m][x % m] + 0.5) / denom;
      writes.push({ x, y, index: t >= threshold ? p.to : p.from });
    }
  }
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
}

/**
 * Randomly scatter pixels from a palette-index set across a region, at the
 * given coverage density. Deterministic for a given seed so the grain can be
 * reproduced. `weights` biases which indices are chosen.
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region: RegionSpec, indices: number[], density?: number, seed?: number, weights?: number[]} & WriteOpts} p
 * @returns {EditResult}
 */
export function opScatter(doc, p) {
  check(Array.isArray(p.indices) && p.indices.length >= 1, 'scatter needs at least one palette index.');
  for (const idx of p.indices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= doc.palette.length) {
      throw new UserError(`scatter index ${idx} is invalid; the palette has ${doc.palette.length} entries (0-${doc.palette.length - 1}).`);
    }
  }
  const density = p.density ?? 0.5;
  check(density >= 0 && density <= 1, `scatter density must be 0-1; got ${density}.`);
  if (p.weights) {
    check(p.weights.length === p.indices.length, `weights length (${p.weights.length}) must match indices length (${p.indices.length}).`);
  }
  const { mask } = resolveRegion(doc, p.region);
  const rng = mulberry32((p.seed ?? 0) >>> 0);
  /** @type {Write[]} */
  const writes = [];
  // Row-major over the whole canvas so the seeded sequence is position-stable.
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      if (!mask[y * doc.width + x]) continue;
      const hit = rng() < density;
      const which = rng(); // consume regardless, so density never shifts the stream
      if (!hit) continue;
      writes.push({ x, y, index: p.indices[weightedPick(which, p.indices.length, p.weights)] });
    }
  }
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
}

// ---------------------------------------------------------------------------
// Image import
// ---------------------------------------------------------------------------

/**
 * Import an external PNG onto the canvas: resample to width x height (default
 * native size), map to the document palette (optionally extending it with
 * median-cut colors), then either write it to a layer at (x,y) or store it as
 * a named stamp.
 * @param {Doc} doc
 * @param {{pngBytes: Buffer, x?: number, y?: number, width?: number, height?: number, palette?: 'document'|'extend', maxColors?: number, dither?: 'none'|'ordered', frame?: number, layer?: string, asStamp?: string, skipTransparent?: boolean, clip?: boolean}} p
 * @returns {EditResult & {w: number, h: number, extended: number, asStamp?: string}}
 */
export function opImportImage(doc, p) {
  const { w: sw, h: sh, rgba: srcRgba } = decodePng(p.pngBytes);
  const tw = p.width ?? sw;
  const th = p.height ?? sh;
  check(
    Number.isInteger(tw) && Number.isInteger(th) && tw >= 1 && th >= 1 && tw <= MAX_DIM && th <= MAX_DIM,
    `Import size must be between 1x1 and ${MAX_DIM}x${MAX_DIM}; got ${tw}x${th}.`,
  );
  const rgba = tw === sw && th === sh ? srcRgba : boxResample(srcRgba, sw, sh, tw, th);
  let extended = 0;
  if ((p.palette ?? 'document') === 'extend') {
    const colors = medianCut(rgba, p.maxColors ?? 16);
    check(
      doc.palette.length + colors.length <= MAX_PALETTE,
      `extend would add ${colors.length} colors but the palette has ${doc.palette.length} of ${MAX_PALETTE} entries. Lower max_colors or use palette:'document'.`,
    );
    for (const [r, g, b] of colors) doc.palette.push({ r, g, b, a: 255 });
    extended = colors.length;
  }
  const indices = mapToPalette(rgba, tw, th, doc.palette, { dither: p.dither });
  if (p.asStamp) {
    const stampMask = new Uint8Array(tw * th);
    for (let i = 0; i < tw * th; i++) stampMask[i] = indices[i] !== 0 ? 1 : 0;
    doc.stamps.set(p.asStamp, { w: tw, h: th, data: Uint8Array.from(indices), mask: stampMask });
    return { changed: 0, bbox: null, w: tw, h: th, extended, asStamp: p.asStamp };
  }
  const x = p.x ?? 0;
  const y = p.y ?? 0;
  const skip = p.skipTransparent ?? true;
  if (!p.clip && (x < 0 || y < 0 || x + tw > doc.width || y + th > doc.height)) {
    throw new UserError(
      `The ${tw}x${th} image placed at (${x},${y}) extends outside the ${doc.width}x${doc.height} canvas. Move it or pass clip:true.`,
    );
  }
  /** @type {Write[]} */
  const writes = [];
  for (let gy = 0; gy < th; gy++) {
    for (let gx = 0; gx < tw; gx++) {
      const idx = indices[gy * tw + gx];
      if (idx === 0 && skip) continue;
      writes.push({ x: x + gx, y: y + gy, index: idx });
    }
  }
  const res = applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, { clip: p.clip, ignoreSymmetry: true });
  return { ...res, w: tw, h: th, extended };
}

// ---------------------------------------------------------------------------
// Region operations
// ---------------------------------------------------------------------------

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region: RegionSpec, name: string, cut?: boolean} & WriteOpts} p
 * @returns {EditResult & {stampW: number, stampH: number}}
 */
export function opCopyRegion(doc, p) {
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  const cel = getCel(doc, frame, layer.id);
  const { mask, bbox } = resolveRegion(doc, p.region);
  const data = new Uint8Array(bbox.w * bbox.h);
  const smask = new Uint8Array(bbox.w * bbox.h);
  for (let y = 0; y < bbox.h; y++) {
    for (let x = 0; x < bbox.w; x++) {
      const src = (bbox.y + y) * doc.width + (bbox.x + x);
      if (mask[src]) {
        smask[y * bbox.w + x] = 1;
        data[y * bbox.w + x] = cel[src];
      }
    }
  }
  doc.stamps.set(p.name, { w: bbox.w, h: bbox.h, data, mask: smask });
  /** @type {EditResult} */
  let res = { changed: 0, bbox: null };
  if (p.cut) {
    /** @type {Write[]} */
    const writes = [];
    for (let y = 0; y < doc.height; y++) {
      for (let x = 0; x < doc.width; x++) {
        if (mask[y * doc.width + x]) writes.push({ x, y, index: 0 });
      }
    }
    res = applyWrites(doc, frame, layer, writes, p);
  }
  return { ...res, stampW: bbox.w, stampH: bbox.h };
}

/**
 * @param {import('./types.js').Stamp} stamp
 * @param {boolean} flipH
 * @param {boolean} flipV
 * @param {0|90|180|270} rotate
 * @returns {import('./types.js').Stamp}
 */
export function transformStamp(stamp, flipH, flipV, rotate) {
  let { w, h, data, mask } = stamp;
  if (flipH || flipV) {
    const d = new Uint8Array(w * h);
    const m = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sx = flipH ? w - 1 - x : x;
        const sy = flipV ? h - 1 - y : y;
        d[y * w + x] = data[sy * w + sx];
        m[y * w + x] = mask[sy * w + sx];
      }
    }
    data = d; mask = m;
  }
  for (let r = 0; r < rotate / 90; r++) {
    // 90 degrees clockwise: (x,y) -> (h-1-y, x), new dims h x w.
    const d = new Uint8Array(w * h);
    const m = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const nx = h - 1 - y;
        const ny = x;
        d[ny * h + nx] = data[y * w + x];
        m[ny * h + nx] = mask[y * w + x];
      }
    }
    data = d; mask = m;
    const t = w; w = h; h = t;
  }
  return { w, h, data, mask };
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, name: string, x: number, y: number, flipH?: boolean, flipV?: boolean, rotate?: 0|90|180|270, skipTransparent?: boolean} & WriteOpts} p
 * @returns {EditResult}
 */
export function opPasteStamp(doc, p) {
  const stamp = must(
    doc.stamps.get(p.name),
    `No stamp '${p.name}'. Stamps: ${[...doc.stamps.keys()].join(', ') || '(none)'}. Create one with copy_region or cut_region.`,
  );
  const t = transformStamp(stamp, p.flipH ?? false, p.flipV ?? false, p.rotate ?? 0);
  /** @type {Write[]} */
  const writes = [];
  for (let y = 0; y < t.h; y++) {
    for (let x = 0; x < t.w; x++) {
      const i = y * t.w + x;
      if (!t.mask[i]) continue;
      if (t.data[i] === 0 && (p.skipTransparent ?? true)) continue;
      writes.push({ x: p.x + x, y: p.y + y, index: t.data[i] });
    }
  }
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region: RegionSpec, dx: number, dy: number} & WriteOpts} p
 * @returns {EditResult}
 */
export function opMoveRegion(doc, p) {
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  const cel = getCel(doc, frame, layer.id);
  const { mask } = resolveRegion(doc, p.region);
  /** @type {Write[]} */
  const clears = [];
  /** @type {Write[]} */
  const sets = [];
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      const i = y * doc.width + x;
      if (!mask[i]) continue;
      clears.push({ x, y, index: 0 });
      sets.push({ x: x + p.dx, y: y + p.dy, index: cel[i] });
    }
  }
  if (!p.clip) {
    const bad = sets.find((s) => s.x < 0 || s.y < 0 || s.x >= doc.width || s.y >= doc.height);
    if (bad) {
      throw new UserError(
        `Moving the region by (${p.dx},${p.dy}) pushes pixel (${bad.x},${bad.y}) out of the ${doc.width}x${doc.height} canvas. Pass clip:true to drop those pixels.`,
      );
    }
  }
  // Later writes win, so clears go first and moved content lands on top.
  return applyWrites(doc, frame, layer, [...clears, ...sets], { ...p, clip: true });
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region: RegionSpec, axis: 'vertical'|'horizontal'} & WriteOpts} p
 * @returns {EditResult}
 */
export function opMirrorRegion(doc, p) {
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  const cel = getCel(doc, frame, layer.id);
  const { mask, bbox } = resolveRegion(doc, p.region);
  /** @type {Write[]} */
  const writes = [];
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      const i = y * doc.width + x;
      if (!mask[i]) continue;
      const tx = p.axis === 'vertical' ? bbox.x + (bbox.w - 1 - (x - bbox.x)) : x;
      const ty = p.axis === 'horizontal' ? bbox.y + (bbox.h - 1 - (y - bbox.y)) : y;
      writes.push({ x: tx, y: ty, index: cel[i] });
    }
  }
  return applyWrites(doc, frame, layer, writes, p);
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, dx: number, dy: number, wrap?: boolean}} p
 * @returns {EditResult}
 */
export function opShiftLayer(doc, p) {
  const frame = resolveFrame(doc, p.frame);
  const layer = resolveLayer(doc, p.layer);
  checkUnlocked(doc, layer);
  const { width: w, height: h } = doc;
  const old = Uint8Array.from(getCel(doc, frame, layer.id));
  const cel = celForWrite(doc, frame, layer.id);
  cel.fill(0);
  let changed = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let tx = x + p.dx;
      let ty = y + p.dy;
      if (p.wrap) {
        tx = ((tx % w) + w) % w;
        ty = ((ty % h) + h) % h;
      } else if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
      cel[ty * w + tx] = old[y * w + x];
    }
  }
  for (let i = 0; i < cel.length; i++) if (cel[i] !== old[i]) changed++;
  return { changed, bbox: changed ? { x: 0, y: 0, w, h } : null };
}

/**
 * @param {Doc} doc
 * @param {{frame?: number, layer?: string, region: RegionSpec} & WriteOpts} p
 * @returns {EditResult}
 */
export function opClearRegion(doc, p) {
  const { mask } = resolveRegion(doc, p.region);
  /** @type {Write[]} */
  const writes = [];
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      if (mask[y * doc.width + x]) writes.push({ x, y, index: 0 });
    }
  }
  return applyWrites(doc, resolveFrame(doc, p.frame), resolveLayer(doc, p.layer), writes, p);
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/**
 * @param {Doc} doc
 * @param {{name: string, index?: number}} p
 * @returns {Layer}
 */
export function opAddLayer(doc, p) {
  check(doc.layers.length < MAX_LAYERS, `Documents support at most ${MAX_LAYERS} layers.`);
  /** @type {Layer} */
  const layer = { id: `L${doc.nextLayerId++}`, name: p.name, visible: true, locked: false, opacity: 255 };
  const at = p.index ?? doc.layers.length;
  check(at >= 0 && at <= doc.layers.length, `Layer index ${at} is out of range 0-${doc.layers.length}.`);
  doc.layers.splice(at, 0, layer);
  for (const frame of doc.frames) {
    doc.cels.set(celKey(frame.id, layer.id), new Uint8Array(doc.width * doc.height));
  }
  doc.activeLayerId = layer.id;
  return layer;
}

/**
 * @param {Doc} doc
 * @param {{layer: string}} p
 * @returns {Layer} the removed layer
 */
export function opRemoveLayer(doc, p) {
  check(doc.layers.length > 1, 'Documents must keep at least one layer.');
  const layer = resolveLayer(doc, p.layer);
  const idx = doc.layers.indexOf(layer);
  doc.layers.splice(idx, 1);
  for (const frame of doc.frames) doc.cels.delete(celKey(frame.id, layer.id));
  if (doc.activeLayerId === layer.id) {
    doc.activeLayerId = doc.layers[Math.max(0, idx - 1)].id;
  }
  return layer;
}

/**
 * @param {Doc} doc
 * @param {{layer?: string, to: number}} p
 * @returns {Layer}
 */
export function opReorderLayer(doc, p) {
  const layer = resolveLayer(doc, p.layer);
  check(p.to >= 0 && p.to < doc.layers.length, `Layer position ${p.to} is out of range 0-${doc.layers.length - 1}.`);
  doc.layers.splice(doc.layers.indexOf(layer), 1);
  doc.layers.splice(p.to, 0, layer);
  return layer;
}

/**
 * Merge a layer into the one directly below it and remove it. Non-transparent
 * top pixels replace bottom pixels; partial layer opacity cannot be preserved
 * in indexed color and is discarded.
 * @param {Doc} doc
 * @param {{layer?: string}} p
 * @returns {{merged: Layer, into: Layer}}
 */
export function opMergeDown(doc, p) {
  const top = resolveLayer(doc, p.layer);
  const idx = doc.layers.indexOf(top);
  check(idx > 0, `Layer "${top.name}" is the bottom layer; there is nothing below to merge into.`);
  const below = doc.layers[idx - 1];
  checkUnlocked(doc, below);
  checkUnlocked(doc, top);
  for (let f = 0; f < doc.frames.length; f++) {
    const topCel = getCel(doc, f, top.id);
    const botCel = celForWrite(doc, f, below.id);
    for (let i = 0; i < topCel.length; i++) {
      if (topCel[i] !== 0) botCel[i] = topCel[i];
    }
  }
  doc.layers.splice(idx, 1);
  for (const frame of doc.frames) doc.cels.delete(celKey(frame.id, top.id));
  if (doc.activeLayerId === top.id) doc.activeLayerId = below.id;
  return { merged: top, into: below };
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/**
 * @param {Doc} doc
 * @param {{duplicateFrom?: number, durationMs?: number}} p
 * @returns {{frame: import('./types.js').Frame, index: number}}
 */
export function opAddFrame(doc, p) {
  checkFrameCount(doc, 1);
  /** @type {import('./types.js').Frame} */
  const frame = { id: `F${doc.nextFrameId++}`, durationMs: p.durationMs ?? 100 };
  /** @type {number | null} */
  let srcIndex = null;
  if (p.duplicateFrom !== undefined) {
    srcIndex = resolveFrame(doc, p.duplicateFrom);
    if (p.durationMs === undefined) frame.durationMs = doc.frames[srcIndex].durationMs;
  }
  for (const layer of doc.layers) {
    const data = srcIndex !== null
      ? Uint8Array.from(getCel(doc, srcIndex, layer.id))
      : new Uint8Array(doc.width * doc.height);
    doc.cels.set(celKey(frame.id, layer.id), data);
  }
  doc.frames.push(frame);
  doc.activeFrame = doc.frames.length - 1;
  return { frame, index: doc.activeFrame };
}

/**
 * @param {Doc} doc
 * @param {{frame: number}} p
 */
export function opRemoveFrame(doc, p) {
  checkFrameCount(doc, -1);
  const idx = resolveFrame(doc, p.frame);
  const frame = doc.frames[idx];
  doc.frames.splice(idx, 1);
  for (const layer of doc.layers) doc.cels.delete(celKey(frame.id, layer.id));
  doc.activeFrame = Math.min(doc.activeFrame, doc.frames.length - 1);
}

/**
 * @param {Doc} doc
 * @param {{from: number, to: number}} p
 */
export function opReorderFrame(doc, p) {
  const from = resolveFrame(doc, p.from);
  check(p.to >= 0 && p.to < doc.frames.length, `Frame position ${p.to} is out of range 0-${doc.frames.length - 1}.`);
  const [frame] = doc.frames.splice(from, 1);
  doc.frames.splice(p.to, 0, frame);
  if (doc.activeFrame === from) doc.activeFrame = p.to;
}

/**
 * @param {Doc} doc
 * @param {{frame: number, durationMs: number}} p
 */
export function opSetFrameDuration(doc, p) {
  const idx = resolveFrame(doc, p.frame);
  check(
    Number.isInteger(p.durationMs) && p.durationMs >= 20 && p.durationMs <= 65535,
    `Frame duration must be 20-65535 ms; got ${p.durationMs}.`,
  );
  doc.frames[idx].durationMs = p.durationMs;
}

/**
 * @param {Doc} doc
 * @param {{fromFrame: number, toFrame: number, layer?: string}} p
 * @returns {EditResult}
 */
export function opCopyCel(doc, p) {
  const from = resolveFrame(doc, p.fromFrame);
  const to = resolveFrame(doc, p.toFrame);
  const layer = resolveLayer(doc, p.layer);
  checkUnlocked(doc, layer);
  check(from !== to, 'Source and target frame are the same.');
  const src = getCel(doc, from, layer.id);
  const dst = celForWrite(doc, to, layer.id);
  let changed = 0;
  for (let i = 0; i < src.length; i++) if (dst[i] !== src[i]) changed++;
  dst.set(src);
  return { changed, bbox: changed ? { x: 0, y: 0, w: doc.width, h: doc.height } : null };
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

/**
 * @param {Doc} doc
 * @param {number} index
 * @param {boolean} [allowZero]
 */
function checkPaletteIndex(doc, index, allowZero = false) {
  check(
    Number.isInteger(index) && index >= (allowZero ? 0 : 1) && index < doc.palette.length,
    index === 0 && !allowZero
      ? 'Palette index 0 is reserved for transparent and cannot be modified.'
      : `Palette index ${index} is invalid; the palette has ${doc.palette.length} entries (0-${doc.palette.length - 1}).`,
  );
}

/**
 * @param {Doc} doc
 * @param {{index: number, hex: string, name?: string}} p
 */
export function opSetPaletteColor(doc, p) {
  checkPaletteIndex(doc, p.index);
  const c = parseHex(p.hex);
  const old = doc.palette[p.index];
  doc.palette[p.index] = { ...c, ...(p.name !== undefined ? { name: p.name } : old.name ? { name: old.name } : {}), ...(old.ramp ? { ramp: old.ramp } : {}) };
}

/**
 * @param {Doc} doc
 * @param {{hex: string, name?: string}} p
 * @returns {number} the new index
 */
export function opAddPaletteColor(doc, p) {
  check(doc.palette.length < MAX_PALETTE, `The palette is full (${MAX_PALETTE} entries including transparent).`);
  doc.palette.push({ ...parseHex(p.hex), ...(p.name ? { name: p.name } : {}) });
  return doc.palette.length - 1;
}

/**
 * Remap every pixel using `index` to `remapTo`, then delete the entry.
 * Indices above the removed one shift down by 1.
 * @param {Doc} doc
 * @param {{index: number, remapTo: number}} p
 * @returns {number} pixels remapped
 */
export function opRemovePaletteColor(doc, p) {
  checkPaletteIndex(doc, p.index);
  checkPaletteIndex(doc, p.remapTo, true);
  check(p.remapTo !== p.index, 'remap_to must differ from the index being removed.');
  check(doc.palette.length > 2, 'The palette must keep at least one color besides transparent.');
  const target = p.remapTo > p.index ? p.remapTo - 1 : p.remapTo;
  let remapped = 0;
  for (let f = 0; f < doc.frames.length; f++) {
    for (const layer of doc.layers) {
      const cel = getCel(doc, f, layer.id);
      let touched = false;
      for (let i = 0; i < cel.length; i++) {
        if (cel[i] === p.index || cel[i] > p.index) { touched = true; break; }
      }
      if (!touched) continue;
      const out = celForWrite(doc, f, layer.id);
      for (let i = 0; i < out.length; i++) {
        if (out[i] === p.index) { out[i] = target; remapped++; }
        else if (out[i] > p.index) out[i] -= 1;
      }
    }
  }
  doc.palette.splice(p.index, 1);
  return remapped;
}

/**
 * @param {Doc} doc
 * @param {{a: number, b: number}} p
 */
export function opSwapPaletteIndices(doc, p) {
  checkPaletteIndex(doc, p.a);
  checkPaletteIndex(doc, p.b);
  check(p.a !== p.b, 'Cannot swap a palette index with itself.');
  const t = doc.palette[p.a];
  doc.palette[p.a] = doc.palette[p.b];
  doc.palette[p.b] = t;
  for (let f = 0; f < doc.frames.length; f++) {
    for (const layer of doc.layers) {
      const cel = getCel(doc, f, layer.id);
      let touched = false;
      for (let i = 0; i < cel.length; i++) {
        if (cel[i] === p.a || cel[i] === p.b) { touched = true; break; }
      }
      if (!touched) continue;
      const out = celForWrite(doc, f, layer.id);
      for (let i = 0; i < out.length; i++) {
        if (out[i] === p.a) out[i] = p.b;
        else if (out[i] === p.b) out[i] = p.a;
      }
    }
  }
}

/**
 * @param {Doc} doc
 * @param {{baseHex: string, steps: number, hueShift?: number, name?: string}} p
 * @returns {{first: number, last: number, name: string}}
 */
export function opGenerateRamp(doc, p) {
  check(Number.isInteger(p.steps) && p.steps >= 2 && p.steps <= 16, `Ramp steps must be 2-16; got ${p.steps}.`);
  check(
    doc.palette.length + p.steps <= MAX_PALETTE,
    `A ${p.steps}-step ramp does not fit: the palette has ${doc.palette.length} of ${MAX_PALETTE} entries.`,
  );
  const name = p.name ?? `ramp${doc.palette.length}`;
  const colors = generateRamp(p.baseHex, p.steps, p.hueShift ?? 12, name);
  const first = doc.palette.length;
  doc.palette.push(...colors);
  return { first, last: doc.palette.length - 1, name };
}

/**
 * Mix two palette colors and write the result to a new entry (or into an
 * existing one). The indexed-color stand-in for blending: t interpolates from
 * color `a` (t=0) to color `b` (t=1) in sRGB, alpha included.
 * @param {Doc} doc
 * @param {{a: number, b: number, t?: number, name?: string, intoIndex?: number}} p
 * @returns {number} the written index
 */
export function opMixPaletteColors(doc, p) {
  checkPaletteIndex(doc, p.a, true);
  checkPaletteIndex(doc, p.b, true);
  const t = p.t ?? 0.5;
  check(t >= 0 && t <= 1, `mix t must be 0-1; got ${t}.`);
  const mixed = mixColors(doc.palette[p.a], doc.palette[p.b], t);
  if (p.intoIndex !== undefined) {
    checkPaletteIndex(doc, p.intoIndex);
    const old = doc.palette[p.intoIndex];
    doc.palette[p.intoIndex] = {
      ...mixed,
      ...(p.name ? { name: p.name } : old.name ? { name: old.name } : {}),
      ...(old.ramp ? { ramp: old.ramp } : {}),
    };
    return p.intoIndex;
  }
  check(doc.palette.length < MAX_PALETTE, `The palette is full (${MAX_PALETTE} entries including transparent).`);
  doc.palette.push({ ...mixed, ...(p.name ? { name: p.name } : {}) });
  return doc.palette.length - 1;
}

/**
 * Nudge a palette color in HSL space (darken/lighten via lightness, etc.),
 * either in place or as a fresh appended entry. A fresh entry drops the
 * source's ramp tag so it is not mistaken for a member.
 * @param {Doc} doc
 * @param {{index: number, lightness?: number, saturation?: number, hue?: number, asNew?: boolean, name?: string}} p
 * @returns {number} the written index
 */
export function opAdjustPaletteColor(doc, p) {
  checkPaletteIndex(doc, p.index);
  const old = doc.palette[p.index];
  const adjusted = adjustColor(old, { dl: p.lightness, ds: p.saturation, dh: p.hue });
  if (p.asNew) {
    check(doc.palette.length < MAX_PALETTE, `The palette is full (${MAX_PALETTE} entries including transparent).`);
    doc.palette.push({ ...adjusted, ...(p.name ? { name: p.name } : {}) });
    return doc.palette.length - 1;
  }
  doc.palette[p.index] = {
    ...adjusted,
    ...(p.name ? { name: p.name } : old.name ? { name: old.name } : {}),
    ...(old.ramp ? { ramp: old.ramp } : {}),
  };
  return p.index;
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

/** @type {Record<string, {ax: 0|0.5|1, ay: 0|0.5|1}>} */
const ANCHORS = {
  top_left: { ax: 0, ay: 0 }, top: { ax: 0.5, ay: 0 }, top_right: { ax: 1, ay: 0 },
  left: { ax: 0, ay: 0.5 }, center: { ax: 0.5, ay: 0.5 }, right: { ax: 1, ay: 0.5 },
  bottom_left: { ax: 0, ay: 1 }, bottom: { ax: 0.5, ay: 1 }, bottom_right: { ax: 1, ay: 1 },
};

/**
 * @param {Doc} doc
 * @param {{width: number, height: number, anchor?: string}} p
 */
export function opResizeCanvas(doc, p) {
  check(
    Number.isInteger(p.width) && Number.isInteger(p.height) && p.width >= 1 && p.height >= 1 && p.width <= MAX_DIM && p.height <= MAX_DIM,
    `Canvas size must be between 1x1 and ${MAX_DIM}x${MAX_DIM}; got ${p.width}x${p.height}.`,
  );
  const anchor = must(ANCHORS[p.anchor ?? 'center'], `Unknown anchor '${p.anchor}'. Use one of: ${Object.keys(ANCHORS).join(', ')}.`);
  const ox = Math.floor((p.width - doc.width) * anchor.ax);
  const oy = Math.floor((p.height - doc.height) * anchor.ay);
  for (const frame of doc.frames) {
    for (const layer of doc.layers) {
      const key = celKey(frame.id, layer.id);
      const old = must(doc.cels.get(key), `Missing cel ${key}.`);
      const next = new Uint8Array(p.width * p.height);
      for (let y = 0; y < doc.height; y++) {
        const ty = y + oy;
        if (ty < 0 || ty >= p.height) continue;
        for (let x = 0; x < doc.width; x++) {
          const tx = x + ox;
          if (tx < 0 || tx >= p.width) continue;
          next[ty * p.width + tx] = old[y * doc.width + x];
        }
      }
      doc.cels.set(key, next);
    }
  }
  doc.width = p.width;
  doc.height = p.height;
  // Selections and region-scoped waivers are canvas-sized masks and no
  // longer line up; drop them (rule-wide waivers survive).
  doc.selections.clear();
  doc.waivers = doc.waivers.filter((w) => !w.mask);
}

/**
 * Whether stamp content is symmetric about an axis (data and mask both).
 * @param {import('./types.js').Stamp} stamp
 * @param {'vertical' | 'horizontal'} axis
 * @returns {boolean}
 */
export function stampSymmetric(stamp, axis) {
  const { w, h, data, mask } = stamp;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const mx = axis === 'vertical' ? w - 1 - x : x;
      const my = axis === 'horizontal' ? h - 1 - y : y;
      if (data[y * w + x] !== data[my * w + mx] || mask[y * w + x] !== mask[my * w + mx]) {
        return false;
      }
    }
  }
  return true;
}
