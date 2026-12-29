# Box builder — Specification

**Status**: In progress
**Area**: web UI
**Primary source**: `site/src/lib/box/` (`spec.ts`, `build.ts`, `plates.ts`, `boxsmith.ts`, `svgart.ts`, `sheets.ts`, `BoxPanel.svelte`)
**Tests**: `site/src/lib/box/box.test.ts`, `sheets.test.ts`; shell runs: `site/scripts/box.ts`, `site/scripts/boxsheets.ts`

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

## Two ways in

1. **Exact copy from Boxsmith cut sheets** (`sheets.ts`): the SVG export (Export files > SVG · All sheets, a .zip of
   one SVG per wood). Each part is a `<path id="front">` (outline + cut-outs, even-odd, finger joints, grown by half
   the kerf) with its engraving in `<path id="front-engrave">`. `readSheets` -> `assembleSheets` (each panel turned
   upright by `orient`, shrunk by half the kerf, extruded to the sheet thickness, placed) -> `assembled3mf` (closed
   or lid lifted; filament 1 outer wood, 2 inner wood, 3 engraving) and `flatPanels` -> `layOutFlat` ->
   `flatPlate3mf` (panels face down; engraving = a 0.4 mm inlay part, filament 2, first two layers).
2. **Design here** (`spec.ts` / `build.ts`, below): nested one-colour pieces, from a Boxsmith project export or
   from scratch, with SVG artwork.

### Cut-sheet invariants (each found by rendering against Boxsmith's preview)

1. Orientation (`orient`): walls and liner walls stand on the long edge their outline covers least (their tabs);
   lid caps AND separators stand on the edge covered most (caps hang from their fingered top; separators' end
   posts hook into slots in the liner's top, so their 14 mm body is at the floor). Upside-down separators overlap
   the liner walls by 49 mm³ each: check with the pairwise-overlap script (0 for a correct assembly).
2. Flat panels (lid, base) are turned back with the packer's own quarter turn, read off the walls drawn across the
   sheet (all q = 3 on the checked export); the inner lid is turned whichever way puts more of its engraving under
   the lid's cut-outs (it is drawn independently).
3. Frames are right-handed with the origin at the part's corner, shifted out by half the kerf so the shrunk
   outline lands on the nominal size.
4. A panel wider than the plate (X2D 256 mm; a 245 mm-inside box's lid is 264 mm) is cut where the seam crosses no
   cut-out, nearest an end (`splitPanel`: one piece with all the art + a strip), with dovetail keys; the inner lid's
   seam is kept 25 mm from the lid's, so the glued pair laps.
5. `allFlatPlates3mf` writes every plate into one Bambu project (`EditedPart.plate`; objects offset by
   `edited3mf.plateOrigin`, Bambu's grid: ceil(sqrt n) columns, 1.2 x the plate apart, rows toward -Y). The
   daemon's `plate.extract_plate` moves a plate back by the same origin when that layout fits (a bounding-box
   re-pack refused two plates holding a diagonal wall). Each extracted plate slices identically to its own file.
6. Printed joints get `PRINT_FIT` 0.05 mm per side on top of the kerf correction (untested on a print).

## How it works (design here)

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

Boxsmith mapping (`boxsmith.ts`): `width/depth/height` = inside; the lid skirt = Boxsmith's (`lidSkirt`: "Total lid
depth" `lidHeight` minus the lid top, or its automatic `max(3.3 t, 3.3 web, min(0.235 h, 8 t))`), so `reveal` =
1 - skirt / height (Boxsmith's own `reveal` is "Outer opening boost", pattern spacing, and is not read); `doubleTop`,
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

- Cut sheets, checked 2026-12-27 on the 8 x 3 Pokémon export: 24 panels, outside 263.8 x 138.8 x 37 mm, zero
  pairwise overlap; renders match Boxsmith's preview (lid art with the inner lid's engraving in the ball, front
  wall art, separators with posts). 7 flat plates all sliced for the X2D: 12.4 h, 412 g in total (2026-12-29, the real X2D process; 26.2 h before,
  sliced with the CLI's default process by mistake); 2 tool changes
  per plate with an engraving (layers 1-2).

- `env -u BUN_BINARY_PATH bun test src/lib/box` (17 tests: geometry, cut/engrave volumes, islands, grid, insert,
  Boxsmith import, SVG reading, plates).
- `bun scripts/box.ts <export.json> <out>`: writes the plate 3MFs and `assembled.obj`; slice each plate through a
  daemon (`POST /slice`). Checked 2026-12-27 on an 8 x 3 Pokémon box (245 x 120 x 28 inside): shell 4.6 h / 82 g,
  lid 4.1 h / 65 g, liner + lid liner 7.4 h / 118 g, all sliced for the X2D; the shell reports Bambu's "floating
  regions" for the tops of its wall cut-outs (1.6 mm deep bridges).

## Known limitations / future work

- Cut sheets: a plate with engraving gets a prime tower only where the panels leave room for one (`flatTower`, the
  daemon's `tower_spot` ported to `print/tower.ts`: both X2D nozzles reach it, rib walls clear); the Pokemon 8x3
  box: plates 2 and 6 of the 4 engraved ones. Elsewhere, and in the all-plates project (`enable_prime_tower` is one
  setting for the whole project), there is none: the engraving's two colour changes (layers 1-2) are nozzle
  switches with only a short prime.
- Cut sheets: square boxes only (no rounded / folio styles, bows, QR card); kerf is entered, not read (0.15 default).

- Boxsmith's generated patterns (kumiko etc.), ribbons/bows, lettering and motifs are not rebuilt (reported).
- SVG: fills and strokes (strokes always round-capped and round-joined, dashes drawn solid); no text, <use>,
  clip paths or masks.
- No assembled 3D preview in the panel (each plate shows in step 03 once opened).
- Not printed yet: fits (`clearance` 0.2, `lidClearance` 0.3) are first guesses for PLA.
