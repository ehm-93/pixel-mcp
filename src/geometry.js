import { UserError, check, must } from './errors.js';

/** @typedef {import('./types.js').Rect} Rect */
/** @typedef {import('./types.js').RegionSpec} RegionSpec */
/** @typedef {import('./types.js').Doc} Doc */

/**
 * Bresenham line as an ordered point list.
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 * @returns {Array<{x: number, y: number}>}
 */
export function linePoints(x1, y1, x2, y2) {
  const points = [];
  const dx = Math.abs(x2 - x1);
  const dy = -Math.abs(y2 - y1);
  const sx = x1 < x2 ? 1 : -1;
  const sy = y1 < y2 ? 1 : -1;
  let err = dx + dy;
  let x = x1;
  let y = y1;
  for (;;) {
    points.push({ x, y });
    if (x === x2 && y === y2) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
  return points;
}

/**
 * Pixel-perfect filter: removes the middle pixel of L-shaped steps so
 * diagonals stay single-width.
 * @param {Array<{x: number, y: number}>} points ordered path
 * @returns {Array<{x: number, y: number}>}
 */
export function pixelPerfect(points) {
  if (points.length < 3) return points;
  /** @type {Array<{x: number, y: number}>} */
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i - 1];
    const c = points[i];
    const n = points[i + 1];
    const orthoPrev = Math.abs(c.x - p.x) + Math.abs(c.y - p.y) === 1;
    const orthoNext = Math.abs(n.x - c.x) + Math.abs(n.y - c.y) === 1;
    const diagEnds = Math.abs(n.x - p.x) === 1 && Math.abs(n.y - p.y) === 1;
    if (!(orthoPrev && orthoNext && diagEnds)) out.push(c);
  }
  out.push(points[points.length - 1]);
  return out;
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {boolean} filled
 * @returns {Array<{x: number, y: number}>}
 */
export function rectPoints(x, y, w, h, filled) {
  check(w >= 1 && h >= 1, `Rect width and height must be at least 1; got ${w}x${h}.`);
  const points = [];
  for (let yy = y; yy < y + h; yy++) {
    for (let xx = x; xx < x + w; xx++) {
      if (filled || yy === y || yy === y + h - 1 || xx === x || xx === x + w - 1) {
        points.push({ x: xx, y: yy });
      }
    }
  }
  return points;
}

/**
 * Midpoint ellipse. Returns outline points, or all interior points if filled.
 * @param {number} cx
 * @param {number} cy
 * @param {number} rx
 * @param {number} ry
 * @param {boolean} filled
 * @returns {Array<{x: number, y: number}>}
 */
export function ellipsePoints(cx, cy, rx, ry, filled) {
  check(rx >= 0 && ry >= 0, `Ellipse radii must be >= 0; got rx=${rx}, ry=${ry}.`);
  if (rx === 0 || ry === 0) return linePoints(cx - rx, cy - ry, cx + rx, cy + ry);
  /** @type {Set<number>} outline marks, packed as y*2^16+x (coords offset to stay non-negative) */
  const marks = new Set();
  /** @type {Map<number, {min: number, max: number}>} */
  const spans = new Map();
  const OFF = 512; // pack offset; canvas coords are well within +-512
  /** @param {number} x @param {number} y */
  const mark = (x, y) => {
    marks.add((y + OFF) * 65536 + (x + OFF));
    const s = spans.get(y);
    if (!s) spans.set(y, { min: x, max: x });
    else { s.min = Math.min(s.min, x); s.max = Math.max(s.max, x); }
  };
  let x = 0;
  let y = ry;
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  let d1 = ry2 - rx2 * ry + 0.25 * rx2;
  let dx = 2 * ry2 * x;
  let dy = 2 * rx2 * y;
  while (dx < dy) {
    mark(cx + x, cy + y); mark(cx - x, cy + y); mark(cx + x, cy - y); mark(cx - x, cy - y);
    if (d1 < 0) { x++; dx += 2 * ry2; d1 += dx + ry2; }
    else { x++; y--; dx += 2 * ry2; dy -= 2 * rx2; d1 += dx - dy + ry2; }
  }
  let d2 = ry2 * (x + 0.5) ** 2 + rx2 * (y - 1) ** 2 - rx2 * ry2;
  while (y >= 0) {
    mark(cx + x, cy + y); mark(cx - x, cy + y); mark(cx + x, cy - y); mark(cx - x, cy - y);
    if (d2 > 0) { y--; dy -= 2 * rx2; d2 += rx2 - dy; }
    else { y--; x++; dx += 2 * ry2; dy -= 2 * rx2; d2 += dx - dy + rx2; }
  }
  if (!filled) {
    return [...marks].map((p) => ({ x: (p % 65536) - OFF, y: Math.floor(p / 65536) - OFF }));
  }
  const points = [];
  for (const [yy, s] of spans) {
    for (let xx = s.min; xx <= s.max; xx++) points.push({ x: xx, y: yy });
  }
  return points;
}

