import { beforeAll, describe, expect, test } from 'bun:test';
import Module from 'manifold-3d';

import type { ManifoldModule } from '../print/meshops';
import { lidSkirt, readBoxsmith } from './boxsmith';
import { artSections, buildBox, geometry } from './build';
import { BED, layOut, plate3mf } from './plates';
import { defaultSpec, specProblems, type BoxSpec, type FaceArt } from './spec';
import { parseTransform, pathContours, readSvg, rectContour } from './svgart';

let mod: ManifoldModule;

beforeAll(async () => {
    const wasm = await Module();
    wasm.setup();
    mod = { Manifold: wasm.Manifold, CrossSection: wasm.CrossSection, Mesh: wasm.Mesh };
});

/** A watertight solid's volume from its triangles (divergence theorem). */
function volume(positions: Float32Array, indices: Uint32Array): number {
    let v = 0;
    for (let i = 0; i < indices.length; i += 3) {
        const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3];
        v += (positions[a] * (positions[b + 1] * positions[c + 2] - positions[b + 2] * positions[c + 1])
            - positions[a + 1] * (positions[b] * positions[c + 2] - positions[b + 2] * positions[c])
            + positions[a + 2] * (positions[b] * positions[c + 1] - positions[b + 1] * positions[c])) / 6;
    }
    return v;
}

/** A square of artwork (0..100 units) as one region. */
const SQUARE: FaceArt = { process: 'cut', width: 20, shapes: [{ name: 'sq', regions: [[[[0, 0], [100, 0], [100, 100], [0, 100]]]] }] };

describe('spec', () => {
    test('the default spec builds', () => {
        expect(specProblems(defaultSpec())).toEqual([]);
    });
    test('problems are reported in words', () => {
        const s = defaultSpec();
        s.inside.w = 0;
        s.grid = { cols: 50, rows: 1, height: 10, wall: 1.6 };
        const p = specProblems(s);
        expect(p.some((x) => x.includes('inside width'))).toBe(true);
    });
});

describe('geometry', () => {
    test('layers nest outward with their clearances', () => {
        const s = defaultSpec();
        const g = geometry(s);
        expect(g.linerOut[0]).toBeCloseTo(60 + 1.6);
        expect(g.shellIn[0]).toBeCloseTo(60 + 1.6 + 0.2);
        expect(g.shellOut[0]).toBeCloseTo(60 + 1.6 + 0.2 + 1.6);
        expect(g.linerTop).toBeCloseTo(1.6 + 30);
        expect(g.shellTop).toBeCloseTo(1.6 + 30 * 0.65);
        expect(g.lidOuterTop).toBeGreaterThan(g.linerTop);
    });
});

