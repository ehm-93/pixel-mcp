export const MAX_DIM = 256;
export const MAX_LAYERS = 16;
export const MAX_FRAMES = 64;
export const MAX_PALETTE = 64; // including index 0 (transparent)
export const UNDO_DEPTH = 100; // spec minimum is 50
export const MAX_RENDER = 1024; // max output pixels per side for view renders
export const MAX_EXPORT = 4096; // exports are for humans, allow larger
export const DEFAULT_EXPORT_SCALE = 4; // overridable per-project via PIXEL_MCP_EXPORT_SCALE
export const MAX_GRID_TEXT = 64; // grid text rejected above this size per side

// Characters for palette indices 0..63: '.'=0, '1'-'9'=1-9, 'a'-'z'=10-35,
// 'A'-'Z'=36-61, '#'=62, '@'=63. The spec's "0-9" overcounts by one (62 chars
// for 61 slots); digits 1-9 make the count work AND make digit characters
// equal their palette index, which matches the spec's own example. '0' is
// accepted as a parse-time alias for transparent.
export const GRID_CHARS =
  '.123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ#@';
