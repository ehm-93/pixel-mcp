import { randomBytes } from 'node:crypto';
import { MAX_DIM, MAX_FRAMES, UNDO_DEPTH } from './constants.js';
import { UserError, check, must } from './errors.js';
import { buildPalette } from './palette.js';

/** @typedef {import('./types.js').Doc} Doc */
/** @typedef {import('./types.js').Store} Store */
/** @typedef {import('./types.js').Snapshot} Snapshot */
/** @typedef {import('./types.js').Layer} Layer */
/** @typedef {import('./types.js').Frame} Frame */

/** @returns {Store} */
export function createStore() {
  return { docs: new Map(), refs: new Map() };
}

/**
 * Mint a document id. Random rather than sequential so ids minted by parallel
 * server processes sharing a data dir cannot collide, and a doc_id stays a
 * durable reference across sessions.
 * @param {Store} store
 * @returns {string}
 */
function newDocId(store) {
  for (;;) {
    const id = `doc-${(randomBytes(4).readUInt32BE(0) % 36 ** 6).toString(36).padStart(6, '0')}`;
    if (!store.docs.has(id)) return id;
  }
}

/**
 * @param {string} frameId
 * @param {string} layerId
 */
export function celKey(frameId, layerId) {
  return `${frameId}/${layerId}`;
}

/**
 * @param {Store} store
 * @param {string} docId
 * @returns {Doc}
 */
export function getDoc(store, docId) {
  return must(
    store.docs.get(docId),
    `Unknown doc_id '${docId}'. Open documents: ${[...store.docs.keys()].join(', ') || '(none)'}. Use create_document or open_document first.`,
  );
}

/**
 * @param {Store} store
 * @param {Object} opts
 * @param {number} opts.width
 * @param {number} opts.height
 * @param {string | string[]} opts.palette preset name or hex list
 * @returns {Doc}
 */
export function createDocument(store, { width, height, palette }) {
  check(
    Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1 && width <= MAX_DIM && height <= MAX_DIM,
    `Canvas size must be between 1x1 and ${MAX_DIM}x${MAX_DIM}; got ${width}x${height}.`,
  );
  const id = newDocId(store);
  /** @type {Layer} */
  const layer = { id: 'L1', name: 'background', visible: true, locked: false, opacity: 255 };
  /** @type {Frame} */
  const frame = { id: 'F1', durationMs: 100 };
  /** @type {Doc} */
  const doc = {
    id,
    width,
    height,
    palette: buildPalette(palette),
    layers: [layer],
    frames: [frame],
    cels: new Map([[celKey(frame.id, layer.id), new Uint8Array(width * height)]]),
    activeLayerId: layer.id,
    activeFrame: 0,
    symmetry: 'none',
    tileMode: 'none',
    undoStack: [],
    redoStack: [],
    checkpoints: new Map(),
    stamps: new Map(),
    selections: new Map(),
    waivers: [],
    nextLayerId: 2,
    nextFrameId: 2,
    nextWaiverId: 1,
  };
  store.docs.set(id, doc);
  return doc;
}

/**
 * Resolve a layer by id or name; defaults to the active layer.
 * @param {Doc} doc
 * @param {string} [ref]
 * @returns {Layer}
 */
export function resolveLayer(doc, ref) {
  const target = ref ?? doc.activeLayerId;
  const layer = doc.layers.find((l) => l.id === target) ?? doc.layers.find((l) => l.name === target);
  return must(
    layer,
    `No layer '${target}'. Layers: ${doc.layers.map((l) => `${l.id} ("${l.name}")`).join(', ')}.`,
  );
}

/**
 * Resolve a frame index; defaults to the active frame.
 * @param {Doc} doc
 * @param {number} [index]
 * @returns {number}
 */
export function resolveFrame(doc, index) {
  const i = index ?? doc.activeFrame;
  check(
    Number.isInteger(i) && i >= 0 && i < doc.frames.length,
    `Frame ${i} does not exist; document has frames 0-${doc.frames.length - 1}.`,
  );
  return i;
}

/**
 * @param {Doc} doc
 * @param {number} frameIndex
 * @param {string} layerId
 * @returns {Uint8Array}
 */
export function getCel(doc, frameIndex, layerId) {
  const frame = must(doc.frames[frameIndex], `Frame ${frameIndex} does not exist.`);
  return must(doc.cels.get(celKey(frame.id, layerId)), `Missing cel for frame ${frameIndex}, layer ${layerId}.`);
}

