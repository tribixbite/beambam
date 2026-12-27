# Printing a file

beambam slices and prints your own `.3mf`, `.stl` or `.obj` on the X2D through the local daemon. A file
made for another Bambu printer (an A1/P2S from MakerWorld) is re-targeted to the X2D automatically.

## Steps (on the beambam.boo print page)

1. **Connect** (step 01) to your daemon (`http://127.0.0.1:8765`). The printer and plate show up.
2. **Choose a file** (step 02) — drop a `.3mf`, `.stl` or `.obj`, or an already-sliced `.gcode.3mf`.
   Or paste a Thingiverse link under **Or import from Thingiverse** (see
   [below](#importing-from-thingiverse)).
3. **Preview** (step 03) — rotate/zoom the model on the plate; pick the plate if the project has
   several. On a two-nozzle printer with a multi-colour file you can also assign each colour to the
   **L**eft or **R**ight nozzle here, so it slices once (leave it to Bambu to choose and adjust after
   the slice instead). A multi-plate project slices one plate at a time — pick the plate on the preview;
   each plate becomes its own clean single-plate slice. For a plate with several separate pieces,
   **Quantity** lets you set how many of each to print (0 to skip one) — they auto-arrange on the plate
   and you're warned if they don't fit.
   After slicing, **Show toolpath** switches the preview to the sliced paths, and the right-hand slider
   scrubs through the layers. Optionally [paint colours](Colour-painting.md).
4. **Settings** (steps 04–05) — keep the project's settings or override layer height, walls, infill,
   supports, brim and the build plate, then **Slice**. The floating bar shows progress and the result.
5. **Spools** (step 06) — map each filament to a loaded AMS slot; on a two-nozzle print pick Left/Right
   per filament.
6. **Print** (step 07) — review the summary and **Start**, then watch it with the live camera.

## If it prints air (no filament)

Update beambam and **restart the daemon**. A profile fix (2026-11-27) makes the sliced file include the
AMS load step; before it, the nozzle was never fed. After updating, the daemon rebuilds its slicer
profiles on the next slice automatically.

Also check: the AMS slot you mapped actually has filament threaded, and the nozzle is clear.

## Re-targeted projects

A project made for an A1/P2S/X1C keeps its model, paint and filament assignment but is sliced with the
X2D's own profiles (its own printer profile would make a file for the wrong machine). Its materials are
kept; a painted new colour is added as a filament.

## Importing from Thingiverse

On step 02, paste a thing's link (`https://www.thingiverse.com/thing:5421631`, its `/files` page, or just
`thing:5421631`) and press **Import**. beambam lists the thing's files with their sizes and pictures, plus its
creator and licence. Tick one file and press **Open this file**, or tick several `.stl` / `.obj` files and press
**Open N files as one plate**: they are laid out side by side on one plate as separate objects. A `.3mf` opens on
its own. Then preview, edit, slice and print as with a dropped file.

Files offered only as a `.zip` are listed but cannot be opened here: download the zip from Thingiverse, unzip it
and drop a file instead.

**Licences.** Most things are Creative Commons: credit the creator when you share the model or prints. A
"Non-Commercial" licence means you may not sell the prints. The panel shows the licence of each thing.

### One-time setup: your Thingiverse app token

The page cannot read Thingiverse itself, so the daemon does, through Thingiverse's API, which needs a token of
your own:

1. Sign in at <https://www.thingiverse.com/apps/create>.
2. Choose **Desktop app**, give it a name (for example "beambam"), accept the terms and create it.
3. Copy the app's **App Token**.
4. Give it to the daemon, either on the command line:

   ```bash
   beambam daemon --http 127.0.0.1:8765 --thingiverse-token YOUR_APP_TOKEN
   ```

   or once in beambam's settings file `~/.x2d/.env` (the config dir; `$BEAMBAM_HOME` if you set one):

   ```bash
   BEAMBAM_THINGIVERSE_TOKEN=YOUR_APP_TOKEN
   ```

   and restart the daemon.

The token stays on the daemon's machine. beambam sends it only to `api.thingiverse.com`, never to the page, and
downloads only from Thingiverse's own addresses. Without a token, the panel shows these steps.
