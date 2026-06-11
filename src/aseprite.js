// Aseprite-compatible JSON export (array-of-frames "hash" format) with the
// spritesheet embedded as a data URI, since MCP responses carry no side files.
import { compositeDoc, mk, blit, toPngBuffer } from './render/render.js';

/** @typedef {import('./types.js').Doc} Doc */

/**
 * @param {Doc} doc
 * @returns {string} JSON text
 */
export function buildAsepriteJson(doc) {
  const n = doc.frames.length;
  const sheet = mk(doc.width * n, doc.height);
  for (let i = 0; i < n; i++) {
    blit(sheet, compositeDoc(doc, i), i * doc.width, 0);
  }
  /** @type {Record<string, object>} */
  const frames = {};
  for (let i = 0; i < n; i++) {
    frames[`${doc.id}_${i}`] = {
      frame: { x: i * doc.width, y: 0, w: doc.width, h: doc.height },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w: doc.width, h: doc.height },
      sourceSize: { w: doc.width, h: doc.height },
      duration: doc.frames[i].durationMs,
    };
  }
  return JSON.stringify(
    {
      frames,
      meta: {
        app: 'pixel-mcp',
        version: '1.0',
        format: 'RGBA8888',
        size: { w: sheet.w, h: sheet.h },
        scale: '1',
        image: `data:image/png;base64,${toPngBuffer(sheet).toString('base64')}`,
        frameTags: [],
        layers: doc.layers.map((l) => ({ name: l.name, opacity: l.opacity, blendMode: 'normal' })),
        slices: [],
      },
    },
    null,
    2,
  );
}
