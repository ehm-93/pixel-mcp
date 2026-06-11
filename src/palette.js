import { UserError, check } from './errors.js';
import { parseHex } from './color.js';
import { MAX_PALETTE } from './constants.js';

/** @typedef {import('./types.js').Color} Color */

/** @type {Record<string, {colors: string[], names?: string[]}>} */
const PRESETS = {
  gameboy: {
    colors: ['#0f380f', '#306230', '#8bac0f', '#9bbc0f'],
    names: ['darkest', 'dark', 'light', 'lightest'],
  },
  grayscale4: {
    colors: ['#000000', '#555555', '#aaaaaa', '#ffffff'],
    names: ['black', 'dark_gray', 'light_gray', 'white'],
  },
  pico8: {
    colors: [
      '#000000', '#1d2b53', '#7e2553', '#008751', '#ab5236', '#5f574f',
      '#c2c3c7', '#fff1e8', '#ff004d', '#ffa300', '#ffec27', '#00e436',
      '#29adff', '#83769c', '#ff77a8', '#ffccaa',
    ],
    names: [
      'black', 'dark_blue', 'dark_purple', 'dark_green', 'brown', 'dark_gray',
      'light_gray', 'white', 'red', 'orange', 'yellow', 'green',
      'blue', 'lavender', 'pink', 'peach',
    ],
  },
  sweetie16: {
    colors: [
      '#1a1c2c', '#5d275d', '#b13e53', '#ef7d57', '#ffcd75', '#a7f070',
      '#38b764', '#257179', '#29366f', '#3b5dc9', '#41a6f6', '#73eff7',
      '#f4f4f4', '#94b0c2', '#566c86', '#333c57',
    ],
  },
  // Approximate 2C02 (FCEUX-style) palette with duplicate blacks/whites removed.
  nes: {
    colors: [
      '#747474', '#24188c', '#0000a8', '#44009c', '#8c0074', '#a80010',
      '#a40000', '#7c0800', '#402c00', '#004400', '#005000', '#003c14',
      '#183c5c', '#000000', '#bcbcbc', '#0070ec', '#2038ec', '#8000f0',
      '#bc00bc', '#e40058', '#d82800', '#c84c0c', '#887000', '#009400',
      '#00a800', '#009038', '#008088', '#fcfcfc', '#3cbcfc', '#5c94fc',
      '#cc88fc', '#f478fc', '#fc74b4', '#fc7460', '#fc9838', '#f0bc3c',
      '#80d010', '#4cdc48', '#58f898', '#00e8d8', '#787878', '#a8e4fc',
      '#c4d4fc', '#d4c8fc', '#fcc4fc', '#fcc4d8', '#fcbcb0', '#fcd8a8',
      '#fce4a0', '#e0fca0', '#a8f0bc', '#b0fccc', '#9cfcf0', '#c4c4c4',
    ],
  },
};

export const PRESET_NAMES = Object.keys(PRESETS);

/** @returns {Color} */
export function transparentColor() {
  return { r: 0, g: 0, b: 0, a: 0, name: 'transparent' };
}

/**
 * Build a full document palette (index 0 transparent) from a preset name or a
 * list of hex colors.
 * @param {string | string[]} spec
 * @returns {Color[]}
 */
export function buildPalette(spec) {
  /** @type {Color[]} */
  let colors;
  if (typeof spec === 'string') {
    const preset = PRESETS[spec];
    if (!preset) {
      throw new UserError(
        `Unknown palette preset '${spec}'. Available: ${PRESET_NAMES.join(', ')}, or pass a list of hex colors.`,
      );
    }
    colors = preset.colors.map((hex, i) => ({
      ...parseHex(hex),
      ...(preset.names?.[i] ? { name: preset.names[i] } : {}),
    }));
  } else {
    check(spec.length >= 1, 'Palette needs at least one color besides transparent.');
    colors = spec.map((hex) => parseHex(hex));
  }
  check(
    colors.length <= MAX_PALETTE - 1,
    `Palette has ${colors.length} colors; max is ${MAX_PALETTE - 1} plus transparent.`,
  );
  return [transparentColor(), ...colors];
}
