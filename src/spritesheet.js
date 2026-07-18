import { MAX_EXPORT } from './constants.js';
import { check } from './errors.js';

/** @typedef {import('./types.js').Img} Img */

/**
 * Cut a regular grid of cells from an RGBA image. Cells are returned in
 * row-major order and retain their original grid coordinates.
 * @param {Img} sheet
 * @param {{spriteWidth: number, spriteHeight: number, margin?: number, spacing?: number, columns?: number, rows?: number}} opts
 * @returns {{columns: number, rows: number, cells: Array<{column: number, row: number, x: number, y: number, img: Img, empty: boolean}>}}
 */
export function splitSheet(sheet, opts) {
  const margin = opts.margin ?? 0;
  const spacing = opts.spacing ?? 0;
  const availableW = sheet.w - margin * 2;
  const availableH = sheet.h - margin * 2;
  const fitColumns = availableW >= opts.spriteWidth
    ? Math.floor((availableW + spacing) / (opts.spriteWidth + spacing))
    : 0;
  const fitRows = availableH >= opts.spriteHeight
    ? Math.floor((availableH + spacing) / (opts.spriteHeight + spacing))
    : 0;
  const columns = opts.columns ?? fitColumns;
  const rows = opts.rows ?? fitRows;
  check(columns >= 1 && rows >= 1,
    `No ${opts.spriteWidth}x${opts.spriteHeight} sprites fit inside the ${sheet.w}x${sheet.h} sheet with margin ${margin}.`);
  check(columns <= fitColumns && rows <= fitRows,
    `Requested a ${columns}x${rows} grid, but only ${fitColumns}x${fitRows} complete ${opts.spriteWidth}x${opts.spriteHeight} cells fit.`);
  check(columns * rows <= 256,
    `The grid contains ${columns * rows} cells; split_sprite_sheet supports at most 256 per call. Specify fewer rows or columns.`);

  /** @type {Array<{column: number, row: number, x: number, y: number, img: Img, empty: boolean}>} */
  const cells = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const x0 = margin + column * (opts.spriteWidth + spacing);
      const y0 = margin + row * (opts.spriteHeight + spacing);
      const data = new Uint8ClampedArray(opts.spriteWidth * opts.spriteHeight * 4);
      let empty = true;
      for (let y = 0; y < opts.spriteHeight; y++) {
        const source = ((y0 + y) * sheet.w + x0) * 4;
        const dest = y * opts.spriteWidth * 4;
        data.set(sheet.data.subarray(source, source + opts.spriteWidth * 4), dest);
        for (let x = 0; x < opts.spriteWidth; x++) {
          if (data[dest + x * 4 + 3] >= 128) empty = false;
        }
      }
      cells.push({
        column, row, x: x0, y: y0,
        img: { w: opts.spriteWidth, h: opts.spriteHeight, data },
        empty,
      });
    }
  }
  return { columns, rows, cells };
}

/** @param {string} align @param {number} spareX @param {number} spareY @returns {{x: number, y: number}} */
function alignmentOffset(align, spareX, spareY) {
  const x = align.endsWith('right') || align === 'right'
    ? spareX
    : align === 'top' || align === 'center' || align === 'bottom'
      ? Math.floor(spareX / 2)
      : 0;
  const y = align.startsWith('bottom') || align === 'bottom'
    ? spareY
    : align === 'left' || align === 'center' || align === 'right'
      ? Math.floor(spareY / 2)
      : 0;
  return { x, y };
}

/**
 * Arrange RGBA sprites into a fixed-cell grid on a transparent canvas.
 * @param {Array<{img: Img, label: string}>} sprites
 * @param {{columns?: number, cellWidth?: number, cellHeight?: number, margin?: number, spacing?: number, align?: string}} [opts]
 * @returns {{img: Img, columns: number, rows: number, cellWidth: number, cellHeight: number, placements: Array<{label: string, x: number, y: number, w: number, h: number}>}}
 */
export function packSheet(sprites, opts = {}) {
  check(sprites.length >= 1, 'pack_sprite_sheet needs at least one sprite.');
  const columns = opts.columns ?? Math.ceil(Math.sqrt(sprites.length));
  const rows = Math.ceil(sprites.length / columns);
  const cellWidth = opts.cellWidth ?? Math.max(...sprites.map((s) => s.img.w));
  const cellHeight = opts.cellHeight ?? Math.max(...sprites.map((s) => s.img.h));
  const margin = opts.margin ?? 0;
  const spacing = opts.spacing ?? 0;
  const align = opts.align ?? 'top_left';
  for (const sprite of sprites) {
    check(sprite.img.w <= cellWidth && sprite.img.h <= cellHeight,
      `${sprite.label} is ${sprite.img.w}x${sprite.img.h}, larger than the ${cellWidth}x${cellHeight} cell. Increase cell_width/cell_height or omit them.`);
  }
  const w = margin * 2 + columns * cellWidth + Math.max(0, columns - 1) * spacing;
  const h = margin * 2 + rows * cellHeight + Math.max(0, rows - 1) * spacing;
  check(w <= MAX_EXPORT && h <= MAX_EXPORT,
    `Packed sheet would be ${w}x${h}; maximum is ${MAX_EXPORT}px per side. Use fewer columns, smaller cells, spacing, or margin.`);
  const img = { w, h, data: new Uint8ClampedArray(w * h * 4) };
  /** @type {Array<{label: string, x: number, y: number, w: number, h: number}>} */
  const placements = [];
  for (let i = 0; i < sprites.length; i++) {
    const sprite = sprites[i];
    const column = i % columns;
    const row = Math.floor(i / columns);
    const offset = alignmentOffset(align, cellWidth - sprite.img.w, cellHeight - sprite.img.h);
    const x0 = margin + column * (cellWidth + spacing) + offset.x;
    const y0 = margin + row * (cellHeight + spacing) + offset.y;
    for (let y = 0; y < sprite.img.h; y++) {
      for (let x = 0; x < sprite.img.w; x++) {
        const source = (y * sprite.img.w + x) * 4;
        const dest = ((y0 + y) * w + x0 + x) * 4;
        img.data.set(sprite.img.data.subarray(source, source + 4), dest);
      }
    }
    placements.push({ label: sprite.label, x: x0, y: y0, w: sprite.img.w, h: sprite.img.h });
  }
  return { img, columns, rows, cellWidth, cellHeight, placements };
}
