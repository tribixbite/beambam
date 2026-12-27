/**
 * Build a `BoxSpec` into printable pieces with manifold-3d: shell, liner (with separators), lid, lid liner and the
 * floor insert, each one colour, with every face's artwork cut through or engraved into the right piece.
 * See `spec.ts` for the construction. Pure (the manifold module is injected): `box.test.ts` runs it under bun,
 * and `scripts/box.ts` runs it from a shell.
 */
import type { ManifoldModule, SimpleMesh } from '../print/meshops';
import type { ArtShape, BoxSpec, FaceArt, FaceName, Region, Stroke } from './spec';

/** Overlap past a surface so a cut never leaves a zero-thickness skin, mm. */
const EPS = 0.02;
/** Vertical gap between the liner's rim (or the lid liner) and the lid's top when closed, mm. */
const LID_GAP = 0.3;
/** Gap round the lid liner plate and round each floor-insert tile, per side, mm. */
const PLATE_GAP = 0.2;
/** Segments of a full circle for stroke caps and joins. */
const ROUND_SEGMENTS = 20;

export type PieceName = 'shell' | 'liner' | 'lid' | 'lid liner' | 'insert';

/** One printable piece. */
export interface BoxPiece {
    name: PieceName;
    colour: 'outer' | 'inner';
    /** In print orientation, resting on z = 0, centred on x/y. */
    mesh: SimpleMesh;
    /** Bounding-box size in print orientation, mm. */
    size: [number, number, number];
    /** Where the piece sits in the closed box (for the assembled preview). */
    assembled: SimpleMesh;
}

/** The result of `buildBox`. */
export interface BuiltBox {
    pieces: BoxPiece[];
    /** Outside size of the closed box, mm. */
    outside: [number, number, number];
    /** What happened that the user should know, in plain words. */
    notes: string[];
}

/** The box's key dimensions (all from the spec), mm. Exported for tests and the UI's readout. */
export interface BoxGeometry {
    /** Half sizes (x, y) of: the inside, the liner's outside, the shell's inside/outside, the lid skirt's inside. */
    inside: [number, number];
    linerOut: [number, number];
    shellIn: [number, number];
    shellOut: [number, number];
    skirtIn: [number, number];
    floorTop: number;
    insertTop: number;
    linerTop: number;
    shellTop: number;
    lidInnerTop: number;
    lidOuterTop: number;
}

export function geometry(s: BoxSpec): BoxGeometry {
    const w = s.inside.w / 2;
    const d = s.inside.d / 2;
    const lw = s.linerWall;
    const linerOut: [number, number] = [w + lw, d + lw];
    const shellIn: [number, number] = [linerOut[0] + s.clearance, linerOut[1] + s.clearance];
    const shellOut: [number, number] = [shellIn[0] + s.shellWall, shellIn[1] + s.shellWall];
    const skirtIn: [number, number] = [linerOut[0] + s.lidClearance, linerOut[1] + s.lidClearance];
    const floorTop = s.floor;
    const insertTop = floorTop + (s.insert ? s.lidLinerThickness : 0);
    const linerTop = insertTop + s.inside.h;
    const shellTop = floorTop + (linerTop - floorTop) * s.reveal;
    const lidInnerTop = linerTop + (s.doubleTop ? s.lidLinerThickness : 0) + LID_GAP;
    return {
        inside: [w, d], linerOut, shellIn, shellOut, skirtIn, floorTop, insertTop, linerTop, shellTop,
        lidInnerTop, lidOuterTop: lidInnerTop + s.lidTop
    };
}

// --------------------------------------------------------------------------- artwork -> 2D cross-sections

type V2 = [number, number];
type CS = any;     // manifold CrossSection
type M = any;      // manifold Manifold

/** Every point an artwork face uses, with stroke half-widths, for its bounding box. */
function artBounds(art: FaceArt): { min: V2; max: V2 } | null {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (p: V2, r = 0): void => {
        x0 = Math.min(x0, p[0] - r); y0 = Math.min(y0, p[1] - r);
        x1 = Math.max(x1, p[0] + r); y1 = Math.max(y1, p[1] + r);
    };
    const visit = (regions: Region[], strokes: Stroke[] = []): void => {
        for (const r of regions) for (const c of r) for (const p of c) add(p);
        for (const [wd, pts] of strokes) for (const p of pts) add(p, wd / 2);
    };
    for (const sh of art.shapes) {
        visit(sh.regions, sh.strokes);
        if (sh.engraving) visit(sh.engraving.regions, sh.engraving.strokes);
    }
    return Number.isFinite(x0) ? { min: [x0, y0], max: [x1, y1] } : null;
}