describe('buildBox', () => {
    test('a plain box: shell, liner and lid with the volumes of their walls', () => {
        const s = defaultSpec();
        const b = buildBox(mod, s);
        expect(b.pieces.map((p) => p.name)).toEqual(['shell', 'liner', 'lid']);
        const g = geometry(s);
        const shell = b.pieces[0];
        const expected = 4 * g.shellOut[0] * g.shellOut[1] * g.shellTop - 4 * g.shellIn[0] * g.shellIn[1] * (g.shellTop - g.floorTop);
        expect(volume(shell.mesh.positions, shell.mesh.indices)).toBeCloseTo(expected, 0);
        // Print orientation: every piece rests on z = 0.
        for (const p of b.pieces) {
            let zmin = Infinity;
            for (let i = 2; i < p.mesh.positions.length; i += 3) zmin = Math.min(zmin, p.mesh.positions[i]);
            expect(zmin).toBeCloseTo(0, 4);
        }
        expect(b.outside[0]).toBeCloseTo(2 * g.shellOut[0]);
    });

    test('cut artwork goes through the shell wall; engraved artwork only engraveDepth', () => {
        const plain = buildBox(mod, defaultSpec());
        const vol = (b: ReturnType<typeof buildBox>, name: string): number => {
            const p = b.pieces.find((x) => x.name === name)!;
            return volume(p.mesh.positions, p.mesh.indices);
        };
        const cut: BoxSpec = { ...defaultSpec(), faces: { front: SQUARE } };
        const eng: BoxSpec = { ...defaultSpec(), faces: { front: { ...SQUARE, process: 'engrave' } } };
        expect(vol(plain, 'shell') - vol(buildBox(mod, cut), 'shell')).toBeCloseTo(20 * 20 * 1.6, 0);
        expect(vol(plain, 'shell') - vol(buildBox(mod, eng), 'shell')).toBeCloseTo(20 * 20 * 0.6, 0);
    });

    test('lid artwork reads the right way round from outside the closed box (printed mirrored on the bed)', () => {
        // Two squares, SVG y down: a small one top right (80..100, 0..20), a larger one bottom left. Width 20 mm.
        const art: FaceArt = {
            process: 'cut', width: 20, shapes: [{
                name: 'mark', regions: [[[[80, 0], [100, 0], [100, 20], [80, 20]]], [[[0, 70], [30, 70], [30, 100], [0, 100]]]]
            }]
        };
        const lid = buildBox(mod, { ...defaultSpec(), faces: { lid: art } }).pieces.find((p) => p.name === 'lid')!;
        const near = (pos: Float32Array, x: number, y: number): boolean => {
            for (let i = 0; i < pos.length; i += 3) if (Math.abs(pos[i] - x) < 0.01 && Math.abs(pos[i + 1] - y) < 0.01) return true;
            return false;
        };
        // Seen from above the closed box (x right, y up), the small hole's corner is top right: (10, 10).
        expect(near(lid.assembled.positions, 10, 10)).toBe(true);
        expect(near(lid.assembled.positions, -10, -10)).toBe(true);        // the large one, bottom left
        expect(near(lid.assembled.positions, -10, 10)).toBe(false);        // not mirrored
        // The print copy is this solid turned over (a rotation, so the same handedness): mirrored as seen on the bed.
    });

    test('an island cut free by artwork is left out and reported', () => {
        // A ring: the middle disc would fall out of the wall.
        const ring: FaceArt = {
            process: 'cut', width: 20, shapes: [{
                name: 'ring', regions: [], strokes: [[10, Array.from({ length: 33 }, (_, k) => [50 + 40 * Math.cos(k * Math.PI / 16), 50 + 40 * Math.sin(k * Math.PI / 16)] as [number, number])]]
            }]
        };
        const b = buildBox(mod, { ...defaultSpec(), faces: { lid: ring } });
        expect(b.notes.some((n) => n.includes('lid') && n.includes('loose'))).toBe(true);
    });

    test('a grid adds separators to the liner, a double top a lid liner, an insert one tile per cell', () => {
        const s: BoxSpec = { ...defaultSpec(), doubleTop: true, insert: true, grid: { cols: 3, rows: 2, height: 20, wall: 1.6 } };
        const b = buildBox(mod, s);
        expect(b.pieces.map((p) => p.name)).toEqual(['shell', 'liner', 'lid', 'lid liner', 'insert']);
        expect(b.notes.some((n) => n.startsWith('cells'))).toBe(true);
        const liner = b.pieces[1];
        const bare = buildBox(mod, { ...s, grid: null }).pieces[1];
        expect(volume(liner.mesh.positions, liner.mesh.indices)).toBeGreaterThan(volume(bare.mesh.positions, bare.mesh.indices));
    });

    test('artwork is centred on its bounding box and scaled to its width', () => {
        const { cut } = artSections(mod, SQUARE);
        const r = cut.bounds();
        expect(r.min[0]).toBeCloseTo(-10);
        expect(r.max[1]).toBeCloseTo(10);
        expect(cut.area()).toBeCloseTo(400);
    });
});

