/**
 * Lay a built box's pieces out on print plates and write each plate as a Bambu 3MF the print flow can load.
 *
 * Pieces of one colour share a plate when they fit (rows, largest first); pieces of different colours never do,
 * so no plate needs a colour change. A piece larger than the plate gets a plate of its own and a note.
 */
import { writeEdited3mf, type EditedPart } from '../print/edited3mf';
import { towerSpot, type Footprint } from '../print/tower';
import type { SimpleMesh } from '../print/meshops';
import type { BoxPiece, BuiltBox } from './build';
import type { FlatPiece, SheetBox } from './sheets';
import type { BoxSpec } from './spec';

/** The X2D's plate, mm. One-colour plates may use all of it (the left nozzle reaches every point). */
export const BED = { w: 256, d: 256 } as const;
/** Space between pieces on a plate, mm. */
const GAP = 4;
/** Least space between a piece and the plate's edge, mm (a box is often built as wide as the plate allows). */
const EDGE = 1;

/** One plate: its pieces and where each piece's centre goes. */
export interface Plate {
    colour: 'outer' | 'inner';
    pieces: { piece: BoxPiece; x: number; y: number }[];
    /** Set when a piece is larger than the plate. */
    oversize: string | null;
}

/** Shelf packing: each piece in the first row with room, rows stacked along y; a new plate when y runs out. */
export function layOut(built: BuiltBox, bed: { w: number; d: number } = BED): Plate[] {
    const plates: Plate[] = [];
    for (const colour of ['outer', 'inner'] as const) {
        const todo = built.pieces.filter((p) => p.colour === colour).sort((a, b) => b.size[0] * b.size[1] - a.size[0] * a.size[1]);
        let plate: Plate | null = null;
        let rowY = 0, rowH = 0, rowX = 0;
        for (const piece of todo) {
            const [pw, pd] = piece.size;
            if (pw + 2 * EDGE > bed.w || pd + 2 * EDGE > bed.d) {
                // Too big even alone (still written: the slicer will say where it overhangs).
                plates.push({ colour, pieces: [{ piece, x: bed.w / 2, y: bed.d / 2 }], oversize: `the ${piece.name} (${pw.toFixed(0)} x ${pd.toFixed(0)} mm) is larger than the ${bed.w} x ${bed.d} mm plate` });
                continue;
            }
            if (plate && rowX + pw + EDGE > bed.w) {          // next row
                rowY += rowH + GAP;
                rowX = EDGE;
                rowH = 0;
            }
            if (!plate || rowY + pd + EDGE > bed.d) {          // next plate
                plate = { colour, pieces: [], oversize: null };
                plates.push(plate);
                rowY = EDGE; rowX = EDGE; rowH = 0;
            }
            plate.pieces.push({ piece, x: rowX + pw / 2, y: rowY + pd / 2 });
            rowX += pw + GAP;
            rowH = Math.max(rowH, pd);
        }
    }
    // Centre each plate's layout on the bed.
    for (const p of plates) {
        if (p.oversize) continue;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const { piece, x, y } of p.pieces) {
            x0 = Math.min(x0, x - piece.size[0] / 2); x1 = Math.max(x1, x + piece.size[0] / 2);
            y0 = Math.min(y0, y - piece.size[1] / 2); y1 = Math.max(y1, y + piece.size[1] / 2);
        }
        const dx = bed.w / 2 - (x0 + x1) / 2, dy = bed.d / 2 - (y0 + y1) / 2;
        for (const it of p.pieces) { it.x += dx; it.y += dy; }
    }
    return plates;
}

function moved(mesh: SimpleMesh, dx: number, dy: number): Float32Array {
    const out = new Float32Array(mesh.positions);
    for (let i = 0; i < out.length; i += 3) { out[i] += dx; out[i + 1] += dy; }
    return out;
}

/** A plate's 3MF: every piece one object, filament 1 in the plate's colour (PLA). */
export function plate3mf(plate: Plate, spec: BoxSpec, bed: { w: number; d: number } = BED): Promise<Blob> {
    const parts: EditedPart[] = plate.pieces.map(({ piece, x, y }) => ({
        positions: moved(piece.mesh, x, y),
        indices: piece.mesh.indices,
        filament: 1,
        name: `${spec.title} - ${piece.name}`
    }));
    return writeEdited3mf(parts, {
        filaments: [{ colour: plate.colour === 'outer' ? spec.colours.outer : spec.colours.inner, type: 'PLA' }],
        bed: { minX: 0, minY: 0, maxX: bed.w, maxY: bed.d }
    });
}

