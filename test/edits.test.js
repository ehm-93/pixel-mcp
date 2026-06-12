import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { createStore, createDocument, getCel, withEdit, undo, redo } from '../src/store.js';
import * as edits from '../src/edits.js';

/** @param {number} [w] @param {number} [h] */
function makeDoc(w = 8, h = 8) {
  return createDocument(createStore(), { width: w, height: h, palette: ['#ff0000', '#00ff00', '#0000ff'] });
}

/** @param {string[]} hex @param {number} [w] @param {number} [h] */
function makeDocPalette(hex, w = 8, h = 8) {
  return createDocument(createStore(), { width: w, height: h, palette: hex });
}

/** A small opaque PNG buffer of a solid color. @param {number} w @param {number} h @param {[number,number,number]} rgb */
function solidPng(w, h, [r, g, b]) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) png.data.set([r, g, b, 255], i * 4);
  return PNG.sync.write(png);
}

test('set_pixels writes and reports the changed bbox', () => {
  const doc = makeDoc();
  const res = withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 1, y: 2, index: 1 }, { x: 3, y: 4, index: 2 }] }));
  assert.equal(res.changed, 2);
  assert.deepEqual(res.bbox, { x: 1, y: 2, w: 3, h: 3 });
  assert.equal(getCel(doc, 0, 'L1')[2 * 8 + 1], 1);
});

test('out-of-bounds writes reject the whole call and leave the doc unchanged', () => {
  const doc = makeDoc();
  assert.throws(
    () => withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 1, y: 1, index: 1 }, { x: 9, y: 0, index: 1 }] })),
    /Pixel \(9,0\) is out of bounds for the 8x8 canvas/,
  );
  assert.equal(getCel(doc, 0, 'L1').every((v) => v === 0), true);
  assert.equal(doc.undoStack.length, 0);
});

test('clip:true silently drops out-of-bounds pixels', () => {
  const doc = makeDoc();
  const res = withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 1, y: 1, index: 1 }, { x: 9, y: 0, index: 1 }], clip: true }));
  assert.equal(res.changed, 1);
});

test('invalid palette index names the palette size', () => {
  const doc = makeDoc();
  assert.throws(
    () => withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 9 }] })),
    /index 9 is invalid; the palette has 4 entries \(0-3\)/,
  );
});

test('locked layers reject edits by name', () => {
  const doc = makeDoc();
  doc.layers[0].locked = true;
  assert.throws(
    () => withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] })),
    /Layer "background" is locked/,
  );
});

test('vertical symmetry mirrors writes across the center', () => {
  const doc = makeDoc(8, 8);
  doc.symmetry = 'vertical';
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 1, y: 3, index: 1 }] }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[3 * 8 + 1], 1);
  assert.equal(cel[3 * 8 + 6], 1);
});

test('ignore_symmetry skips mirroring', () => {
  const doc = makeDoc(8, 8);
  doc.symmetry = 'both';
  const res = withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }], ignoreSymmetry: true }));
  assert.equal(res.changed, 1);
});

test('undo and redo restore pixel and palette state', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] }));
  withEdit(doc, () => edits.opAddPaletteColor(doc, { hex: '#123456' }));
  assert.equal(doc.palette.length, 5);
  undo(doc, 2);
  assert.equal(doc.palette.length, 4);
  assert.equal(getCel(doc, 0, 'L1')[0], 0);
  redo(doc, 2);
  assert.equal(doc.palette.length, 5);
  assert.equal(getCel(doc, 0, 'L1')[0], 1);
});

test('snapshots are isolated from later edits (copy-on-write)', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] }));
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 2 }] }));
  undo(doc, 1);
  assert.equal(getCel(doc, 0, 'L1')[0], 1);
});

test('paste_grid writes a block and skip_transparent preserves underlying pixels', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 0, y: 0, w: 8, h: 8, index: 3, filled: true }));
  withEdit(doc, () => edits.opPasteGrid(doc, { x: 1, y: 1, gridText: '.1\n1.', skipTransparent: true }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[1 * 8 + 1], 3); // '.' skipped, base color stays
  assert.equal(cel[1 * 8 + 2], 1);
  assert.equal(cel[2 * 8 + 1], 1);
});

test('paste_grid rejects out-of-bounds placement with dimensions', () => {
  const doc = makeDoc();
  assert.throws(
    () => withEdit(doc, () => edits.opPasteGrid(doc, { x: 7, y: 7, gridText: '11\n11' })),
    /2x2 grid pasted at \(7,7\) extends outside the 8x8 canvas/,
  );
});

test('flood fill fills the enclosed region only', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 1, y: 1, w: 6, h: 6, index: 1, filled: false }));
  withEdit(doc, () => edits.opFloodFill(doc, { x: 3, y: 3, index: 2 }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[3 * 8 + 3], 2);
  assert.equal(cel[0], 0); // outside the rect untouched
  assert.equal(cel[1 * 8 + 1], 1); // outline untouched
});

