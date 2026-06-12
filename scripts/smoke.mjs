// Manual smoke: drives the server end-to-end with persistence and writes
// renders to scripts/smoke-out/ for eyeballing. Not part of the test suite.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/server.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-mcp-smoke-'));
const outDir = path.join(import.meta.dirname, 'smoke-out');
fs.mkdirSync(outDir, { recursive: true });

const [ct, st] = InMemoryTransport.createLinkedPair();
const { server } = buildServer({ dataDir });
await server.connect(st);
const client = new Client({ name: 'smoke', version: '0' });
await client.connect(ct);

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @returns {Promise<string>}
 */
async function call(name, args) {
  const res = await client.callTool({ name, arguments: args });
  const content = /** @type {Array<{type: string, text?: string, data?: string, mimeType?: string}>} */ (res.content);
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  let i = 0;
  for (const c of content) {
    if (c.type === 'image' && c.data) {
      const ext = c.mimeType === 'image/gif' ? 'gif' : 'png';
      fs.writeFileSync(path.join(outDir, `${name}${i++ ? `-${i}` : ''}.${ext}`), Buffer.from(c.data, 'base64'));
    }
  }
  return text;
}

const created = await call('create_document', { width: 16, height: 16, palette: 'pico8' });
console.log(created);
const docId = /doc-[0-9a-z]+/.exec(created)?.[0];
if (!docId) throw new Error('create_document returned no doc id');
await call('set_symmetry', { doc_id: docId, mode: 'vertical' });
// Block in a little skull face; symmetry does half the work.
await call('ellipse', { doc_id: docId, cx: 7, cy: 7, rx: 6, ry: 6, index: 8, filled: true });
await call('ellipse', { doc_id: docId, cx: 7, cy: 7, rx: 6, ry: 6, index: 1, filled: false });
await call('rect', { doc_id: docId, x: 4, y: 6, w: 2, h: 2, index: 1, filled: true });
await call('set_pixels', { doc_id: docId, pixels: [{ x: 7, y: 9, index: 1 }, { x: 6, y: 11, index: 1 }] });
console.log(await call('view', { doc_id: docId, grid_overlay: true }));
console.log(await call('view_text', { doc_id: docId }));
console.log(await call('view_window', { doc_id: docId, cx: 5, cy: 7, size: 16 }));
console.log(await call('lint', { doc_id: docId }));
await call('add_frame', { doc_id: docId, duplicate_from: 0 });
await call('shift_layer', { doc_id: docId, dy: -1, dx: 0, wrap: true });
console.log(await call('view_frames', { doc_id: docId, onion: true }));
console.log(await call('preview_gif', { doc_id: docId, scale: 8 }));
console.log(await call('export', { doc_id: docId, format: 'png', scale: 8 }));
console.log(await call('describe', { doc_id: docId }));

// Persistence: a second server over the same dataDir must see the document.
const [ct2, st2] = InMemoryTransport.createLinkedPair();
const { server: server2 } = buildServer({ dataDir });
await server2.connect(st2);
const client2 = new Client({ name: 'smoke2', version: '0' });
await client2.connect(ct2);
const list = await client2.callTool({ name: 'list_documents', arguments: {} });
const listContent = /** @type {Array<{type: string, text?: string}>} */ (list.content);
console.log('after restart:', listContent[0].text);
console.log(`renders written to ${outDir}`);
fs.rmSync(dataDir, { recursive: true, force: true });
