// On-disk persistence. Layout, one directory per document:
//
//   <dataDir>/
//     documents/<docId>/
//       document.json        meta: size, palette, layers, frames, symmetry,
//                            active state, stamps, selections (base64)
//       cels/<frameId>__<layerId>.bin   raw palette-index buffer, w*h bytes
//       preview.png          composited frame 0, human-viewable
//     refs/<refId>.png       loaded reference images
//
// Undo/redo stacks and checkpoints are in-memory only, like a normal editor.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { celKey } from './store.js';
import { decodePng } from './quantize.js';
import { compositeDoc, scaleNearest, toPngBuffer } from './render/render.js';

/** @typedef {import('./types.js').Doc} Doc */
/** @typedef {import('./types.js').Store} Store */
/** @typedef {import('./types.js').Stamp} Stamp */

const FORMAT_VERSION = 1;

/** Cel buffers as of the last save, for dirty tracking via COW references. */
const savedRefs = new WeakMap();

/** @returns {string} */
export function resolveDataDir() {
  const env = process.env.PIXEL_MCP_DATA_DIR;
  if (env) return env;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'pixel-mcp');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'pixel-mcp');
  }
  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'pixel-mcp');
}

/**
 * @param {string} file
 * @param {Buffer | string} content
 */
function atomicWrite(file, content) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/**
 * @param {string} dataDir
 * @param {string} docId
 */
function docDir(dataDir, docId) {
  return path.join(dataDir, 'documents', docId);
}

/**
 * @param {Uint8Array} bytes
 */
function b64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

/**
 * @param {string} s
 * @returns {Uint8Array}
 */
function unb64(s) {
  return new Uint8Array(Buffer.from(s, 'base64'));
}

/**
 * Write a document to disk. Cel files are only rewritten when their buffer
 * reference changed since the last save (copy-on-write guarantees a changed
 * cel has a new reference).
 * @param {string} dataDir
 * @param {Doc} doc
 */
export function saveDocument(dataDir, doc) {
  const dir = docDir(dataDir, doc.id);
  const celsDir = path.join(dir, 'cels');
  fs.mkdirSync(celsDir, { recursive: true });

  const meta = {
    version: FORMAT_VERSION,
    id: doc.id,
    width: doc.width,
    height: doc.height,
    palette: doc.palette,
    layers: doc.layers,
    frames: doc.frames,
    symmetry: doc.symmetry,
    tileMode: doc.tileMode,
    activeLayerId: doc.activeLayerId,
    activeFrame: doc.activeFrame,
    nextLayerId: doc.nextLayerId,
    nextFrameId: doc.nextFrameId,
    stamps: Object.fromEntries(
      [...doc.stamps].map(([name, s]) => [name, { w: s.w, h: s.h, data: b64(s.data), mask: b64(s.mask) }]),
    ),
    selections: Object.fromEntries([...doc.selections].map(([name, m]) => [name, b64(m)])),
    waivers: doc.waivers.map((w) => ({
      id: w.id, rule: w.rule,
      ...(w.mask ? { mask: b64(w.mask) } : {}),
      ...(w.note ? { note: w.note } : {}),
    })),
    nextWaiverId: doc.nextWaiverId,
  };
  atomicWrite(path.join(dir, 'document.json'), JSON.stringify(meta, null, 2));

  const saved = savedRefs.get(doc) ?? new Map();
  const liveFiles = new Set();
  for (const [key, buf] of doc.cels) {
    const file = `${key.replace('/', '__')}.bin`;
    liveFiles.add(file);
    if (saved.get(key) !== buf) atomicWrite(path.join(celsDir, file), Buffer.from(buf));
  }
  for (const f of fs.readdirSync(celsDir)) {
    if (f.endsWith('.bin') && !liveFiles.has(f)) fs.rmSync(path.join(celsDir, f), { force: true });
  }
  savedRefs.set(doc, new Map(doc.cels));

  try {
    const img = compositeDoc(doc, 0);
    const scale = Math.max(1, Math.floor(512 / Math.max(doc.width, doc.height)));
    atomicWrite(path.join(dir, 'preview.png'), toPngBuffer(scaleNearest(img, scale)));
  } catch {
    // Preview is best-effort; never fail a save over it.
  }
}

/**
 * @param {string} dataDir
 * @param {string} docId
 */
export function deleteDocument(dataDir, docId) {
  fs.rmSync(docDir(dataDir, docId), { recursive: true, force: true });
}

