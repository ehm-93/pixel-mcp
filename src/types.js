/** @typedef {{ r: number, g: number, b: number, a: number, name?: string, ramp?: string }} Color */
/** @typedef {{ id: string, name: string, visible: boolean, locked: boolean, opacity: number }} Layer */
/** @typedef {{ id: string, durationMs: number }} Frame */
/** @typedef {'none'|'vertical'|'horizontal'|'both'} Symmetry */
/** @typedef {{ x: number, y: number, w: number, h: number }} Rect */
/** @typedef {{ rect?: Rect, pixels?: Array<{x: number, y: number}>, selection?: string }} RegionSpec */
/** @typedef {{ w: number, h: number, data: Uint8Array, mask: Uint8Array }} Stamp */
/** @typedef {{ x: number, y: number, index: number }} Write */
/** @typedef {{ w: number, h: number, data: Uint8ClampedArray }} Img */
/** @typedef {{ w: number, h: number, rgba: Uint8ClampedArray }} Reference */
/** @typedef {{ rule: string, severity: 'info'|'warning', x: number|null, y: number|null, message: string, fix: string }} Finding */
/** @typedef {{ id: number, rule: string, mask?: Uint8Array, note?: string }} Waiver */

/**
 * Immutable point-in-time copy of everything undo must restore. Cel buffers
 * are shared by reference; all pixel writes go through copy-on-write
 * (see store.celForWrite), so a snapshot's buffers are never mutated.
 * @typedef {Object} Snapshot
 * @property {number} width
 * @property {number} height
 * @property {Color[]} palette
 * @property {Layer[]} layers
 * @property {Frame[]} frames
 * @property {Map<string, Uint8Array>} cels
 * @property {string} activeLayerId
 * @property {number} activeFrame
 * @property {Symmetry} symmetry
 * @property {Symmetry} tileMode
 */

/**
 * @typedef {Object} Doc
 * @property {string} id
 * @property {number} width
 * @property {number} height
 * @property {Color[]} palette palette[0] is always transparent
 * @property {Layer[]} layers ordered bottom to top
 * @property {Frame[]} frames
 * @property {Map<string, Uint8Array>} cels keyed `${frameId}/${layerId}`
 * @property {string} activeLayerId
 * @property {number} activeFrame
 * @property {Symmetry} symmetry
 * @property {Symmetry} tileMode when set, drawing wraps and the canvas tiles
 * @property {Snapshot[]} undoStack
 * @property {Snapshot[]} redoStack
 * @property {Map<string, Snapshot>} checkpoints
 * @property {Map<string, Stamp>} stamps
 * @property {Map<string, Uint8Array>} selections named region masks
 * @property {Waiver[]} waivers persistent lint suppressions
 * @property {number} nextLayerId
 * @property {number} nextFrameId
 * @property {number} nextWaiverId
 */

/** @typedef {Pick<Doc, 'width'|'height'|'palette'|'layers'|'frames'|'cels'>} DocLike */
/** @typedef {{ docs: Map<string, Doc>, refs: Map<string, Reference>, seq: number }} Store */

export {};
