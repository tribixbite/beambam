/**
 * Box spec — a printable storage box with a lift-off lid, an optional grid of separators and SVG artwork on its
 * faces, described for 3D printing rather than laser cutting.
 *
 * Construction (the 3D-printed equivalent of a layered laser-cut box: an outer wood with the artwork cut through
 * it over an inner wood that shows through the holes, and engraved):
 *
 *   shell      outer colour: the floor and the outer walls, up to `reveal` of the height. Face artwork with
 *              process "cut" goes through it; "engrave" artwork is a recess in its outer face.
 *   liner      inner colour: a floorless sleeve inside the shell, full height, with the separators. It shows
 *              through the shell's cut-outs, carries the inner faces' engravings, and stands proud of the shell
 *              so the lid seats over it.
 *   lid        outer colour: a top with a skirt down to the shell's rim. The lid artwork cuts through its top.
 *   lid liner  inner colour: a plate glued inside the lid top (a "double top"), engraved, seen through the lid.
 *   insert     inner colour: a loose plate on the floor (a "double bottom"); the inside height is measured above it.
 *
 * Each piece is ONE colour and prints on its own, so a box as wide as the bed needs no colour changes and no
 * second nozzle (on a dual-nozzle X2D the right nozzle cannot reach the plate's left 20.5 mm). Coordinates: mm,
 * box centred on x/y, front face towards -y, z up from the underside of the floor.
 */

/** A face of the box, seen from outside. `inner*` faces are the liner's outer surfaces behind the shell. */
export type FaceName =
    | 'front' | 'back' | 'left' | 'right' | 'lid' | 'base'
    | 'innerfront' | 'innerback' | 'innerleft' | 'innerright' | 'innerlid' | 'innerbase';

export const FACE_NAMES: readonly FaceName[] = [
    'front', 'back', 'left', 'right', 'lid', 'base',
    'innerfront', 'innerback', 'innerleft', 'innerright', 'innerlid', 'innerbase'
];

/** A closed contour: [x, y] points in artwork units (0..100 across the artwork's width, y down as in SVG). */
export type Contour = [number, number][];
/** One filled region: its outer contour then any holes (filled even-odd). */
export type Region = Contour[];
/** An open polyline drawn `width` artwork units wide (round caps and joins). */
export type Stroke = [width: number, points: [number, number][]];

/** One piece of artwork, as Boxsmith stores it. */
export interface ArtShape {
    name: string;
    regions: Region[];
    strokes?: Stroke[];
    /** Detail engraved (never cut) inside a cut shape, e.g. a face drawn inside a cut-out head. */
    engraving?: { regions: Region[]; strokes?: Stroke[] };
}

/** Artwork placed on one face. */
export interface FaceArt {
    /** "cut": through the piece (the inner colour shows); "engrave": a recess `engraveDepth` deep. */
    process: 'cut' | 'engrave';
    /** Real width of the artwork's 0..100 units, mm. */
    width: number;
    shapes: ArtShape[];
}

/** Everything `buildBox` needs. */
export interface BoxSpec {
    title: string;
    /** Clear inside of the liner: width (x), depth (y), height above the floor (z), mm. */
    inside: { w: number; d: number; h: number };
    /** Wall thicknesses, mm. */
    shellWall: number;
    linerWall: number;
    floor: number;
    lidTop: number;
    lidLinerThickness: number;
    /** Gap between the liner and the shell, per side (a slip fit), mm. */
    clearance: number;
    /** Gap between the liner and the lid skirt, per side, mm. */
    lidClearance: number;
    /** Share of the inside height the shell's walls cover (0..1; from a Boxsmith import, 1 - its lid skirt / height). */
    reveal: number;
    /** A separate inner-colour plate inside the lid top (Boxsmith "doubleTop"). */
    doubleTop: boolean;
    /** A loose inner-colour plate on the floor, `lidLinerThickness` thick (Boxsmith "doubleBottom"). */
    insert: boolean;
    /** Separators: `cols` x `rows` cells over the inside, `height` above the floor; null for none. */
    grid: { cols: number; rows: number; height: number; wall: number } | null;
    /** Recess depth of engraved artwork, mm. */
    engraveDepth: number;
    faces: Partial<Record<FaceName, FaceArt>>;
    colours: { outer: string; inner: string };
}

/** Defaults for a printed box (0.4 mm nozzle: walls of 4 lines). */
export const PRINT_DEFAULTS = {
    shellWall: 1.6,
    linerWall: 1.6,
    floor: 1.6,
    lidTop: 1.6,
    lidLinerThickness: 1.2,
    clearance: 0.2,
    lidClearance: 0.3,
    engraveDepth: 0.6,
    reveal: 0.65,
    colours: { outer: '#E9D0BF', inner: '#5A3A22' }
} as const;

/** A plain box spec with no artwork (the UI's starting point). */
export function defaultSpec(): BoxSpec {
    return {
        title: 'Box',
        inside: { w: 120, d: 80, h: 30 },
        ...PRINT_DEFAULTS,
        colours: { ...PRINT_DEFAULTS.colours },
        doubleTop: false,
        insert: false,
        grid: null,
        faces: {}
    };
}

/** Plain-language problems with a spec (empty when it can be built). */
export function specProblems(s: BoxSpec): string[] {
    const out: string[] = [];
    const pos = (v: number, what: string): void => {
        if (!(Number.isFinite(v) && v > 0)) out.push(`${what} must be more than 0 mm`);
    };
    pos(s.inside.w, 'the inside width');
    pos(s.inside.d, 'the inside depth');
    pos(s.inside.h, 'the inside height');
    pos(s.shellWall, 'the shell wall');
    pos(s.linerWall, 'the liner wall');
    pos(s.floor, 'the floor');
    pos(s.lidTop, 'the lid top');
    if (s.doubleTop || s.insert) pos(s.lidLinerThickness, 'the lid liner / insert');
    if (!(s.reveal > 0.1 && s.reveal < 0.95)) out.push('the shell must cover between 10 % and 95 % of the height');
    if (!(s.clearance >= 0 && s.lidClearance >= 0)) out.push('clearances cannot be negative');
    if (s.engraveDepth >= Math.min(s.shellWall, s.linerWall, s.lidTop)) {
        out.push('engravings must be shallower than the walls they are in');
    }
    if (s.grid) {
        const g = s.grid;
        if (!(Number.isInteger(g.cols) && Number.isInteger(g.rows) && g.cols >= 1 && g.rows >= 1)) {
            out.push('the grid needs whole numbers of columns and rows');
        }
        if (!(g.height > 0 && g.height <= s.inside.h)) out.push('separators must be between 0 mm and the inside height');
        pos(g.wall, 'the separator wall');
        if ((s.inside.w - (g.cols - 1) * g.wall) / g.cols < 2 || (s.inside.d - (g.rows - 1) * g.wall) / g.rows < 2) {
            out.push('the grid leaves cells under 2 mm');
        }
    }
    return out;
}