test('outline outside draws a border around the shape', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 3, y: 3, w: 2, h: 2, index: 1, filled: true }));
  withEdit(doc, () => edits.opOutline(doc, { index: 2, mode: 'outside' }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[2 * 8 + 3], 2); // above
  assert.equal(cel[3 * 8 + 2], 2); // left
  assert.equal(cel[3 * 8 + 3], 1); // shape itself untouched
  assert.equal(cel[2 * 8 + 2], 0); // diagonal corner stays clear (4-neighborhood)
});

test('stamps copy, transform, and paste', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opPasteGrid(doc, { x: 0, y: 0, gridText: '12\n.3' }));
  edits.opCopyRegion(doc, { region: { rect: { x: 0, y: 0, w: 2, h: 2 } }, name: 's', cut: false });
  withEdit(doc, () => edits.opPasteStamp(doc, { name: 's', x: 4, y: 4, rotate: 90 }));
  const cel = getCel(doc, 0, 'L1');
  // 90 cw: [[1,2],[0,3]] -> [[0,1],[3,2]]
  assert.equal(cel[4 * 8 + 5], 1);
  assert.equal(cel[5 * 8 + 4], 3);
  assert.equal(cel[5 * 8 + 5], 2);
  assert.equal(cel[4 * 8 + 4], 0); // transparent stamp pixel skipped
});

test('move_region clears the source and writes the target', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 0, y: 0, w: 2, h: 2, index: 1, filled: true }));
  withEdit(doc, () => edits.opMoveRegion(doc, { region: { rect: { x: 0, y: 0, w: 2, h: 2 } }, dx: 3, dy: 3 }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[0], 0);
  assert.equal(cel[3 * 8 + 3], 1);
});

test('shift_layer wraps when asked', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 7, y: 0, index: 1 }] }));
  withEdit(doc, () => edits.opShiftLayer(doc, { dx: 1, dy: 0, wrap: true }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[0], 1);
  assert.equal(cel[7], 0);
});

test('remove_palette_color remaps pixels and shifts higher indices down', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }, { x: 1, y: 0, index: 2 }, { x: 2, y: 0, index: 3 }] }));
  const remapped = withEdit(doc, () => edits.opRemovePaletteColor(doc, { index: 2, remapTo: 1 }));
  assert.equal(remapped, 1);
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[0], 1);
  assert.equal(cel[1], 1); // remapped 2 -> 1
  assert.equal(cel[2], 2); // old 3 shifted down
  assert.equal(doc.palette.length, 3);
});

test('swap_palette_indices keeps the image identical', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }, { x: 1, y: 0, index: 2 }] }));
  withEdit(doc, () => edits.opSwapPaletteIndices(doc, { a: 1, b: 2 }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[0], 2);
  assert.equal(cel[1], 1);
  assert.equal(doc.palette[2].r, 255); // old index 1 (#ff0000) now lives at 2
});

test('merge_down composites top over bottom and removes the top layer', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }, { x: 1, y: 0, index: 1 }] }));
  withEdit(doc, () => edits.opAddLayer(doc, { name: 'top' }));
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 2 }] }));
  withEdit(doc, () => edits.opMergeDown(doc, {}));
  assert.equal(doc.layers.length, 1);
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[0], 2); // top wins
  assert.equal(cel[1], 1); // bottom shows through transparency
});

test('resize_canvas anchors content and fills new area with transparent', () => {
  const doc = makeDoc(4, 4);
  withEdit(doc, () => edits.opRect(doc, { x: 0, y: 0, w: 4, h: 4, index: 1, filled: true }));
  withEdit(doc, () => edits.opResizeCanvas(doc, { width: 8, height: 8, anchor: 'center' }));
  assert.equal(doc.width, 8);
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[0], 0);
  assert.equal(cel[2 * 8 + 2], 1);
  assert.equal(cel[5 * 8 + 5], 1);
  assert.equal(cel[6 * 8 + 6], 0);
});

test('shade steps a ramp color along its ramp', () => {
  const doc = makeDocPalette(['#202020']);
  const r = withEdit(doc, () => edits.opGenerateRamp(doc, { baseHex: '#808080', steps: 5, name: 'gray' }));
  const mid = r.first + 2;
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: mid }] }));
  withEdit(doc, () => edits.opShade(doc, { direction: 'darker', steps: 1 }));
  assert.equal(getCel(doc, 0, 'L1')[0], mid - 1); // one step darker within the ramp
  withEdit(doc, () => edits.opShade(doc, { direction: 'lighter', steps: 2 }));
  assert.equal(getCel(doc, 0, 'L1')[0], mid + 1); // back up two steps from mid-1
});

test('shade nearest-snaps when the color is not in a ramp', () => {
  const doc = makeDocPalette(['#000000', '#808080', '#ffffff']); // 1 black, 2 gray, 3 white
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 2 }] }));
  withEdit(doc, () => edits.opShade(doc, { direction: 'darker' }));
  assert.equal(getCel(doc, 0, 'L1')[0], 1); // gray -> nearest darker = black
  withEdit(doc, () => edits.opShade(doc, { direction: 'lighter' }));
  assert.equal(getCel(doc, 0, 'L1')[0], 2); // black -> nearest lighter = gray
});

