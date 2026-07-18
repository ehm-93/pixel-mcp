import fs from 'node:fs';
import nodePath from 'node:path';
import os from 'node:os';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MAX_GRID_TEXT, MAX_EXPORT, MAX_RENDER, MAX_PALETTE, DEFAULT_EXPORT_SCALE } from './constants.js';
import { UserError, check, must } from './errors.js';
import { toHex, luminance, rgbToHsl, deltaE } from './color.js';
import { PRESET_NAMES, transparentColor } from './palette.js';
import { encodeGrid } from './grid.js';
import { resolveRegion } from './geometry.js';
import {
  createStore, createDocument, getDoc, getCel, resolveLayer, resolveFrame,
  withEdit, undo, redo, setCheckpoint, getCheckpoint, celKey,
} from './store.js';
import * as edits from './edits.js';
import {
  compositeDoc, flattenIndices, checkerUnder, scaleNearest, imgFromIndices,
  renderView, renderPatch, renderThumb, renderDiff, renderStrip, renderWindow,
  renderLint, renderReference, renderTiled, toPngB64, toPngBuffer, chrome, clampScale,
} from './render/render.js';
import { encodeGif } from './render/gif.js';
import { decodePng, boxResample, medianCut, mapToPalette, extractPalette } from './quantize.js';
import { runLint, ALL_RULES } from './lint.js';
import { buildAsepriteJson } from './aseprite.js';
import { saveDocument, deleteDocument, loadStore, saveReference, tryLoadDocument } from './persist.js';
import { splitSheet, packSheet } from './spritesheet.js';

/** @typedef {import('./types.js').Doc} Doc */
/** @typedef {import('./types.js').Store} Store */
/** @typedef {import('./types.js').Rect} Rect */
/** @typedef {{type: 'text', text: string} | {type: 'image', data: string, mimeType: string}} ContentBlock */

/** @param {string} t @returns {ContentBlock} */
const text = (t) => ({ type: 'text', text: t });
/** @param {import('./types.js').Img} i @returns {ContentBlock} */
const png = (i) => ({ type: 'image', data: toPngB64(i), mimeType: 'image/png' });
/** @param {ContentBlock[]} content */
const ok = (...content) => ({ content });

/**
 * Render a horizontal strip of color swatches for a palette preview. Each cell
 * is sized so the whole strip stays within a readable width.
 * @param {import('./types.js').Color[]} cols opaque colors, in display order
 * @returns {import('./types.js').Img}
 */
function paletteSwatch(cols) {
  const pal = [transparentColor(), ...cols];
  const idx = Uint8Array.from(cols.map((_, i) => i + 1));
  const cell = Math.max(6, Math.min(32, Math.floor(480 / cols.length)));
  return chrome(scaleNearest(imgFromIndices(idx, cols.length, 1, pal), cell));
}

/**
 * Resolve the per-project default export scale: explicit override, then the
 * PIXEL_MCP_EXPORT_SCALE env var, else the built-in default. Invalid values
 * are ignored with a stderr warning rather than failing startup.
 * @param {number | undefined} override
 * @returns {number}
 */
function resolveExportScale(override) {
  const raw = override ?? process.env.PIXEL_MCP_EXPORT_SCALE;
  if (raw === undefined || raw === '') return DEFAULT_EXPORT_SCALE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error(
      `pixel-mcp: ignoring invalid export scale '${raw}' (need a positive integer); using ${DEFAULT_EXPORT_SCALE}.`,
    );
    return DEFAULT_EXPORT_SCALE;
  }
  return n;
}

/**
 * Read a PNG tool input from exactly one transport. Relative paths resolve
 * against the server process's working directory.
 * @param {{png_base64?: string, path?: string}} input
 * @returns {Buffer}
 */
function readPngInput(input) {
  check((input.png_base64 !== undefined) !== (input.path !== undefined),
    'Provide exactly one PNG input: png_base64 or path.');
  if (input.path !== undefined) {
    const source = nodePath.resolve(input.path);
    try {
      return fs.readFileSync(source);
    } catch (e) {
      throw new UserError(`Could not read PNG input at '${source}' (${e instanceof Error ? e.message : e}).`);
    }
  }
  return Buffer.from(must(input.png_base64, 'PNG base64 input is missing.'), 'base64');
}

/**
 * Build the MCP server. When `dataDir` is given, existing documents are
 * loaded from it and every successful mutation is written through.
 * @param {{dataDir?: string, store?: Store, defaultExportScale?: number}} [opts]
 * @returns {{server: McpServer, store: Store}}
 */
