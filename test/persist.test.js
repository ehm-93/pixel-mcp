import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createStore, createDocument, getCel, withEdit } from '../src/store.js';
import * as edits from '../src/edits.js';
import { saveDocument, loadStore, deleteDocument } from '../src/persist.js';

/** @returns {string} */
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-mcp-test-'));
}

test('documents round-trip through disk', () => {
  const dir = tmpDir();
  const store = createStore();
  const doc = createDocument(store, { width: 8, height: 8, palette: ['#ff0000', '#00ff00'] });
  withEdit(doc, () => edits.opSetPixels(doc, { pixels: [{ x: 3, y: 4, index: 2 }] }));
  withEdit(doc, () => edits.opAddLayer(doc, { name: 'detail' }));
  withEdit(doc, () => edits.opAddFrame(doc, { duplicateFrom: 0 }));
  doc.symmetry = 'vertical';
  doc.tileMode = 'both';
  edits.opCopyRegion(doc, { region: { rect: { x: 2, y: 2, w: 3, h: 3 } }, name: 'bit', cut: false });
  const waiverMask = new Uint8Array(8 * 8).fill(1);
  doc.waivers.push({ id: 1, rule: 'orphans', note: 'test' }, { id: 2, rule: 'doubles', mask: waiverMask });
  doc.nextWaiverId = 3;
  saveDocument(dir, doc);

  assert.ok(fs.existsSync(path.join(dir, 'documents', doc.id, 'document.json')));
  assert.ok(fs.existsSync(path.join(dir, 'documents', doc.id, 'preview.png')));

  const store2 = createStore();
  loadStore(dir, store2);
  const loaded = store2.docs.get(doc.id);
  assert.ok(loaded);
  assert.equal(loaded.width, 8);
  assert.equal(loaded.symmetry, 'vertical');
  assert.equal(loaded.tileMode, 'both');
  assert.equal(loaded.layers.length, 2);
  assert.equal(loaded.frames.length, 2);
  assert.equal(getCel(loaded, 0, 'L1')[4 * 8 + 3], 2);
  assert.equal(getCel(loaded, 1, 'L1')[4 * 8 + 3], 2); // duplicated frame
  assert.equal(loaded.stamps.get('bit')?.w, 3);
  assert.equal(loaded.waivers.length, 2);
  assert.equal(loaded.waivers[0].note, 'test');
  assert.equal(loaded.waivers[1].mask?.length, 64);
  assert.equal(loaded.nextWaiverId, 3);
  assert.equal(store2.seq, Number(doc.id.replace('doc', '')));

  fs.rmSync(dir, { recursive: true, force: true });
});

test('saving twice prunes cels for removed layers', () => {
  const dir = tmpDir();
  const store = createStore();
  const doc = createDocument(store, { width: 4, height: 4, palette: ['#ff0000'] });
  withEdit(doc, () => edits.opAddLayer(doc, { name: 'extra' }));
  saveDocument(dir, doc);
  const celsDir = path.join(dir, 'documents', doc.id, 'cels');
  assert.equal(fs.readdirSync(celsDir).filter((f) => f.endsWith('.bin')).length, 2);
  withEdit(doc, () => edits.opRemoveLayer(doc, { layer: 'extra' }));
  saveDocument(dir, doc);
  assert.equal(fs.readdirSync(celsDir).filter((f) => f.endsWith('.bin')).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('deleteDocument removes the directory', () => {
  const dir = tmpDir();
  const store = createStore();
  const doc = createDocument(store, { width: 4, height: 4, palette: ['#ff0000'] });
  saveDocument(dir, doc);
  deleteDocument(dir, doc.id);
  assert.ok(!fs.existsSync(path.join(dir, 'documents', doc.id)));
  fs.rmSync(dir, { recursive: true, force: true });
});
