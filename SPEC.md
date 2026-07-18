# Pixel Art Tool Server: Software Specification

Version 0.2 draft (revised after first live agent test: export delivery, lint waivers and rule precision, stamp/symmetry interaction, perception-vs-output split for animation tools; texturing additions: shading/blend/scatter, seamless tile mode, direct image import; ergonomics from the second test: per-project default export scale, native palette extraction; multi-agent additions: durable document references, cross-document compose, fan-out concurrency model)

## 1. Purpose

A tool server that lets an LLM create and edit pixel art reliably. The design compensates for two model weaknesses: no persistent visual perception of the work in progress, and poor spatial precision when output is linearized text. Every design decision should be tested against the question "does this shorten the loop between making a change and seeing whether it worked?"

Target output sizes: 8x8 to 128x128. The server is expected to be exposed as an MCP server or equivalent function-calling interface.

## 2. Scope

In scope: static sprites, tilesets, small animations (up to 64 frames), indexed-color workflows, reference-image quantization, automated quality linting.

Out of scope: freeform digital painting, resolutions above 256x256, vector output, audio, game engine integration. Export formats beyond PNG, GIF, and Aseprite JSON are deferred.

## 3. Definitions

| Term | Meaning |
|---|---|
| Document | Top-level container. Holds canvas dimensions, palette, layers, frames, and metadata. |
| Canvas | The pixel grid. Fixed width and height per document. |
| Palette | Ordered list of up to 64 RGBA colors. Index 0 is always transparent. |
| Layer | A named, ordered, independently editable pixel grid the size of the canvas. |
| Frame | A point on the animation timeline. Each frame holds per-layer pixel data. |
| Cel | The pixel data of one layer at one frame. |
| Grid text | The character-based text serialization of pixel data (section 6). |

## 4. Architecture overview

Single stateful server process. State is a set of open documents keyed by document ID. All edits are synchronous and atomic: a tool call either fully applies or fully fails. The server maintains an undo stack per document (minimum depth 50).

Document IDs are durable references, not session handles. IDs are collision-resistant random tokens (`doc-x7k2q9`), every successful mutation is written through to disk, and a doc_id that is not in memory is resolved from disk on demand. An ID minted in one session therefore works in another session, after a restart, and — the motivating case — inside a subagent that was handed only the ID in its prompt. Undo stacks and checkpoints remain in-memory per process, like a normal editor.

The concurrency model is one writer per document; parallelism happens across documents. Concurrent edits to a single document are deliberately uncoordinated (section 13): the per-document undo stack, checkpoints, stamp and selection namespaces, and active layer/frame defaults are shared by everyone touching that document, so two agents interleaving edits on one document will clobber each other's defaults and undo history. Multi-agent workflows split work into one document per agent and assemble with `copy_from_document` (section 7.4, section 12).

Rendering is done server-side. The model never receives raw pixel buffers; it receives either grid text or rendered PNG images at viewing scale.

## 5. Data model

### 5.1 Document

```
Document {
  id: string
  width: int        // 1..256
  height: int       // 1..256
  palette: Color[]  // length 2..64, palette[0] = transparent
  layers: Layer[]   // ordered bottom to top, length 1..16
  frames: Frame[]   // length 1..64
  symmetry: "none" | "vertical" | "horizontal" | "both"
  undo_stack, redo_stack
}
```

### 5.2 Color

RGBA, 8 bits per channel. Palette entries have an optional `name` ("skin_shadow") and an optional `ramp` tag grouping related shades ("skin": [4,5,6]).

### 5.3 Layer

```
Layer {
  id: string
  name: string
  visible: bool
  locked: bool
  opacity: 0..255   // applied at composite time
}
```

Pixel data is stored per cel as a width x height array of palette indices.

### 5.4 Constraints

- All pixel values are palette indices. There is no direct-color mode. This is deliberate: it keeps the text serialization compact and makes palette-wide operations trivial.
- Deleting a palette entry requires a remap target for existing pixels using that index.
- Canvas resize requires an anchor (one of nine positions) and fills new area with index 0.

## 6. Grid text format

The canonical text serialization the model reads and writes.