export function buildServer(opts = {}) {
  const store = opts.store ?? createStore();
  const dataDir = opts.dataDir;
  const defaultExportScale = resolveExportScale(opts.defaultExportScale);
  if (dataDir) loadStore(dataDir, store);

  const server = new McpServer({ name: 'pixel-mcp', version: '0.1.0' });

  /** @param {Doc} doc */
  const save = (doc) => {
    if (dataDir) saveDocument(dataDir, doc);
  };

  /**
   * Resolve a doc_id, falling back to disk for documents persisted by another
   * server process sharing the data dir. Disk is the source of truth, so a
   * doc_id is a durable reference: it survives restarts and works across
   * parallel sessions (one writer per document; see SPEC section 4).
   * @param {string} docId
   * @returns {Doc}
   */
  const fetchDoc = (docId) => {
    const hit = store.docs.get(docId);
    if (hit) return hit;
    if (dataDir) {
      const loaded = tryLoadDocument(dataDir, docId);
      if (loaded) {
        store.docs.set(loaded.id, loaded);
        return loaded;
      }
    }
    return getDoc(store, docId); // throws the actionable unknown-id error
  };

  /**
   * @param {string} name
   * @param {string} description
   * @param {Record<string, import('zod').ZodTypeAny>} shape
   * @param {(args: any) => ContentBlock[] | Promise<ContentBlock[]>} handler
   */
  const reg = (name, description, shape, handler) => {
    server.registerTool(name, { description, inputSchema: shape }, /** @type {any} */ (
      /** @param {any} args */
      async (args) => {
        try {
          return ok(...(await handler(args ?? {})));
        } catch (e) {
          if (e instanceof UserError) {
            return { content: [text(e.message)], isError: true };
          }
          console.error(`pixel-mcp: internal error in ${name}:`, e);
          return {
            content: [text(`Internal error in ${name}: ${e instanceof Error ? e.message : e}`)],
            isError: true,
          };
        }
      }
    ));
  };

  // Shared schema fragments -------------------------------------------------
  const zDoc = z.string().describe('Document id');
  const zFrame = z.number().int().min(0).optional().describe('Frame index, 0-based (default: active frame)');
  const zLayer = z.string().optional().describe('Layer id or name (default: active layer)');
  const zIndex = z.number().int().min(0).describe('Palette index');
  const zRender = z.boolean().optional().describe('Include a render of the change (default true)');
  const zClip = z.boolean().optional().describe('Silently discard out-of-bounds pixels instead of rejecting (default false)');
  const zIgnoreSym = z.boolean().optional().describe('Skip symmetry mirroring for this call (default false)');
  const pngInputShape = {
    png_base64: z.string().optional().describe('PNG file content, base64-encoded (mutually exclusive with path)'),
    path: z.string().min(1).optional().describe('Path to a PNG on the server filesystem (mutually exclusive with png_base64)'),
  };
  const zRect = z.object({
    x: z.number().int(), y: z.number().int(),
    w: z.number().int().min(1), h: z.number().int().min(1),
  });
  const zRegion = z.object({
    rect: zRect.optional(),
    pixels: z.array(z.object({ x: z.number().int(), y: z.number().int() })).optional(),
    selection: z.string().optional().describe('Name of a saved selection'),
  }).describe("Region: exactly one of 'rect', 'pixels', or 'selection'");

  /** Common editing-tool params. */
  const editShape = {
    doc_id: zDoc,
    layer: zLayer,
    frame: zFrame,
    clip: zClip,
    ignore_symmetry: zIgnoreSym,
    render: zRender,
  };

  /** @param {any} a @returns {{clip?: boolean, ignoreSymmetry?: boolean, frame?: number, layer?: string}} */
  const editOpts = (a) => ({ clip: a.clip, ignoreSymmetry: a.ignore_symmetry, frame: a.frame, layer: a.layer });

  /**
   * Standard response for editing tools: summary line + patch render.
   * @param {Doc} doc
   * @param {string} opName
   * @param {edits.EditResult} res
   * @param {any} args
   * @param {string} [extra]
   * @returns {ContentBlock[]}
   */
  const editResponse = (doc, opName, res, args, extra = '') => {
    const bboxTxt = res.bbox ? ` bbox=(${res.bbox.x},${res.bbox.y} ${res.bbox.w}x${res.bbox.h})` : '';
    const parts = [text(`${opName}: ${res.changed} pixel${res.changed === 1 ? '' : 's'} changed.${bboxTxt}${extra ? ` ${extra}` : ''}`)];
    if (args.render !== false && res.bbox) {
      parts.push(png(renderPatch(doc, resolveFrame(doc, args.frame), res.bbox)));
    }
    return parts;
  };

  /** @param {Doc} doc */
  const describeText = (doc) => {
    const usage = new Array(doc.palette.length).fill(0);
    for (let f = 0; f < doc.frames.length; f++) {
      for (const layer of doc.layers) {
        const cel = getCel(doc, f, layer.id);
        for (let i = 0; i < cel.length; i++) usage[cel[i]]++;
      }
    }
    const lines = [
      `${doc.id}: ${doc.width}x${doc.height}, ${doc.frames.length} frame(s), symmetry=${doc.symmetry}, tile=${doc.tileMode}, active layer=${doc.activeLayerId}, active frame=${doc.activeFrame}`,
      `palette (${doc.palette.length}):`,
      ...doc.palette.map((c, i) =>
        `  ${i}: ${i === 0 ? 'transparent' : toHex(c)}${c.name && i !== 0 ? ` "${c.name}"` : ''}${c.ramp ? ` ramp=${c.ramp}` : ''} used=${usage[i]}`),
      `layers (bottom to top):`,
      ...doc.layers.map((l, i) =>
        `  ${i}: ${l.id} "${l.name}"${l.visible ? '' : ' hidden'}${l.locked ? ' LOCKED' : ''}${l.opacity !== 255 ? ` opacity=${l.opacity}` : ''}`),
      `frames: ${doc.frames.map((f, i) => `${i}(${f.durationMs}ms)`).join(' ')}`,
    ];
    if (doc.stamps.size) lines.push(`stamps: ${[...doc.stamps.keys()].join(', ')}`);
    if (doc.selections.size) lines.push(`selections: ${[...doc.selections.keys()].join(', ')}`);
    if (doc.checkpoints.size) lines.push(`checkpoints: ${[...doc.checkpoints.keys()].join(', ')}`);
    if (doc.waivers.length) {
      lines.push(`lint waivers: ${doc.waivers.map((wv) => `#${wv.id} ${wv.rule}${wv.mask ? ' (region)' : ''}${wv.note ? ` — ${wv.note}` : ''}`).join('; ')}`);
    }
    lines.push(`undo depth: ${doc.undoStack.length}, redo: ${doc.redoStack.length}`);
    return lines.join('\n');
  };

  // --------------------------------------------------------------------------
  // Document lifecycle
  // --------------------------------------------------------------------------

  reg('create_document',
    `Create a new pixel art document. Palette is a preset name (${PRESET_NAMES.join(', ')}) or a list of hex colors; index 0 is always transparent.`,
    {
      width: z.number().int().min(1).max(256),
      height: z.number().int().min(1).max(256),
      palette: z.union([z.string(), z.array(z.string())]).optional()
        .describe('Preset name or list of hex colors (default: pico8)'),
    },
    (a) => {
      const doc = createDocument(store, { width: a.width, height: a.height, palette: a.palette ?? 'pico8' });
      save(doc);
      return [text(`Created ${doc.id} (${doc.width}x${doc.height}, ${doc.palette.length} palette entries).\n${describeText(doc)}`)];
    });

  reg('open_document',
    'Import a PNG image as a new document from exactly one of png_base64 or path, quantizing to at most max_colors colors. Max 256x256.',
    {
      ...pngInputShape,
      max_colors: z.number().int().min(1).max(63).optional().describe('Max palette colors (default 16)'),
    },
    (a) => {
      const { w, h, rgba } = decodePng(readPngInput(a));
      check(w <= 256 && h <= 256, `Image is ${w}x${h}; the maximum canvas is 256x256.`);
      const maxColors = a.max_colors ?? 16;
      const { colors, distinct } = extractPalette(rgba, maxColors);
      check(colors.length > 0, 'The image has no opaque pixels to import.');
      const hexes = colors.map(([r, g, b]) => toHex({ r, g, b, a: 255 }));
      const doc = createDocument(store, { width: w, height: h, palette: hexes });
      const indices = mapToPalette(rgba, w, h, doc.palette);
      doc.cels.set(celKey(doc.frames[0].id, doc.layers[0].id), indices);
      save(doc);
      const quantized = distinct > maxColors ? ` (quantized from ${distinct} colors)` : '';
      return [
        text(`Imported as ${doc.id}: ${w}x${h}, ${colors.length} colors${quantized}.`),
        png(renderView(doc).img),
      ];
    });

  reg('extract_palette',
    "Extract a color palette from a PNG supplied as exactly one of png_base64 or path, with median-cut quantization, WITHOUT creating a document. Returns a list of hex colors ready to pass to create_document(palette=[...]) (or add_palette_color), plus a swatch render so the colors are visible. Use this to pull a palette from a reference image; use open_document when you also want its pixels.",
    {
      ...pngInputShape,
      max_colors: z.number().int().min(1).max(63).optional().describe('Max colors to extract (default 16)'),
      sort: z.enum(['luminance', 'hue']).optional().describe('Order of the returned colors and swatch (default luminance, dark to light)'),
    },
    (a) => {
      const { rgba } = decodePng(readPngInput(a));
      const maxColors = a.max_colors ?? 16;
      const { colors, distinct } = extractPalette(rgba, maxColors);
      check(colors.length > 0, 'The image has no opaque pixels to extract a palette from.');
      /** @type {import('./types.js').Color[]} */
      const cols = colors.map(([r, g, b]) => ({ r, g, b, a: 255 }));
      if (a.sort === 'hue') cols.sort((x, y) => rgbToHsl(x.r, x.g, x.b).h - rgbToHsl(y.r, y.g, y.b).h);
      else cols.sort((x, y) => luminance(x) - luminance(y));
      const hexes = cols.map((c) => toHex(c));
      const origin = distinct > maxColors
        ? `quantized from ${distinct} distinct colors`
        : `the image's ${distinct} distinct color${distinct === 1 ? '' : 's'}`;
      return [
        text(`Extracted ${hexes.length} colors (${origin}), sorted by ${a.sort ?? 'luminance'}:\n${hexes.join(' ')}\nPass these to create_document(palette=[...]), or add them one at a time with add_palette_color.`),
        png(paletteSwatch(cols)),
      ];
    });

  reg('export',
    'Export the document to a real file and return its absolute path. png: one frame with true transparency. gif: all frames animated. aseprite_json: JSON with embedded spritesheet. This is delivery for humans — the response contains no rendered image; use view/view_frames for perception.',
    {
      doc_id: zDoc,
      format: z.enum(['png', 'gif', 'aseprite_json']),
      scale: z.number().int().min(1).optional().describe(`Nearest-neighbor scale factor (png/gif only; default ${defaultExportScale}, set per-project with the PIXEL_MCP_EXPORT_SCALE env var)`),
      frame: zFrame,
      loop: z.boolean().optional().describe('gif only: loop forever (default true)'),
      path: z.string().optional().describe('File path to write (default: <data dir>/exports/<doc_id>.<ext>)'),
      return_base64: z.boolean().optional().describe('Also return the file bytes as base64 text (default false)'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const requested = a.scale ?? defaultExportScale;
      const maxSide = Math.max(doc.width, doc.height);
      const scale = Math.min(requested, Math.max(1, Math.floor(MAX_EXPORT / maxSide)));
      const note = scale < requested ? ` Scale clamped to ${scale} to stay under ${MAX_EXPORT}px.` : '';
      /** @type {Buffer} */
      let bytes;
      /** @type {string} */
      let ext;
      /** @type {string} */
      let desc;
      if (a.format === 'png') {
        const frame = resolveFrame(doc, a.frame);
        const img = scaleNearest(compositeDoc(doc, frame), scale);
        bytes = toPngBuffer(img);
        ext = 'png';
        desc = `frame ${frame} at ${scale}x (${img.w}x${img.h})`;
      } else if (a.format === 'gif') {
        const frames = doc.frames.map((/** @type {unknown} */ _, /** @type {number} */ i) =>
          scaleNearest(compositeDoc(doc, i), scale));
        bytes = Buffer.from(encodeGif(frames, doc.frames.map((f) => f.durationMs), { loop: a.loop ?? true, transparent: true }));
        ext = 'gif';
        desc = `${doc.frames.length} frame(s) at ${scale}x`;
      } else {
        bytes = Buffer.from(buildAsepriteJson(doc), 'utf8');
        ext = 'json';
        desc = `${doc.frames.length} frame(s), spritesheet embedded as data URI`;
      }
      const exportsDir = dataDir ? nodePath.join(dataDir, 'exports') : nodePath.join(os.tmpdir(), 'pixel-mcp-exports');
      const dest = nodePath.resolve(a.path ?? nodePath.join(exportsDir, `${doc.id}.${ext}`));
      fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes);
      const parts = [text(`Exported ${a.format} (${desc}) to ${dest} (${bytes.length} bytes).${note}`)];
      if (a.return_base64) parts.push(text(bytes.toString('base64')));
      return parts;
    });

  reg('split_sprite_sheet',
    'Split a regular PNG sprite sheet into separate pixel-mcp documents in row-major order. Provide exactly one of png_base64 or path. Supports sheet margins and spacing between cells; transparent cells are skipped by default.',
    {
      ...pngInputShape,
      sprite_width: z.number().int().min(1).max(256),
      sprite_height: z.number().int().min(1).max(256),
      margin: z.number().int().min(0).optional().describe('Transparent or decorative border around every edge of the sheet (default 0)'),
      spacing: z.number().int().min(0).optional().describe('Pixels between adjacent cells (default 0)'),
      columns: z.number().int().min(1).max(256).optional().describe('Columns to read (default: all complete columns that fit)'),
      rows: z.number().int().min(1).max(256).optional().describe('Rows to read (default: all complete rows that fit)'),
      skip_empty: z.boolean().optional().describe('Do not create documents for fully transparent cells (default true)'),
      max_colors: z.number().int().min(1).max(63).optional().describe('Maximum opaque colors in each new document (default 63; larger palettes are quantized per sprite)'),
    },
    (a) => {
      const sheet = decodePng(readPngInput(a));
      check(sheet.w <= MAX_EXPORT && sheet.h <= MAX_EXPORT,
        `Sprite sheet is ${sheet.w}x${sheet.h}; maximum is ${MAX_EXPORT}px per side.`);
      const split = splitSheet({ w: sheet.w, h: sheet.h, data: sheet.rgba }, {
        spriteWidth: a.sprite_width,
        spriteHeight: a.sprite_height,
        margin: a.margin,
        spacing: a.spacing,
        columns: a.columns,
        rows: a.rows,
      });
      const included = split.cells.filter((cell) => !cell.empty || a.skip_empty === false);
      check(included.length > 0,
        'Every cell in the requested grid is fully transparent. Pass skip_empty:false to create empty documents.');
      const maxColors = a.max_colors ?? 63;
      const prepared = included.map((cell) => ({ cell, ...extractPalette(cell.img.data, maxColors) }));
      /** @type {string[]} */
      const lines = [];
      for (const item of prepared) {
        const hexes = item.colors.length
          ? item.colors.map(([r, g, b]) => toHex({ r, g, b, a: 255 }))
          : ['#000000'];
        const doc = createDocument(store, { width: a.sprite_width, height: a.sprite_height, palette: hexes });
        if (item.colors.length) {
          doc.cels.set(celKey(doc.frames[0].id, doc.layers[0].id),
            mapToPalette(item.cell.img.data, a.sprite_width, a.sprite_height, doc.palette));
        }
        save(doc);
        const quantized = item.distinct > maxColors ? `, quantized ${item.distinct}->${item.colors.length} colors` : '';
        lines.push(`[${item.cell.column},${item.cell.row}] (${item.cell.x},${item.cell.y} ${a.sprite_width}x${a.sprite_height}) -> ${doc.id}${quantized}`);
      }
      const skipped = split.cells.length - included.length;
      return [text(
        `Split ${sheet.w}x${sheet.h} sheet into ${included.length} document(s) from a ${split.columns}x${split.rows} grid` +
        `${skipped ? `; skipped ${skipped} transparent cell(s)` : ''}.\n${lines.join('\n')}`,
      )];
    });

  reg('pack_sprite_sheet',
    'Pack document frames into a transparent PNG sprite sheet in row-major order and write it to disk. Sprites may have different sizes; cell dimensions default to the largest sprite. This is delivery output and returns no preview image.',
    {
      sprites: z.array(z.object({
        doc_id: zDoc,
        frame: z.number().int().min(0).optional().describe('Frame index (default: document active frame)'),
      })).min(1).max(256),
      columns: z.number().int().min(1).max(256).optional().describe('Columns in the sheet (default: roughly square)'),
      cell_width: z.number().int().min(1).max(256).optional().describe('Cell width (default: widest sprite)'),
      cell_height: z.number().int().min(1).max(256).optional().describe('Cell height (default: tallest sprite)'),
      align: z.enum(['top_left', 'top', 'top_right', 'left', 'center', 'right', 'bottom_left', 'bottom', 'bottom_right'])
        .optional().describe('Alignment of smaller sprites within their cells (default top_left)'),
      margin: z.number().int().min(0).optional().describe('Transparent border around the sheet (default 0)'),
      spacing: z.number().int().min(0).optional().describe('Transparent pixels between cells (default 0)'),
      path: z.string().optional().describe('Output path (default: a unique PNG in the exports directory)'),
      return_base64: z.boolean().optional().describe('Also return the PNG bytes as base64 text (default false)'),
    },
    (a) => {
      const sprites = a.sprites.map((/** @type {{doc_id: string, frame?: number}} */ spec) => {
        const doc = fetchDoc(spec.doc_id);
        const frame = resolveFrame(doc, spec.frame);
        return { img: compositeDoc(doc, frame), label: `${doc.id} frame ${frame}` };
      });
      const packed = packSheet(sprites, {
        columns: a.columns,
        cellWidth: a.cell_width,
        cellHeight: a.cell_height,
        align: a.align,
        margin: a.margin,
        spacing: a.spacing,
      });
      const bytes = toPngBuffer(packed.img);
      const exportsDir = dataDir ? nodePath.join(dataDir, 'exports') : nodePath.join(os.tmpdir(), 'pixel-mcp-exports');
      const defaultName = `spritesheet-${Date.now().toString(36)}-${process.hrtime.bigint().toString(36).slice(-6)}.png`;
      const dest = nodePath.resolve(a.path ?? nodePath.join(exportsDir, defaultName));
      fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes);
      const layout = packed.placements.map((p, i) => `${i}: ${p.label} -> (${p.x},${p.y} ${p.w}x${p.h})`).join('\n');
      const parts = [text(
        `Packed ${sprites.length} sprite(s) into ${packed.img.w}x${packed.img.h} PNG ` +
        `(${packed.columns}x${packed.rows} grid, ${packed.cellWidth}x${packed.cellHeight} cells) to ${dest} (${bytes.length} bytes).\n${layout}`,
      )];
      if (a.return_base64) parts.push(text(bytes.toString('base64')));
      return parts;
    });

  reg('resize_canvas',
    'Resize the canvas. Existing content is placed according to the anchor; new area is transparent. Clears saved selections.',
    {
      doc_id: zDoc,
      width: z.number().int().min(1).max(256),
      height: z.number().int().min(1).max(256),
      anchor: z.enum(['top_left', 'top', 'top_right', 'left', 'center', 'right', 'bottom_left', 'bottom', 'bottom_right'])
        .optional().describe('Where existing content sits in the new canvas (default center)'),
      render: zRender,
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => edits.opResizeCanvas(doc, { width: a.width, height: a.height, anchor: a.anchor }));
      save(doc);
      const parts = [text(`Canvas resized to ${doc.width}x${doc.height} (anchor ${a.anchor ?? 'center'}).`)];
      if (a.render !== false) parts.push(png(renderView(doc, { frameIndex: doc.activeFrame }).img));
      return parts;
    });

  reg('undo', 'Undo the last edit(s).',
    { doc_id: zDoc, steps: z.number().int().min(1).optional().describe('How many edits to undo (default 1)'), render: zRender },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const done = undo(doc, a.steps ?? 1);
      save(doc);
      const parts = [text(`Undid ${done} step(s). ${doc.undoStack.length} undo / ${doc.redoStack.length} redo remaining.`)];
      if (a.render !== false) parts.push(png(chrome(renderThumb(doc, doc.activeFrame, 256))));
      return parts;
    });

  reg('redo', 'Redo previously undone edit(s).',
    { doc_id: zDoc, steps: z.number().int().min(1).optional().describe('How many edits to redo (default 1)'), render: zRender },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const done = redo(doc, a.steps ?? 1);
      save(doc);
      const parts = [text(`Redid ${done} step(s). ${doc.undoStack.length} undo / ${doc.redoStack.length} redo remaining.`)];
      if (a.render !== false) parts.push(png(chrome(renderThumb(doc, doc.activeFrame, 256))));
      return parts;
    });

  reg('describe', 'Full document state: size, palette with usage counts, layers, frames, symmetry, stamps, selections.',
    { doc_id: zDoc },
    (a) => [text(describeText(fetchDoc(a.doc_id)))]);

  reg('list_documents', 'List all documents, including ones persisted by other sessions sharing the data dir.', {},
    () => {
      if (dataDir) {
        const docsRoot = nodePath.join(dataDir, 'documents');
        if (fs.existsSync(docsRoot)) {
          for (const entry of fs.readdirSync(docsRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || store.docs.has(entry.name)) continue;
            const loaded = tryLoadDocument(dataDir, entry.name);
            if (loaded) store.docs.set(loaded.id, loaded);
          }
        }
      }
      if (store.docs.size === 0) return [text('No documents. Use create_document or open_document.')];
      return [text([...store.docs.values()]
        .map((d) => `${d.id}: ${d.width}x${d.height}, ${d.frames.length} frame(s), ${d.layers.length} layer(s)`)
        .join('\n'))];
    });

  reg('delete_document', 'Permanently delete a document from memory and disk. Cannot be undone.',
    { doc_id: zDoc },
    (a) => {
      fetchDoc(a.doc_id);
      store.docs.delete(a.doc_id);
      if (dataDir) deleteDocument(dataDir, a.doc_id);
      return [text(`Deleted ${a.doc_id}.`)];
    });

  reg('set_symmetry',
    'Set the document symmetry mode. While set, drawing and region tools mirror writes across the canvas center automatically.',
    { doc_id: zDoc, mode: z.enum(['none', 'vertical', 'horizontal', 'both']).describe('vertical mirrors left-right; horizontal mirrors top-bottom') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => { doc.symmetry = a.mode; });
      save(doc);
      return [text(`Symmetry set to ${a.mode}.`)];
    });

  reg('set_tile_mode',
    "Set seamless-tiling mode. While set, drawing tools wrap across the tiling edges (a stroke off one side continues on the opposite side) and the tile_seams lint rule activates. 'horizontal' tiles left-right, 'vertical' top-bottom, 'both' for a full repeat. Use view_tiled to check seams.",
    { doc_id: zDoc, mode: z.enum(['none', 'horizontal', 'vertical', 'both']) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => { doc.tileMode = a.mode; });
      save(doc);
      return [text(`Tile mode set to ${a.mode}.${a.mode !== 'none' ? ' Check seams with view_tiled and lint rule tile_seams.' : ''}`)];
    });

  reg('set_active_layer', 'Set the default target layer for editing tools.',
    { doc_id: zDoc, layer: z.string().describe('Layer id or name') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const layer = resolveLayer(doc, a.layer);
      doc.activeLayerId = layer.id;
      save(doc);
      return [text(`Active layer is now ${layer.id} ("${layer.name}").`)];
    });

  reg('set_active_frame', 'Set the default target frame for editing tools.',
    { doc_id: zDoc, frame: z.number().int().min(0) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      doc.activeFrame = resolveFrame(doc, a.frame);
      save(doc);
      return [text(`Active frame is now ${doc.activeFrame}.`)];
    });

  reg('checkpoint', 'Label the current state for later comparison with view_diff.',
    { doc_id: zDoc, label: z.string() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      setCheckpoint(doc, a.label);
      return [text(`Checkpoint '${a.label}' saved. Compare later with view_diff.`)];
    });

  // --------------------------------------------------------------------------
  // Palette
  // --------------------------------------------------------------------------

  reg('set_palette_color', 'Change the color (and optionally name) of a palette entry. All pixels using the index update visually.',
    { doc_id: zDoc, index: zIndex, hex: z.string(), name: z.string().optional(), render: zRender },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => edits.opSetPaletteColor(doc, { index: a.index, hex: a.hex, name: a.name }));
      save(doc);
      const c = doc.palette[a.index];
      const parts = [text(`Palette ${a.index} is now ${toHex(c)}${c.name ? ` "${c.name}"` : ''}.`)];
      if (a.render !== false) parts.push(png(chrome(renderThumb(doc, doc.activeFrame, 256))));
      return parts;
    });

  reg('add_palette_color', 'Append a color to the palette. Fails when the palette is full (64 entries).',
    { doc_id: zDoc, hex: z.string(), name: z.string().optional() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const index = withEdit(doc, () => edits.opAddPaletteColor(doc, { hex: a.hex, name: a.name }));
      save(doc);
      return [text(`Added ${toHex(doc.palette[index])} as palette index ${index}.`)];
    });

  reg('remove_palette_color', 'Delete a palette entry, remapping its pixels to remap_to. Higher indices shift down by one.',
    { doc_id: zDoc, index: zIndex, remap_to: zIndex.describe('Palette index existing pixels are remapped to'), render: zRender },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const remapped = withEdit(doc, () => edits.opRemovePaletteColor(doc, { index: a.index, remapTo: a.remap_to }));
      save(doc);
      const parts = [text(`Removed palette ${a.index}; ${remapped} pixel(s) remapped. Palette now has ${doc.palette.length} entries; indices above ${a.index} shifted down by 1.`)];
      if (a.render !== false) parts.push(png(chrome(renderThumb(doc, doc.activeFrame, 256))));
      return parts;
    });

  reg('swap_palette_indices', 'Swap two palette entries and all pixel references to them. The image looks unchanged.',
    { doc_id: zDoc, a: zIndex, b: zIndex },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => edits.opSwapPaletteIndices(doc, { a: a.a, b: a.b }));
      save(doc);
      return [text(`Swapped palette indices ${a.a} and ${a.b} (colors and pixels).`)];
    });

  reg('generate_ramp',
    'Append a shading ramp built around a base color (dark to light). Shadows hue-shift toward cool, highlights toward warm.',
    {
      doc_id: zDoc,
      base_hex: z.string(),
      steps: z.number().int().min(2).max(16),
      hue_shift: z.number().min(0).max(60).optional().describe('Degrees of hue rotation per step (default 12)'),
      name: z.string().optional().describe('Ramp tag and name prefix'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const r = withEdit(doc, () => edits.opGenerateRamp(doc, { baseHex: a.base_hex, steps: a.steps, hueShift: a.hue_shift, name: a.name }));
      save(doc);
      const swatches = doc.palette.slice(r.first, r.last + 1).map((c, i) => `${r.first + i}=${toHex(c)}`).join(' ');
      return [text(`Ramp '${r.name}' added at indices ${r.first}-${r.last}: ${swatches}`)];
    });

  reg('mix_palette_colors',
    'Blend two palette colors and store the result. The indexed-color way to make an in-between shade: t interpolates from color a (0) to color b (1). Appends a new entry by default, or overwrites into_index.',
    {
      doc_id: zDoc,
      a: zIndex, b: zIndex,
      t: z.number().min(0).max(1).optional().describe('Blend amount, 0=a .. 1=b (default 0.5)'),
      name: z.string().optional(),
      into_index: zIndex.optional().describe('Overwrite this existing entry instead of appending'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const index = withEdit(doc, () => edits.opMixPaletteColors(doc, { a: a.a, b: a.b, t: a.t, name: a.name, intoIndex: a.into_index }));
      save(doc);
      const c = doc.palette[index];
      return [text(`Mixed colors ${a.a} and ${a.b} (t=${a.t ?? 0.5}) -> palette ${index} ${toHex(c)}${c.name ? ` "${c.name}"` : ''}.`)];
    });

  reg('adjust_palette_color',
    'Nudge a palette color in HSL space: darken/lighten via lightness, shift saturation or hue. Saves the model from hand-computing hex. Edits in place (all pixels using it update), or appends a fresh variant with as_new.',
    {
      doc_id: zDoc,
      index: zIndex,
      lightness: z.number().min(-1).max(1).optional().describe('Add to lightness, -1..1 (negative darkens)'),
      saturation: z.number().min(-1).max(1).optional().describe('Add to saturation, -1..1'),
      hue: z.number().min(-360).max(360).optional().describe('Rotate hue, degrees'),
      as_new: z.boolean().optional().describe('Append a new entry instead of editing in place (default false)'),
      name: z.string().optional(),
      render: zRender,
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const index = withEdit(doc, () => edits.opAdjustPaletteColor(doc, { index: a.index, lightness: a.lightness, saturation: a.saturation, hue: a.hue, asNew: a.as_new, name: a.name }));
      save(doc);
      const c = doc.palette[index];
      const parts = [text(`${a.as_new ? `Added adjusted variant as palette ${index}` : `Palette ${index} adjusted`}: ${toHex(c)}${c.name ? ` "${c.name}"` : ''}.`)];
      if (a.render !== false) parts.push(png(chrome(renderThumb(doc, doc.activeFrame, 256))));
      return parts;
    });

  reg('replace_color', 'Replace every pixel of one palette index with another on a layer (palette untouched). Optionally restricted to a region.',
    { doc_id: zDoc, from_index: zIndex, to_index: zIndex, region: zRegion.optional(), layer: zLayer, frame: zFrame, render: zRender },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opReplaceColor(doc, { from: a.from_index, to: a.to_index, region: a.region, layer: a.layer, frame: a.frame }));
      save(doc);
      return editResponse(doc, 'replace_color', res, a);
    });

  // --------------------------------------------------------------------------
  // Drawing primitives
  // --------------------------------------------------------------------------

  reg('set_pixels', 'Set individual pixels to palette indices.',
    { ...editShape, pixels: z.array(z.object({ x: z.number().int(), y: z.number().int(), index: zIndex })).min(1) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opSetPixels(doc, { pixels: a.pixels, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'set_pixels', res, a);
    });

  reg('line', 'Draw a Bresenham line. no_doubles removes L-shaped double pixels for pixel-perfect diagonals.',
    {
      ...editShape,
      x1: z.number().int(), y1: z.number().int(), x2: z.number().int(), y2: z.number().int(),
      index: zIndex, no_doubles: z.boolean().optional(),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opLine(doc, { x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, index: a.index, noDoubles: a.no_doubles, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'line', res, a);
    });

  reg('rect', 'Draw a rectangle (outline or filled).',
    { ...editShape, x: z.number().int(), y: z.number().int(), w: z.number().int().min(1), h: z.number().int().min(1), index: zIndex, filled: z.boolean() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opRect(doc, { x: a.x, y: a.y, w: a.w, h: a.h, index: a.index, filled: a.filled, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'rect', res, a);
    });

  reg('ellipse', 'Draw an ellipse centered at (cx,cy) with radii rx,ry (outline or filled).',
    { ...editShape, cx: z.number().int(), cy: z.number().int(), rx: z.number().int().min(0), ry: z.number().int().min(0), index: zIndex, filled: z.boolean() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opEllipse(doc, { cx: a.cx, cy: a.cy, rx: a.rx, ry: a.ry, index: a.index, filled: a.filled, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'ellipse', res, a);
    });

  reg('flood_fill', 'Flood fill from a seed pixel. contiguous=false recolors every pixel that matches the seed color.',
    { ...editShape, x: z.number().int(), y: z.number().int(), index: zIndex, contiguous: z.boolean().optional().describe('Default true') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opFloodFill(doc, { x: a.x, y: a.y, index: a.index, contiguous: a.contiguous, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'flood_fill', res, a);
    });

  reg('outline', "Draw a 1px border around all non-transparent pixels of the layer (or region). 'outside' draws into transparent pixels; 'inside' onto the shape's edge.",
    { ...editShape, region: zRegion.optional(), index: zIndex, mode: z.enum(['outside', 'inside']) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opOutline(doc, { region: a.region, index: a.index, mode: a.mode, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'outline', res, a);
    });

  reg('paste_grid',
    "Bulk-write a region from grid text (one char per pixel, '.'=transparent, then 1-9, a-z, A-Z, '#', '@' for palette indices 1-63; rows top to bottom). The workhorse for blocking in shapes.",
    {
      ...editShape,
      x: z.number().int().describe('Left edge of where the grid lands'),
      y: z.number().int().describe('Top edge of where the grid lands'),
      grid_text: z.string().describe('Rows of palette-index characters, one line per row'),
      skip_transparent: z.boolean().optional().describe("Treat '.' as skip-pixel instead of write-transparent (default false)"),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opPasteGrid(doc, { x: a.x, y: a.y, gridText: a.grid_text, skipTransparent: a.skip_transparent, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'paste_grid', res, a, `(grid was ${res.w}x${res.h})`);
    });

  // --------------------------------------------------------------------------
  // Shading, texture, and import
  // --------------------------------------------------------------------------

  reg('shade',
    "Darken or lighten existing pixels. A pixel whose color is part of a ramp steps along that ramp; otherwise it snaps to the nearest palette color in that direction. mode 'ramp' only moves ramp colors, 'nearest' ignores ramps, 'auto' (default) does ramp-then-nearest. Operates on the whole layer unless a region is given.",
    {
      doc_id: zDoc,
      region: zRegion.optional(),
      direction: z.enum(['darker', 'lighter']),
      steps: z.number().int().min(1).max(16).optional().describe('How many shades to move (default 1)'),
      mode: z.enum(['ramp', 'nearest', 'auto']).optional().describe('Default auto'),
      layer: zLayer,
      frame: zFrame,
      render: zRender,
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opShade(doc, { region: a.region, direction: a.direction, steps: a.steps, mode: a.mode, layer: a.layer, frame: a.frame }));
      save(doc);
      const extra = res.skipped ? `${res.skipped} pixel(s) had no ${a.direction} shade available.` : '';
      return editResponse(doc, 'shade', res, a, extra);
    });

  reg('dither_gradient',
    'Fill a region with an ordered-dither gradient between two palette colors. The indexed-color way to blend a smooth-looking transition: from_index at one end, to_index at the other. axis horizontal/vertical/radial; pattern bayer (4x4, smoother) or checker (2x2, coarser). Either index may be 0 to fade to/from transparent.',
    {
      ...editShape,
      region: zRegion,
      from_index: zIndex, to_index: zIndex,
      axis: z.enum(['horizontal', 'vertical', 'radial']).optional().describe('Default horizontal'),
      pattern: z.enum(['bayer', 'checker']).optional().describe('Default bayer'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opDitherGradient(doc, { region: a.region, from: a.from_index, to: a.to_index, axis: a.axis, pattern: a.pattern, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'dither_gradient', res, a);
    });

  reg('scatter',
    'Randomly scatter pixels from a set of palette indices across a region, at the given coverage density (0-1). For grain and noise: stone, dirt, wood texture. Deterministic for a given seed, so the same call reproduces the same grain. weights biases which indices are picked.',
    {
      ...editShape,
      region: zRegion,
      indices: z.array(zIndex).min(1).describe('Palette indices to scatter (index 0 carves transparent holes)'),
      density: z.number().min(0).max(1).optional().describe('Fraction of region pixels to paint (default 0.5)'),
      seed: z.number().int().optional().describe('RNG seed for reproducibility (default 0)'),
      weights: z.array(z.number().min(0)).optional().describe('Relative pick weight per index (must match indices length)'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opScatter(doc, { region: a.region, indices: a.indices, density: a.density, seed: a.seed, weights: a.weights, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'scatter', res, a, `seed=${a.seed ?? 0}`);
    });

  reg('import_image',
    "Import an external PNG supplied as exactly one of png_base64 or path onto the canvas. Resamples to width x height (default native size), maps to the document palette ('document') or extends the palette with median-cut colors ('extend'), then writes it to a layer at (x,y). With as_stamp it is stored as a named stamp instead (place later with paste_stamp). Unlike open_document (new doc) this drops pixels into the current canvas.",
    {
      doc_id: zDoc,
      ...pngInputShape,
      x: z.number().int().optional().describe('Left edge to place at (default 0)'),
      y: z.number().int().optional().describe('Top edge to place at (default 0)'),
      width: z.number().int().min(1).max(256).optional().describe('Resample width (default native)'),
      height: z.number().int().min(1).max(256).optional().describe('Resample height (default native)'),
      palette: z.enum(['document', 'extend']).optional().describe("Default document; 'extend' appends extracted colors"),
      max_colors: z.number().int().min(2).max(32).optional().describe("extend mode: colors to extract (default 16)"),
      dither: z.enum(['none', 'ordered']).optional().describe('Default none'),
      layer: zLayer,
      frame: zFrame,
      as_stamp: z.string().optional().describe('Store as a named stamp instead of writing to a layer'),
      skip_transparent: z.boolean().optional().describe("Treat transparent source pixels as skip (default true)"),
      clip: zClip,
      render: zRender,
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const pngBytes = readPngInput(a);
      const res = withEdit(doc, () => edits.opImportImage(doc, {
        pngBytes,
        x: a.x, y: a.y, width: a.width, height: a.height,
        palette: a.palette, maxColors: a.max_colors, dither: a.dither,
        layer: a.layer, frame: a.frame, asStamp: a.as_stamp,
        skipTransparent: a.skip_transparent, clip: a.clip,
      }));
      save(doc);
      const ext = res.extended ? ` Palette extended by ${res.extended} color(s).` : '';
      if (res.asStamp) {
        return [text(`Imported ${res.w}x${res.h} image as stamp '${res.asStamp}'.${ext} Place it with paste_stamp.`)];
      }
      return editResponse(doc, 'import_image', res, a, `(image was ${res.w}x${res.h}).${ext}`);
    });

  // --------------------------------------------------------------------------
  // Region operations
  // --------------------------------------------------------------------------

  reg('copy_region', 'Copy a region into a named stamp for later paste_stamp.',
    { doc_id: zDoc, region: zRegion, name: z.string(), layer: zLayer, frame: zFrame },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = edits.opCopyRegion(doc, { region: a.region, name: a.name, cut: false, layer: a.layer, frame: a.frame });
      save(doc);
      return [text(`Stamp '${a.name}' stored (${res.stampW}x${res.stampH}).`)];
    });

  reg('cut_region', 'Copy a region into a named stamp and clear it from the layer.',
    { ...editShape, region: zRegion, name: z.string() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opCopyRegion(doc, { region: a.region, name: a.name, cut: true, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'cut_region', res, a, `Stamp '${a.name}' stored (${res.stampW}x${res.stampH}).`);
    });

  reg('paste_stamp', 'Paste a named stamp with optional flips and rotation. Transparent stamp pixels are skipped by default. Unlike other tools, paste_stamp ignores document symmetry by default: stamps are placed content, and mirroring would silently flip deliberate asymmetry.',
    {
      ...editShape,
      ignore_symmetry: z.boolean().optional().describe('Default TRUE for this tool. Pass false to mirror the paste across the symmetry axis (warns if the stamp content is asymmetric).'),
      name: z.string(),
      x: z.number().int(), y: z.number().int(),
      flip_h: z.boolean().optional(), flip_v: z.boolean().optional(),
      rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
      skip_transparent: z.boolean().optional().describe('Default true'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const ignoreSym = a.ignore_symmetry ?? true;
      const res = withEdit(doc, () => edits.opPasteStamp(doc, {
        name: a.name, x: a.x, y: a.y, flipH: a.flip_h, flipV: a.flip_v,
        rotate: a.rotate, skipTransparent: a.skip_transparent,
        ...editOpts(a), ignoreSymmetry: ignoreSym,
      }));
      save(doc);
      let extra = '';
      if (!ignoreSym && doc.symmetry !== 'none') {
        const stamp = doc.stamps.get(a.name);
        const t = stamp ? edits.transformStamp(stamp, a.flip_h ?? false, a.flip_v ?? false, a.rotate ?? 0) : null;
        /** @type {Array<'vertical' | 'horizontal'>} */
        const axes = [];
        if (doc.symmetry !== 'horizontal') axes.push('vertical');
        if (doc.symmetry !== 'vertical') axes.push('horizontal');
        if (t && axes.some((ax) => !edits.stampSymmetric(t, ax))) {
          extra = 'WARNING: symmetry mirrored an asymmetric stamp, so the mirror side received flipped content. If the asymmetry was deliberate (e.g. a light-source highlight), undo and paste with ignore_symmetry true (the default).';
        }
      }
      return editResponse(doc, 'paste_stamp', res, a, extra);
    });

  reg('copy_from_document',
    "Copy a region of pixels from another document into this one, lossless in palette-index space — the assembly tool for multi-agent fan-out: subagents draw parts in their own documents, then a parent composes them. Source colors map to identical destination palette entries where they exist; the rest are appended ('extend', default) or snapped to the perceptually nearest existing entry ('nearest'). Placed content: ignores symmetry by default, like paste_stamp.",
    {
      doc_id: zDoc.describe('Destination document id (receives the pixels and the undo step)'),
      from_doc_id: z.string().describe('Source document id (read-only; left unchanged)'),
      region: zRegion.optional().describe('Region in SOURCE coordinates (default: the whole source canvas)'),
      from_layer: z.string().optional().describe('Source layer id or name (default: flattened visible layers)'),
      from_frame: z.number().int().min(0).optional().describe('Source frame index (default: source active frame)'),
      x: z.number().int().optional().describe('Destination left edge (default 0)'),
      y: z.number().int().optional().describe('Destination top edge (default 0)'),
      palette: z.enum(['extend', 'nearest']).optional().describe("Unmatched source colors: 'extend' appends them (default), 'nearest' snaps to the closest existing entry"),
      layer: zLayer,
      frame: zFrame,
      skip_transparent: z.boolean().optional().describe('Skip transparent source pixels instead of writing them (default true)'),
      clip: zClip,
      ignore_symmetry: z.boolean().optional().describe('Default TRUE for this tool (placed content). Pass false to mirror the copy across the symmetry axis.'),
      render: zRender,
    },
    (a) => {
      const dst = fetchDoc(a.doc_id);
      const src = fetchDoc(a.from_doc_id);
      const srcFrame = resolveFrame(src, a.from_frame);
      const srcData = a.from_layer
        ? getCel(src, srcFrame, resolveLayer(src, a.from_layer).id)
        : flattenIndices(src, srcFrame);
      /** @type {Uint8Array | undefined} */
      let mask;
      let bbox = { x: 0, y: 0, w: src.width, h: src.height };
      if (a.region) ({ mask, bbox } = resolveRegion(src, a.region));

      const used = new Set();
      for (let yy = 0; yy < bbox.h; yy++) {
        for (let xx = 0; xx < bbox.w; xx++) {
          const si = (bbox.y + yy) * src.width + (bbox.x + xx);
          if (mask && !mask[si]) continue;
          used.add(srcData[si]);
        }
      }
      used.delete(0); // transparent maps to transparent in every palette

      // Source index -> destination index: exact RGBA match, else append
      // (extend) or perceptually nearest existing entry (nearest).
      const map = new Map([[0, 0]]);
      /** @type {import('./types.js').Color[]} */
      const toAppend = [];
      for (const si of used) {
        const c = src.palette[si];
        let di = dst.palette.findIndex((d, i) => i > 0 && d.r === c.r && d.g === c.g && d.b === c.b && d.a === c.a);
        if (di === -1) {
          if ((a.palette ?? 'extend') === 'extend') {
            di = dst.palette.length + toAppend.length;
            toAppend.push({ r: c.r, g: c.g, b: c.b, a: c.a, ...(c.name ? { name: c.name } : {}) });
          } else {
            let bestD = Infinity;
            di = 1;
            for (let i = 1; i < dst.palette.length; i++) {
              const d = deltaE(c, dst.palette[i]);
              if (d < bestD) { bestD = d; di = i; }
            }
          }
        }
        map.set(si, di);
      }
      check(
        dst.palette.length + toAppend.length <= MAX_PALETTE,
        `Copy needs ${toAppend.length} new color(s) but the destination palette has ${dst.palette.length} of ${MAX_PALETTE} entries. Use palette:'nearest' or remove unused destination colors first.`,
      );

      const skipT = a.skip_transparent ?? true;
      const dx = a.x ?? 0;
      const dy = a.y ?? 0;
      /** @type {import('./types.js').Write[]} */
      const writes = [];
      for (let yy = 0; yy < bbox.h; yy++) {
        for (let xx = 0; xx < bbox.w; xx++) {
          const si = (bbox.y + yy) * src.width + (bbox.x + xx);
          if (mask && !mask[si]) continue;
          const v = srcData[si];
          if (v === 0 && skipT) continue;
          writes.push({ x: dx + xx, y: dy + yy, index: map.get(v) ?? 0 });
        }
      }

      const res = withEdit(dst, () => {
        for (const c of toAppend) dst.palette.push(c);
        return edits.applyWrites(dst, resolveFrame(dst, a.frame), resolveLayer(dst, a.layer), writes, {
          clip: a.clip, ignoreSymmetry: a.ignore_symmetry ?? true,
        });
      });
      save(dst);
      const ext = toAppend.length ? ` Palette extended by ${toAppend.length} color(s) (now ${dst.palette.length}).` : '';
      return editResponse(dst, 'copy_from_document', res, a, `(from ${src.id}, ${bbox.w}x${bbox.h}).${ext}`);
    });

  reg('move_region', 'Move a region by (dx,dy), clearing its old location.',
    { ...editShape, region: zRegion, dx: z.number().int(), dy: z.number().int() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opMoveRegion(doc, { region: a.region, dx: a.dx, dy: a.dy, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'move_region', res, a);
    });

  reg('mirror_region', 'Mirror a region in place across its own bounding-box axis.',
    { ...editShape, region: zRegion, axis: z.enum(['vertical', 'horizontal']).describe('vertical flips left-right') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opMirrorRegion(doc, { region: a.region, axis: a.axis, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'mirror_region', res, a);
    });

  reg('shift_layer', 'Translate the whole layer by (dx,dy), optionally wrapping around the edges.',
    { doc_id: zDoc, layer: zLayer, frame: zFrame, dx: z.number().int(), dy: z.number().int(), wrap: z.boolean().optional(), render: zRender },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opShiftLayer(doc, { dx: a.dx, dy: a.dy, wrap: a.wrap, layer: a.layer, frame: a.frame }));
      save(doc);
      return editResponse(doc, 'shift_layer', res, a);
    });

  reg('clear_region', 'Set every pixel in a region to transparent.',
    { ...editShape, region: zRegion },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opClearRegion(doc, { region: a.region, ...editOpts(a) }));
      save(doc);
      return editResponse(doc, 'clear_region', res, a);
    });

  reg('save_selection', 'Store a named selection that region parameters can reference later.',
    { doc_id: zDoc, name: z.string(), region: zRegion },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const { mask, bbox } = resolveRegion(doc, a.region);
      doc.selections.set(a.name, mask);
      save(doc);
      return [text(`Selection '${a.name}' saved (bbox ${bbox.x},${bbox.y} ${bbox.w}x${bbox.h}).`)];
    });

  // --------------------------------------------------------------------------
  // Layers
  // --------------------------------------------------------------------------

  reg('add_layer', 'Add a new transparent layer (becomes the active layer).',
    { doc_id: zDoc, name: z.string(), index: z.number().int().min(0).optional().describe('Insert position, 0=bottom (default: top)') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const layer = withEdit(doc, () => edits.opAddLayer(doc, { name: a.name, index: a.index }));
      save(doc);
      return [text(`Added layer ${layer.id} "${layer.name}" (now active). Layers bottom to top: ${doc.layers.map((l) => l.name).join(', ')}.`)];
    });

  reg('remove_layer', 'Delete a layer and its pixels on every frame.',
    { doc_id: zDoc, layer: z.string().describe('Layer id or name') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const layer = withEdit(doc, () => edits.opRemoveLayer(doc, { layer: a.layer }));
      save(doc);
      return [text(`Removed layer ${layer.id} "${layer.name}". Active layer is ${doc.activeLayerId}.`)];
    });

  reg('rename_layer', 'Rename a layer.',
    { doc_id: zDoc, layer: z.string(), name: z.string() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const layer = resolveLayer(doc, a.layer);
      withEdit(doc, () => { layer.name = a.name; });
      save(doc);
      return [text(`Layer ${layer.id} renamed to "${a.name}".`)];
    });

  reg('reorder_layer', 'Move a layer to a new position in the stack (0 = bottom).',
    { doc_id: zDoc, layer: z.string(), to: z.number().int().min(0) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const layer = withEdit(doc, () => edits.opReorderLayer(doc, { layer: a.layer, to: a.to }));
      save(doc);
      return [text(`Layer "${layer.name}" moved. Bottom to top: ${doc.layers.map((l) => l.name).join(', ')}.`)];
    });

  reg('set_layer_visibility', 'Show or hide a layer.',
    { doc_id: zDoc, layer: z.string(), visible: z.boolean() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const layer = resolveLayer(doc, a.layer);
      withEdit(doc, () => { layer.visible = a.visible; });
      save(doc);
      return [text(`Layer "${layer.name}" is now ${a.visible ? 'visible' : 'hidden'}.`)];
    });

  reg('set_layer_lock', 'Lock or unlock a layer against edits.',
    { doc_id: zDoc, layer: z.string(), locked: z.boolean() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const layer = resolveLayer(doc, a.layer);
      withEdit(doc, () => { layer.locked = a.locked; });
      save(doc);
      return [text(`Layer "${layer.name}" is now ${a.locked ? 'locked' : 'unlocked'}.`)];
    });

  reg('merge_down', 'Merge a layer into the one below it. Non-transparent top pixels replace bottom pixels; partial layer opacity is discarded.',
    { doc_id: zDoc, layer: zLayer },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const r = withEdit(doc, () => edits.opMergeDown(doc, { layer: a.layer }));
      save(doc);
      return [text(`Merged "${r.merged.name}" into "${r.into.name}".`)];
    });

  // --------------------------------------------------------------------------
  // Viewing and rendering
  // --------------------------------------------------------------------------

  reg('view',
    'Render the canvas (or a region) as a PNG. The primary perception tool: call it after every couple of edits.',
    {
      doc_id: zDoc,
      region: zRect.optional(),
      scale: z.number().int().min(1).optional().describe('Default: longer side scaled to 320-640px'),
      grid_overlay: z.boolean().optional().describe('Pixel grid lines (default false)'),
      coords: z.boolean().optional().describe('Coordinate rulers (default true)'),
      layers: z.array(z.string()).optional().describe('Render only these layers (ids or names), even if hidden'),
      frame: zFrame,
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const frameIndex = resolveFrame(doc, a.frame);
      if (a.region) {
        check(
          a.region.x >= 0 && a.region.y >= 0 && a.region.x + a.region.w <= doc.width && a.region.y + a.region.h <= doc.height,
          `Region (${a.region.x},${a.region.y} ${a.region.w}x${a.region.h}) extends outside the ${doc.width}x${doc.height} canvas.`,
        );
      }
      const layerIds = a.layers?.map((/** @type {string} */ l) => resolveLayer(doc, l).id);
      const { img, scale, warning } = renderView(doc, {
        frameIndex, region: a.region, scale: a.scale, grid: a.grid_overlay, coords: a.coords, layerIds,
      });
      return [
        text(`frame ${frameIndex} at ${scale}x${a.region ? `, region (${a.region.x},${a.region.y} ${a.region.w}x${a.region.h})` : ''}${warning ? ` — ${warning}` : ''}`),
        png(img),
      ];
    });

  reg('view_text',
    `Read pixels as grid text (max ${MAX_GRID_TEXT}x${MAX_GRID_TEXT}; use view_window or a region for bigger canvases).`,
    {
      doc_id: zDoc,
      region: zRect.optional(),
      layer: z.string().optional().describe('Single layer to read (default: flattened visible layers)'),
      frame: zFrame,
      coords: z.boolean().optional().describe('Coordinate prefixes/ruler (default: on for width >= 24)'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const frameIndex = resolveFrame(doc, a.frame);
      const r = a.region ?? { x: 0, y: 0, w: doc.width, h: doc.height };
      check(
        r.x >= 0 && r.y >= 0 && r.x + r.w <= doc.width && r.y + r.h <= doc.height,
        `Region (${r.x},${r.y} ${r.w}x${r.h}) extends outside the ${doc.width}x${doc.height} canvas.`,
      );
      check(
        r.w <= MAX_GRID_TEXT && r.h <= MAX_GRID_TEXT,
        `Grid text for ${r.w}x${r.h} would exceed the ${MAX_GRID_TEXT}x${MAX_GRID_TEXT} cap and waste context. Use view_window or request a smaller region.`,
      );
      const source = a.layer
        ? getCel(doc, frameIndex, resolveLayer(doc, a.layer).id)
        : flattenIndices(doc, frameIndex);
      const data = new Uint8Array(r.w * r.h);
      for (let y = 0; y < r.h; y++) {
        for (let x = 0; x < r.w; x++) {
          data[y * r.w + x] = source[(r.y + y) * doc.width + (r.x + x)];
        }
      }
      return [text(encodeGrid({ data, w: r.w, h: r.h, palette: doc.palette, ox: r.x, oy: r.y, coords: a.coords }))];
    });

  reg('view_diff', 'Compare the current state against a checkpoint: before, after, and changed-pixels panels.',
    { doc_id: zDoc, since: z.string().describe('Checkpoint label') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const before = getCheckpoint(doc, a.since);
      const beforeFlat = flattenIndices(before, Math.min(doc.activeFrame, before.frames.length - 1));
      const afterFlat = flattenIndices(doc, doc.activeFrame);
      let changed = 0;
      if (before.width === doc.width && before.height === doc.height) {
        for (let i = 0; i < afterFlat.length; i++) if (afterFlat[i] !== beforeFlat[i]) changed++;
      } else {
        changed = -1;
      }
      const desc = changed >= 0
        ? `${changed} pixel(s) differ from checkpoint '${a.since}'.`
        : `Canvas was resized since checkpoint '${a.since}' (${before.width}x${before.height} -> ${doc.width}x${doc.height}).`;
      return [
        text(`${desc} Panels: before | after | changes in red.`),
        png(renderDiff(before, doc, doc.activeFrame)),
      ];
    });

  reg('view_window',
    'Zoomed view of a 16 or 32 px window plus a whole-canvas thumbnail with the window marked. The intended workflow for 64px+ canvases.',
    { doc_id: zDoc, cx: z.number().int(), cy: z.number().int(), size: z.union([z.literal(16), z.literal(32)]), frame: zFrame },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const frameIndex = resolveFrame(doc, a.frame);
      const { img, window } = renderWindow(doc, frameIndex, a.cx, a.cy, a.size);
      return [
        text(`Window (${window.x},${window.y} ${window.w}x${window.h}) at ${a.size === 16 ? 32 : 16}x zoom; thumbnail marks the window in red.`),
        png(img),
      ];
    });

  reg('view_tiled',
    'Render the canvas repeated reps x reps so tiling seams are visible, with the tile boundaries marked in faint red. The perception tool for seamless textures — a tile only reads as seamless when you see it tiled. Pairs with set_tile_mode and the tile_seams lint rule.',
    {
      doc_id: zDoc,
      reps: z.union([z.literal(2), z.literal(3)]).optional().describe('Repetitions per side (default 2)'),
      scale: z.number().int().min(1).optional().describe('Default: tiled image longer side scaled to ~320-640px'),
      frame: zFrame,
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const frameIndex = resolveFrame(doc, a.frame);
      const reps = a.reps ?? 2;
      const { img, scale, warning } = renderTiled(doc, frameIndex, reps, a.scale);
      return [
        text(`Tiled ${reps}x${reps} at ${scale}x (tile=${doc.tileMode}); boundaries marked in red.${warning ? ` ${warning}` : ''}`),
        png(img),
      ];
    });

  // --------------------------------------------------------------------------
  // References
  // --------------------------------------------------------------------------

  reg('load_reference', 'Store a reference PNG supplied as exactly one of png_base64 or path under an id for quantizing or side-by-side viewing.',
    { ref_id: z.string(), ...pngInputShape },
    (a) => {
      const bytes = readPngInput(a);
      const { w, h, rgba } = decodePng(bytes);
      store.refs.set(a.ref_id, { w, h, rgba });
      if (dataDir) saveReference(dataDir, a.ref_id, bytes);
      return [text(`Reference '${a.ref_id}' loaded (${w}x${h}).`)];
    });

  reg('quantize_reference',
    "Downsample a reference to the given size and map it to the document palette ('document') or to a fresh median-cut palette appended to the document ('auto'). Optionally write the result into a layer.",
    {
      doc_id: zDoc,
      ref_id: z.string(),
      width: z.number().int().min(1).max(256),
      height: z.number().int().min(1).max(256),
      palette: z.enum(['document', 'auto']).optional().describe('Default: document'),
      max_colors: z.number().int().min(2).max(32).optional().describe('auto mode: colors to extract (default 16)'),
      dither: z.enum(['none', 'ordered']).optional().describe('Default: none'),
      to_layer: z.string().optional().describe('Layer id or name to write the result into (size must match the canvas)'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const ref = must(store.refs.get(a.ref_id),
        `No reference '${a.ref_id}'. References: ${[...store.refs.keys()].join(', ') || '(none)'}. Use load_reference first.`);
      if (a.to_layer) {
        check(a.width === doc.width && a.height === doc.height,
          `to_layer requires the quantize size to match the ${doc.width}x${doc.height} canvas; got ${a.width}x${a.height}.`);
      }
      const small = boxResample(ref.rgba, ref.w, ref.h, a.width, a.height);
      const result = withEdit(doc, () => {
        if ((a.palette ?? 'document') === 'auto') {
          const colors = medianCut(small, a.max_colors ?? 16);
          check(doc.palette.length + colors.length <= 64,
            `auto would add ${colors.length} colors but the palette has ${doc.palette.length} of 64 entries. Lower max_colors or use palette:'document'.`);
          for (const [r, g, b] of colors) doc.palette.push({ r, g, b, a: 255 });
        }
        const indices = mapToPalette(small, a.width, a.height, doc.palette, { dither: a.dither });
        if (a.to_layer) {
          const layer = resolveLayer(doc, a.to_layer);
          const writes = [];
          for (let y = 0; y < a.height; y++) {
            for (let x = 0; x < a.width; x++) {
              writes.push({ x, y, index: indices[y * a.width + x] });
            }
          }
          edits.applyWrites(doc, resolveFrame(doc, undefined), layer, writes, { ignoreSymmetry: true });
        }
        return indices;
      });
      save(doc);
      const parts = [];
      if (a.width <= MAX_GRID_TEXT && a.height <= MAX_GRID_TEXT) {
        parts.push(text(encodeGrid({ data: result, w: a.width, h: a.height, palette: doc.palette })));
      } else {
        parts.push(text(`Quantized ${a.width}x${a.height} (too large for grid text).`));
      }
      const { scale } = clampScale(Math.max(1, Math.floor(320 / Math.max(a.width, a.height))), a.width, a.height);
      parts.push(png(chrome(scaleNearest(checkerUnder(imgFromIndices(result, a.width, a.height, doc.palette)), scale))));
      if (a.to_layer) parts.push(text(`Written to layer '${a.to_layer}'.`));
      return parts;
    });

  reg('view_reference', 'Render a reference image, optionally beside the current canvas at matched display size.',
    { ref_id: z.string(), beside_canvas: z.boolean().optional(), doc_id: z.string().optional().describe('Required when beside_canvas is true'), frame: zFrame },
    (a) => {
      const ref = must(store.refs.get(a.ref_id),
        `No reference '${a.ref_id}'. References: ${[...store.refs.keys()].join(', ') || '(none)'}.`);
      /** @type {Doc | undefined} */
      let doc;
      if (a.beside_canvas) {
        check(a.doc_id !== undefined, 'beside_canvas needs a doc_id to render next to.');
        doc = fetchDoc(a.doc_id);
      }
      return [
        text(`Reference '${a.ref_id}' (${ref.w}x${ref.h})${doc ? ' beside the canvas' : ''}.`),
        png(renderReference(ref, doc, doc ? resolveFrame(doc, a.frame) : 0)),
      ];
    });

  // --------------------------------------------------------------------------
  // Animation
  // --------------------------------------------------------------------------

  reg('add_frame', 'Append a frame (optionally duplicating an existing one). The new frame becomes active.',
    { doc_id: zDoc, duplicate_from: z.number().int().min(0).optional(), duration_ms: z.number().int().min(20).max(65535).optional().describe('Default 100, or copied from the duplicated frame') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const r = withEdit(doc, () => edits.opAddFrame(doc, { duplicateFrom: a.duplicate_from, durationMs: a.duration_ms }));
      save(doc);
      return [text(`Added frame ${r.index} (${r.frame.durationMs}ms${a.duplicate_from !== undefined ? `, duplicated from frame ${a.duplicate_from}` : ''}). It is now active.`)];
    });

  reg('remove_frame', 'Delete a frame.',
    { doc_id: zDoc, frame: z.number().int().min(0) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => edits.opRemoveFrame(doc, { frame: a.frame }));
      save(doc);
      return [text(`Removed frame ${a.frame}. ${doc.frames.length} frame(s) remain; active frame is ${doc.activeFrame}.`)];
    });

  reg('reorder_frame', 'Move a frame to a new position on the timeline.',
    { doc_id: zDoc, from: z.number().int().min(0), to: z.number().int().min(0) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => edits.opReorderFrame(doc, { from: a.from, to: a.to }));
      save(doc);
      return [text(`Frame moved from ${a.from} to ${a.to}.`)];
    });

  reg('set_frame_duration', 'Set how long a frame displays (ms).',
    { doc_id: zDoc, frame: z.number().int().min(0), duration_ms: z.number().int().min(20).max(65535) },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      withEdit(doc, () => edits.opSetFrameDuration(doc, { frame: a.frame, durationMs: a.duration_ms }));
      save(doc);
      return [text(`Frame ${a.frame} duration set to ${a.duration_ms}ms.`)];
    });

  reg('copy_cel', "Copy one layer's pixels from one frame to another.",
    { doc_id: zDoc, from_frame: z.number().int().min(0), to_frame: z.number().int().min(0), layer: zLayer },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const res = withEdit(doc, () => edits.opCopyCel(doc, { fromFrame: a.from_frame, toFrame: a.to_frame, layer: a.layer }));
      save(doc);
      return [text(`Copied cel from frame ${a.from_frame} to ${a.to_frame}; ${res.changed} pixel(s) changed.`)];
    });

  reg('view_frames', 'Render frames as a horizontal strip. With onion, each frame shows the previous frame at 40% opacity beneath it. This (plus per-frame view) is the perception tool for animation — use it to verify motion, not preview_gif.',
    { doc_id: zDoc, frames: z.array(z.number().int().min(0)).optional().describe('Default: all frames'), onion: z.boolean().optional() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const frames = a.frames ?? doc.frames.map((/** @type {unknown} */ _, /** @type {number} */ i) => i);
      for (const f of frames) resolveFrame(doc, f);
      return [
        text(`Frames left to right: ${frames.join(', ')}${a.onion ? ' (onion skin under each)' : ''}.`),
        png(renderStrip(doc, frames, a.onion ?? false)),
      ];
    });

  reg('preview_gif', 'Render the animation as a GIF (on checkerboard background). Human-facing output only: most clients show a GIF as a single still in model context, so it verifies nothing — use view_frames to check motion.',
    { doc_id: zDoc, scale: z.number().int().min(1).optional().describe('Default 4'), loop: z.boolean().optional().describe('Default true') },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const { scale } = clampScale(a.scale ?? 4, doc.width, doc.height);
      const frames = doc.frames.map((/** @type {unknown} */ _, /** @type {number} */ i) =>
        scaleNearest(checkerUnder(compositeDoc(doc, i)), scale));
      const bytes = encodeGif(frames, doc.frames.map((f) => f.durationMs), { loop: a.loop ?? true });
      return [
        text(`Animation preview: ${doc.frames.length} frame(s) at ${scale}x.`),
        { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: 'image/gif' },
      ];
    });

  // --------------------------------------------------------------------------
  // Lint
  // --------------------------------------------------------------------------

  reg('lint',
    `Run pixel-art quality checks and return findings with a render circling them. Rules: ${ALL_RULES.join(', ')}. Findings are advisory; nothing is auto-fixed.`,
    {
      doc_id: zDoc,
      region: zRegion.optional(),
      rules: z.array(z.string()).optional().describe('Subset of rules to run (default: all)'),
      frame: zFrame,
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      const frameIndex = resolveFrame(doc, a.frame);
      const mask = a.region ? resolveRegion(doc, a.region).mask : undefined;
      const { findings, waived } = runLint(doc, { frameIndex, mask, rules: a.rules });
      const waivedNote = waived ? ` ${waived} finding(s) suppressed by waivers.` : '';
      if (findings.length === 0) return [text(`lint: no findings.${waivedNote}`)];
      const warn = findings.filter((f) => f.severity === 'warning').length;
      const lines = [
        `lint: ${findings.length} finding(s) (${warn} warning, ${findings.length - warn} info).${waivedNote}`,
        ...findings.map((f) => `[${f.severity}] ${f.rule}: ${f.message} Fix: ${f.fix}`),
      ];
      return [text(lines.join('\n')), png(renderLint(doc, frameIndex, findings))];
    });

  reg('lint_waive',
    'Persistently waive lint findings so they stay waived on every future pass (reported only as a count). Scope to a region to waive only there; omit the region to waive the whole rule.',
    {
      doc_id: zDoc,
      rule: z.string().describe(`Rule to waive, one of: ${ALL_RULES.join(', ')}`),
      region: zRegion.optional(),
      note: z.string().optional().describe('Why this is waived (shown in describe)'),
    },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      check(ALL_RULES.includes(a.rule), `Unknown lint rule '${a.rule}'. Rules: ${ALL_RULES.join(', ')}.`);
      const mask = a.region ? resolveRegion(doc, a.region).mask : undefined;
      const id = doc.nextWaiverId++;
      doc.waivers.push({ id, rule: a.rule, ...(mask ? { mask } : {}), ...(a.note ? { note: a.note } : {}) });
      save(doc);
      return [text(`Waiver #${id} added: ${a.rule}${a.region ? ' (region-scoped)' : ' (rule-wide)'}${a.note ? ` — ${a.note}` : ''}. Remove with lint_unwaive.`)];
    });

  reg('lint_unwaive', 'Remove a lint waiver by id, or all waivers for the document when no id is given.',
    { doc_id: zDoc, waiver_id: z.number().int().optional() },
    (a) => {
      const doc = fetchDoc(a.doc_id);
      if (a.waiver_id === undefined) {
        const n = doc.waivers.length;
        doc.waivers = [];
        save(doc);
        return [text(`Removed all ${n} waiver(s).`)];
      }
      const idx = doc.waivers.findIndex((wv) => wv.id === a.waiver_id);
      check(idx !== -1, `No waiver #${a.waiver_id}. Active: ${doc.waivers.map((wv) => `#${wv.id} ${wv.rule}`).join(', ') || '(none)'}.`);
      doc.waivers.splice(idx, 1);
      save(doc);
      return [text(`Removed waiver #${a.waiver_id}.`)];
    });

  return { server, store };
}