describe('Boxsmith import', () => {
    const exportOf = (cfg: Record<string, unknown>): string => JSON.stringify({ format: 'boxsmith', version: 1, project: { title: 'T', cfg } });

    test('size, lid depth, grid, double top and face artwork carry over', () => {
        const { spec, warnings } = readBoxsmith(exportOf({
            width: 100, depth: 50, height: 20, reveal: 70, doubleTop: true, separators: true, gridX: 4, gridY: 2, gridHeight: 12,
            wood: 'birch', insideWood: 'walnut',
            patterns: {
                lid: { kind: 'custom', process: 'cut', artWidth: 40, motif: { collection: 0 } },
                front: { kind: 'kumiko', process: 'cut' },
                innerlid: { kind: 'custom', process: 'engrave', artWidth: 30, motif: { collection: 0 } }
            },
            artwork: [[{ name: 'A', regions: [[[[0, 0], [10, 0], [10, 10]]]], strokes: [[2, [[0, 0], [5, 5]]]] }]]
        }));
        expect(spec.inside).toEqual({ w: 100, d: 50, h: 20 });
        // reveal 70 is Boxsmith's "Outer opening boost" (pattern spacing), not the lid: the automatic skirt of 3 mm
        // stock is 3.3 x 3 = 9.9 mm of the 20 mm height
        expect(spec.reveal).toBeCloseTo(1 - 9.9 / 20);
        expect(spec.grid).toEqual({ cols: 4, rows: 2, height: 12, wall: 1.6 });
        expect(spec.doubleTop).toBe(true);
        expect(spec.faces.lid?.width).toBe(40);
        expect(spec.faces.innerlid?.process).toBe('engrave');
        expect(spec.colours.inner).toBe('#5A3A22');
        expect(warnings.some((w) => w.includes('kumiko'))).toBe(true);
    });

    test("the lid skirt follows Boxsmith's total lid depth, or its automatic rule", () => {
        // the 8 x 3 Pokemon export: 3 mm stock, 1.6 mm web, 28 mm tall, automatic depth -> 9.9 mm skirt
        const auto = readBoxsmith(exportOf({ width: 245, depth: 120, height: 28, thickness: 3, web: 1.6, lidHeight: null, doubleTop: true }));
        expect(auto.spec.reveal).toBeCloseTo(1 - 9.9 / 28);
        // tall box: min(0.235 h, 8 t) = 0.235 x 76 = 17.86 mm
        expect(readBoxsmith(exportOf({ width: 150, depth: 135, height: 76, thickness: 3 })).spec.reveal).toBeCloseTo(1 - 17.86 / 76);
        // explicit depth 14 mm = lid top 3 + inner top 3 + skirt 8
        const set = readBoxsmith(exportOf({ width: 100, depth: 50, height: 20, thickness: 3, lidHeight: 14, doubleTop: true }));
        expect(set.spec.reveal).toBeCloseTo(1 - 8 / 20);
        // a double bottom adds its thickness to the height the skirt is a share of
        expect(lidSkirt({ height: 20, thickness: 3, doubleBottom: true, innerThickness: 2, lidHeight: 10 })).toBeCloseTo(7);
    });

    test('a share link or a non-Boxsmith file is refused in words', () => {
        expect(() => readBoxsmith('https://boxsmith.svideo.org/#box=abc')).toThrow(/export the project/);
        expect(() => readBoxsmith('{"hello": 1}')).toThrow(/Boxsmith/);
        expect(() => readBoxsmith('not json')).toThrow(/JSON/);
    });
});