/** A file name for a plate, e.g. "Pokemon box - outer 1 (shell).3mf". */
export function plateFileName(spec: BoxSpec, plate: Plate, index: number): string {
    const safe = spec.title.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'box';
    return `${safe} - ${index + 1} ${plate.colour} (${plate.pieces.map((p) => p.piece.name).join(', ')}).3mf`;
}

/** A plate of flat panels (Boxsmith cut sheets): one wood colour, plus the engraving inlays as filament 2. */
export interface FlatPlate {
    layer: 'outer' | 'inner';
    pieces: { piece: FlatPiece; x: number; y: number }[];
}

/** Shelf-pack flat pieces per wood, largest first (their footprint already includes any turn to fit). */
export function layOutFlat(pieces: FlatPiece[], bed: { w: number; d: number } = BED): FlatPlate[] {
    const plates: FlatPlate[] = [];
    for (const layer of ['outer', 'inner'] as const) {
        const todo = pieces.filter((p) => p.layer === layer).sort((a, b) => b.size[1] - a.size[1] || b.size[0] - a.size[0]);
        // First fit over every open plate's rows, so small pieces fill gaps left by large ones.
        const open: { plate: FlatPlate; rows: { y: number; h: number; x: number }[]; top: number }[] = [];
        for (const piece of todo) {
            const [pw, pd] = piece.size;
            let placed = false;
            for (const o of open) {
                for (const r of o.rows) {
                    if (pd <= r.h && r.x + pw + EDGE <= bed.w) {
                        o.plate.pieces.push({ piece, x: r.x + pw / 2, y: r.y + pd / 2 });
                        r.x += pw + GAP;
                        placed = true;
                        break;
                    }
                }
                if (placed) break;
                if (o.top + pd + EDGE <= bed.d) {
                    o.rows.push({ y: o.top, h: pd, x: EDGE + pw + GAP });
                    o.plate.pieces.push({ piece, x: EDGE + pw / 2, y: o.top + pd / 2 });
                    o.top += pd + GAP;
                    placed = true;
                    break;
                }
            }
            if (!placed) {
                const plate: FlatPlate = { layer, pieces: [{ piece, x: EDGE + pw / 2, y: EDGE + pd / 2 }] };
                plates.push(plate);
                open.push({ plate, rows: [{ y: EDGE, h: pd, x: EDGE + pw + GAP }], top: EDGE + pd + GAP });
            }
        }
    }
    for (const p of plates) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const { piece, x, y } of p.pieces) {
            x0 = Math.min(x0, x - piece.size[0] / 2); x1 = Math.max(x1, x + piece.size[0] / 2);
            y0 = Math.min(y0, y - piece.size[1] / 2); y1 = Math.max(y1, y + piece.size[1] / 2);
        }
        const dx = bed.w / 2 - (x0 + x1) / 2, dy = bed.d / 2 - (y0 + y1) / 2;
        for (const it of p.pieces) { it.x += dx; it.y += dy; }
    }
    return plates;
}

/**
 * A flat plate's 3MF: filament 1 = the wood colour, filament 2 = the engraving (inlay parts, first layers).
 *
 * A plate with engraving gets a prime tower where the panels leave room for one (`flatTower`); most plates are
 * packed edge to edge and have none, and with Bambu's default tower the X2D slice fails ("G-code in unprintable
 * area", code -102). Without a tower the engraving's two colour changes (layers 1-2) prime only on the nozzle's
 * own purge.
 */
export function flatPlate3mf(plate: FlatPlate, box: SheetBox, bed: { w: number; d: number } = BED): Promise<Blob> {
    const parts: EditedPart[] = [];
    for (const [i, { piece, x, y }] of plate.pieces.entries()) {
        const group = piece.inlay ? `p${i}` : undefined;
        parts.push({ positions: moved(piece.body, x, y), indices: piece.body.indices, filament: 1, name: `${box.title} - ${piece.name}`, group });
        if (piece.inlay) parts.push({ positions: moved(piece.inlay, x, y), indices: piece.inlay.indices, filament: 2, name: `${piece.name} engraving`, group });
    }
    const wood = plate.layer === 'outer' ? box.colours.outer : box.colours.inner;
    return writeEdited3mf(parts, {
        filaments: [{ colour: wood, type: 'PLA' }, { colour: box.colours.engrave, type: 'PLA' }],
        bed: { minX: 0, minY: 0, maxX: bed.w, maxY: bed.d },
        primeTower: flatTower(plate)
    });
}

/** A free X2D tower spot on a plate with engraving, else false (no tower: see `flatPlate3mf`). */
export function flatTower(plate: FlatPlate): { x: number; y: number } | false {
    if (!plate.pieces.some(({ piece }) => piece.inlay)) return false;      // one filament: nothing to prime
    // The meshes' own bounds, as the daemon measures them (`piece.size` is the packing box of the turned w x h
    // rectangle, never smaller).
    const footprints: Footprint[] = plate.pieces.map(({ piece, x, y }) => {
        const p = piece.body.positions;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < p.length; i += 3) {
            x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]);
            y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]);
        }
        return [x0 + x, y0 + y, x1 + x, y1 + y];
    });
    return towerSpot(footprints) ?? false;
}

