import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PNG } from 'pngjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/server.js';

/** @param {number} w @param {number} h @param {[number,number,number]} rgb @returns {string} base64 PNG */
function solidPngB64(w, h, [r, g, b]) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) png.data.set([r, g, b, 255], i * 4);
  return PNG.sync.write(png).toString('base64');
}

/** @param {Parameters<typeof buildServer>[0]} [opts] @returns {Promise<{client: Client}>} */
async function connect(opts) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = buildServer(opts); // in-memory only unless opts.dataDir is set
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client };
}

/** @param {number} w @param {number} h @param {[number,number,number][]} cols @returns {string} base64 PNG, cols laid left to right */
function stripePngB64(w, h, cols) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = cols[Math.min(cols.length - 1, Math.floor((x / w) * cols.length))];
      png.data.set([r, g, b, 255], (y * w + x) * 4);
    }
  }
  return PNG.sync.write(png).toString('base64');
}

/** @param {any} result @returns {string} */
function textOf(result) {
  return result.content.filter((/** @type {any} */ c) => c.type === 'text').map((/** @type {any} */ c) => c.text).join('\n');
}

/** @param {any} result */
function hasImage(result) {
  return result.content.some((/** @type {any} */ c) => c.type === 'image' && c.data.length > 0);
}

test('end to end: create, draw, view, lint, animate, export', async () => {
  const { client } = await connect();

  const tools = await client.listTools();
  assert.ok(tools.tools.length >= 45, `expected 45+ tools, got ${tools.tools.length}`);

  const created = await client.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: ['#f8e030', '#202020'] },
  });
  const docId = /doc-[0-9a-z]+/.exec(textOf(created))?.[0];
  assert.ok(docId, 'create_document should return a doc id');

  // Block in a smiley with paste_grid and check the edit response.
  const paste = await client.callTool({
    name: 'paste_grid',
    arguments: {
      doc_id: docId,
      x: 0, y: 0,
      grid_text: '.111111.\n11111111\n11211211\n11111111\n12111121\n11222211\n11111111\n.111111.',
    },
  });
  assert.equal(paste.isError, undefined);
  assert.match(textOf(paste), /60 pixels changed/);
  assert.ok(hasImage(paste), 'edit responses include a render');

  // Grid text round-trip via view_text.
  const viewText = await client.callTool({ name: 'view_text', arguments: { doc_id: docId } });
  assert.match(textOf(viewText), /grid 8x8 palette=3/);
  assert.match(textOf(viewText), /11211211/);

  // view returns an image.
  const view = await client.callTool({ name: 'view', arguments: { doc_id: docId, grid_overlay: true } });
  assert.ok(hasImage(view));

  // Errors come back as actionable text with isError.
  const bad = await client.callTool({
    name: 'set_pixels',
    arguments: { doc_id: docId, pixels: [{ x: 99, y: 0, index: 1 }] },
  });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /out of bounds/);

  // Checkpoint, edit, diff.
  await client.callTool({ name: 'checkpoint', arguments: { doc_id: docId, label: 'smiley' } });
  await client.callTool({
    name: 'set_pixels',
    arguments: { doc_id: docId, pixels: [{ x: 0, y: 0, index: 2 }] },
  });
  const diff = await client.callTool({ name: 'view_diff', arguments: { doc_id: docId, since: 'smiley' } });
  assert.match(textOf(diff), /1 pixel\(s\) differ/);
  assert.ok(hasImage(diff));

  // Undo restores.
  const undone = await client.callTool({ name: 'undo', arguments: { doc_id: docId } });
  assert.match(textOf(undone), /Undid 1 step/);

  // Lint the smiley (it has black orphan-ish dots, so just verify it runs).
  const lint = await client.callTool({ name: 'lint', arguments: { doc_id: docId } });
  assert.equal(lint.isError, undefined);

  // Animation: add frame, strip view, gif preview.
  await client.callTool({ name: 'add_frame', arguments: { doc_id: docId, duplicate_from: 0 } });
  const strip = await client.callTool({ name: 'view_frames', arguments: { doc_id: docId, onion: true } });
  assert.ok(hasImage(strip));
  const gif = await client.callTool({ name: 'preview_gif', arguments: { doc_id: docId } });
  const gifContent = /** @type {any[]} */ (gif.content);
  assert.ok(gifContent.some((c) => c.type === 'image' && c.mimeType === 'image/gif'));

  // Exports write real files and return the path -- no image in context.
  const pngExport = await client.callTool({ name: 'export', arguments: { doc_id: docId, format: 'png', scale: 8 } });
  assert.ok(!hasImage(pngExport), 'export is delivery, not perception');
  const pngPath = /to (.+\.png) \(/.exec(textOf(pngExport))?.[1];
  assert.ok(pngPath && fs.existsSync(pngPath), `exported file should exist: ${pngPath}`);
  assert.deepEqual([...fs.readFileSync(pngPath).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const ase = await client.callTool({
    name: 'export',
    arguments: { doc_id: docId, format: 'aseprite_json', return_base64: true },
  });
  const asePath = /to (.+\.json) \(/.exec(textOf(ase))?.[1];
  assert.ok(asePath && fs.existsSync(asePath));
  assert.ok('frames' in JSON.parse(fs.readFileSync(asePath, 'utf8')));
  const aseB64 = /** @type {any[]} */ (ase.content)[1]?.text;
  assert.match(Buffer.from(aseB64, 'base64').toString('utf8'), /"frames"/);

  // Lint waivers persist across passes (the fresh color is unused, so the rule fires).
  await client.callTool({ name: 'add_palette_color', arguments: { doc_id: docId, hex: '#123456' } });
  const lint1 = await client.callTool({ name: 'lint', arguments: { doc_id: docId, rules: ['unused_colors'] } });
  assert.match(textOf(lint1), /unused_colors/);
  await client.callTool({ name: 'lint_waive', arguments: { doc_id: docId, rule: 'unused_colors', note: 'palette reserved for shading' } });
  const lint2 = await client.callTool({ name: 'lint', arguments: { doc_id: docId, rules: ['unused_colors'] } });
  assert.match(textOf(lint2), /no findings/);
  assert.match(textOf(lint2), /suppressed by waivers/);
  await client.callTool({ name: 'lint_unwaive', arguments: { doc_id: docId } });
  const lint3 = await client.callTool({ name: 'lint', arguments: { doc_id: docId, rules: ['unused_colors'] } });
  assert.match(textOf(lint3), /unused_colors/);

  // describe + list_documents.
  const desc = await client.callTool({ name: 'describe', arguments: { doc_id: docId } });
  assert.match(textOf(desc), /palette \(4\)/);
  const list = await client.callTool({ name: 'list_documents', arguments: {} });
  assert.match(textOf(list), new RegExp(docId));
});

test('symmetry mode mirrors drawing through the tool layer', async () => {
  const { client } = await connect();
  const created = await client.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: ['#ff0000'] },
  });
  const docId = /doc-[0-9a-z]+/.exec(textOf(created))?.[0];
  await client.callTool({ name: 'set_symmetry', arguments: { doc_id: docId, mode: 'vertical' } });
  await client.callTool({
    name: 'set_pixels',
    arguments: { doc_id: docId, pixels: [{ x: 0, y: 0, index: 1 }] },
  });
  const viewText = await client.callTool({ name: 'view_text', arguments: { doc_id: docId } });
  assert.match(textOf(viewText), /1\.{6}1/);
});