/** Artwork units -> face mm: scaled to the artwork's width, centred on its bounding box, y flipped to point up. */
function mapper(art: FaceArt): ((p: V2) => V2) | null {
    const b = artBounds(art);
    if (!b) return null;
    const k = art.width / 100;
    const cx = (b.min[0] + b.max[0]) / 2;
    const cy = (b.min[1] + b.max[1]) / 2;
    return (p) => [(p[0] - cx) * k, -(p[1] - cy) * k];
}

/** The union of several cross-sections (null for none). */
function unite(mod: ManifoldModule, parts: CS[]): CS | null {
    const live = parts.filter((p) => p && !p.isEmpty());
    if (!live.length) return null;
    return live.length === 1 ? live[0] : mod.CrossSection.union(live);
}

function regionSection(mod: ManifoldModule, region: Region, map: (p: V2) => V2): CS {
    return new mod.CrossSection(region.map((c) => c.map(map)), 'EvenOdd');
}

/** An open polyline `width` mm wide with round joins and caps: a rectangle per segment and a disc per point. */
function strokeSection(mod: ManifoldModule, width: number, pts: V2[]): CS | null {
    const r = width / 2;
    if (!(r > 0) || pts.length < 2) return null;
    const pieces: CS[] = [];
    for (let i = 0; i < pts.length; i++) {
        pieces.push(mod.CrossSection.circle(r, ROUND_SEGMENTS).translate(pts[i]));
        if (i === 0) continue;
        const [ax, ay] = pts[i - 1];
        const [bx, by] = pts[i];
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 1e-9) continue;
        const nx = (-(by - ay) / len) * r;
        const ny = ((bx - ax) / len) * r;
        pieces.push(new mod.CrossSection([[[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]]], 'NonZero'));
    }
    return unite(mod, pieces);
}

function shapeSection(mod: ManifoldModule, regions: Region[], strokes: Stroke[] | undefined, map: (p: V2) => V2, k: number): CS | null {
    const parts: CS[] = regions.map((r) => regionSection(mod, r, map));
    for (const [w, pts] of strokes ?? []) {
        const s = strokeSection(mod, w * k, pts.map(map));
        if (s) parts.push(s);
    }
    return unite(mod, parts);
}

/** A face's artwork as the area cut through and the area engraved, in face mm (x right, y up, centred). */
export function artSections(mod: ManifoldModule, art: FaceArt): { cut: CS | null; engrave: CS | null } {
    const map = mapper(art);
    if (!map) return { cut: null, engrave: null };
    const k = art.width / 100;
    const body = unite(mod, art.shapes.map((sh: ArtShape) => shapeSection(mod, sh.regions, sh.strokes, map, k)));
    const detail = unite(mod, art.shapes.filter((sh) => sh.engraving)
        .map((sh) => shapeSection(mod, sh.engraving!.regions, sh.engraving!.strokes, map, k)));
    if (art.process === 'engrave') return { cut: null, engrave: unite(mod, [body, detail]) };
    return { cut: body, engrave: detail };
}

// --------------------------------------------------------------------------- solids

/** An axis-aligned box from corner to corner. */
function block(mod: ManifoldModule, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): M {
    return mod.Manifold.cube([x1 - x0, y1 - y0, z1 - z0]).translate([x0, y0, z0]);
}

/** A rectangular tube: outer half sizes `out`, inner half sizes `inn`, from z0 to z1. */
function tube(mod: ManifoldModule, out: V2, inn: V2, z0: number, z1: number): M {
    return block(mod, -out[0], -out[1], z0, out[0], out[1], z1)
        .subtract(block(mod, -inn[0], -inn[1], z0 - 1, inn[0], inn[1], z1 + 1));
}

/** Where a face's artwork sits: a surface point, the viewer's right and up, and the outward normal. */
interface Frame {
    origin: [number, number, number];
    right: [number, number, number];
    up: [number, number, number];
    normal: [number, number, number];
}

/**
 * Extrude a face-mm cross-section from a little proud of `frame`'s surface to exactly `depth` into it. A cut
 * through a wall passes the wall's thickness + EPS so it leaves no skin on the far side.
 */
function intoFace(cs: CS, frame: Frame, depth: number): M {
    const { origin: o, right: r, up: u, normal: n } = frame;
    const m = [r[0], r[1], r[2], 0, u[0], u[1], u[2], 0, n[0], n[1], n[2], 0, o[0], o[1], o[2], 1];
    return cs.extrude(depth + EPS).translate([0, 0, -depth]).transform(m);
}

