// Advisory pixel-art quality checks (spec section 7.9). The server never
// auto-fixes; findings are heuristic and meant to be fixed or waived.
import { UserError } from './errors.js';
import { deltaE, luminance, toHex } from './color.js';
import { flattenIndices } from './render/render.js';
import { getCel } from './store.js';

/** @typedef {import('./types.js').Doc} Doc */
/** @typedef {import('./types.js').Finding} Finding */

export const ALL_RULES = [
  'orphans', 'doubles', 'banding', 'pillow_shading', 'unused_colors',
  'near_duplicates', 'broken_outline', 'symmetry_drift', 'stray_alpha',
];

const PER_RULE_CAP = 50;

/**
 * @param {Doc} doc
 * @param {Object} [opts]
 * @param {number} [opts.frameIndex]
 * @param {Uint8Array} [opts.mask] restrict positional findings to this region
 * @param {string[]} [opts.rules]
 * @returns {Finding[]}
 */
export function runLint(doc, opts = {}) {
  const rules = opts.rules ?? ALL_RULES;
  for (const r of rules) {
    if (!ALL_RULES.includes(r)) {
      throw new UserError(`Unknown lint rule '${r}'. Rules: ${ALL_RULES.join(', ')}.`);
    }
  }
  const frameIndex = opts.frameIndex ?? 0;
  const flat = flattenIndices(doc, frameIndex);
  const { width: w, height: h } = doc;
  /** @param {number} x @param {number} y */
  const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? -1 : flat[y * w + x]);

  /** @type {Finding[]} */
  const findings = [];
  /** @type {Record<string, number>} */
  const counts = {};
  /**
   * @param {string} rule
   * @param {Finding['severity']} severity
   * @param {number | null} x
   * @param {number | null} y
   * @param {string} message
   * @param {string} fix
   */
  const add = (rule, severity, x, y, message, fix) => {
    if (x !== null && y !== null && opts.mask && !opts.mask[y * w + x]) return;
    counts[rule] = (counts[rule] ?? 0) + 1;
    if (counts[rule] <= PER_RULE_CAP) findings.push({ rule, severity, x, y, message, fix });
  };
  /** @param {number} i */
  const colorName = (i) => doc.palette[i]?.name ?? `index ${i}`;

  if (rules.includes('orphans')) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = at(x, y);
        if (c <= 0) continue;
        let lonely = true;
        for (let dy = -1; dy <= 1 && lonely; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if ((dx || dy) && at(x + dx, y + dy) === c) { lonely = false; break; }
          }
        }
        if (lonely) {
          add('orphans', 'warning', x, y,
            `Single ${colorName(c)} pixel at (${x},${y}) with no same-color neighbor.`,
            'Merge it into a neighboring color or remove it (set_pixels with index 0).');
        }
      }
    }
  }

  if (rules.includes('doubles')) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = at(x, y);
        if (c <= 0) continue;
        const horiz = at(x + 1, y) === c && at(x - 1, y) !== c && at(x + 2, y) !== c
          && ((at(x - 1, y - 1) === c && at(x + 2, y + 1) === c) || (at(x - 1, y + 1) === c && at(x + 2, y - 1) === c));
        const vert = at(x, y + 1) === c && at(x, y - 1) !== c && at(x, y + 2) !== c
          && ((at(x - 1, y - 1) === c && at(x + 1, y + 2) === c) || (at(x + 1, y - 1) === c && at(x - 1, y + 2) === c));
        if (horiz || vert) {
          add('doubles', 'warning', x, y,
            `L-shaped double pixel at (${x},${y}) breaks the diagonal of ${colorName(c)}.`,
            'Remove one pixel of the pair (line with no_doubles avoids these).');
        }
      }
    }
  }

  if (rules.includes('banding')) {
    /**
     * @param {boolean} vertical scan columns instead of rows
     */
    const scan = (vertical) => {
      const outer = vertical ? w : h;
      const inner = vertical ? h : w;
      /** @param {number} o @param {number} i */
      const get = (o, i) => (vertical ? at(o, i) : at(i, o));
      for (let o = 0; o < outer; o++) {
        let runStart = 0;
        for (let i = 1; i <= inner; i++) {
          const cur = i < inner ? get(o, i) : -2;
          if (cur === get(o, runStart)) continue;
          const c = get(o, runStart);
          const len = i - runStart;
          if (c > 0 && len >= 4) {
            for (const side of [-1, 1]) {
              let neighbor = -2;
              let uniform = true;
              for (let k = runStart; k < i; k++) {
                const nb = vertical ? at(o + side, k) : at(k, o + side);
                if (k === runStart) neighbor = nb;
                else if (nb !== neighbor) { uniform = false; break; }
              }
              if (uniform && neighbor > 0 && neighbor !== c
                && luminance(doc.palette[neighbor]) < luminance(doc.palette[c])) {
                const fx = vertical ? o : runStart;
                const fy = vertical ? runStart : o;
                add('banding', 'warning', fx, fy,
                  `${len}px band of ${colorName(c)} hugs ${colorName(neighbor)} starting at (${fx},${fy}).`,
                  'Vary the band thickness or pull the shading off the outline.');
                break;
              }
            }
          }
          runStart = i;
        }
      }
    };
    scan(false);
    scan(true);
  }

  const need4 = rules.includes('pillow_shading') || rules.includes('broken_outline');
  const comps4 = need4 ? components(flat, w, h, false) : [];

  if (rules.includes('pillow_shading')) {
    for (const comp of comps4) {
      if (comp.length < 25) continue;
      /** @type {Map<number, number[]>} */
      const byColor = new Map();
      let cx = 0, cy = 0;
      for (const i of comp) {
        const x = i % w, y = (i - x) / w;
        cx += x; cy += y;
        const c = flat[i];
        const arr = byColor.get(c) ?? [];
        arr.push(i);
        byColor.set(c, arr);
      }
      cx /= comp.length; cy /= comp.length;
      const shades = [...byColor.entries()]
        .filter(([, px]) => px.length >= 3)
        .sort((a, b) => luminance(doc.palette[b[0]]) - luminance(doc.palette[a[0]]));
      if (shades.length < 3) continue;
      const meanDist = shades.map(([, px]) => {
        let s = 0;
        for (const i of px) {
          const x = i % w, y = (i - x) / w;
          s += Math.hypot(x - cx, y - cy);
        }
        return s / px.length;
      });
      let increasing = true;
      for (let k = 1; k < meanDist.length; k++) {
        if (meanDist[k] < meanDist[k - 1] - 0.1) { increasing = false; break; }
      }
      if (increasing && meanDist[0] < meanDist[meanDist.length - 1] * 0.6) {
        add('pillow_shading', 'warning', Math.round(cx), Math.round(cy),
          `Shape around (${Math.round(cx)},${Math.round(cy)}) shades in concentric rings from its center (possible pillow shading).`,
          'Re-light the shape with a single light direction instead of rings.');
      }
    }
  }

  if (rules.includes('unused_colors')) {
    const usage = new Array(doc.palette.length).fill(0);
    for (let f = 0; f < doc.frames.length; f++) {
      for (const layer of doc.layers) {
        const cel = getCel(doc, f, layer.id);
        for (let i = 0; i < cel.length; i++) usage[cel[i]]++;
      }
    }
    for (let p = 1; p < doc.palette.length; p++) {
      if (usage[p] === 0) {
        add('unused_colors', 'info', null, null,
          `Palette entry ${p} (${colorName(p)} ${toHex(doc.palette[p])}) is never used.`,
          'Remove it with remove_palette_color, or put it to use.');
      } else if (usage[p] === 1) {
        add('unused_colors', 'info', null, null,
          `Palette entry ${p} (${colorName(p)}) is used exactly once.`,
          'Confirm the single pixel is intentional, or remove the color.');
      }
    }
  }

  if (rules.includes('near_duplicates')) {
    for (let a = 1; a < doc.palette.length; a++) {
      for (let b = a + 1; b < doc.palette.length; b++) {
        const d = deltaE(doc.palette[a], doc.palette[b]);
        if (d < 10) {
          add('near_duplicates', 'info', null, null,
            `Palette entries ${a} (${toHex(doc.palette[a])}) and ${b} (${toHex(doc.palette[b])}) are nearly identical (deltaE ${d.toFixed(1)}).`,
            'Merge them with remove_palette_color using remap_to.');
        }
      }
    }
  }

  if (rules.includes('broken_outline')) {
    for (const comp of comps4) {
      if (comp.length < 16) continue;
      /** @type {number[]} */
      const border = [];
      for (const i of comp) {
        const x = i % w, y = (i - x) / w;
        if (at(x + 1, y) <= 0 || at(x - 1, y) <= 0 || at(x, y + 1) <= 0 || at(x, y - 1) <= 0) border.push(i);
      }
      /** @type {Map<number, number>} */
      const freq = new Map();
      for (const i of border) freq.set(flat[i], (freq.get(flat[i]) ?? 0) + 1);
      const [domColor, domCount] = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
      if (domCount / border.length >= 0.7 && domCount < border.length) {
        for (const i of border) {
          if (flat[i] === domColor) continue;
          const x = i % w, y = (i - x) / w;
          add('broken_outline', 'warning', x, y,
            `Outline gap at (${x},${y}): ${colorName(flat[i])} interrupts the ${colorName(domColor)} outline.`,
            'Close the gap with set_pixels using the outline color.');
        }
      }
    }
  }

  if (rules.includes('symmetry_drift') && doc.symmetry !== 'none') {
    const checkV = doc.symmetry === 'vertical' || doc.symmetry === 'both';
    const checkH = doc.symmetry === 'horizontal' || doc.symmetry === 'both';
    if (checkV) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < Math.floor(w / 2); x++) {
          const m = w - 1 - x;
          if (flat[y * w + x] !== flat[y * w + m]) {
            add('symmetry_drift', 'warning', x, y,
              `(${x},${y}) is ${colorName(flat[y * w + x])} but its mirror (${m},${y}) is ${colorName(flat[y * w + m])}.`,
              'Redraw with symmetry active, or waive if the asymmetry is deliberate.');
          }
        }
      }
    }
    if (checkH) {
      for (let y = 0; y < Math.floor(h / 2); y++) {
        const m = h - 1 - y;
        for (let x = 0; x < w; x++) {
          if (flat[y * w + x] !== flat[m * w + x]) {
            add('symmetry_drift', 'warning', x, y,
              `(${x},${y}) is ${colorName(flat[y * w + x])} but its mirror (${x},${m}) is ${colorName(flat[m * w + x])}.`,
              'Redraw with symmetry active, or waive if the asymmetry is deliberate.');
          }
        }
      }
    }
  }

  if (rules.includes('stray_alpha')) {
    const comps8 = components(flat, w, h, true);
    if (comps8.length > 1) {
      const maxSize = Math.max(...comps8.map((c) => c.length));
      for (const comp of comps8) {
        if (comp.length > 4 || comp.length === maxSize) continue;
        const x = comp[0] % w, y = (comp[0] - (comp[0] % w)) / w;
        add('stray_alpha', 'warning', x, y,
          `${comp.length} stray pixel${comp.length > 1 ? 's' : ''} near (${x},${y}) detached from the main silhouette.`,
          'Erase the dust with clear_region, or connect it to the shape.');
      }
    }
  }

  return findings;
}

/**
 * Connected components of non-transparent pixels.
 * @param {Uint8Array} flat
 * @param {number} w
 * @param {number} h
 * @param {boolean} conn8
 * @returns {number[][]} arrays of pixel indexes
 */
function components(flat, w, h, conn8) {
  const seen = new Uint8Array(w * h);
  /** @type {number[][]} */
  const comps = [];
  for (let start = 0; start < flat.length; start++) {
    if (flat[start] === 0 || seen[start]) continue;
    /** @type {number[]} */
    const comp = [];
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = /** @type {number} */ (stack.pop());
      comp.push(i);
      const x = i % w, y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          if (!conn8 && dx !== 0 && dy !== 0) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = ny * w + nx;
          if (!seen[ni] && flat[ni] !== 0) { seen[ni] = 1; stack.push(ni); }
        }
      }
    }
    comps.push(comp);
  }
  return comps;
}
