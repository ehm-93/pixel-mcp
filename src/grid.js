import { GRID_CHARS } from './constants.js';
import { UserError, check } from './errors.js';
import { toHex } from './color.js';

/** @typedef {import('./types.js').Color} Color */

/**
 * @param {number} index 0..63
 * @returns {string}
 */
export function charForIndex(index) {
  check(index >= 0 && index < GRID_CHARS.length, `Palette index ${index} has no grid character.`);
  return GRID_CHARS[index];
}

/**
 * @param {string} ch
 * @returns {number} palette index, or -1 if not a grid character
 */
export function indexForChar(ch) {
  if (ch === '0') return 0;
  return GRID_CHARS.indexOf(ch);
}

/**
 * Serialize a region of palette indices to grid text: header, rows
 * (optionally coordinate-prefixed), and a legend of the used colors.
 * @param {Object} opts
 * @param {Uint8Array} opts.data row-major palette indices, w*h
 * @param {number} opts.w
 * @param {number} opts.h
 * @param {Color[]} opts.palette
 * @param {number} [opts.ox] absolute x of the region's left edge (for coords)
 * @param {number} [opts.oy] absolute y of the region's top edge (for coords)
 * @param {boolean} [opts.coords] default: on when w >= 24
 * @returns {string}
 */
export function encodeGrid({ data, w, h, palette, ox = 0, oy = 0, coords }) {
  const useCoords = coords ?? w >= 24;
  const lines = [`grid ${w}x${h} palette=${palette.length}`];
  const pad = useCoords ? String(oy + h - 1).length : 0;
  if (useCoords) {
    let tens = '';
    let ones = '';
    for (let x = 0; x < w; x++) {
      const abs = ox + x;
      tens += abs % 10 === 0 ? String(Math.floor(abs / 10) % 10) : ' ';
      ones += String(abs % 10);
    }
    lines.push(`${' '.repeat(pad)}|${tens}`.trimEnd());
    lines.push(`${' '.repeat(pad)}|${ones}`);
  }
  const used = new Set();
  for (let y = 0; y < h; y++) {
    let row = '';
    for (let x = 0; x < w; x++) {
      const idx = data[y * w + x];
      used.add(idx);
      row += charForIndex(idx);
    }
    lines.push(useCoords ? `${String(oy + y).padStart(pad)}|${row}` : row);
  }
  const legend = [...used]
    .filter((i) => i !== 0)
    .sort((a, b) => a - b)
    .map((i) => {
      const c = palette[i];
      return `${charForIndex(i)}=${c?.name ?? `c${i}`} ${c ? toHex(c) : '??'}`;
    });
  lines.push(`legend: ${legend.length ? legend.join('  ') : '(all transparent)'}`);
  return lines.join('\n');
}

/**
 * Parse grid text into palette indices. Accepts bare rows; tolerates a
 * `grid ...` header, a trailing `legend: ...` line, and coordinate prefixes
 * (`12|....`) / ruler lines as produced by encodeGrid.
 * @param {string} text
 * @param {number} maxIndex highest valid palette index
 * @returns {{w: number, h: number, data: Uint8Array}}
 */
export function parseGrid(text, maxIndex) {
  let lines = text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim().length > 0)
    .filter((l) => !/^\s*grid\s/i.test(l) && !/^\s*legend\b/i.test(l));
  if (lines.some((l) => l.includes('|'))) {
    // Coordinate format. Data rows have a numeric y prefix before '|';
    // ruler lines have a whitespace-only prefix and are dropped.
    lines = lines
      .filter((l) => l.includes('|') && /\d/.test(l.slice(0, l.indexOf('|'))))
      .map((l) => l.slice(l.indexOf('|') + 1));
  }
  const rows = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  check(rows.length > 0, 'Grid text contains no rows.');
  const w = rows[0].length;
  for (let y = 0; y < rows.length; y++) {
    if (rows[y].length !== w) {
      throw new UserError(
        `Grid rows must all be the same width: row 1 is ${w} chars but row ${y + 1} is ${rows[y].length}.`,
      );
    }
  }
  const h = rows.length;
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const ch = rows[y][x];
      const idx = indexForChar(ch);
      if (idx < 0) {
        throw new UserError(
          `Unknown grid character '${ch}' at row ${y + 1}, column ${x + 1}. Use '.' for transparent, then 1-9, a-z, A-Z, '#', '@' for indices 1-63.`,
        );
      }
      if (idx > maxIndex) {
        throw new UserError(
          `Grid character '${ch}' means palette index ${idx}, but the palette only has indices 0-${maxIndex}.`,
        );
      }
      data[y * w + x] = idx;
    }
  }
  return { w, h, data };
}
