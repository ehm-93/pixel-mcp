import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, createDocument, withEdit } from '../src/store.js';
import * as edits from '../src/edits.js';
import { runLint } from '../src/lint.js';

function makeDoc() {
  return createDocument(createStore(), {
    width: 16, height: 16,
    palette: ['#202020', '#f0f0f0', '#f1f1f1', '#ff0000'],
  });
}

test('orphans: a lone pixel with no same-color neighbor is flagged', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 2, y: 2, w: 4, h: 4, index: 1, filled: true }));
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 3, y: 3, index: 3 }] }));
  const { findings } = runLint(doc, { rules: ['orphans'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].x, 3);
  assert.equal(findings[0].y, 3);
});

test('unused_colors: zero-use and single-use entries are reported', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] }));
  const { findings } = runLint(doc, { rules: ['unused_colors'] });
  const messages = findings.map((f) => f.message).join('\n');
  assert.match(messages, /entry 1 .* used exactly once/);
  assert.match(messages, /entry 2 .* never used/);
  assert.match(messages, /entry 3 .* never used/);
});

test('near_duplicates: perceptually close palette pairs are reported', () => {
  const doc = makeDoc(); // #f0f0f0 vs #f1f1f1
  const { findings } = runLint(doc, { rules: ['near_duplicates'] });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /entries 2 .* and 3 .* nearly identical/);
});

test('symmetry_drift: one finding per contiguous asymmetric region', () => {
  const doc = makeDoc();
  // A 2x2 asymmetric blob plus a separate single pixel: 2 regions, not 5 findings.
  withEdit(doc, () => edits.opSetPixels(doc, {
    pixels: [
      { x: 2, y: 5, index: 1 }, { x: 3, y: 5, index: 1 },
      { x: 2, y: 6, index: 1 }, { x: 3, y: 6, index: 1 },
      { x: 1, y: 12, index: 1 },
    ],
  }));
  doc.symmetry = 'vertical';
  const { findings } = runLint(doc, { rules: ['symmetry_drift'] });
  assert.equal(findings.length, 2);
  assert.match(findings[0].message, /4 asymmetric pixel\(s\) in \(2,5 2x2\)/);
  assert.match(findings[1].message, /1 asymmetric pixel\(s\)/);
});

test('stray_alpha: dust away from the main silhouette is flagged', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 2, y: 2, w: 8, h: 8, index: 1, filled: true }));
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 14, y: 14, index: 1 }] }));
  const { findings } = runLint(doc, { rules: ['stray_alpha'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].x, 14);
});

test('doubles: a rhythm-breaking step on a uniform staircase is flagged', () => {
  const doc = makeDoc();
  // 1-1-2-1 staircase: the 2px step breaks the 1px rhythm.
  withEdit(doc, () => edits.opSetPixels(doc, {
    pixels: [
      { x: 2, y: 2, index: 1 },
      { x: 3, y: 3, index: 1 }, { x: 4, y: 3, index: 1 },
      { x: 5, y: 4, index: 1 },
    ],
  }));
  const { findings } = runLint(doc, { rules: ['doubles'] });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /2px step at \(3,3\) breaks the 1px rhythm/);
});

test('doubles: an ellipse outline is NOT flagged (uniform 2-over-1 arcs are not jaggies)', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opEllipse(doc, { cx: 8, cy: 8, rx: 6, ry: 6, index: 1, filled: false }));
  const { findings } = runLint(doc, { rules: ['doubles'] });
  assert.deepEqual(findings, []);
});

test('waivers suppress matching findings and report a count', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 2, y: 2, w: 4, h: 4, index: 1, filled: true }));
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 3, y: 3, index: 3 }] }));
  doc.waivers.push({ id: 1, rule: 'orphans' });
  const { findings, waived } = runLint(doc, { rules: ['orphans'] });
  assert.equal(findings.length, 0);
  assert.equal(waived, 1);
});

test('region-scoped waivers only suppress findings inside the region', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 2, y: 2, w: 4, h: 4, index: 1, filled: true }));
  withEdit(doc, () => edits.opRect(doc, { x: 9, y: 9, w: 4, h: 4, index: 1, filled: true }));
  withEdit(doc, () => edits.opSetPixels(doc, {
    pixels: [{ x: 3, y: 3, index: 3 }, { x: 10, y: 10, index: 3 }],
  }));
  const mask = new Uint8Array(16 * 16);
  for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) mask[y * 16 + x] = 1;
  doc.waivers.push({ id: 1, rule: 'orphans', mask });
  const { findings, waived } = runLint(doc, { rules: ['orphans'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].x, 10);
  assert.equal(waived, 1);
});

test('unknown rules are rejected', () => {
  const doc = makeDoc();
  assert.throws(() => runLint(doc, { rules: ['bogus'] }), /Unknown lint rule 'bogus'/);
});

test('a clean sprite produces no orphan/doubles/stray findings', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 4, y: 4, w: 8, h: 8, index: 1, filled: true }));
  const { findings } = runLint(doc, { rules: ['orphans', 'doubles', 'stray_alpha', 'broken_outline'] });
  assert.deepEqual(findings, []);
});

test('tile_seams: a non-wrapping gradient is flagged at the wrap edge', () => {
  const doc = createDocument(createStore(), { width: 4, height: 4, palette: ['#303030', '#606060', '#909090', '#c0c0c0'] });
  doc.tileMode = 'horizontal';
  for (let x = 0; x < 4; x++) withEdit(doc, () => edits.opRect(doc, { x, y: 0, w: 1, h: 4, index: x + 1, filled: true }));
  const { findings } = runLint(doc, { rules: ['tile_seams'] });
  assert.ok(findings.length >= 1);
  assert.ok(findings.every((f) => f.x === 3));
  assert.match(findings[0].message, /Horizontal tiling seam/);
});

test('tile_seams: a flat fill tiles seamlessly (no findings)', () => {
  const doc = createDocument(createStore(), { width: 4, height: 4, palette: ['#808080'] });
  doc.tileMode = 'both';
  withEdit(doc, () => edits.opRect(doc, { x: 0, y: 0, w: 4, h: 4, index: 1, filled: true }));
  const { findings } = runLint(doc, { rules: ['tile_seams'] });
  assert.equal(findings.length, 0);
});

test('tile_seams: stays silent on a non-tiling document by default', () => {
  const doc = createDocument(createStore(), { width: 4, height: 4, palette: ['#000000', '#ffffff'] });
  withEdit(doc, () => edits.opRect(doc, { x: 0, y: 0, w: 1, h: 4, index: 2, filled: true }));
  const { findings } = runLint(doc); // full default lint, tileMode none
  assert.equal(findings.filter((f) => f.rule === 'tile_seams').length, 0);
});
