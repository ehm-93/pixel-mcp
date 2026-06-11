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
  const findings = runLint(doc, { rules: ['orphans'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].x, 3);
  assert.equal(findings[0].y, 3);
});

test('unused_colors: zero-use and single-use entries are reported', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 0, y: 0, index: 1 }] }));
  const findings = runLint(doc, { rules: ['unused_colors'] });
  const messages = findings.map((f) => f.message).join('\n');
  assert.match(messages, /entry 1 .* used exactly once/);
  assert.match(messages, /entry 2 .* never used/);
  assert.match(messages, /entry 3 .* never used/);
});

test('near_duplicates: perceptually close palette pairs are reported', () => {
  const doc = makeDoc(); // #f0f0f0 vs #f1f1f1
  const findings = runLint(doc, { rules: ['near_duplicates'] });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /entries 2 .* and 3 .* nearly identical/);
});

test('symmetry_drift: mismatched mirror pixels are listed', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 2, y: 5, index: 1 }] }));
  doc.symmetry = 'vertical';
  const findings = runLint(doc, { rules: ['symmetry_drift'] });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /\(2,5\).*mirror \(13,5\)/);
});

test('stray_alpha: dust away from the main silhouette is flagged', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 2, y: 2, w: 8, h: 8, index: 1, filled: true }));
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 14, y: 14, index: 1 }] }));
  const findings = runLint(doc, { rules: ['stray_alpha'] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].x, 14);
});

test('doubles: an L-shaped step on a diagonal is flagged', () => {
  const doc = makeDoc();
  // Diagonal with a horizontal double in the middle.
  withEdit(doc, () => edits.opSetPixels(doc, {
    pixels: [
      { x: 2, y: 2, index: 1 },
      { x: 3, y: 3, index: 1 }, { x: 4, y: 3, index: 1 },
      { x: 5, y: 4, index: 1 },
    ],
  }));
  const findings = runLint(doc, { rules: ['doubles'] });
  assert.ok(findings.length >= 1);
  assert.equal(findings[0].rule, 'doubles');
});

test('unknown rules are rejected', () => {
  const doc = makeDoc();
  assert.throws(() => runLint(doc, { rules: ['bogus'] }), /Unknown lint rule 'bogus'/);
});

test('a clean sprite produces no orphan/doubles/stray findings', () => {
  const doc = makeDoc();
  withEdit(doc, () => edits.opRect(doc, { x: 4, y: 4, w: 8, h: 8, index: 1, filled: true }));
  const findings = runLint(doc, { rules: ['orphans', 'doubles', 'stray_alpha', 'broken_outline'] });
  assert.deepEqual(findings, []);
});