/** The frame of each face (surfaces of the closed box). Inner faces centre their artwork on the outer face's. */
function frames(s: BoxSpec, g: BoxGeometry): Record<FaceName, Frame> {
    const zc = g.shellTop / 2;
    const X: [number, number, number] = [1, 0, 0], Y: [number, number, number] = [0, 1, 0], Z: [number, number, number] = [0, 0, 1];
    const neg = (v: [number, number, number]): [number, number, number] => [-v[0], -v[1], -v[2]];
    const innerBase = s.insert ? g.insertTop : g.floorTop;
    return {
        front: { origin: [0, -g.shellOut[1], zc], right: X, up: Z, normal: neg(Y) },
        back: { origin: [0, g.shellOut[1], zc], right: neg(X), up: Z, normal: Y },
        right: { origin: [g.shellOut[0], 0, zc], right: Y, up: Z, normal: X },
        left: { origin: [-g.shellOut[0], 0, zc], right: neg(Y), up: Z, normal: neg(X) },
        lid: { origin: [0, 0, g.lidOuterTop], right: X, up: Y, normal: Z },
        base: { origin: [0, 0, 0], right: neg(X), up: Y, normal: neg(Z) },
        innerfront: { origin: [0, -g.linerOut[1], zc], right: X, up: Z, normal: neg(Y) },
        innerback: { origin: [0, g.linerOut[1], zc], right: neg(X), up: Z, normal: Y },
        innerright: { origin: [g.linerOut[0], 0, zc], right: Y, up: Z, normal: X },
        innerleft: { origin: [-g.linerOut[0], 0, zc], right: neg(Y), up: Z, normal: neg(X) },
        innerlid: { origin: [0, 0, g.lidInnerTop], right: X, up: Y, normal: Z },
        innerbase: { origin: [0, 0, innerBase], right: X, up: Y, normal: Z }
    };
}

/** Keep a piece's largest connected solid; returns it and how many loose islands the artwork cut free. */
function keepLargest(m: M): { solid: M; dropped: number } {
    const parts: M[] = m.decompose();
    if (parts.length <= 1) return { solid: m, dropped: 0 };
    parts.sort((a, b) => b.volume() - a.volume());
    return { solid: parts[0], dropped: parts.length - 1 };
}

function toMesh(m: M): SimpleMesh {
    const gl = m.getMesh();
    const n = gl.numProp as number;
    const vp = gl.vertProperties as Float32Array;
    let positions: Float32Array;
    if (n === 3) positions = new Float32Array(vp);
    else {
        positions = new Float32Array((vp.length / n) * 3);
        for (let i = 0, o = 0; i < vp.length; i += n, o += 3) positions.set(vp.subarray(i, i + 3), o);
    }
    return { positions, indices: new Uint32Array(gl.triVerts) };
}

/** Rest a solid on z = 0, centred on x/y, and report its size. */
function onBed(m: M): { solid: M; size: [number, number, number] } {
    const b = m.boundingBox();
    const solid = m.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]]);
    return { solid, size: [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]] };
}

// --------------------------------------------------------------------------- the box

/**
 * Build the pieces of a box. `spec` must pass `specProblems`. Faces whose piece does not exist in this spec (an
 * inner lid without a double top) are reported in `notes` and skipped.
 */