- One character per pixel. One line per row. Top row first.
- Characters map to palette indices: `.` = 0 (transparent), then `0-9`, `a-z`, `A-Z` for indices 1 through 61, and `#`, `@` for 62, 63.
- Every grid text response is preceded by a header line: `grid 16x16 palette=8` and followed by a legend mapping characters to palette names and hex values.
- An optional `coords` mode prefixes each row with its y index and adds an x-axis ruler line every response. Default on for grids 24px and wider.

Example (8x8, 4-color smiley):

```
grid 8x8 palette=4
.111111.
11111111
11211211
11111111
12111121
11222211
11111111
.111111.
legend: 1=yellow #f8e030  2=black #202020
```

Rationale: a 32x32 grid is 1k characters in this form versus roughly 7k as hex triplets, and the model can pattern-match shapes in it directly.

## 7. Tool API

All tools take `doc_id` unless noted. All editing tools return: the operation result, the bounding box of changed pixels, and a `render` of the changed region (section 8) unless the caller passes `render: false`. Coordinates are zero-based, x right, y down.

### 7.1 Document lifecycle

| Tool | Parameters | Behavior |
|---|---|---|
| `create_document` | width, height, palette (list of hex or preset name) | Returns doc_id. Presets: `gameboy`, `nes`, `pico8`, `sweetie16`, `grayscale4`. |
| `open_document` | png_base64 or path, max_colors | Imports a PNG and quantizes if needed. Exactly one image input is required; relative paths resolve against the server working directory. |
| `export` | format: png \| gif \| aseprite_json, scale, path?, return_base64? | Writes a real file and returns its absolute path. Destination is `path` when given, else an exports directory under the server data dir. `return_base64` additionally returns the raw bytes for callers that cannot reach the server filesystem. Exports are delivery, not perception: the response contains no rendered image, because an image in the model's context cannot be handed to a human. PNG/GIF use nearest-neighbor scaling. `scale` defaults to a per-project value (built-in 4, overridable with the `PIXEL_MCP_EXPORT_SCALE` env var) so projects whose delivery target is native resolution — game textures sampled by an engine want scale 1, not an upscaled preview — set it once instead of passing it on every call. |
| `resize_canvas` | width, height, anchor | |
| `undo` / `redo` | steps | |
| `describe` | none | Full document state summary: size, palette with usage counts, layers, frames, symmetry mode. |

### 7.2 Palette

| Tool | Parameters | Behavior |
|---|---|---|
| `set_palette_color` | index, hex, name | |
| `add_palette_color` | hex, name | Fails at 64 entries. |
| `remove_palette_color` | index, remap_to | Remaps existing pixels. |
| `swap_palette_indices` | a, b | Swaps colors and all pixel references. |
| `generate_ramp` | base_hex, steps, hue_shift, name | Appends a shading ramp. Hue-shifts shadows toward cool and highlights toward warm by default. |
| `replace_color` | from_index, to_index, region? | Pixel-level replace, palette untouched. |
| `mix_palette_colors` | a, b, t, name, into_index? | Append (or overwrite) the sRGB interpolation of two palette colors. The indexed-color stand-in for blending two shades into a real third entry. |
| `adjust_palette_color` | index, lightness, saturation, hue, as_new, name | HSL nudge of a palette color in place (all pixels using it update) or as a fresh appended variant. Saves the model from hand-computing hex for darken/lighten. |
| `extract_palette` | png_base64 or path, max_colors, sort | Median-cut a PNG into a list of hex colors and a swatch render, without creating a document. The colors feed straight into `create_document` or `add_palette_color`. This is the in-server way to derive a palette from a reference image: `open_document` brings in the pixels too, and pulling a palette from an external image previously meant routing through a separate quantizer. |

### 7.3 Drawing primitives

All accept `layer_id` (default: active layer) and respect document symmetry mode and layer locks.

| Tool | Parameters |
|---|---|
| `set_pixels` | pixels: list of {x, y, index} |
| `line` | x1, y1, x2, y2, index. Pixel-perfect Bresenham with optional `no_doubles` to remove L-shaped double pixels. |
| `rect` | x, y, w, h, index, filled: bool |
| `ellipse` | cx, cy, rx, ry, index, filled: bool |
| `flood_fill` | x, y, index, contiguous: bool |
| `outline` | region or layer, index, mode: outside \| inside. Draws a 1px border around all non-transparent pixels. |
| `paste_grid` | x, y, grid_text. Bulk write of a region using the section 6 format. `.` may mean transparent or skip, controlled by `skip_transparent`. |
| `shade` | region?, direction: darker \| lighter, steps, mode: ramp \| nearest \| auto. Recolor existing pixels lighter or darker. |
| `dither_gradient` | region, from_index, to_index, axis: horizontal \| vertical \| radial, pattern: bayer \| checker. Ordered-dither gradient between two palette colors. |
| `scatter` | region, indices, density, seed, weights?. Stochastic grain: scatter pixels from an index set across a region at a coverage fraction. |
| `import_image` | png_base64 or path, x, y, width?, height?, palette: document \| extend, dither?, to_layer?, as_stamp?. Drop an external PNG onto the canvas. |

