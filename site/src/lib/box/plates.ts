/**
 * Lay a built box's pieces out on print plates and write each plate as a Bambu 3MF the print flow can load.
 *
 * Pieces of one colour share a plate when they fit (rows, largest first); pieces of different colours never do,
 * so no plate needs a colour change. A piece larger than the plate gets a plate of its own and a note.
 */
import { writeEdited3mf, type EditedPart } from '../print/edited3mf';
import type { SimpleMesh } from '../print/meshops';
import type { BoxPiece, BuiltBox } from './build';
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
