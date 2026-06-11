import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, createDocument, withEdit } from '../src/store.js';
import * as edits from '../src/edits.js';
import {
  renderView, renderPatch, renderDiff, renderWindow, toPngBuffer, compositeDoc, scaleNearest, checkerUnder,
} from '../src/render/render.js';
import { encodeGif } from '../src/render/gif.js';
import { snapshot } from '../src/store.js';
import { medianCut, mapToPalette, boxResample } from '../src/quantize.js';
import { buildAsepriteJson } from '../src/aseprite.js';

function makeDoc() {
  const doc = createDocument(createStore(), { width: 16, height: 16, palette: 'gameboy' });
  withEdit(doc, () => edits.opEllipse(doc, { cx: 8, cy: 8, rx: 5, ry: 5, index: 2, filled: true }));
  return doc;
}

test('renderView produces a valid PNG with default scale in 320-640', () => {
  const doc = makeDoc();
  const { img, scale } = renderView(doc);
  assert.equal(scale, 40); // 640 / 16
  const buf = toPngBuffer(img);
  assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('renderView clamps the scale to the 1024px cap with a warning', () => {
  const doc = makeDoc();
  const { scale, warning } = renderView(doc, { scale: 100 });
  assert.equal(scale, 64); // 64 * 16 = 1024
  assert.match(warning ?? '', /clamped/);
});

test('renderPatch and renderWindow produce PNGs', () => {
  const doc = makeDoc();
  const patch = toPngBuffer(renderPatch(doc, 0, { x: 4, y: 4, w: 4, h: 4 }));
  assert.equal(patch[1], 0x50);
  const { img, window } = renderWindow(doc, 0, 8, 8, 16);
  assert.equal(window.w, 16);
  assert.ok(toPngBuffer(img).length > 0);
});

test('renderDiff works across a checkpoint snapshot', () => {
  const doc = makeDoc();
  const before = snapshot(doc);
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] }));
  assert.ok(toPngBuffer(renderDiff(before, doc, 0)).length > 0);
});

test('encodeGif emits a GIF89a header and respects frames', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opAddFrame(doc, { duplicateFrom: 0 }));
  const frames = doc.frames.map((_, i) => scaleNearest(checkerUnder(compositeDoc(doc, i)), 2));
  const bytes = encodeGif(frames, [100, 100], { loop: true });
  assert.equal(String.fromCharCode(...bytes.subarray(0, 6)), 'GIF89a');
});

test('median cut returns at most k colors and mapping uses only valid indices', () => {
  const rgba = new Uint8ClampedArray(64 * 4);
  for (let i = 0; i < 64; i++) {
    rgba.set([i * 4, 255 - i * 4, (i * 16) % 256, 255], i * 4);
  }
  const colors = medianCut(rgba, 4);
  assert.ok(colors.length <= 4 && colors.length >= 1);
  const palette = [{ r: 0, g: 0, b: 0, a: 0 }, ...colors.map(([r, g, b]) => ({ r, g, b, a: 255 }))];
  const indices = mapToPalette(rgba, 8, 8, palette);
  for (const i of indices) assert.ok(i >= 1 && i < palette.length);
});

test('boxResample averages and preserves opacity', () => {
  const rgba = new Uint8ClampedArray([
    255, 0, 0, 255, 0, 0, 255, 255,
    255, 0, 0, 255, 0, 0, 255, 255,
  ]);
  const out = boxResample(rgba, 2, 2, 1, 1);
  assert.equal(out[3], 255);
  assert.ok(out[0] > 100 && out[2] > 100); // red and blue both contribute
});

test('aseprite export embeds a spritesheet and frame durations', () => {
  const doc = makeDoc();
  const json = JSON.parse(buildAsepriteJson(doc));
  assert.equal(json.meta.size.w, 16);
  assert.match(json.meta.image, /^data:image\/png;base64,/);
  assert.equal(json.frames[`${doc.id}_0`].duration, 100);
});
