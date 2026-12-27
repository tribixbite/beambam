import { beforeAll, describe, expect, test } from 'bun:test';
import Module from 'manifold-3d';

import type { ManifoldModule } from '../print/meshops';
import { creased, layOutFlat } from './plates';
import { assembleSheets, flatPanels, orient, readSheets, splitPanel } from './sheets';

let mod: ManifoldModule;
beforeAll(async () => {
    const wasm = await Module();
    wasm.setup();
    mod = { Manifold: wasm.Manifold, CrossSection: wasm.CrossSection, Mesh: wasm.Mesh };
});

/** A rectangle path at (x, y), w x h, with a 3 mm deep notch in the middle of its bottom (`notch: 'bottom'`) or top edge. */
function rect(x: number, y: number, w: number, h: number, notch: 'bottom' | 'top' | null = null): string {
    const n0 = x + w * 0.4, n1 = x + w * 0.6;
    if (notch === 'bottom') return `M${x} ${y} L${x + w} ${y} L${x + w} ${y + h} L${n1} ${y + h} L${n1} ${y + h - 3} L${n0} ${y + h - 3} L${n0} ${y + h} L${x} ${y + h} Z`;
    if (notch === 'top') return `M${x} ${y} L${n0} ${y} L${n0} ${y + 3} L${n1} ${y + 3} L${n1} ${y} L${x + w} ${y} L${x + w} ${y + h} L${x} ${y + h} Z`;
    return `M${x} ${y} L${x + w} ${y} L${x + w} ${y + h} L${x} ${y + h} Z`;
}
const path = (id: string, d: string): string => `<path id="${id}" d="${d}"/>`;
const svg = (title: string, body: string): string =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 450 300"><title>Boxsmith · ${title}</title><g fill="none">${body}</g></svg>`;

// A 100 x 60 x 31 box: walls with a tab gap on their bottom edge, caps fingered on top, a lid with a square hole
// and an inner lid engraved under it.
const W = 100, D = 60, H = 31, LW = 106.8, LD = 66.8;
const outer = svg('Sheet 1 - Outer Birch ply 3 mm',
    path('front', rect(0, 0, W, H, 'bottom')) + path('back', rect(0, 40, W, H, 'bottom')) +
    path('right', rect(110, 0, D, H, 'bottom')) + path('left', rect(110, 40, D, H, 'bottom')) +
    path('base', rect(0, 80, W, D)) +
    path('lid', `${rect(0, 150, LW, LD)} ${rect(40, 170, 20, 20)}`) +
    path('capfront', rect(200, 0, LW, 16, 'top')) + path('capright', rect(200, 30, LD, 16, 'top')));
const inner = svg('Sheet 2 - Inner Walnut 3 mm',
    path('innerlid', rect(0, 0, LW, LD)) + `<path id="innerlid-engrave" fill-rule="evenodd" d="${rect(45, 25, 10, 10)}"/>`);
const files = [{ name: 'boxsmith-01-outer-birch-3mm.svg', text: outer }, { name: 'boxsmith-02-inner-walnut-3mm.svg', text: inner }];

describe('reading sheets', () => {
    test('parts, layers, thickness and wood colours come from the sheets', () => {
        const s = readSheets(files);
        expect(s.parts.map((p) => p.id).sort()).toEqual(['back', 'base', 'capfront', 'capright', 'front', 'innerlid', 'left', 'lid', 'right']);
        expect(s.parts.find((p) => p.id === 'innerlid')!.engrave.length).toBe(1);
        expect(s.parts.find((p) => p.id === 'front')!.layer).toBe('outer');
        expect(s.colours.inner).toBe('#7A4B2E');
    });
    test('something that is not a Boxsmith sheet is refused in words', () => {
        expect(() => readSheets([{ name: 'x.svg', text: '<svg><path d="M0 0 L1 1 Z"/></svg>' }])).toThrow(/cut sheets/);
    });
});