/**
 * Pixels reached by a flood fill on `data` from a seed. The caller applies
 * the new index; this only computes coverage.
 * @param {Uint8Array} data
 * @param {number} w
 * @param {number} h
 * @param {number} sx
 * @param {number} sy
 * @param {boolean} contiguous false = every pixel matching the seed color
 * @returns {Array<{x: number, y: number}>}
 */
export function floodPoints(data, w, h, sx, sy, contiguous) {
  const target = data[sy * w + sx];
  const points = [];
  if (!contiguous) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) if (data[y * w + x] === target) points.push({ x, y });
    }
    return points;
  }
  const seen = new Uint8Array(w * h);
  const stack = [sy * w + sx];
  seen[sy * w + sx] = 1;
  while (stack.length) {
    const i = /** @type {number} */ (stack.pop());
    const x = i % w;
    const y = (i - x) / w;
    points.push({ x, y });
    for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const ni = ny * w + nx;
      if (!seen[ni] && data[ni] === target) { seen[ni] = 1; stack.push(ni); }
    }
  }
  return points;
}

/**
 * Resolve a region spec to a canvas-sized mask plus tight bounding box.
 * @param {Doc} doc
 * @param {RegionSpec} spec
 * @returns {{mask: Uint8Array, bbox: Rect}}
 */
export function resolveRegion(doc, spec) {
  const { width: w, height: h } = doc;
  const given = [spec.rect, spec.pixels, spec.selection].filter((v) => v !== undefined);
  check(given.length === 1, "Specify a region as exactly one of 'rect', 'pixels', or 'selection'.");
  const mask = new Uint8Array(w * h);
  if (spec.rect) {
    const r = spec.rect;
    check(r.w >= 1 && r.h >= 1, `Region rect must be at least 1x1; got ${r.w}x${r.h}.`);
    check(
      r.x >= 0 && r.y >= 0 && r.x + r.w <= w && r.y + r.h <= h,
      `Region rect (${r.x},${r.y} ${r.w}x${r.h}) extends outside the ${w}x${h} canvas.`,
    );
    for (let y = r.y; y < r.y + r.h; y++) mask.fill(1, y * w + r.x, y * w + r.x + r.w);
  } else if (spec.pixels) {
    check(spec.pixels.length > 0, 'Region pixel list is empty.');
    for (const p of spec.pixels) {
      if (p.x < 0 || p.y < 0 || p.x >= w || p.y >= h) {
        throw new UserError(`Region pixel (${p.x},${p.y}) is out of bounds for the ${w}x${h} canvas.`);
      }
      mask[p.y * w + p.x] = 1;
    }
  } else if (spec.selection !== undefined) {
    const sel = must(
      doc.selections.get(spec.selection),
      `No selection '${spec.selection}'. Selections: ${[...doc.selections.keys()].join(', ') || '(none)'}. Create one with save_selection.`,
    );
    check(sel.length === w * h, `Selection '${spec.selection}' was made at a different canvas size; re-create it.`);
    mask.set(sel);
  }
  return { mask, bbox: must(maskBBox(mask, w, h), 'Region is empty.') };
}

/**
 * @param {Uint8Array} mask
 * @param {number} w
 * @param {number} h
 * @returns {Rect | null}
 */
export function maskBBox(mask, w, h) {
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * Union of two optional rects.
 * @param {Rect | null} a
 * @param {Rect | null} b
 * @returns {Rect | null}
 */
export function unionRect(a, b) {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}
