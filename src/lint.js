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
  'tile_seams',
];

const SEAM_DELTA_E = 20;

const PER_RULE_CAP = 50;

/**
 * @param {Doc} doc
 * @param {Object} [opts]
 * @param {number} [opts.frameIndex]
 * @param {Uint8Array} [opts.mask] restrict positional findings to this region
 * @param {string[]} [opts.rules]
 * @returns {{findings: Finding[], waived: number}}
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
  const all = [];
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
    all.push({ rule, severity, x, y, message, fix });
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
    // A jaggy is a run that breaks the step rhythm of its staircase, not any
    // 2-over-1 transition (every small ellipse is built from those).
    for (const f of staircaseRhythmBreaks(flat, w, h, false)) {
      add('doubles', 'warning', f.x, f.y,
        `${f.len}px step at (${f.x},${f.y}) breaks the ${f.expected}px rhythm of the ${colorName(f.color)} diagonal.`,
        `Adjust the step to ${f.expected}px to keep the staircase even (line with no_doubles draws clean diagonals).`);
    }
    for (const f of staircaseRhythmBreaks(flat, w, h, true)) {
      add('doubles', 'warning', f.x, f.y,
        `${f.len}px step at (${f.x},${f.y}) breaks the ${f.expected}px rhythm of the ${colorName(f.color)} diagonal.`,
        `Adjust the step to ${f.expected}px to keep the staircase even (line with no_doubles draws clean diagonals).`);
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
    // One finding per contiguous asymmetric region, not one per pixel.
    /** @type {Array<'vertical' | 'horizontal'>} */
    const axes = [];
    if (doc.symmetry === 'vertical' || doc.symmetry === 'both') axes.push('vertical');
    if (doc.symmetry === 'horizontal' || doc.symmetry === 'both') axes.push('horizontal');
    for (const axis of axes) {
      const mismatch = new Uint8Array(w * h);
      if (axis === 'vertical') {
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < Math.floor(w / 2); x++) {
            if (flat[y * w + x] !== flat[y * w + (w - 1 - x)]) mismatch[y * w + x] = 1;
          }
        }
      } else {
        for (let y = 0; y < Math.floor(h / 2); y++) {
          for (let x = 0; x < w; x++) {
            if (flat[y * w + x] !== flat[(h - 1 - y) * w + x]) mismatch[y * w + x] = 1;
          }
        }
      }
      for (const comp of components(mismatch, w, h, true)) {
        let minX = w, minY = h, maxX = 0, maxY = 0;
        for (const i of comp) {
          const x = i % w, y = (i - x) / w;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        add('symmetry_drift', 'warning', minX, minY,
          `${comp.length} asymmetric pixel(s) in (${minX},${minY} ${maxX - minX + 1}x${maxY - minY + 1}) do not match their ${axis === 'vertical' ? 'right-side' : 'bottom-side'} mirror.`,
          'Redraw with symmetry active, or waive with lint_waive if the asymmetry is deliberate.');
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

  if (rules.includes('tile_seams')) {
    // A seam is a wrap-edge pair whose color jump is both large and sharper
    // than the texture's own interior gradient there. Only meaningful when the
    // doc tiles; if the rule is asked for explicitly we assume both axes.
    const tm = doc.tileMode ?? 'none';
    const explicit = (opts.rules ?? []).includes('tile_seams');
    const wrapX = tm === 'horizontal' || tm === 'both' || (tm === 'none' && explicit);
    const wrapY = tm === 'vertical' || tm === 'both' || (tm === 'none' && explicit);
    /**
     * @param {number} aI edge pixel @param {number} bI opposite edge pixel
     * @param {number} inA a's inward neighbor @param {number} inB b's inward neighbor
     */
    const isSeam = (aI, bI, inA, inB) => {
      if (flat[aI] <= 0 || flat[bI] <= 0) return false;
      const de = deltaE(doc.palette[flat[aI]], doc.palette[flat[bI]]);
      if (de <= SEAM_DELTA_E) return false;
      const dA = flat[inA] > 0 ? deltaE(doc.palette[flat[aI]], doc.palette[flat[inA]]) : 0;
      const dB = flat[inB] > 0 ? deltaE(doc.palette[flat[bI]], doc.palette[flat[inB]]) : 0;
      return de > 1.5 * Math.max(dA, dB);
    };
    if (wrapX && w >= 2) {
      for (let y = 0; y < h; y++) {
        if (isSeam(y * w + (w - 1), y * w, y * w + (w - 2), y * w + 1)) {
          add('tile_seams', 'warning', w - 1, y,
            `Horizontal tiling seam at (${w - 1},${y}): right edge ${colorName(flat[y * w + (w - 1)])} and left edge ${colorName(flat[y * w])} do not continue across the wrap.`,
            'Blend the left and right edges so they meet, or shift_layer (wrap) to move the seam into a flatter area.');
        }
      }
    }
    if (wrapY && h >= 2) {
      for (let x = 0; x < w; x++) {
        if (isSeam((h - 1) * w + x, x, (h - 2) * w + x, w + x)) {
          add('tile_seams', 'warning', x, h - 1,
            `Vertical tiling seam at (${x},${h - 1}): bottom edge ${colorName(flat[(h - 1) * w + x])} and top edge ${colorName(flat[x])} do not continue across the wrap.`,
            'Blend the top and bottom edges so they meet, or shift_layer (wrap) to move the seam into a flatter area.');
        }
      }
    }
  }

  // Suppress waived findings, then cap per rule.
  /** @type {Finding[]} */
  const findings = [];
  /** @type {Record<string, number>} */
  const counts = {};
  let waived = 0;
  for (const f of all) {
    const isWaived = doc.waivers.some((wv) =>
      wv.rule === f.rule && (!wv.mask || (f.x !== null && f.y !== null && wv.mask[f.y * w + f.x] === 1)));
    if (isWaived) {
      waived++;
      continue;
    }
    counts[f.rule] = (counts[f.rule] ?? 0) + 1;
    if (counts[f.rule] <= PER_RULE_CAP) findings.push(f);
  }
  return { findings, waived };
}

/**
 * Find runs that break the step rhythm of a single-width diagonal staircase:
 * an interior run whose length differs from its two neighbors when those
 * neighbors agree. Uniform staircases (all ellipse arcs) produce nothing.
 * @param {Uint8Array} flat
 * @param {number} w
 * @param {number} h
 * @param {boolean} vertical analyze vertical runs (steep diagonals)
 * @returns {Array<{x: number, y: number, len: number, expected: number, color: number}>}
 */
function staircaseRhythmBreaks(flat, w, h, vertical) {
  // u runs along the run direction, v across it.
  const U = vertical ? h : w;
  const V = vertical ? w : h;
  /** @param {number} u @param {number} v */
  const get = (u, v) => (vertical ? flat[u * w + v] : flat[v * w + u]);

  /** @typedef {{v: number, u0: number, u1: number, c: number, lineLike: boolean, next: number, prev: number, dir: number}} Run */
  /** @type {Run[][]} runs per v-row */
  const rows = [];
  /** @type {Run[]} */
  const runs = [];
  for (let v = 0; v < V; v++) {
    /** @type {Run[]} */
    const row = [];
    let u = 0;
    while (u < U) {
      const c = get(u, v);
      let u1 = u;
      while (u1 + 1 < U && get(u1 + 1, v) === c) u1++;
      if (c > 0) {
        // Single-width check: at most one pixel touching same color on each side.
        let above = 0, below = 0;
        for (let k = u; k <= u1; k++) {
          if (v > 0 && get(k, v - 1) === c) above++;
          if (v < V - 1 && get(k, v + 1) === c) below++;
        }
        const run = { v, u0: u, u1, c, lineLike: above <= 1 && below <= 1, next: -1, prev: -1, dir: 0 };
        row.push(run);
        runs.push(/** @type {Run} */ (run));
      }
      u = u1 + 1;
    }
    rows.push(row);
  }

  // Link each run to its diagonal continuation on the next row (overlap of
  // 0 or 1 pixel, consistent direction).
  for (const run of runs) {
    if (!run.lineLike || run.v + 1 >= V) continue;
    for (const cand of rows[run.v + 1]) {
      if (cand.c !== run.c || !cand.lineLike || cand.prev !== -1) continue;
      let dir = 0;
      if (cand.u0 === run.u1 + 1 || (cand.u0 === run.u1 && cand.u1 > run.u1)) dir = 1;
      else if (cand.u1 === run.u0 - 1 || (cand.u1 === run.u0 && cand.u0 < run.u0)) dir = -1;
      if (dir === 0) continue;
      run.next = runs.indexOf(cand);
      run.dir = dir;
      cand.prev = runs.indexOf(run);
      break;
    }
  }

  /** @type {Array<{x: number, y: number, len: number, expected: number, color: number}>} */
  const breaks = [];
  for (let i = 0; i < runs.length; i++) {
    const head = runs[i];
    // Walk maximal same-direction chains starting at chain heads.
    if (head.prev !== -1) continue;
    /** @type {Run[]} */
    const chain = [head];
    let cur = head;
    while (cur.next !== -1 && (chain.length < 2 || cur.dir === chain[chain.length - 2].dir)) {
      const nxt = runs[cur.next];
      chain.push(nxt);
      cur = nxt;
    }
    if (chain.length < 3) continue;
    for (let k = 1; k < chain.length - 1; k++) {
      const lp = chain[k - 1].u1 - chain[k - 1].u0 + 1;
      const lc = chain[k].u1 - chain[k].u0 + 1;
      const ln = chain[k + 1].u1 - chain[k + 1].u0 + 1;
      if (lp === ln && lc !== lp) {
        const u = chain[k].u0;
        const v = chain[k].v;
        breaks.push({
          x: vertical ? v : u,
          y: vertical ? u : v,
          len: lc,
          expected: lp,
          color: chain[k].c,
        });
      }
    }
  }
  return breaks;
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
