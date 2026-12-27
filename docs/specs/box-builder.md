# Box builder — Specification

**Status**: In progress
**Area**: web UI
**Primary source**: `site/src/lib/box/` (`spec.ts`, `build.ts`, `plates.ts`, `boxsmith.ts`, `svgart.ts`, `BoxPanel.svelte`)
**Tests**: `site/src/lib/box/box.test.ts`; shell run: `site/scripts/box.ts`

## Summary

"Make a box" (print page, step 02) builds a printable storage box with a lift-off lid, a grid of separators and
SVG artwork cut through or engraved on any face, from scratch or from a Boxsmith (boxsmith.svideo.org) project
export, and opens each plate in the normal print flow.

## Motivation

Boxsmith designs layered laser-cut boxes: an outer wood with artwork cut through it over an inner wood that
shows through and is engraved. The same look prints well in two filament colours, but a laser design does not
print as it is (3 mm sheet walls, finger joints, kerf), and a box as wide as the plate cannot print as one
two-colour piece on an X2D: the right nozzle cannot reach the plate's left 20.5 mm, and colour changes on one
nozzle cost minutes per layer.

## How it works

```
Boxsmith export (.json) ──readBoxsmith──▶ BoxSpec ◀── panel fields, readSvg(SVG) per face
BoxSpec ──buildBox (manifold-3d)──▶ pieces (one colour each, print orientation + assembled position)
pieces ──layOut──▶ plates (one colour each) ──plate3mf (writeEdited3mf)──▶ File ──takeFile──▶ print flow
```

The box is nested single-colour pieces (`spec.ts` header): **shell** (outer colour: floor + outer walls to
`reveal` of the height), **liner** (inner colour: floorless sleeve with the separators, full height; it shows
through the shell's cut-outs and the lid seats over its proud rim), **lid** (outer colour, printed top down),
optional **lid liner** (inner plate glued under the lid top, "double top") and **insert** (floor plate, one tile
per cell, "double bottom"). `geometry()` gives every dimension from the spec.

Artwork (`FaceArt`): regions (outer contour + holes, even-odd) and strokes (round-capped polylines) in units
0..100 across `width` mm, centred on their bounding box, y down as in SVG. `artSections` makes manifold
`CrossSection`s; `intoFace` extrudes them into a face frame (origin on the surface, viewer's right and up,
outward normal; every frame is right-handed). "cut" goes through the piece (thickness + EPS), "engrave" exactly
`engraveDepth` deep; a cut shape's `engraving` is always engraved. Outer faces change the shell/lid, `inner*`
faces the liner / lid liner / insert (or the floor top). Loose islands a cut frees are dropped (`keepLargest`)
and reported.

Boxsmith mapping (`boxsmith.ts`): `width/depth/height` = inside; `reveal` (percent) = shell share; `doubleTop`,
`doubleBottom`, `separators` + `gridX/gridY/gridHeight`; `wood`/`insideWood` -> colours (`WOOD_COLOURS`);
`patterns[face].kind === "custom"` -> `artwork[patterns[face].motif.collection]` at `artWidth` mm, `process`.
Wall thicknesses and fits are print values (`PRINT_DEFAULTS`), not the laser sheet.

## Invariants & gotchas

1. One colour per piece and per plate. Mixing colours on a plate prints every layer with a colour change.
2. A wide box's plates must print on the **left** nozzle on an X2D (the right cannot reach x < 20.5). The panel
   says so; the spool mapping step is where it is chosen.
3. Stroke rectangles are built with `NonZero` fill: with `Positive`, a segment drawn clockwise is empty and a
   stroke comes out as a string of dots (seen on the first Pokéball lid render).
4. An engraving recess must be exactly `engraveDepth`: the extrusion starts EPS proud of the surface and ends at
   the depth; only cuts pass the far side (`through + EPS`).
5. beambam does not decode Boxsmith's `#box=` share links (Boxsmith's packed format, no licence to reuse its
   code): the user exports the project JSON from Boxsmith. A pasted link gets a message saying so.
6. `writeEdited3mf` writes an A1-named sparse project on purpose (see its header): the daemon re-targets it to
   the X2D. A box plate sliced that way reports "Made for Bambu Lab A1 0.4 nozzle".

## Verification

- `env -u BUN_BINARY_PATH bun test src/lib/box` (17 tests: geometry, cut/engrave volumes, islands, grid, insert,
  Boxsmith import, SVG reading, plates).
- `bun scripts/box.ts <export.json> <out>`: writes the plate 3MFs and `assembled.obj`; slice each plate through a
  daemon (`POST /slice`). Checked 2026-12-27 on an 8 x 3 Pokémon box (245 x 120 x 28 inside): shell 4.6 h / 82 g,
  lid 4.1 h / 65 g, liner + lid liner 7.4 h / 118 g, all sliced for the X2D; the shell reports Bambu's "floating
  regions" for the tops of its wall cut-outs (1.6 mm deep bridges).

## Known limitations / future work

- Boxsmith's generated patterns (kumiko etc.), ribbons/bows, lettering and motifs are not rebuilt (reported).
- `lidHeight` is read as the lid skirt height (unconfirmed; `TODO` in `boxsmith.ts`).
- SVG: fills only (no strokes, text, clip paths, rounded rect corners: `TODO` in `svgart.ts`).
- No assembled 3D preview in the panel (each plate shows in step 03 once opened).
- Not printed yet: fits (`clearance` 0.2, `lidClearance` 0.3) are first guesses for PLA.