test('paste_stamp ignores symmetry by default and warns when opted in', async () => {
  const { client } = await connect();
  const created = await client.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: ['#ff0000', '#00ff00'] },
  });
  const docId = /doc-[0-9a-z]+/.exec(textOf(created))?.[0];
  // Asymmetric 2x1 stamp (a "highlight").
  await client.callTool({
    name: 'set_pixels',
    arguments: { doc_id: docId, pixels: [{ x: 0, y: 0, index: 1 }, { x: 1, y: 0, index: 2 }] },
  });
  await client.callTool({
    name: 'copy_region',
    arguments: { doc_id: docId, region: { rect: { x: 0, y: 0, w: 2, h: 1 } }, name: 'hl' },
  });
  await client.callTool({ name: 'clear_region', arguments: { doc_id: docId, region: { rect: { x: 0, y: 0, w: 2, h: 1 } } } });
  await client.callTool({ name: 'set_symmetry', arguments: { doc_id: docId, mode: 'vertical' } });

  // Default: placed once, mirror side untouched.
  const safe = await client.callTool({ name: 'paste_stamp', arguments: { doc_id: docId, name: 'hl', x: 1, y: 3 } });
  assert.equal(safe.isError, undefined);
  assert.doesNotMatch(textOf(safe), /WARNING/);
  const rowAfter = await client.callTool({ name: 'view_text', arguments: { doc_id: docId, region: { x: 0, y: 3, w: 8, h: 1 } } });
  assert.match(textOf(rowAfter), /\.12\.{5}/); // no mirrored copy on the right

  // Opting into mirroring an asymmetric stamp warns.
  const mirrored = await client.callTool({
    name: 'paste_stamp',
    arguments: { doc_id: docId, name: 'hl', x: 1, y: 5, ignore_symmetry: false },
  });
  assert.match(textOf(mirrored), /WARNING: symmetry mirrored an asymmetric stamp/);
});

