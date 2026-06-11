import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/server.js';

/** @returns {Promise<{client: Client}>} */
async function connect() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = buildServer(); // no dataDir: in-memory only
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client };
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
  const docId = /doc\d+/.exec(textOf(created))?.[0];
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

  // Exports.
  const pngExport = await client.callTool({ name: 'export', arguments: { doc_id: docId, format: 'png', scale: 8 } });
  assert.ok(hasImage(pngExport));
  const ase = await client.callTool({ name: 'export', arguments: { doc_id: docId, format: 'aseprite_json' } });
  assert.match(textOf(ase), /"frames"/);

  // describe + list_documents.
  const desc = await client.callTool({ name: 'describe', arguments: { doc_id: docId } });
  assert.match(textOf(desc), /palette \(3\)/);
  const list = await client.callTool({ name: 'list_documents', arguments: {} });
  assert.match(textOf(list), new RegExp(docId));
});

test('symmetry mode mirrors drawing through the tool layer', async () => {
  const { client } = await connect();
  const created = await client.callTool({
    name: 'create_document',
    arguments: { width: 8, height: 8, palette: ['#ff0000'] },
  });
  const docId = /doc\d+/.exec(textOf(created))?.[0];
  await client.callTool({ name: 'set_symmetry', arguments: { doc_id: docId, mode: 'vertical' } });
  await client.callTool({
    name: 'set_pixels',
    arguments: { doc_id: docId, pixels: [{ x: 0, y: 0, index: 1 }] },
  });
  const viewText = await client.callTool({ name: 'view_text', arguments: { doc_id: docId } });
  assert.match(textOf(viewText), /1\.{6}1/);
});

test('unknown doc ids produce a helpful error', async () => {
  const { client } = await connect();
  const res = await client.callTool({ name: 'describe', arguments: { doc_id: 'doc99' } });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /Unknown doc_id 'doc99'/);
});