`paste_grid` is the workhorse for initial block-in: the model drafts a region as text and writes it in one call.

`shade`, `dither_gradient`, and `scatter` are the texturing tools, and all three resolve to palette indices — there is no direct-color mode (section 5.4). `shade` moves a pixel along its `ramp` when the color belongs to one, and otherwise snaps to the nearest palette color in the requested lightness direction; this is the indexed-color form of darken/lighten. `dither_gradient` is the indexed-color form of blending: a 50 percent mix of two indices is not a storable third index unless that color exists, so a smooth-looking transition is produced by ordered dithering between the two endpoints (and `mix_palette_colors` exists for when a real in-between entry is wanted instead). `scatter` is deterministic for a given `seed`, so a grain pass can be reproduced exactly — texture work depends on being able to re-run a scatter and get the same noise. All three respect symmetry like other drawing tools (`shade` excepted: it is derived from existing pixels, so it never mirrors). `import_image` fills the gap between `open_document` (which makes a new document) and `quantize_reference` (which is reference-driven and canvas-sized): it resamples a PNG to a target size, maps it to the document palette (optionally extending the palette with median-cut colors), and writes it at a position or stores it as a named stamp.

### 7.4 Region operations

Regions are specified as a rect, a lasso (pixel list), or `selection` referencing a server-stored named selection.

| Tool | Parameters |
|---|---|
| `copy_region` / `cut_region` | region, name. Stores a named stamp. |
| `paste_stamp` | name, x, y, flip_h, flip_v, rotate: 0\|90\|180\|270 |
| `move_region` | region, dx, dy |
| `mirror_region` | region, axis |
| `shift_layer` | dx, dy, wrap: bool |
| `clear_region` | region |
| `copy_from_document` | from_doc_id, region?, from_layer?, from_frame?, x, y, palette: extend \| nearest |

`copy_from_document` copies pixels from another document into this one, lossless in palette-index space. Source colors that exist identically in the destination palette map to those entries; unmatched colors are appended (`extend`, the default, fails past 64 entries) or snapped to the perceptually nearest existing entry (`nearest`). The source defaults to its flattened visible layers and may be any region; the source document is never modified, and the destination gets a single undo step covering both the palette extension and the pixel writes. Like `paste_stamp`, it places content and so ignores symmetry by default. This is the assembly primitive for multi-agent fan-out (section 12): subagents draw parts in their own scratch documents, then a parent composes them without the palette drift of an export/import round trip.

### 7.5 Layers

`add_layer`, `remove_layer`, `rename_layer`, `reorder_layer`, `set_layer_visibility`, `set_layer_lock`, `merge_down`, `set_active_layer`. Conventional semantics.

### 7.6 Viewing and rendering

| Tool | Parameters | Behavior |
|---|---|---|
| `view` | region?, scale?, grid_overlay: bool, coords: bool, layers: all \| list, frame? | Returns a rendered PNG (section 8). The primary perception tool. |
| `view_text` | region?, layer?, frame? | Returns grid text. |
| `view_diff` | since: undo-stack marker | Side-by-side before/after render plus a render highlighting only changed pixels. |
| `view_window` | cx, cy, size: 16\|32 | Zoomed view of a window, with the full canvas rendered small alongside for context. The intended workflow for 64px+ canvases. |
| `view_tiled` | reps: 2\|3, scale?, frame? | Renders the canvas repeated reps×reps with the tile boundaries marked, so seams are visible. The perception tool for seamless textures: a tile only reads as seamless when seen tiled. |
| `checkpoint` | label | Marks the undo stack for later `view_diff` calls. |

### 7.7 Reference handling