/**
 * Copy-on-write acquisition of a cel buffer for mutation. Always installs a
 * fresh copy so buffers captured by snapshots stay immutable.
 * @param {Doc} doc
 * @param {number} frameIndex
 * @param {string} layerId
 * @returns {Uint8Array}
 */
export function celForWrite(doc, frameIndex, layerId) {
  const frame = must(doc.frames[frameIndex], `Frame ${frameIndex} does not exist.`);
  const key = celKey(frame.id, layerId);
  const copy = new Uint8Array(must(doc.cels.get(key), `Missing cel ${key}.`));
  doc.cels.set(key, copy);
  return copy;
}

/**
 * @param {Doc} doc
 * @returns {Snapshot}
 */
export function snapshot(doc) {
  return {
    width: doc.width,
    height: doc.height,
    palette: doc.palette.map((c) => ({ ...c })),
    layers: doc.layers.map((l) => ({ ...l })),
    frames: doc.frames.map((f) => ({ ...f })),
    cels: new Map(doc.cels),
    activeLayerId: doc.activeLayerId,
    activeFrame: doc.activeFrame,
    symmetry: doc.symmetry,
    tileMode: doc.tileMode,
  };
}

/**
 * @param {Doc} doc
 * @param {Snapshot} s
 */
export function restoreSnapshot(doc, s) {
  doc.width = s.width;
  doc.height = s.height;
  doc.palette = s.palette.map((c) => ({ ...c }));
  doc.layers = s.layers.map((l) => ({ ...l }));
  doc.frames = s.frames.map((f) => ({ ...f }));
  doc.cels = new Map(s.cels);
  doc.activeLayerId = s.activeLayerId;
  doc.activeFrame = Math.min(s.activeFrame, s.frames.length - 1);
  doc.symmetry = s.symmetry;
  doc.tileMode = s.tileMode;
}

/**
 * Run a mutation atomically: on success the before-state is pushed onto the
 * undo stack and redo is cleared; on any error the document is restored
 * untouched and the error propagates.
 * @template T
 * @param {Doc} doc
 * @param {() => T} fn
 * @returns {T}
 */
export function withEdit(doc, fn) {
  const before = snapshot(doc);
  try {
    const result = fn();
    doc.undoStack.push(before);
    if (doc.undoStack.length > UNDO_DEPTH) doc.undoStack.shift();
    doc.redoStack.length = 0;
    return result;
  } catch (e) {
    restoreSnapshot(doc, before);
    throw e;
  }
}

/**
 * @param {Doc} doc
 * @param {number} steps
 * @returns {number} steps actually undone
 */
export function undo(doc, steps) {
  let done = 0;
  while (done < steps && doc.undoStack.length > 0) {
    const s = /** @type {Snapshot} */ (doc.undoStack.pop());
    doc.redoStack.push(snapshot(doc));
    restoreSnapshot(doc, s);
    done++;
  }
  return done;
}

/**
 * @param {Doc} doc
 * @param {number} steps
 * @returns {number} steps actually redone
 */
export function redo(doc, steps) {
  let done = 0;
  while (done < steps && doc.redoStack.length > 0) {
    const s = /** @type {Snapshot} */ (doc.redoStack.pop());
    doc.undoStack.push(snapshot(doc));
    restoreSnapshot(doc, s);
    done++;
  }
  return done;
}

/**
 * @param {Doc} doc
 * @param {string} label
 */
export function setCheckpoint(doc, label) {
  doc.checkpoints.set(label, snapshot(doc));
}

/**
 * @param {Doc} doc
 * @param {string} label
 * @returns {Snapshot}
 */
export function getCheckpoint(doc, label) {
  return must(
    doc.checkpoints.get(label),
    `No checkpoint '${label}'. Checkpoints: ${[...doc.checkpoints.keys()].join(', ') || '(none)'}. Create one with the checkpoint tool.`,
  );
}

/**
 * Validate a frame count change.
 * @param {Doc} doc
 * @param {number} delta
 */
export function checkFrameCount(doc, delta) {
  const n = doc.frames.length + delta;
  if (n > MAX_FRAMES) throw new UserError(`Documents support at most ${MAX_FRAMES} frames.`);
  if (n < 1) throw new UserError('Documents must keep at least one frame.');
}