test('shade reports pixels it could not move', () => {
  const doc = makeDocPalette(['#000000', '#ffffff']);
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] })); // black, already darkest
  const res = withEdit(doc, () => edits.opShade(doc, { direction: 'darker' }));
  assert.equal(res.changed, 0);
  assert.equal(res.skipped, 1);
});

test('mix_palette_colors appends the interpolated shade', () => {
  const doc = makeDocPalette(['#000000', '#ffffff']);
  const idx = withEdit(doc, () => edits.opMixPaletteColors(doc, { a: 1, b: 2, t: 0.5, name: 'mid' }));
  assert.equal(idx, 3);
  assert.ok(Math.abs(doc.palette[3].r - 128) <= 1);
  assert.equal(doc.palette[3].name, 'mid');
});

test('adjust_palette_color darkens in place and keeps the ramp tag', () => {
  const doc = makeDocPalette(['#202020']);
  const r = withEdit(doc, () => edits.opGenerateRamp(doc, { baseHex: '#808080', steps: 3, name: 'gray' }));
  const before = doc.palette[r.first].r;
  withEdit(doc, () => edits.opAdjustPaletteColor(doc, { index: r.first, lightness: -0.1 }));
  assert.ok(doc.palette[r.first].r < before);
  assert.equal(doc.palette[r.first].ramp, 'gray'); // membership preserved
});

test('dither_gradient lays a two-tone ramp across the region', () => {
  const doc = makeDocPalette(['#000000', '#ffffff'], 4, 4);
  withEdit(doc, () => edits.opDitherGradient(doc, { region: { rect: { x: 0, y: 0, w: 4, h: 4 } }, from: 1, to: 2, axis: 'horizontal' }));
  const cel = getCel(doc, 0, 'L1');
  assert.equal(cel[0], 1); // left edge = from
  assert.equal(cel[3], 2); // right edge = to
});

test('scatter is deterministic for a given seed', () => {
  const a = makeDoc();
  const b = makeDoc();
  const opts = { region: { rect: { x: 0, y: 0, w: 8, h: 8 } }, indices: [1], density: 0.5, seed: 42 };
  const ra = withEdit(a, () => edits.opScatter(a, { ...opts }));
  const rb = withEdit(b, () => edits.opScatter(b, { ...opts }));
  assert.deepEqual([...getCel(a, 0, 'L1')], [...getCel(b, 0, 'L1')]);
  assert.ok(ra.changed > 0 && ra.changed < 64); // partial coverage
  assert.equal(ra.changed, rb.changed);
});

test('tile mode wraps writes off the tiling edge', () => {
  const doc = makeDoc();
  doc.tileMode = 'horizontal';
  const res = withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 8, y: 0, index: 1 }] }));
  assert.equal(res.changed, 1);
  assert.equal(getCel(doc, 0, 'L1')[0], 1); // x=8 wrapped to x=0
});

test('tile mode does not wrap the non-tiling axis', () => {
  const doc = makeDoc();
  doc.tileMode = 'horizontal';
  assert.throws(
    () => withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 8, index: 1 }] })),
    /out of bounds/,
  );
});

test('import_image writes external pixels mapped to the document palette', () => {
  const doc = makeDocPalette(['#ff0000', '#0000ff']); // 1 red, 2 blue
  const res = withEdit(doc, () => edits.opImportImage(doc, { pngBytes: solidPng(2, 2, [255, 0, 0]), x: 1, y: 1 }));
  assert.equal(res.changed, 4);
  assert.equal(getCel(doc, 0, 'L1')[1 * 8 + 1], 1); // red -> index 1
});

test('import_image with extend appends colors; as_stamp stores a stamp', () => {
  const doc = makeDocPalette(['#00ff00']);
  const res = withEdit(doc, () => edits.opImportImage(doc, { pngBytes: solidPng(3, 3, [200, 50, 50]), palette: 'extend', asStamp: 'tex' }));
  assert.ok(res.extended >= 1);
  assert.equal(res.asStamp, 'tex');
  assert.ok(doc.stamps.has('tex'));
  assert.equal(doc.stamps.get('tex')?.w, 3);
});

test('frames duplicate cels and keep undo coverage', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] }));
  withEdit(doc, () => edits.opAddFrame(doc, { duplicateFrom: 0 }));
  assert.equal(doc.frames.length, 2);
  assert.equal(getCel(doc, 1, 'L1')[0], 1);
  withEdit(doc, () => edits.opSetPixels(doc, { frame: 1, pixels: [{ x: 0, y: 0, index: 2 }] }));
  assert.equal(getCel(doc, 0, 'L1')[0], 1); // frame 0 untouched
  undo(doc, 2);
  assert.equal(doc.frames.length, 1);
});
