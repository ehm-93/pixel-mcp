import test from 'node:test';
import assert from 'node:assert/strict';
import { linePoints, pixelPerfect, ellipsePoints, floodPoints, rectPoints } from '../src/geometry.js';

test('line covers both endpoints', () => {
  const pts = linePoints(0, 0, 5, 3);
  assert.deepEqual(pts[0], { x: 0, y: 0 });
  assert.deepEqual(pts[pts.length - 1], { x: 5, y: 3 });
});

test('pixelPerfect removes L-shaped doubles', () => {
  // Path with an L step: (0,0) -> (1,0) -> (1,1): middle pixel should go.
  const filtered = pixelPerfect([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]);
  assert.deepEqual(filtered, [{ x: 0, y: 0 }, { x: 1, y: 1 }]);
});

test('filled ellipse is 4-way symmetric and covers the center row fully', () => {
  const pts = ellipsePoints(8, 8, 4, 2, true);
  const set = new Set(pts.map((p) => `${p.x},${p.y}`));
  for (const p of pts) {
    assert.ok(set.has(`${16 - p.x},${p.y}`), `mirror of ${p.x},${p.y} missing`);
    assert.ok(set.has(`${p.x},${16 - p.y}`));
  }
  for (let x = 4; x <= 12; x++) assert.ok(set.has(`${x},8`));
});

test('ellipse outline keeps multi-pixel runs on shallow rows', () => {
  const pts = ellipsePoints(10, 5, 8, 3, false);
  const topRow = pts.filter((p) => p.y === 2);
  assert.ok(topRow.length > 2, `expected a run on the top row, got ${topRow.length} px`);
});

test('flood fill respects contiguity', () => {
  // Two separate regions of color 1 split by a column of 2.
  const data = Uint8Array.from([1, 2, 1, 1, 2, 1, 1, 2, 1]);
  const contiguous = floodPoints(data, 3, 3, 0, 0, true);
  assert.equal(contiguous.length, 3);
  const global = floodPoints(data, 3, 3, 0, 0, false);
  assert.equal(global.length, 6);
});

test('rect outline only draws the border', () => {
  const pts = rectPoints(0, 0, 4, 4, false);
  assert.equal(pts.length, 12);
});