| Tool | Parameters | Behavior |
|---|---|---|
| `load_reference` | png_base64 or path, ref_id | Stores a reference image. |
| `quantize_reference` | ref_id, width, height, palette: document \| auto, dither: none \| ordered | Downsamples and palette-maps the reference. Returns grid text and render. Can write directly to a layer with `to_layer`. |
| `view_reference` | ref_id, beside_canvas: bool | Renders the reference next to the current canvas at matched display size. |

### 7.8 Animation

| Tool | Parameters | Behavior |
|---|---|---|
| `add_frame` | duplicate_from?, duration_ms | |
| `remove_frame`, `reorder_frame`, `set_frame_duration` | | |
| `view_frames` | frames?, onion: bool | Horizontal strip render. With `onion`, each frame shows the previous frame at 40 percent opacity beneath it. |
| `preview_gif` | scale, loop | Returns an animated GIF. |
| `copy_cel` | from_frame, to_frame, layer | |

The animation tools split into model-facing and human-facing, and consuming
agents should treat them that way: `view_frames` (and per-frame `view`) is the
model's perception channel — most clients render an animated GIF as a single
still in model context, so `preview_gif` verifies nothing. `preview_gif` and
`export` are output for humans.

### 7.9 Linting

`lint(region?, rules?)` runs all checks by default and returns a list of findings, each with rule ID, severity, coordinates, and a one-line fix suggestion. A render with findings circled is included.

Findings the model has judged and waived must stay waived: `lint_waive(rule, region?, note?)` records a persistent waiver (rule-wide, or scoped to a region) and `lint_unwaive(waiver_id?)` removes one or all. Waived findings are suppressed from subsequent lint runs and reported only as a count. Without this, every pass re-litigates the same accepted findings.

Rules:

| ID | Check |
|---|---|
| `orphans` | Single pixels with no same-color neighbor. |
| `doubles` | Inconsistent step rhythm along single-width diagonal staircases: a run whose length breaks the rhythm its neighbors agree on. A uniform 2-over-1 staircase is not a jaggy — every ellipse at sprite scale is built from one — so flagging every 2-over-1 transition is wrong by construction. |
| `banding` | Parallel bands of shading hugging an outline. |
| `pillow_shading` | Concentric shading rings centered in a shape. |
| `unused_colors` | Palette entries used zero or one time. |
| `near_duplicates` | Palette pairs closer than a perceptual delta-E threshold. |
| `broken_outline` | Gaps in an otherwise closed outline. |
| `symmetry_drift` | Asymmetric regions while a symmetry mode is set: one finding per contiguous asymmetric region with its pixel count and bounding box, not one per pixel. |
| `stray_alpha` | Pixels outside the main silhouette (dust). |
| `tile_seams` | Wrap-edge pairs whose color jump across the seam is both large and sharper than the texture's own interior gradient there. Runs only when a tile mode is set (or the rule is requested explicitly), so it never fires on ordinary sprites. |

Lint findings are advisory. The server never auto-fixes.

## 8. Rendering requirements

- Nearest-neighbor scaling only. No smoothing under any circumstances.
- Default display size: the canvas scaled so its longer side is between 320 and 640 px. `view_window` renders windows at 16x or 32x zoom.
- Grid overlay: 1px lines at 25 percent opacity, heavier line every 8 pixels.
- Coordinate ruler: axis labels every 8 pixels along top and left edges, outside the canvas area.
- Transparent pixels render on a light checkerboard.
- Background color of the surrounding chrome must be neutral gray, not white, so light palettes stay readable.
- Every editing tool's response render shows the changed bounding box expanded by 4 px of context, plus a small whole-canvas thumbnail.

## 9. Symmetry and tile modes

When document symmetry is set, every drawing and region tool mirrors writes across the axis automatically. The axis sits at width/2 (between columns for even widths, on the center column for odd widths). Tools accept `ignore_symmetry: true` per call for deliberate asymmetric details. The `symmetry_drift` lint rule reports violations introduced via `ignore_symmetry` or before the mode was enabled.

`paste_stamp` is the exception: it defaults to ignoring symmetry. Stamps are placed content, not strokes, and mirroring one silently flips deliberate asymmetry — a light-source highlight pasted under symmetry would be corrupted with no error anywhere. Passing `ignore_symmetry: false` opts back into mirroring, and the response warns when the stamp content is asymmetric about the active axis.

