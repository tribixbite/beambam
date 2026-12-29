/**
 * Write a small two-colour test project (two stacked boxes, filament 1 below and 2 above) the way the site writes
 * edited models, for checking how the daemon slices a multi-colour project: prime tower, purge, nozzles.
 *
 * usage: bun scripts/twocolour-probe.ts OUT.3mf
 */
import { writeEdited3mf, type EditedPart } from '../src/lib/print/edited3mf';

/** A closed axis-aligned box as one mesh. */
function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Pick<EditedPart, 'positions' | 'indices'> {
    const p = [
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]
    ].flat();
    // outward-facing triangles (counter-clockwise seen from outside)
    const f = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
    return { positions: new Float32Array(p), indices: new Uint32Array(f) };
}

const out = process.argv[2];
if (!out) throw new Error('usage: bun scripts/twocolour-probe.ts OUT.3mf');
const parts: EditedPart[] = [
    { ...box(118, 118, 0, 138, 138, 5), filament: 1, name: 'base', group: 'probe' },
    { ...box(118, 118, 5, 138, 138, 10), filament: 2, name: 'top', group: 'probe' }
];
const blob = await writeEdited3mf(parts, {
    filaments: [{ colour: '#F2F2F2', type: 'PLA' }, { colour: '#C8102E', type: 'PLA' }],
    bed: { minX: 0, minY: 0, maxX: 256, maxY: 256 }
});
await Bun.write(out, blob);
console.log('wrote', out, blob.size, 'bytes');