test('texture, shading, tiling, and import tools work end to end', async () => {
  const { client } = await connect();
  const created = await client.callTool({
    name: 'create_document',
    arguments: { width: 16, height: 16, palette: ['#3a2a1a', '#6a4a2a'] },
  });
  const docId = /doc-[0-9a-z]+/.exec(textOf(created))?.[0];
  assert.ok(docId);

  // A shading ramp, then darken pixels painted with a ramp color.
  const ramp = await client.callTool({
    name: 'generate_ramp',
    arguments: { doc_id: docId, base_hex: '#8a6a3a', steps: 5, name: 'wood' },
  });
  const first = Number(/indices (\d+)-/.exec(textOf(ramp))?.[1]);
  assert.ok(Number.isInteger(first));
  await client.callTool({
    name: 'rect',
    arguments: { doc_id: docId, x: 0, y: 0, w: 16, h: 16, index: first + 2, filled: true, render: false },
  });
  const shaded = await client.callTool({
    name: 'shade',
    arguments: { doc_id: docId, direction: 'darker', steps: 1 },
  });
  assert.equal(shaded.isError, undefined);
  assert.match(textOf(shaded), /shade: \d+ pixels changed/);

  // Palette blend + HSL nudge.
  const mixed = await client.callTool({
    name: 'mix_palette_colors',
    arguments: { doc_id: docId, a: 1, b: 2, t: 0.5, name: 'blend' },
  });
  assert.match(textOf(mixed), /Mixed colors 1 and 2/);
  const adjusted = await client.callTool({
    name: 'adjust_palette_color',
    arguments: { doc_id: docId, index: 1, lightness: -0.1 },
  });
  assert.match(textOf(adjusted), /Palette 1 adjusted/);

  // Dither gradient + seeded scatter for grain.
  const grad = await client.callTool({
    name: 'dither_gradient',
    arguments: { doc_id: docId, region: { rect: { x: 0, y: 0, w: 16, h: 8 } }, from_index: 1, to_index: 2, axis: 'vertical' },
  });
  assert.equal(grad.isError, undefined);
  const scattered = await client.callTool({
    name: 'scatter',
    arguments: { doc_id: docId, region: { rect: { x: 0, y: 8, w: 16, h: 8 } }, indices: [1, 2], density: 0.4, seed: 7 },
  });
  assert.equal(scattered.isError, undefined);
  assert.match(textOf(scattered), /seed=7/);

  // Tiling: set mode, render tiled, lint seams.
  const tm = await client.callTool({ name: 'set_tile_mode', arguments: { doc_id: docId, mode: 'both' } });
  assert.match(textOf(tm), /Tile mode set to both/);
  const tiled = await client.callTool({ name: 'view_tiled', arguments: { doc_id: docId, reps: 2 } });
  assert.ok(hasImage(tiled));
  assert.match(textOf(tiled), /Tiled 2x2/);
  const seamLint = await client.callTool({ name: 'lint', arguments: { doc_id: docId, rules: ['tile_seams'] } });
  assert.equal(seamLint.isError, undefined);

  // Wrap-aware drawing: a pixel off the right edge lands on the left.
  await client.callTool({
    name: 'set_pixels',
    arguments: { doc_id: docId, pixels: [{ x: 16, y: 0, index: 1 }], render: false },
  });
  const wrapped = await client.callTool({ name: 'view_text', arguments: { doc_id: docId, region: { x: 0, y: 0, w: 1, h: 1 } } });
  assert.match(textOf(wrapped), /grid 1x1/);

  // Import an external PNG onto the canvas and as a stamp.
  const imp = await client.callTool({
    name: 'import_image',
    arguments: { doc_id: docId, png_base64: solidPngB64(4, 4, [10, 200, 90]), x: 2, y: 2, palette: 'extend' },
  });
  assert.equal(imp.isError, undefined);
  assert.match(textOf(imp), /Palette extended/);
  const stamped = await client.callTool({
    name: 'import_image',
    arguments: { doc_id: docId, png_base64: solidPngB64(3, 3, [200, 10, 10]), as_stamp: 'imported' },
  });
  assert.match(textOf(stamped), /as stamp 'imported'/);

  const desc = await client.callTool({ name: 'describe', arguments: { doc_id: docId } });
  assert.match(textOf(desc), /tile=both/);
  assert.match(textOf(desc), /stamps: imported/);
});

