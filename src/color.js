import { UserError } from './errors.js';

/** @typedef {import('./types.js').Color} Color */

/**
 * @param {string} hex '#rgb', '#rrggbb' or '#rrggbbaa' (leading '#' optional)
 * @returns {Color}
 */
export function parseHex(hex) {
  const s = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    const [r, g, b] = s.split('').map((c) => parseInt(c + c, 16));
    return { r, g, b, a: 255 };
  }
  if (/^[0-9a-fA-F]{6}$/.test(s) || /^[0-9a-fA-F]{8}$/.test(s)) {
    return {
      r: parseInt(s.slice(0, 2), 16),
      g: parseInt(s.slice(2, 4), 16),
      b: parseInt(s.slice(4, 6), 16),
      a: s.length === 8 ? parseInt(s.slice(6, 8), 16) : 255,
    };
  }
  throw new UserError(`'${hex}' is not a valid hex color. Use #rrggbb or #rrggbbaa.`);
}

/**
 * @param {Color} c
 * @returns {string}
 */
export function toHex(c) {
  /** @param {number} n */
  const p = (n) => n.toString(16).padStart(2, '0');
  return `#${p(c.r)}${p(c.g)}${p(c.b)}${c.a !== 255 ? p(c.a) : ''}`;
}

/**
 * Relative luminance 0..1 (linear-light, WCAG weights).
 * @param {Color} c
 */
export function luminance(c) {
  /** @param {number} v */
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/**
 * @param {number} r 0..255
 * @param {number} g 0..255
 * @param {number} b 0..255
 * @returns {{h: number, s: number, l: number}} h 0..360, s/l 0..1
 */
export function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s, l };
}

/**
 * @param {number} h 0..360
 * @param {number} s 0..1
 * @param {number} l 0..1
 * @returns {{r: number, g: number, b: number}} 0..255
 */
export function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  /** @type {[number, number, number]} */
  let rgb;
  if (h < 60) rgb = [c, x, 0];
  else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x];
  else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return {
    r: Math.round((rgb[0] + m) * 255),
    g: Math.round((rgb[1] + m) * 255),
    b: Math.round((rgb[2] + m) * 255),
  };
}

/**
 * sRGB to CIELAB (D65).
 * @param {Color} c
 * @returns {{L: number, a: number, b: number}}
 */
export function rgbToLab(c) {
  /** @param {number} v */
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const r = lin(c.r), g = lin(c.g), b = lin(c.b);
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  /** @param {number} t */
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/**
 * CIE76 delta-E between two colors.
 * @param {Color} c1
 * @param {Color} c2
 */
export function deltaE(c1, c2) {
  const l1 = rgbToLab(c1), l2 = rgbToLab(c2);
  return Math.hypot(l1.L - l2.L, l1.a - l2.a, l1.b - l2.b);
}

/**
 * Rotate hue along the shorter arc toward a target, by at most `amount` degrees.
 * @param {number} h
 * @param {number} target
 * @param {number} amount
 */
export function rotateToward(h, target, amount) {
  let d = ((target - h + 540) % 360) - 180;
  if (Math.abs(d) < amount) return target;
  return (h + Math.sign(d) * amount + 360) % 360;
}

/**
 * Linear (sRGB-space) interpolation between two colors. t is clamped to 0..1;
 * t=0 returns c1, t=1 returns c2. Alpha is interpolated too.
 * @param {Color} c1
 * @param {Color} c2
 * @param {number} t
 * @returns {{r: number, g: number, b: number, a: number}}
 */
export function mixColors(c1, c2, t) {
  const k = Math.max(0, Math.min(1, t));
  /** @param {number} x @param {number} y */
  const lerp = (x, y) => Math.round(x + (y - x) * k);
  return { r: lerp(c1.r, c2.r), g: lerp(c1.g, c2.g), b: lerp(c1.b, c2.b), a: lerp(c1.a, c2.a) };
}

/**
 * Nudge a color in HSL space. Lightness/saturation deltas are added then
 * clamped to 0..1; hue delta is added and wraps. Alpha is preserved.
 * @param {Color} c
 * @param {{dl?: number, ds?: number, dh?: number}} d
 * @returns {{r: number, g: number, b: number, a: number}}
 */
export function adjustColor(c, { dl = 0, ds = 0, dh = 0 }) {
  const { h, s, l } = rgbToHsl(c.r, c.g, c.b);
  const rgb = hslToRgb(h + dh, Math.max(0, Math.min(1, s + ds)), Math.max(0, Math.min(1, l + dl)));
  return { ...rgb, a: c.a };
}

/**
 * Build a shading ramp around a base color, dark to light. Shadows shift
 * toward cool (blue) and gain saturation; highlights shift toward warm
 * (yellow) and lose a little.
 * @param {string} baseHex
 * @param {number} steps 2..16
 * @param {number} hueShift degrees of hue rotation per step
 * @param {string} rampName
 * @returns {Color[]}
 */
export function generateRamp(baseHex, steps, hueShift, rampName) {
  const base = parseHex(baseHex);
  const { h, s, l } = rgbToHsl(base.r, base.g, base.b);
  const mid = Math.floor((steps - 1) / 2);
  /** @type {Color[]} */
  const out = [];
  for (let i = 0; i < steps; i++) {
    const d = i - mid; // negative = darker than base
    let hh = h;
    if (d < 0) hh = rotateToward(h, 240, hueShift * -d);
    if (d > 0) hh = rotateToward(h, 50, hueShift * d);
    const ll = Math.min(0.94, Math.max(0.06, l + d * 0.13));
    const ss = Math.min(1, Math.max(0, d < 0 ? s + 0.05 * -d : s - 0.04 * d));
    const rgb = hslToRgb(hh, ss, ll);
    out.push({ ...rgb, a: 255, name: `${rampName}_${i}`, ramp: rampName });
  }
  return out;
}