/**
 * Load all persisted documents and references into the store. Corrupt entries
 * are skipped with a warning on stderr.
 * @param {string} dataDir
 * @param {Store} store
 */
export function loadStore(dataDir, store) {
  const docsRoot = path.join(dataDir, 'documents');
  if (fs.existsSync(docsRoot)) {
    for (const entry of fs.readdirSync(docsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const doc = loadDocument(dataDir, entry.name);
        store.docs.set(doc.id, doc);
      } catch (e) {
        console.error(`pixel-mcp: skipping corrupt document '${entry.name}': ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  const refsRoot = path.join(dataDir, 'refs');
  if (fs.existsSync(refsRoot)) {
    for (const f of fs.readdirSync(refsRoot)) {
      if (!f.endsWith('.png')) continue;
      try {
        const { w, h, rgba } = decodePng(fs.readFileSync(path.join(refsRoot, f)));
        store.refs.set(f.slice(0, -4), { w, h, rgba });
      } catch (e) {
        console.error(`pixel-mcp: skipping corrupt reference '${f}': ${e instanceof Error ? e.message : e}`);
      }
    }
  }
}

/**
 * Load one document from disk if it exists there, for resolving a doc_id that
 * is not in memory (e.g. minted by another server process sharing the data
 * dir). Returns null when absent; corrupt entries warn on stderr and return
 * null rather than throwing.
 * @param {string} dataDir
 * @param {string} docId
 * @returns {Doc | null}
 */
export function tryLoadDocument(dataDir, docId) {
  if (!fs.existsSync(path.join(docDir(dataDir, docId), 'document.json'))) return null;
  try {
    return loadDocument(dataDir, docId);
  } catch (e) {
    console.error(`pixel-mcp: failed to load document '${docId}': ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/**
 * @param {string} dataDir
 * @param {string} docId
 * @returns {Doc}
 */
function loadDocument(dataDir, docId) {
  const dir = docDir(dataDir, docId);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'document.json'), 'utf8'));
  if (meta.version !== FORMAT_VERSION) {
    throw new Error(`unsupported format version ${meta.version}`);
  }
  /** @type {Map<string, Uint8Array>} */
  const cels = new Map();
  const size = meta.width * meta.height;
  for (const frame of meta.frames) {
    for (const layer of meta.layers) {
      const key = celKey(frame.id, layer.id);
      const file = path.join(dir, 'cels', `${key.replace('/', '__')}.bin`);
      let buf = new Uint8Array(size);
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file);
        if (raw.length === size) buf = new Uint8Array(raw);
        else console.error(`pixel-mcp: cel ${docId}/${key} has wrong size, using empty`);
      }
      cels.set(key, buf);
    }
  }
  /** @type {Doc} */
  const doc = {
    id: docId,
    width: meta.width,
    height: meta.height,
    palette: meta.palette,
    layers: meta.layers,
    frames: meta.frames,
    cels,
    activeLayerId: meta.activeLayerId,
    activeFrame: Math.min(meta.activeFrame ?? 0, meta.frames.length - 1),
    symmetry: meta.symmetry ?? 'none',
    tileMode: meta.tileMode ?? 'none',
    undoStack: [],
    redoStack: [],
    checkpoints: new Map(),
    stamps: new Map(
      Object.entries(meta.stamps ?? {}).map(([name, s]) => {
        const st = /** @type {{w: number, h: number, data: string, mask: string}} */ (s);
        return [name, { w: st.w, h: st.h, data: unb64(st.data), mask: unb64(st.mask) }];
      }),
    ),
    selections: new Map(Object.entries(meta.selections ?? {}).map(([name, m]) => [name, unb64(/** @type {string} */ (m))])),
    waivers: (meta.waivers ?? []).map((/** @type {{id: number, rule: string, mask?: string, note?: string}} */ w) => ({
      id: w.id, rule: w.rule,
      ...(w.mask ? { mask: unb64(w.mask) } : {}),
      ...(w.note ? { note: w.note } : {}),
    })),
    nextLayerId: meta.nextLayerId ?? meta.layers.length + 1,
    nextFrameId: meta.nextFrameId ?? meta.frames.length + 1,
    nextWaiverId: meta.nextWaiverId ?? 1,
  };
  savedRefs.set(doc, new Map(doc.cels));
  return doc;
}

/**
 * @param {string} dataDir
 * @param {string} refId
 * @param {Buffer} pngBytes
 */
export function saveReference(dataDir, refId, pngBytes) {
  const dir = path.join(dataDir, 'refs');
  fs.mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, `${refId}.png`), pngBytes);
}