test('unknown doc ids produce a helpful error', async () => {
  const { client } = await connect();
  const res = await client.callTool({ name: 'describe', arguments: { doc_id: 'doc99' } });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /Unknown doc_id 'doc99'/);
});

test('extract_palette pulls colors from a PNG without making a document', async () => {
  const { client } = await connect();
  const palette = [[200, 30, 30], [30, 200, 30], [30, 30, 200], [240, 240, 240]];
  const res = await client.callTool({
    name: 'extract_palette',
    arguments: { png_base64: stripePngB64(16, 4, /** @type {any} */ (palette)), max_colors: 8 },
  });
  assert.equal(res.isError, undefined);
  assert.ok(hasImage(res), 'extract_palette returns a swatch render');
  const hexes = textOf(res).match(/#[0-9a-f]{6}/g) ?? [];
  assert.equal(hexes.length, 4, `expected 4 distinct colors, got ${hexes.join(' ')}`);
  // Default sort is luminance: the near-black-ish red comes before pure white.
  assert.equal(hexes[hexes.length - 1], '#f0f0f0');
  // No document was created -- this is the distinction from open_document.
  const list = await client.callTool({ name: 'list_documents', arguments: {} });
  assert.match(textOf(list), /No documents/);
  // The extracted hexes feed straight into create_document.
  const created = await client.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: hexes },
  });
  assert.equal(created.isError, undefined);
  assert.match(textOf(created), /5 palette entries/); // 4 colors + transparent
});

test('PNG input tools accept files from the server filesystem', async (t) => {
  const { client } = await connect();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-mcp-png-input-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const imagePath = path.join(tempDir, 'source.png');
  fs.writeFileSync(imagePath, Buffer.from(solidPngB64(4, 4, [180, 40, 200]), 'base64'));

  const opened = await client.callTool({
    name: 'open_document', arguments: { path: imagePath, max_colors: 4 },
  });
  assert.equal(opened.isError, undefined);
  assert.match(textOf(opened), /Imported as doc-/);

  const palette = await client.callTool({
    name: 'extract_palette', arguments: { path: imagePath, max_colors: 4 },
  });
  assert.equal(palette.isError, undefined);
  assert.match(textOf(palette), /#b428c8/);

  const created = await client.callTool({
    name: 'create_document', arguments: { width: 4, height: 4, palette: ['#000000'] },
  });
  const docId = /doc-[0-9a-z]+/.exec(textOf(created))?.[0];
  assert.ok(docId);
  const imported = await client.callTool({
    name: 'import_image', arguments: { doc_id: docId, path: imagePath, palette: 'extend' },
  });
  assert.equal(imported.isError, undefined);
  assert.match(textOf(imported), /Palette extended by 1 color/);

  const loaded = await client.callTool({
    name: 'load_reference', arguments: { ref_id: 'path-ref', path: imagePath },
  });
  assert.equal(loaded.isError, undefined);
  assert.match(textOf(loaded), /Reference 'path-ref' loaded \(4x4\)/);
  const viewed = await client.callTool({
    name: 'view_reference', arguments: { ref_id: 'path-ref' },
  });
  assert.ok(hasImage(viewed));

  const missing = await client.callTool({
    name: 'open_document', arguments: { path: path.join(tempDir, 'missing.png') },
  });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /Could not read PNG input/);
});

