import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeGrid, parseGrid } from '../src/grid.js';
import { buildPalette } from '../src/palette.js';

const palette = buildPalette(['#f8e030', '#202020', '#ff0000']);

test('grid text round-trips through encode and parse', () => {
  const data = Uint8Array.from([0, 1, 1, 0, 1, 2, 2, 1, 0, 3, 3, 0]);
  const text = encodeGrid({ data, w: 4, h: 3, palette });
  assert.match(text, /^grid 4x3 palette=4\n/);
  assert.match(text, /legend: 1=c1 #f8e030 {2}2=c2 #202020 {2}3=c3 #ff0000/);
  const parsed = parseGrid(text, palette.length - 1);
  assert.equal(parsed.w, 4);
  assert.equal(parsed.h, 3);
  assert.deepEqual([...parsed.data], [...data]);
});

test('coords mode round-trips (rulers and y prefixes are stripped)', () => {
  const data = new Uint8Array(26 * 2).fill(1);
  const text = encodeGrid({ data, w: 26, h: 2, palette, ox: 6, oy: 30 });
  assert.match(text, /\n30\|/);
  const parsed = parseGrid(text, palette.length - 1);
  assert.equal(parsed.w, 26);
  assert.equal(parsed.h, 2);
  assert.deepEqual([...parsed.data], [...data]);
});

test('ragged rows are rejected with the offending row number', () => {
  assert.throws(() => parseGrid('111\n11\n111', 3), /row 1 is 3 chars but row 2 is 2/);
});

test('unknown characters are rejected with position', () => {
  assert.throws(() => parseGrid('1?1', 3), /Unknown grid character '\?' at row 1, column 2/);
});

test('characters above the palette size are rejected', () => {
  assert.throws(() => parseGrid('19', 3), /palette only has indices 0-3/);
});

test("top indices use '#'=62 and '@'=63; '0' is an alias for transparent", () => {
  const parsed = parseGrid('#@\n0.', 63);
  assert.deepEqual([...parsed.data], [62, 63, 0, 0]);
});
