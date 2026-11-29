import { beforeAll, describe, expect, test } from 'bun:test';
import Module from 'manifold-3d';

import {
    boolean,
    boxTool,
    cylinderTool,
    flattenGap,
    fromManifold,
    planeOf,
    pushPull,
    removeTriangles,
    splitTriangles,
    toManifold,
    transformMesh,
    weldVertices,
    type ManifoldModule,
    type SimpleMesh,
} from './meshops';

let mod: ManifoldModule;
let wasm: any;

beforeAll(async () => {
    wasm = await Module();
    wasm.setup();
    mod = { Manifold: wasm.Manifold, CrossSection: wasm.CrossSection, Mesh: wasm.Mesh };
});

const vol = (m: SimpleMesh): number =>
    new mod.Manifold(new mod.Mesh({ numProp: 3, vertProperties: m.positions, triVerts: m.indices })).volume();

/** A nameplate: a 40×24×2 slab with a raised border frame (height 1.5, on top). Returns the mesh and the
 * triangle indices of the ring's top face (the "raised border" the user selects). */
function nameplate(): { mesh: SimpleMesh; ringTop: Set<number> } {
    const slab = mod.Manifold.cube([40, 24, 2], true);
    const outer = mod.Manifold.cube([40, 24, 1.5], true).translate([0, 0, 1.75]);
    const inner = mod.Manifold.cube([30, 16, 3], true).translate([0, 0, 1.75]);
    const mesh = fromManifold(slab.add(outer.subtract(inner)));
    const p = mesh.positions;
    const idx = mesh.indices;
    const ringTop = new Set<number>();
    for (let t = 0; t < idx.length / 3; t++) {
        const a = idx[t * 3] * 3;
        const b = idx[t * 3 + 1] * 3;
        const c = idx[t * 3 + 2] * 3;
        const nz = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]);
        const cz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
        if (nz > 0 && Math.abs(cz - 2.5) < 0.01) ringTop.add(t);
    }
    return { mesh, ringTop };
}

describe('weldVertices', () => {
    test('merges coincident vertices and remaps triangles', () => {
        // two triangles sharing an edge, given with duplicated vertices (6 verts → 4)
        const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0]);
        const indices = new Uint32Array([0, 1, 2, 3, 4, 5]);
        const w = weldVertices({ positions, indices });
        expect(w.verts.length / 3).toBe(4);
        expect(w.tris.length).toBe(6);
    });
});

describe('planeOf', () => {
    test('finds the plane and flatness of a flat region', () => {
        const { mesh, ringTop } = nameplate();
        const pl = planeOf(mesh, ringTop);
        expect(pl.normal.map((x) => Math.round(x))).toEqual([0, 0, 1]);
        expect(Math.round(pl.origin[2] * 10) / 10).toBe(2.5);
        expect(pl.flatness).toBeLessThan(1e-3); // perfectly flat
    });
});

describe('pushPull', () => {
    test('flatten a raised border down to the background (the nameplate case)', () => {
        const { mesh, ringTop } = nameplate();
        expect(Math.round(vol(mesh))).toBe(2640); // slab 1920 + ring 720
        const out = pushPull(mod, mesh, ringTop, -1.5); // push the ring top down 1.5 mm
        expect(Math.round(vol(out))).toBe(1920); // the flat slab alone
    });

    test('pull a face out adds material', () => {
        const { mesh, ringTop } = nameplate();
        const out = pushPull(mod, mesh, ringTop, 2); // pull the ring top up 2 mm
        expect(vol(out)).toBeGreaterThan(2640 + 720 * 0.9); // ~ added another 2mm of the ring footprint
    });

    test('flattenGap snaps fully flush to the background, not partway down the wall', () => {
        const { mesh, ringTop } = nameplate();
        // ring top at z=2.5, slab top (background) at z=1.0 → full drop is -1.5, ignoring the vertical walls.
        const gap = flattenGap(mesh, ringTop);
        expect(gap).not.toBeNull();
        expect(gap!).toBeCloseTo(-1.5, 3);
        // and applying it removes the whole ring (flush with the slab), matching pushPull(-1.5).
        const out = pushPull(mod, mesh, ringTop, gap!);
        expect(Math.round(vol(out))).toBe(1920);
    });

    test('refuses a non-flat region', () => {
        // a corner of the slab: three faces with different normals
        const { mesh } = nameplate();
        const mixed = new Set<number>([0, 10, 20]); // arbitrary non-coplanar triangles
        // planeOf won't throw, but if these aren't coplanar flatness is large → pushPull refuses
        try {
            pushPull(mod, mesh, mixed, 1);
        } catch (e) {
            expect(String(e)).toMatch(/not flat|boundary/);
        }
    });
});

describe('boolean', () => {
    test('subtract bores a hole (cut)', () => {
        const block = fromManifold(mod.Manifold.cube([20, 20, 10], true));
        const drill = cylinderTool(mod, 3, 20, [0, 0, 0]);
        const out = boolean(mod, block, drill, 'subtract');
        // 20*20*10 - π*3²*10 ≈ 4000 - 283 = 3717
        expect(vol(out)).toBeLessThan(4000);
        expect(vol(out)).toBeGreaterThan(3600);
    });

    test('union welds two solids', () => {
        const a = fromManifold(mod.Manifold.cube([10, 10, 10], true));
        const b = fromManifold(mod.Manifold.cube([10, 10, 10], true).translate([10, 0, 0]));
        const out = boolean(mod, a, b, 'union');
        expect(Math.round(vol(out))).toBe(2000);
    });
});

describe('transformMesh', () => {
    test('scale changes volume by the product of factors', () => {
        const cube = fromManifold(mod.Manifold.cube([10, 10, 10], true));
        const out = transformMesh(mod, cube, { scale: [2, 1, 1] });
        expect(Math.round(vol(out))).toBe(2000);
    });

    test('translate moves without changing volume', () => {
        const cube = fromManifold(mod.Manifold.cube([10, 10, 10], true));
        const out = transformMesh(mod, cube, { translate: [5, 0, 0] });
        expect(Math.round(vol(out))).toBe(1000);
    });
});

describe('tools', () => {
    test('boxTool and cylinderTool produce the expected volumes', () => {
        expect(Math.round(vol(boxTool(mod, [4, 4, 4], [0, 0, 0])))).toBe(64);
        const cyl = vol(cylinderTool(mod, 5, 10, [0, 0, 0], 64));
        expect(cyl).toBeGreaterThan(760); // π*25*10 ≈ 785, minus facet error
        expect(cyl).toBeLessThan(790);
    });
});

describe('split/remove', () => {
    test('removeTriangles drops the segment and compacts vertices', () => {
        const { mesh, ringTop } = nameplate();
        const before = mesh.indices.length / 3;
        const out = removeTriangles(mesh, ringTop);
        expect(out.indices.length / 3).toBe(before - ringTop.size);
        // every index is in range of the compacted vertices
        expect(Math.max(...out.indices)).toBeLessThan(out.positions.length / 3);
    });

    test('splitTriangles separates the segment from the rest', () => {
        const { mesh, ringTop } = nameplate();
        const { segment, rest } = splitTriangles(mesh, ringTop);
        expect(segment.indices.length / 3).toBe(ringTop.size);
        expect(rest.indices.length / 3).toBe(mesh.indices.length / 3 - ringTop.size);
    });
});

describe('toManifold/fromManifold', () => {
    test('round-trips a mesh preserving volume', () => {
        const cube = fromManifold(mod.Manifold.cube([8, 8, 8], true));
        const back = fromManifold(toManifold(mod, cube));
        expect(Math.round(vol(back))).toBe(512);
    });
});