test('doc ids are durable references that resolve from disk across server processes', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-mcp-test-'));
  // Server B connects BEFORE the document exists, so resolving the id must go
  // through read-on-miss, not the startup load.
  const { client: b } = await connect({ dataDir });
  const { client: a } = await connect({ dataDir });

  const created = await a.callTool({
    name: 'create_document',
    arguments: { width: 4, height: 4, palette: ['#ff0000'] },
  });
  const docId = /doc-[0-9a-z]+/.exec(textOf(created))?.[0];
  assert.ok(docId);
  await a.callTool({
    name: 'set_pixels',
    arguments: { doc_id: docId, pixels: [{ x: 1, y: 1, index: 1 }], render: false },
  });

  // B has never seen this id; it must load it from disk on first touch.
  const desc = await b.callTool({ name: 'describe', arguments: { doc_id: docId } });
  assert.equal(desc.isError, undefined, textOf(desc));
  assert.match(textOf(desc), /4x4/);
  const vt = await b.callTool({ name: 'view_text', arguments: { doc_id: docId } });
  assert.match(textOf(vt), /\.1\.\./);

  // list_documents also surfaces documents B never touched.
  const created2 = await a.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: ['#00ff00'] },
  });
  const docId2 = /doc-[0-9a-z]+/.exec(textOf(created2))?.[0];
  const list = await b.callTool({ name: 'list_documents', arguments: {} });
  assert.match(textOf(list), new RegExp(String(docId2)));

  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('copy_from_document composes across documents losslessly', async () => {
  const { client } = await connect();
  const srcCreated = await client.callTool({
    name: 'create_document',
    arguments: { width: 4, height: 4, palette: ['#ff0000', '#00ff00'] },
  });
  const srcId = /doc-[0-9a-z]+/.exec(textOf(srcCreated))?.[0];
  await client.callTool({
    name: 'set_pixels',
    arguments: { doc_id: srcId, pixels: [{ x: 0, y: 0, index: 1 }, { x: 1, y: 0, index: 2 }], render: false },
  });

  // Destination already has red (at a different index) but not green.
  const dstCreated = await client.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: ['#0000ff', '#ff0000'] },
  });
  const dstId = /doc-[0-9a-z]+/.exec(textOf(dstCreated))?.[0];

  const copied = await client.callTool({
    name: 'copy_from_document',
    arguments: {
      doc_id: dstId, from_doc_id: srcId,
      region: { rect: { x: 0, y: 0, w: 2, h: 1 } }, x: 3, y: 3,
    },
  });
  assert.equal(copied.isError, undefined, textOf(copied));
  assert.match(textOf(copied), /2 pixels changed/);
  assert.match(textOf(copied), /Palette extended by 1 color/);
  // Red mapped to the existing entry (index 2); green appended (index 3).
  const row = await client.callTool({
    name: 'view_text',
    arguments: { doc_id: dstId, region: { x: 3, y: 3, w: 2, h: 1 } },
  });
  assert.match(textOf(row), /23/);
  // Source is untouched.
  const srcDesc = await client.callTool({ name: 'describe', arguments: { doc_id: srcId } });
  assert.match(textOf(srcDesc), /undo depth: 1/); // only its own set_pixels

  // One undo step reverts pixels AND the palette extension.
  await client.callTool({ name: 'undo', arguments: { doc_id: dstId, render: false } });
  const dstDesc = await client.callTool({ name: 'describe', arguments: { doc_id: dstId } });
  assert.match(textOf(dstDesc), /palette \(3\)/);

  // nearest mode never grows the destination palette.
  const nearest = await client.callTool({
    name: 'copy_from_document',
    arguments: {
      doc_id: dstId, from_doc_id: srcId,
      region: { rect: { x: 0, y: 0, w: 2, h: 1 } }, x: 3, y: 3, palette: 'nearest',
    },
  });
  assert.equal(nearest.isError, undefined, textOf(nearest));
  assert.match(textOf(nearest), /2 pixels changed/);
  assert.doesNotMatch(textOf(nearest), /Palette extended/);
});

test('export scale defaults to the per-project setting and is overridable per call', async () => {
  const { client } = await connect({ defaultExportScale: 1 });
  const created = await client.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: ['#ff0000'] },
  });
  const docId = /doc-[0-9a-z]+/.exec(textOf(created))?.[0];
  // No scale arg -> uses the configured default of 1 (native-size delivery).
  const def = await client.callTool({ name: 'export', arguments: { doc_id: docId, format: 'png' } });
  assert.match(textOf(def), /at 1x \(8x8\)/);
  // An explicit scale still wins over the project default.
  const big = await client.callTool({ name: 'export', arguments: { doc_id: docId, format: 'png', scale: 8 } });
  assert.match(textOf(big), /at 8x \(64x64\)/);
});
