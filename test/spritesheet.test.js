import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/server.js';
import { packSheet, splitSheet } from '../src/spritesheet.js';

/** @returns {Promise<Client>} */
async function connect() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = buildServer();
  await server.connect(serverTransport);
  const client = new Client({ name: 'spritesheet-test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

/** @param {any} result @returns {string} */
function textOf(result) {
  return result.content.filter((/** @type {any} */ c) => c.type === 'text').map((/** @type {any} */ c) => c.text).join('\n');
}

/** @param {PNG} png @param {number} x @param {number} y @param {[number, number, number, number]} rgba */
function setPixel(png, x, y, rgba) {
  png.data.set(rgba, (y * png.width + x) * 4);
}

test('splitSheet finds a spaced grid and transparent cells', () => {
  const data = new Uint8ClampedArray(7 * 5 * 4);
  data.set([255, 0, 0, 255], (1 * 7 + 1) * 4);
  data.set([0, 255, 0, 255], (1 * 7 + 4) * 4);
  const result = splitSheet({ w: 7, h: 5, data }, {
    spriteWidth: 2, spriteHeight: 1, margin: 1, spacing: 1,
  });
  assert.equal(result.columns, 2);
  assert.equal(result.rows, 2);
  assert.deepEqual(result.cells.map((c) => c.empty), [false, false, true, true]);
  assert.deepEqual(result.cells.map((c) => [c.x, c.y]), [[1, 1], [4, 1], [1, 3], [4, 3]]);
});

test('packSheet aligns mixed-size sprites within cells', () => {
  const wide = { w: 2, h: 1, data: new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255]) };
  const dot = { w: 1, h: 1, data: new Uint8ClampedArray([0, 0, 255, 255]) };
  const result = packSheet([{ img: wide, label: 'wide' }, { img: dot, label: 'dot' }], {
    columns: 2, cellWidth: 2, cellHeight: 2, margin: 1, spacing: 1, align: 'bottom_right',
  });
  assert.equal(result.img.w, 7);
  assert.equal(result.img.h, 4);
  assert.deepEqual(result.placements, [
    { label: 'wide', x: 1, y: 2, w: 2, h: 1 },
    { label: 'dot', x: 5, y: 2, w: 1, h: 1 },
  ]);
});

test('MCP tools split a PNG into documents and pack them back into a sheet', async () => {
  const client = await connect();
  const tools = await client.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === 'split_sprite_sheet'));
  assert.ok(tools.tools.some((tool) => tool.name === 'pack_sprite_sheet'));

  // 2x2 grid of 2x1 cells, with a 1px outer margin and 1px spacing.
  const input = new PNG({ width: 7, height: 5 });
  /** @type {Array<[number, number, [number, number, number, number]]>} */
  const pixels = [
    [1, 1, [255, 0, 0, 255]],
    [2, 1, [255, 0, 0, 255]],
    [4, 1, [0, 255, 0, 255]],
    [5, 1, [0, 255, 0, 255]],
    [4, 3, [0, 0, 255, 255]],
    [5, 3, [0, 0, 255, 255]],
  ];
  for (const [x, y, color] of pixels) setPixel(input, x, y, color);

  const split = await client.callTool({
    name: 'split_sprite_sheet',
    arguments: {
      png_base64: PNG.sync.write(input).toString('base64'),
      sprite_width: 2,
      sprite_height: 1,
      margin: 1,
      spacing: 1,
    },
  });
  assert.equal(split.isError, undefined);
  assert.match(textOf(split), /3 document\(s\).*skipped 1 transparent cell/);
  const ids = [...textOf(split).matchAll(/-> (doc-[0-9a-z]+)/g)].map((m) => m[1]);
  assert.equal(ids.length, 3);

  const packed = await client.callTool({
    name: 'pack_sprite_sheet',
    arguments: {
      sprites: ids.map((doc_id) => ({ doc_id })),
      columns: 2,
      margin: 1,
      spacing: 1,
      return_base64: true,
    },
  });
  assert.equal(packed.isError, undefined);
  assert.match(textOf(packed), /Packed 3 sprite\(s\) into 7x5 PNG/);
  const content = /** @type {any[]} */ (packed.content);
  assert.equal(content.length, 2);
  const output = PNG.sync.read(Buffer.from(content[1].text, 'base64'));
  assert.deepEqual([...output.data.subarray((1 * 7 + 1) * 4, (1 * 7 + 1) * 4 + 4)], [255, 0, 0, 255]);
  assert.deepEqual([...output.data.subarray((1 * 7 + 4) * 4, (1 * 7 + 4) * 4 + 4)], [0, 255, 0, 255]);
  assert.deepEqual([...output.data.subarray((3 * 7 + 1) * 4, (3 * 7 + 1) * 4 + 4)], [0, 0, 255, 255]);
  assert.equal(output.data[3], 0, 'outer margin remains transparent');
});

test('split_sprite_sheet accepts a local path and rejects ambiguous inputs', async (t) => {
  const client = await connect();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-mcp-sheet-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const inputPath = path.join(tempDir, 'sheet.png');
  const input = new PNG({ width: 2, height: 1 });
  setPixel(input, 0, 0, [255, 0, 255, 255]);
  setPixel(input, 1, 0, [255, 0, 255, 255]);
  const bytes = PNG.sync.write(input);
  fs.writeFileSync(inputPath, bytes);

  const fromPath = await client.callTool({
    name: 'split_sprite_sheet',
    arguments: { path: inputPath, sprite_width: 1, sprite_height: 1 },
  });
  assert.equal(fromPath.isError, undefined);
  assert.match(textOf(fromPath), /2 document\(s\)/);

  const both = await client.callTool({
    name: 'split_sprite_sheet',
    arguments: {
      path: inputPath,
      png_base64: bytes.toString('base64'),
      sprite_width: 1,
      sprite_height: 1,
    },
  });
  assert.equal(both.isError, true);
  assert.match(textOf(both), /exactly one.*png_base64 or path/i);

  const neither = await client.callTool({
    name: 'split_sprite_sheet',
    arguments: { sprite_width: 1, sprite_height: 1 },
  });
  assert.equal(neither.isError, true);
  assert.match(textOf(neither), /exactly one.*png_base64 or path/i);
});
