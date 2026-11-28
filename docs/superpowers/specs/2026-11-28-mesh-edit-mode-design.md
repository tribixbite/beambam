# Mesh Edit Mode — Design

**Date:** 2026-11-28
**Status:** Approved (approach A), building
**Area:** web UI (beambam.boo/print), geometry

## Goal

An **edit mode** in the 3D preview to tweak an imported STL/3MF **before slicing**: push/pull a flat
(coplanar) region, cut/subtract a hole or notch, resize/scale, move/rotate a part, union two parts, and
split/remove a segment. Mesh-based, client-side. Selection **reuses the colorize part-picker** (same
region-detection code, sensitivity/crease scales, and selection modes) — DRY. The edited mesh is sliced
through the existing upload path.

First acceptance test: on the Yoto nameplate (plate 3), select the raised border and **flatten it to the
background** (push it down level with the background), then slice — verified via CFC on the deployed site.

## Approach (A)

Client-side editor built on `manifold-3d` (WASM CSG kernel, runs under the browser/bun) in a Web Worker,
on top of the existing three.js `Preview.svelte`. No daemon round-trips for geometry.

```
tap → SelectionPicker (shared) → triangle set
                                      │
          operation (push/pull, cut, union, scale, move/rotate, split) + params
                                      │
                         mesh-worker (manifold-3d)  → new part mesh(es)
                                      │
     edit history (undo/redo)   Preview re-render   serialize → /slice (as today for paint)
```

## Components

### 1. Shared selection — `selection.ts` + `SelectionTools.svelte`
Factor the region detection out of paint so colorize **and** edit use one implementation (DRY):
- `selection.ts` re-exports / owns `regionAround`, `ringAround`, `boundaryOf`, `triangleNormal`,
  `mirrorTriangles` (moved from `paintregion.ts`; paint keeps importing them) and adds `planeOf(tris)`
  (best-fit plane + whether the set is near-coplanar) and `segmentAround(seed)` (connected component by
  edge adjacency, for split/remove).
- `SelectionTools.svelte` — the mode buttons (**Face / Region / Part / Fill / Brush**) + the **crease
  sensitivity** slider + brush radius, extracted from `ColorPaint.svelte`. Emits the current
  mode/crease/brush. Both `ColorPaint` and the new `EditPanel` embed it, so the selection UX is identical.
- A tap gives a seed triangle (existing `Preview` raycast → part + faceIndex); the picker returns the
  selected triangle set, highlighted in the preview (reuse the paint highlight path with an edit colour).

### 2. Geometry worker — `mesh-worker.ts` + `meshops.ts`
`manifold-3d` loaded once in a Worker. `meshops.ts` holds pure, unit-testable functions (run headlessly
under bun, like the Yoto-caddy manifold work); the worker just marshals `{op, partId, params}` messages.
- `toManifold(part)` — merge coincident vertices (STLs are often non-manifold) → `Manifold`; report if it
  can't be made watertight (then ops that need a solid are disabled for that part, transforms still work).
- **push/pull(tris, dist)** — plane of the region (`planeOf`); extract the boundary loop(s) of `tris`;
  build a `CrossSection` from the loop; `extrude` a prism of height `|dist|` along the plane normal; `dist>0`
  **union** (add material), `dist<0` **difference** (remove). "Flatten to a reference level" = push by the
  signed gap to an adjacent coplanar region (snap target computed from neighbours).
- **cut(primitive, transform)** / **union(partA, partB)** — booleans.
- **transform(part, matrix)** — scale (uniform/per-axis, mm or %), move, rotate; `Manifold.transform`.
- **split/remove(tris)** — connected-segment removal: drop the segment's triangles (remove) or separate it
  into a new part (split), by edge-adjacency from the selection.
- Output is converted back to `{positions, indices, normals}` for a `PreviewPart`.

### 3. Edit UI — `EditPanel.svelte`
Toggled like paint (mutually exclusive with it). Holds `SelectionTools`, an operation bar (push/pull, cut,
scale, move/rotate, union, split/remove), a **numeric field** (mm/°/%) and a **drag handle** in the
preview for push/pull along the region normal (snap to adjacent levels). Undo/redo. Edits stack as an
operation list on the live part buffers; "Reset" restores the loaded mesh.

### 4. Slice integration
The edited parts serialize to a 3MF the same way painted models do (`worker-client.serializePainted`'s
sibling `serializeEdited`), sent to `/slice`. Paint + edits compose (edit first, then paint survives on the
unchanged triangles). The daemon is unchanged.

## Data flow & isolation
Each unit is independently testable: `meshops.ts` (pure geometry, headless bun tests), `selection.ts`
(pure, existing paint tests cover the shared parts), `mesh-worker.ts` (thin marshaller), the Svelte panels
(wiring). The preview stays the single three.js owner; edit/paint feed it part buffers.

## Error handling
- Non-manifold part → solid ops disabled with a one-line reason; transforms still allowed.
- A region that isn't near-coplanar → push/pull refuses with "pick a flatter region / raise sensitivity".
- Big meshes (tens of MB) → ops run per-part in the worker with a progress/cancel; warn before a slow one.
- A boolean that yields empty/degenerate geometry → keep the previous mesh, show the error.

## Testing
- `meshops.test.ts` (bun): push/pull a cube face adds/removes the expected volume; cut subtracts; union
  merges; transform scales; split/remove drops a segment; flatten-to-level removes a raised prism.
- Selection: existing paint region tests continue to pass after the move; add `planeOf`/`segmentAround`.
- End to end: the Yoto nameplate border flattened via CFC on the deployed site, then sliced (`ok`).

## Out of scope (future layers)
SketchUp drawing tools (line/arc/rectangle/circle), offset, follow-me, the inference engine, groups/
components, materials, fillet/chamfer. Noted in ROADMAP.