describe('orienting', () => {
    test('a wall stands on its tabbed edge, a cap hangs from its fingered edge, whatever way they were drawn', () => {
        const s = readSheets(files);
        const upside = { ...s.parts.find((p) => p.id === 'front')!, contours: s.parts.find((p) => p.id === 'front')!.contours.map((c) => c.map(([x, y]) => [x, H - y] as [number, number])) };
        for (const p of [s.parts.find((x) => x.id === 'front')!, upside]) {
            const o = orient(p);
            // the notch (3 mm deep) is at the bottom: some outline point at v = 3 between u 40 and 60
            expect(o.contours[0].some(([u, v]) => Math.abs(v - 3) < 1e-6 && u > 39 && u < 61)).toBe(true);
        }
        const cap = orient(s.parts.find((p) => p.id === 'capfront')!);
        expect(cap.contours[0].some(([u, v]) => Math.abs(v - 13) < 1e-6 && u > 40 && u < 70)).toBe(true);
    });
});

describe('assembling', () => {
    test('panels land on the box faces; the lid sits on the walls with its inner lid under it', () => {
        const box = assembleSheets(mod, readSheets(files), 0);
        const bb = (id: string): { min: number[]; max: number[] } => {
            const p = box.panels.find((x) => x.id === id)!.solid.positions;
            const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
            for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[i + k]); max[k] = Math.max(max[k], p[i + k]); }
            return { min, max };
        };
        const front = bb('front');
        expect(front.min[1]).toBeCloseTo(-D / 2, 4);
        expect(front.max[1]).toBeCloseTo(-D / 2 + 3, 4);
        expect(front.max[2]).toBeCloseTo(H, 4);
        expect(bb('right').max[0]).toBeCloseTo(W / 2, 4);
        expect(bb('lid').max[2]).toBeCloseTo(H + 6, 4);
        expect(bb('innerlid').min[2]).toBeCloseTo(H, 4);
        expect(bb('capfront').min[2]).toBeCloseTo(H + 6 - 16, 4);
        expect(bb('capfront').min[1]).toBeCloseTo(-LD / 2, 4);
        box.outside.forEach((v, i) => expect(v).toBeCloseTo([LW, LD, H + 6][i], 6));
        // The inner lid's engraving is an inlay under the lid's hole.
        expect(box.panels.find((x) => x.id === 'innerlid')!.inlay).not.toBeNull();
    });
});

describe('printing flat', () => {
    test('a panel wider than the plate is split clear of its cut-outs into pieces that fit', () => {
        const body = new mod.CrossSection([[[0, 0], [300, 0], [300, 100], [0, 100]], [[60, 30], [240, 30], [240, 70], [60, 70]]], 'EvenOdd');
        const { a, b, at } = splitPanel(mod, body, 300, 100, 254);
        expect(at < 60 || at > 240).toBe(true);            // the seam misses the hole
        for (const piece of [a, b]) {
            const r = piece.bounds();
            expect(r.max[0] - r.min[0]).toBeLessThanOrEqual(254);
        }
        // Keys: the pieces' areas add up to the panel's.
        expect(a.area() + b.area()).toBeLessThan(body.area() + 1);
        expect(a.area() + b.area()).toBeGreaterThan(body.area() - 15);   // fit clearance round the keys
    });
    test('every panel lies flat, inside the plate, one wood per plate with the engraving as filament 2', () => {
        const box = assembleSheets(mod, readSheets(files), 0);
        const { pieces } = flatPanels(mod, box, 0);
        expect(pieces.length).toBe(box.panels.length);
        const plates = layOutFlat(pieces);
        for (const p of plates) {
            expect(new Set(p.pieces.map((x) => x.piece.layer)).size).toBe(1);
            for (const { piece, x, y } of p.pieces) {
                expect(x - piece.size[0] / 2).toBeGreaterThanOrEqual(0);
                expect(y + piece.size[1] / 2).toBeLessThanOrEqual(256);
            }
        }
        const innerLid = pieces.find((p) => p.name === 'innerlid')!;
        expect(innerLid.inlay).not.toBeNull();
        let zmax = 0;
        for (let i = 2; i < innerLid.inlay!.positions.length; i += 3) zmax = Math.max(zmax, innerLid.inlay!.positions[i]);
        expect(zmax).toBeCloseTo(0.4, 4);                  // the first two layers
    });
});

describe('assembled view', () => {
    test('creased() splits vertices only where faces turn, keeping every triangle', () => {
        const cube = mod.Manifold.cube([10, 10, 10]).getMesh();
        const mesh = { positions: new Float32Array(cube.vertProperties), indices: new Uint32Array(cube.triVerts) };
        const c = creased(mesh);
        expect(c.indices.length).toBe(mesh.indices.length);
        expect(c.positions.length / 3).toBe(24);          // 4 corners per face, 6 faces
    });
});