export function buildBox(mod: ManifoldModule, s: BoxSpec): BuiltBox {
    const g = geometry(s);
    const notes: string[] = [];
    const [w, d] = g.inside;

    let shell = block(mod, -g.shellOut[0], -g.shellOut[1], 0, g.shellOut[0], g.shellOut[1], g.shellTop)
        .subtract(block(mod, -g.shellIn[0], -g.shellIn[1], g.floorTop, g.shellIn[0], g.shellIn[1], g.shellTop + 1));
    let liner = tube(mod, g.linerOut, g.inside, g.floorTop, g.linerTop);
    let lid = block(mod, -g.shellOut[0], -g.shellOut[1], g.shellTop, g.shellOut[0], g.shellOut[1], g.lidOuterTop)
        .subtract(block(mod, -g.skirtIn[0], -g.skirtIn[1], g.shellTop - 1, g.skirtIn[0], g.skirtIn[1], g.lidInnerTop));
    const plate: V2 = [g.skirtIn[0] - PLATE_GAP, g.skirtIn[1] - PLATE_GAP];
    let lidLiner: M | null = s.doubleTop
        ? block(mod, -plate[0], -plate[1], g.lidInnerTop - s.lidLinerThickness, plate[0], plate[1], g.lidInnerTop)
        : null;

    // Separators: part of the liner, standing on the floor (with an insert, the insert is cut into one tile per cell).
    const cells: { x0: number; y0: number; x1: number; y1: number }[] = [];
    if (s.grid) {
        const { cols, rows, wall } = s.grid;
        const top = g.insertTop + s.grid.height;
        const px = (s.inside.w + wall) / cols;   // cell + wall, centre to centre
        const py = (s.inside.d + wall) / rows;
        const walls: M[] = [];
        for (let i = 1; i < cols; i++) {
            const x = -w + i * px - wall;
            walls.push(block(mod, x, -d - EPS, g.floorTop, x + wall, d + EPS, top));
        }
        for (let j = 1; j < rows; j++) {
            const y = -d + j * py - wall;
            walls.push(block(mod, -w - EPS, y, g.floorTop, w + EPS, y + wall, top));
        }
        if (walls.length) liner = mod.Manifold.union([liner, ...walls]);
        for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
            cells.push({ x0: -w + i * px, y0: -d + j * py, x1: -w + i * px + px - wall, y1: -d + j * py + py - wall });
        }
        notes.push(`cells ${(px - wall).toFixed(1)} x ${(py - wall).toFixed(1)} mm (${cols} x ${rows}), separators ${s.grid.height} mm tall`);
    } else {
        cells.push({ x0: -w, y0: -d, x1: w, y1: d });
    }
    let insert: M | null = s.insert
        ? mod.Manifold.union(cells.map((c) => block(mod, c.x0 + PLATE_GAP, c.y0 + PLATE_GAP, g.floorTop, c.x1 - PLATE_GAP, c.y1 - PLATE_GAP, g.insertTop)))
        : null;

    // Artwork: each face changes one piece.
    const fr = frames(s, g);
    const wall = (f: FaceName): number => (f.startsWith('inner') ? s.linerWall : s.shellWall);
    for (const [face, art] of Object.entries(s.faces) as [FaceName, FaceArt][]) {
        if (!art) continue;
        const { cut, engrave } = artSections(mod, art);
        const apply = (piece: M, through: number): M => {
            let out = piece;
            if (cut) out = out.subtract(intoFace(cut, fr[face], through + EPS));
            if (engrave) out = out.subtract(intoFace(engrave, fr[face], s.engraveDepth));
            return out;
        };
        switch (face) {
            case 'front': case 'back': case 'left': case 'right':
                shell = apply(shell, wall(face));
                break;
            case 'base':
                shell = apply(shell, s.floor);
                break;
            case 'innerfront': case 'innerback': case 'innerleft': case 'innerright':
                liner = apply(liner, wall(face));
                break;
            case 'lid':
                lid = apply(lid, s.lidTop);
                break;
            case 'innerlid':
                if (lidLiner) lidLiner = apply(lidLiner, s.lidLinerThickness);
                else notes.push('the inner lid artwork needs a double top: skipped');
                break;
            case 'innerbase':
                if (insert) insert = apply(insert, s.lidLinerThickness);
                else if (cut) notes.push('the inner base artwork would cut through the floor: only its engraving is kept');
                if (!insert && engrave) shell = shell.subtract(intoFace(engrave, fr[face], s.engraveDepth));
                break;
        }
    }

    // Loose islands (the middle of an "O" cut through a wall) would print as separate floating bits: drop them.
    const pieces: BoxPiece[] = [];
    const add = (name: PieceName, colour: 'outer' | 'inner', placed: M, flip: boolean): void => {
        const { solid, dropped } = keepLargest(placed);
        if (dropped) notes.push(`the ${name}: ${dropped} loose piece${dropped > 1 ? 's' : ''} the artwork cut free ${dropped > 1 ? 'were' : 'was'} left out`);
        const printed = onBed(flip ? solid.rotate([180, 0, 0]) : solid);
        pieces.push({ name, colour, mesh: toMesh(printed.solid), size: printed.size, assembled: toMesh(solid) });
    };
    add('shell', 'outer', shell, false);
    add('liner', 'inner', liner, false);
    add('lid', 'outer', lid, true);              // printed top down: the artwork's holes start on the bed
    if (lidLiner) add('lid liner', 'inner', lidLiner, false);
    if (insert) {
        const placed = insert;
        const printed = onBed(placed);
        pieces.push({ name: 'insert', colour: 'inner', mesh: toMesh(printed.solid), size: printed.size, assembled: toMesh(placed) });
    }
    const outside: [number, number, number] = [2 * g.shellOut[0], 2 * g.shellOut[1], g.lidOuterTop];
    return { pieces, outside, notes };
}
