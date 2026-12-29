/**
 * Where a prime tower can stand on an X2D plate: the site's copy of the daemon's `beambam/plate.py`
 * `tower_spot` (same constants, same search order), so a file the site writes is right in any slicer, not only
 * when the daemon re-places the tower.
 *
 * The X2D's right nozzle cannot reach x < 20.5 mm (machine `extruder_printable_area`), and Bambu's default tower
 * corner (15, 220) is out of its reach: the slice fails "G-code in unprintable area" (code -102). Bambu's rib-wall
 * tower also prints about 13 mm past its `prime_tower_width` square.
 */

/** Bed area both X2D nozzles reach (minX, minY, maxX, maxY), mm. */
export const X2D_SHARED_REACH: readonly [number, number, number, number] = [20.5, 0, 256, 256];
/** `prime_tower_width` of the bundled X2D process. */
export const TOWER_WIDTH = 35;
/** How far the rib walls print past the tower's square. */
export const TOWER_RIB_MARGIN = 13;
/** Clearance from any object, past the rib walls. */
export const TOWER_OBJECT_GAP = 5;
/** Search grid step. */
export const TOWER_STEP = 5;

/** An axis-aligned XY footprint (minX, minY, maxX, maxY), mm. */
export type Footprint = readonly [number, number, number, number];

/**
 * A lower-left corner (`wipe_tower_x`, `wipe_tower_y`) for a `width` mm tower whose square plus the rib margin
 * stays inside `reach` and clear of every footprint by `TOWER_OBJECT_GAP`; null when there is no such spot.
 * Prefers the back of the bed (high y), then the left: Bambu's own default corner, moved into reach.
 */
export function towerSpot(
    footprints: readonly Footprint[],
    reach: readonly [number, number, number, number] = X2D_SHARED_REACH,
    width: number = TOWER_WIDTH
): { x: number; y: number } | null {
    const pad = TOWER_RIB_MARGIN;
    const xLo = reach[0] + pad, yLo = reach[1] + pad;
    const xHi = reach[2] - pad - width, yHi = reach[3] - pad - width;
    if (xHi < xLo || yHi < yLo) return null;
    const nx = Math.floor((xHi - xLo) / TOWER_STEP) + 1;
    const ny = Math.floor((yHi - yLo) / TOWER_STEP) + 1;
    const clear = pad + TOWER_OBJECT_GAP;
    for (let j = 0; j < ny; j++) {
        const y = yHi - j * TOWER_STEP;
        for (let i = 0; i < nx; i++) {
            const x = xLo + i * TOWER_STEP;
            const free = footprints.every(
                (f) => x + width + clear <= f[0] || f[2] <= x - clear || y + width + clear <= f[1] || f[3] <= y - clear
            );
            if (free) return { x, y };
        }
    }
    return null;
}