describe('SVG artwork', () => {
    test('rect, circle and a path with a hole, normalised to 0..100 across the viewBox', () => {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
            <rect x="0" y="0" width="50" height="50"/>
            <g transform="translate(100,0)"><circle cx="25" cy="25" r="25"/></g>
            <path d="M150 50 h40 v40 h-40 z M160 60 v20 h20 v-20 z"/>
            <path d="M0 0 L10 10" fill="none" stroke="black"/>
            <text>hi</text></svg>`;
        const art = readSvg(svg, 'test');
        expect(art.aspect).toBeCloseTo(2);
        const regions = art.shapes[0].regions;
        expect(regions.length).toBe(3);
        expect(regions[0][0]).toEqual([[0, 0], [25, 0], [25, 25], [0, 25]]);
        expect(regions[2].length).toBe(2);                    // outer + hole
        const xs = regions[1][0].map((p) => p[0]);
        expect(Math.min(...xs)).toBeCloseTo(50, 0);           // translated circle
        expect(art.notes.some((n) => n.includes('text'))).toBe(true);
        expect(art.notes.some((n) => n.includes('stroke'))).toBe(true);
    });

    test('relative commands, curves and arcs flatten into closed contours', () => {
        const [c] = pathContours('m10 10 c 10 0 10 10 0 10 a5 5 0 0 1 -5 -5 q 0 -5 5 -5 z', 0.01);
        expect(c.length).toBeGreaterThan(20);
        expect(c[0]).toEqual([10, 10]);
    });

    test('rounded rectangles keep their corners (rx / ry, clamped, one standing for both)', () => {
        const area = (c: [number, number][]): number => Math.abs(c.reduce((t, [x, y], i) => {
            const [u, v] = c[(i + 1) % c.length];
            return t + x * v - u * y;
        }, 0) / 2);
        // 100 x 50 with 10 mm corners: 5000 - (4 - pi) x 100
        expect(area(rectContour(0, 0, 100, 50, 10, null, 0.01))).toBeCloseTo(5000 - (4 - Math.PI) * 100, 0);
        // ry 80 alone: rx takes 80 too, then each is clamped to half its side (50 and 25): elliptical corners
        expect(area(rectContour(0, 0, 100, 50, null, 80, 0.01))).toBeCloseTo(5000 - (4 - Math.PI) * 50 * 25, 0);
        expect(rectContour(0, 0, 10, 10, null, null, 0.01).length).toBe(4);
        const art = readSvg('<svg viewBox="0 0 100 100"><rect width="100" height="100" rx="20"/></svg>');
        expect(art.shapes[0].regions[0][0].length).toBeGreaterThan(8);
    });

    test('strokes and lines become round-capped strokes, widths scaled with their transforms', () => {
        const art = readSvg(`<svg viewBox="0 0 200 100">
            <line x1="0" y1="50" x2="100" y2="50" stroke="black" stroke-width="4"/>
            <g stroke="red" stroke-width="2" fill="none" transform="scale(2)">
                <rect x="10" y="10" width="20" height="20"/>
                <path d="M60 10 L80 30" stroke-dasharray="2 2"/>
            </g>
            <circle cx="150" cy="50" r="10" stroke="none"/></svg>`);
        const { regions, strokes } = art.shapes[0];
        expect(regions.length).toBe(1);                      // only the circle fills (the group's fill is none)
        expect(strokes?.length).toBe(3);
        const [line, square, diag] = strokes!;
        expect(line[0]).toBeCloseTo(2);                      // 4 of 200 units = 2 of 100
        expect(line[1]).toEqual([[0, 25], [50, 25]]);
        expect(square[0]).toBeCloseTo(2);                    // 2 x scale 2 = 4 of 200
        expect(square[1][0]).toEqual(square[1][square[1].length - 1]);   // a closed outline closes its stroke
        expect(diag[1].length).toBe(2);
        expect(art.notes.some((n) => n.includes('round'))).toBe(true);
        expect(art.notes.some((n) => n.includes('dashed'))).toBe(true);
    });

    test('a stroke-only SVG cuts a face', () => {
        const art = readSvg('<svg viewBox="0 0 100 100"><path d="M10 50 H90" stroke="#000" stroke-width="10" fill="none"/></svg>');
        const s: BoxSpec = { ...defaultSpec(), faces: { lid: { process: 'cut', width: 30, shapes: art.shapes } } };
        const plain = buildBox(mod, defaultSpec()).pieces[2];
        const cut = buildBox(mod, s).pieces[2];
        const removed = volume(plain.mesh.positions, plain.mesh.indices) - volume(cut.mesh.positions, cut.mesh.indices);
        // the stroke spans 90 units incl. its round caps: 30 mm wide art -> a 27 x 3 mm stadium, 1.6 mm deep lid top
        expect(removed).toBeCloseTo((24 * 3 + Math.PI * 1.5 * 1.5) * 1.6, 0);
    });

    test('transforms compose like SVG', () => {
        const m = parseTransform('translate(10 0) scale(2) rotate(90)');
        // rotate first: (1,0) -> (0,1); scale -> (0,2); translate -> (10,2)
        expect(m[0] * 1 + m[4]).toBeCloseTo(10);
        expect(m[1] * 1 + m[5]).toBeCloseTo(2);
    });

    test('an SVG with nothing fillable is refused', () => {
        expect(() => readSvg('<svg viewBox="0 0 1 1"><text>x</text></svg>')).toThrow(/no filled shapes/);
        expect(() => readSvg('<html></html>')).toThrow(/not an SVG/);
    });

    test('SVG artwork cuts a face like Boxsmith artwork does', () => {
        const art = readSvg('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
        const s: BoxSpec = { ...defaultSpec(), faces: { lid: { process: 'cut', width: 30, shapes: art.shapes } } };
        const plain = buildBox(mod, defaultSpec()).pieces[2];
        const cut = buildBox(mod, s).pieces[2];
        expect(volume(plain.mesh.positions, plain.mesh.indices) - volume(cut.mesh.positions, cut.mesh.indices)).toBeCloseTo(30 * 30 * 1.6, 0);
    });
});

describe('plates', () => {
    test('one colour per plate, pieces inside the bed, a 3MF per plate', async () => {
        const b = buildBox(mod, { ...defaultSpec(), doubleTop: true });
        const plates = layOut(b);
        for (const p of plates) {
            expect(new Set(p.pieces.map((x) => x.piece.colour)).size).toBe(1);
            for (const { piece, x, y } of p.pieces) {
                expect(x - piece.size[0] / 2).toBeGreaterThanOrEqual(0);
                expect(y + piece.size[1] / 2).toBeLessThanOrEqual(BED.d);
            }
        }
        // 120 x 80 inside: shell + lid share the outer plate, liner + lid liner the inner one.
        expect(plates.length).toBe(2);
        const blob = await plate3mf(plates[0], defaultSpec());
        expect(blob.size).toBeGreaterThan(1000);
    });

    test('a piece larger than the bed gets its own plate and a note', () => {
        const s = defaultSpec();
        s.inside.w = 300;
        const plates = layOut(buildBox(mod, s));
        expect(plates.some((p) => p.oversize?.includes('larger than'))).toBe(true);
    });
});
