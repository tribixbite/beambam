# Making a box

On the print page, step 02 has **Make a box**: a storage box with a lift-off lid, separators and your own
artwork cut through or engraved on any face, printed in two colours.

## Copy a Boxsmith box exactly

If you designed the box in Boxsmith, export its cut sheets (Export files, then SVG · All sheets: a .zip) and open the
.zip under **Copy a Boxsmith box exactly**. Every panel is copied as the laser would cut it, finger joints and
artwork included, and printed flat, face down:

- **View the closed box** / **View it open** show the assembled copy in the preview; **Download assembled .3mf** saves
  it (for looking at: the panels sit in place, in the two wood colours and a dark engraving colour).
- Each **plate** is one wood colour; engravings print as a dark inlay in the first two layers (filament 2).
- Panels wider than the plate (a big lid or base) are printed as one piece with all the artwork plus a strip,
  joined by dovetails. Glue the finger joints.

Set the laser kerf if you changed it in Boxsmith (0.15 mm by default).

## Designing one here

### How the box is made

Like a layered laser-cut box, it is an outer colour with the artwork cut through it over an inner colour that
shows through:

- **Shell** (outer colour): the floor and outer walls.
- **Liner** (inner colour): slides into the shell; carries the separators and sticks up above the shell so the lid
  seats on it.
- **Lid** (outer colour), printed top down.
- Optional **inner lid plate** (inner colour): glue it inside the lid top; it shows through the lid's cut-outs.
- Optional **floor insert** (inner colour): one tile per cell.

Each piece is one colour, so no plate needs a colour change. A big box (up to about 248 x 248 mm inside) uses the
whole plate: map its spool to the **left** nozzle on an X2D, since the right nozzle can't reach the plate's left
edge.

## Steps

1. Open **Make a box**. Either load a **Boxsmith project** (in Boxsmith, export the project as a .json file; a
   share link can't be read here) or type the inside size.
2. Tick **Separators** for a grid of cells, and the inner lid plate / floor insert if you want them.
3. **Artwork**: pick a face, *cut through* or *engraved*, a width in mm, then **Add SVG…**. Filled and stroked shapes are read
   (strokes print with round ends and corners); convert text to paths in your drawing program first. Inner-layer faces are seen through the
   outer faces' cut-outs.
4. **Build the box**. You get the outside size, each piece and its plates.
5. **Print this plate** opens a plate in the normal print steps (preview, settings, spools, print), or
   **Download .3mf** to keep it.

Under **Walls, fit and colours** you can change wall thicknesses, how loosely the liner and lid fit (0.2 and
0.3 mm per side to start), the engraving depth and the two colours.
