// Tiny 3x5 bitmap font (digits only) for ruler labels.

/** @type {Record<string, string[]>} */
const GLYPHS = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '001', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
};

export const FONT_H = 5;
export const FONT_W = 3; // plus 1px spacing between characters

/**
 * @param {string} text
 * @param {number} scale
 * @returns {number} pixel width of the rendered text
 */
export function textWidth(text, scale) {
  return text.length === 0 ? 0 : (text.length * (FONT_W + 1) - 1) * scale;
}

/**
 * Draw digit text onto an RGBA image buffer. Unknown characters are skipped
 * but still advance the cursor.
 * @param {import('../types.js').Img} img
 * @param {number} x
 * @param {number} y
 * @param {string} text
 * @param {[number, number, number, number]} color
 * @param {number} scale
 */
export function drawText(img, x, y, text, color, scale) {
  let cx = x;
  for (const ch of text) {
    const glyph = GLYPHS[ch];
    if (glyph) {
      for (let gy = 0; gy < FONT_H; gy++) {
        for (let gx = 0; gx < FONT_W; gx++) {
          if (glyph[gy][gx] !== '1') continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const px = cx + gx * scale + sx;
              const py = y + gy * scale + sy;
              if (px < 0 || py < 0 || px >= img.w || py >= img.h) continue;
              const i = (py * img.w + px) * 4;
              img.data[i] = color[0];
              img.data[i + 1] = color[1];
              img.data[i + 2] = color[2];
              img.data[i + 3] = color[3];
            }
          }
        }
      }
    }
    cx += (FONT_W + 1) * scale;
  }
}
