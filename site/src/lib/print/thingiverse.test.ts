import { describe, expect, test } from 'bun:test';

import { loadModel } from './load';
import { bounds } from './model';
import { combineMeshes, combinedName, isMeshName, LAYOUT_BED, parseThingRef, sizeText } from './thingiverse';

/** A binary STL of an axis-aligned box from `lo` to `hi` (12 triangles). */
function boxStl(lo: [number, number, number], hi: [number, number, number]): Uint8Array {
    const [x0, y0, z0] = lo;
    const [x1, y1, z1] = hi;
    const v = [
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]
    ];
    const tris = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
                  [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
    const buf = new ArrayBuffer(84 + tris.length * 50);
    const dv = new DataView(buf);
    dv.setUint32(80, tris.length, true);
    tris.forEach((t, i) => {
        const base = 84 + i * 50 + 12;
        t.forEach((vi, k) => v[vi].forEach((c, j) => dv.setFloat32(base + (k * 3 + j) * 4, c, true)));
    });
    return new Uint8Array(buf);
}

describe('parseThingRef', () => {
    test('links, short forms and refusals', () => {
        expect(parseThingRef('https://www.thingiverse.com/thing:5421631')).toBe(5421631);
        expect(parseThingRef('https://www.thingiverse.com/thing:5421631/files')).toBe(5421631);
        expect(parseThingRef('thingiverse.com/thing:5421631?x=1')).toBe(5421631);
        expect(parseThingRef(' thing:5421631 ')).toBe(5421631);
        expect(parseThingRef('5421631')).toBe(5421631);
        expect(parseThingRef('https://evil.example/thing:5421631')).toBeNull();
        expect(parseThingRef('https://www.thingiverse.com.evil.example/thing:1')).toBeNull();
        expect(parseThingRef('https://www.thingiverse.com/maker')).toBeNull();
        expect(parseThingRef('thing:0')).toBeNull();
        expect(parseThingRef('')).toBeNull();
    });
});

describe('helpers', () => {
    test('sizes, names, mesh kinds', () => {
        expect(sizeText(806884)).toBe('788 KB');
        expect(sizeText(5 * 2 ** 20)).toBe('5.0 MB');
        expect(sizeText(null)).toBe('');
        expect(combinedName('CrunchLabs Disc Launcher!', 5)).toBe('CrunchLabs_Disc_Launcher.3mf');
        expect(combinedName('***', 5)).toBe('thing_5.3mf');
        expect(isMeshName('a.STL') && isMeshName('b.obj') && !isMeshName('c.3mf')).toBe(true);
    });
});

describe('combineMeshes', () => {
    test('several STLs become one 3MF: one object each, apart, on the bed clear of the exclusion', async () => {
        // Both boxes sit at the same spot in their own files: combined, they must not overlap.
        const a = boxStl([-10, -10, 5], [10, 10, 25]);
        const b = boxStl([-10, -10, 5], [10, 10, 15]);
        const blob = await combineMeshes([{ name: 'Disc.stl', bytes: a }, { name: 'Knob.stl', bytes: b }]);
        const model = await loadModel('thing.3mf', blob);
        expect(model.kind).toBe('project');
        expect(model.parts.length).toBe(2);
        expect(model.filaments.length).toBe(1);
        const boxes = model.parts.map((p) => bounds([p]));
        for (const bx of boxes) {
            expect(bx.min[2]).toBeCloseTo(0, 4);                       // standing on the plate
            expect(bx.min[0]).toBeGreaterThanOrEqual(LAYOUT_BED.minX);   // clear of x < 20.5
            expect(bx.max[0]).toBeLessThanOrEqual(LAYOUT_BED.maxX);
            expect(bx.max[1]).toBeLessThanOrEqual(LAYOUT_BED.maxY);
        }
        const [p, q] = boxes;
        const apart = p.max[0] <= q.min[0] || q.max[0] <= p.min[0] || p.max[1] <= q.min[1] || q.max[1] <= p.min[1];
        expect(apart).toBe(true);
        expect(boxes.map((bx) => Math.round(bx.max[2]))).toEqual([20, 10]);
    });

    test('refuses a 3MF, a single file, and parts too big for one plate', async () => {
        const a = boxStl([0, 0, 0], [10, 10, 10]);
        await expect(combineMeshes([{ name: 'a.stl', bytes: a }])).rejects.toThrow('two or more');
        await expect(combineMeshes([{ name: 'a.stl', bytes: a }, { name: 'p.3mf', bytes: new Uint8Array([80, 75]) }]))
            .rejects.toThrow('opens on its own');
        const huge = boxStl([0, 0, 0], [200, 200, 10]);
        await expect(combineMeshes([{ name: 'a.stl', bytes: huge }, { name: 'b.stl', bytes: huge }]))
            .rejects.toThrow('one at a time');
    });
});