Tile mode (`set_tile_mode`, one of `none`, `horizontal`, `vertical`, `both`) supports seamless textures, which are the common case for game tilesets and block art. While set, drawing writes that fall off a tiling edge wrap to the opposite edge, so a stroke drawn across a seam continues on the other side; `horizontal` joins the left and right edges, `vertical` the top and bottom. Tile mode activates the `tile_seams` lint rule and is the subject of `view_tiled`. Tile mode and symmetry are independent and may both be set. Wrapping applies to the per-pixel writes of the drawing primitives; region operations that pre-validate bounds (e.g. `move_region`) reject out-of-bounds placement before wrapping, and layer-wide repositioning across a seam is done with `shift_layer`'s existing `wrap` option.

## 10. Error handling

- Out-of-bounds coordinates: reject the whole call, name the first offending coordinate. Editing tools accept `clip: true` to silently discard out-of-bounds pixels instead.
- Invalid palette index: reject, include current palette size.
- Grid text shape mismatch in `paste_grid`: reject, report expected versus received dimensions and the first bad row.
- Locked layer write: reject with layer name.
- All rejections leave the document unchanged.

Error messages must be one or two sentences and actionable. The model will read them verbatim.

## 11. Limits and performance

- Max canvas 256x256, max 16 layers, max 64 frames, max 64 palette entries.
- Any single tool call must complete in under 500 ms at max canvas size.
- Render responses capped at 1024x1024 output pixels; larger requests are clamped with a warning.
- Grid text responses for regions over 64x64 are rejected with guidance to use `view_window`; full-canvas text at that size wastes context and exceeds the model's reliable reading span.

## 12. Recommended workflow (informative)

This section is guidance for the system prompt of the consuming agent, not server behavior.

1. Create document with a small palette (8 to 16 colors) or quantize a reference into a layer.
2. Block in the silhouette with `paste_grid`, `rect`, and `flood_fill` on a base layer. Enable symmetry if the subject allows.
3. `view` after every two or three edits. Never claim a result without viewing it. For a planned sequence of edits, pass `render: false` on each edit and batch-verify with explicit `view` calls at milestones — the per-edit render is right for single corrections but wasteful mid-sequence.
4. Refine with `view_window` patches on canvases above 48px. Work one window at a time.
5. Run `lint` before declaring any milestone done. Fix each finding or waive it with `lint_waive` so it stays waived on the next pass.
6. Use `checkpoint` plus `view_diff` when attempting risky changes.
7. Export with `scale` 8 or higher for human review.
8. Fan-out (subagents): parallelize across documents, never within one. The parent creates a document per subagent (or each subagent creates its own scratch document) and the doc_id travels in the subagent prompt — IDs are durable references that resolve from disk on demand, so they work regardless of which session or process minted them. Subagents working anywhere near a shared document must pass `layer` and `frame` explicitly on every call and never call `set_active_layer`/`set_active_frame`: active defaults are per-document shared state, and `add_layer`/`add_frame` also move them as a side effect. The parent assembles results with `copy_from_document`.

## 13. Non-goals

- No brush dynamics, anti-aliased tools, or layer compositing blend modes beyond normal. (Color-mixing operations are a separate matter and are supported: `dither_gradient` blends two indices spatially via dithering, and `mix_palette_colors` blends them into a new palette entry. Neither is a layer blend mode.)
- No automatic "make it better" operations. The server provides perception and precision; judgment stays with the model.
- No multi-user or concurrent editing of a single document. Multi-agent parallelism is supported, but across documents: one writer per document, assembled with `copy_from_document` (sections 4 and 12). Edit tokens, locking, or per-session active state to make same-document concurrent writes safe are explicitly out of scope.

## 14. Open questions

- ~~Tile mode: wrap-around rendering and edge-matching lint checks for seamless tiles. Likely v0.2.~~ Implemented in v0.2: `set_tile_mode` (wrap-aware drawing), `view_tiled` (tiled preview), and the `tile_seams` lint rule (section 9, 7.6, 7.9). Open refinement: edge-match checks currently flag color discontinuity across the wrap; a deeper structural seam check (matching silhouette/feature continuity, not just adjacent color) is still manual.
- Selective outline color per neighbor (selout shading) as a primitive versus leaving it manual.
- Whether `quantize_reference` should support posterize-then-cleanup pipelines or stay single-step.