/**
 * Every flat plate in ONE Bambu project, a plate each (`EditedPart.plate`): filament 1 the outer wood, 2 the
 * inner wood, 3 the engraving. A plate prints one wood + the engraving, as `flatPlate3mf` does.
 */
export function allFlatPlates3mf(plates: FlatPlate[], box: SheetBox, bed: { w: number; d: number } = BED): Promise<Blob> {
    const parts: EditedPart[] = [];
    plates.forEach((plate, n) => {
        for (const [i, { piece, x, y }] of plate.pieces.entries()) {
            const group = piece.inlay ? `p${n}-${i}` : undefined;
            const wood = plate.layer === 'outer' ? 1 : 2;
            parts.push({ positions: moved(piece.body, x, y), indices: piece.body.indices, filament: wood, name: `${box.title} - ${piece.name}`, group, plate: n + 1 });
            if (piece.inlay) parts.push({ positions: moved(piece.inlay, x, y), indices: piece.inlay.indices, filament: 3, name: `${piece.name} engraving`, group, plate: n + 1 });
        }
    });
    return writeEdited3mf(parts, {
        filaments: [box.colours.outer, box.colours.inner, box.colours.engrave].map((colour) => ({ colour, type: 'PLA' })),
        bed: { minX: 0, minY: 0, maxX: bed.w, maxY: bed.d },
        // `enable_prime_tower` is one setting for the whole project and most plates have no room for a tower.
        primeTower: false
    });
}

/**
 * Split shared vertices where faces meet at an angle, so a viewer that averages normals per vertex (beambam's own
 * preview does) shows flat panels flat instead of rounded. Only for the assembled view: a printed part keeps its
 * welded, manifold mesh. Vertices are shared only between triangles whose normals agree (quantised to ~1 degree).
 */
export function creased(mesh: SimpleMesh): SimpleMesh {
    const { positions: p, indices: idx } = mesh;
    const key = new Map<string, number>();
    const out: number[] = [];
    const tris = new Uint32Array(idx.length);
    for (let t = 0; t < idx.length; t += 3) {
        const [a, b, c] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
        const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
        const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx = Math.round((nx / len) * 60); ny = Math.round((ny / len) * 60); nz = Math.round((nz / len) * 60);
        for (let k = 0; k < 3; k++) {
            const v = idx[t + k];
            const id = `${v},${nx},${ny},${nz}`;
            let n = key.get(id);
            if (n === undefined) {
                n = out.length / 3;
                out.push(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
                key.set(id, n);
            }
            tris[t + k] = n;
        }
    }
    return { positions: new Float32Array(out), indices: tris };
}

/**
 * The closed box as one 3MF (for looking at, not printing): every panel where it sits, filament 1 = outer wood,
 * 2 = inner wood, 3 = engraving. `lidLift` raises the lid (and its caps / inner lid) to show the inside.
 */
export function assembled3mf(box: SheetBox, lidLift = 0, bed: { w: number; d: number } = BED): Promise<Blob> {
    const lidParts = new Set(['lid', 'innerlid', 'capfront', 'capback', 'capleft', 'capright']);
    const parts: EditedPart[] = [];
    for (const p of box.panels) {
        const dz = lidParts.has(p.id) ? lidLift : 0;
        const at = (m: SimpleMesh): Float32Array => {
            const out = moved(m, bed.w / 2, bed.d / 2);
            for (let i = 2; i < out.length; i += 3) out[i] += dz;
            return out;
        };
        const group = p.inlay ? p.id : undefined;
        const solid = creased(p.solid);
        parts.push({ positions: at(solid), indices: solid.indices, filament: p.layer === 'outer' ? 1 : 2, name: p.id, group });
        if (p.inlay) {
            const ink = creased(p.inlay);
            parts.push({ positions: at(ink), indices: ink.indices, filament: 3, name: `${p.id} engraving`, group });
        }
    }
    return writeEdited3mf(parts, {
        filaments: [{ colour: box.colours.outer, type: 'PLA' }, { colour: box.colours.inner, type: 'PLA' }, { colour: box.colours.engrave, type: 'PLA' }],
        bed: { minX: 0, minY: 0, maxX: bed.w, maxY: bed.d }
    });
}

/** A file name for a flat plate. */
export function flatPlateFileName(title: string, plate: FlatPlate, index: number): string {
    const safe = title.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'box';
    return `${safe} - panels ${index + 1} ${plate.layer}.3mf`;
}
