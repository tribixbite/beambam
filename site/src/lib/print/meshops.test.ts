import { beforeAll, describe, expect, test } from 'bun:test';
import Module from 'manifold-3d';

import {
    boolean,
    boxTool,
    cylinderTool,
    flattenGap,
    fromManifold,
    notFlatReason,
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
import type { RegionCache } from './paintregion';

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
 * triangle indices of the ring's top face (the "raised border" the user selects). `rotZ` (degrees) and
 * `at` place it off-axis like a real plate part, whose coordinates are not exactly representable. */
function nameplate(rotZ = 0, at: [number, number] = [0, 0]): { mesh: SimpleMesh; ringTop: Set<number> } {
    const slab = mod.Manifold.cube([40, 24, 2], true);
    const outer = mod.Manifold.cube([40, 24, 1.5], true).translate([0, 0, 1.75]);
    const inner = mod.Manifold.cube([30, 16, 3], true).translate([0, 0, 1.75]);
    const mesh = fromManifold(slab.add(outer.subtract(inner)).rotate([0, 0, rotZ]).translate([at[0], at[1], 0]));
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

    test('refuses a non-flat region', () => {
        // a corner of the slab: three faces with different normals
        const { mesh } = nameplate();
        const mixed = new Set<number>([0, 10, 20]); // arbitrary non-coplanar triangles
        // planeOf won't throw, but these face different ways (or bow) → pushPull must refuse, not extrude
        expect(() => pushPull(mod, mesh, mixed, 1)).toThrow(/not (one )?flat|boundary/);
    });
});

/** Triangles of the nameplate whose normal is +Z at height z (the ring top at 2.5, the background at 1.0). */
function upFacingAt(mesh: SimpleMesh, z: number): Set<number> {
    const p = mesh.positions;
    const idx = mesh.indices;
    const out = new Set<number>();
    for (let t = 0; t < idx.length / 3; t++) {
        const a = idx[t * 3] * 3;
        const b = idx[t * 3 + 1] * 3;
        const c = idx[t * 3 + 2] * 3;
        const nz = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]);
        if (nz > 0 && Math.abs(p[a + 2] - z) < 0.01 && Math.abs(p[b + 2] - z) < 0.01 && Math.abs(p[c + 2] - z) < 0.01) out.add(t);
    }
    return out;
}

/** Vertical (side-wall) triangles of the nameplate that reach above the background, all round the part. */
function wallsAbove(mesh: SimpleMesh, z: number): Set<number> {
    const p = mesh.positions;
    const idx = mesh.indices;
    const out = new Set<number>();
    for (let t = 0; t < idx.length / 3; t++) {
        const a = idx[t * 3] * 3;
        const b = idx[t * 3 + 1] * 3;
        const c = idx[t * 3 + 2] * 3;
        const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
        const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (Math.abs(nz) < 1e-6 * Math.hypot(nx, ny, nz) && Math.max(p[a + 2], p[b + 2], p[c + 2]) > z + 0.01) out.add(t);
    }
    return out;
}

describe('notFlatReason', () => {
    // On the real Yoto nametag a region tap on the border's inner side spread round its rounded corners: 136
    // triangles whose normals cancel, so planeOf's normal was [0,0,0] and its "flatness" read 0. Flatten then
    // reported "no flat surface below" and push/pull would have extruded along a zero normal.
    test('a selection that wraps round the walls is refused, with a reason that names the selection', () => {
        const { mesh } = nameplate(17, [102.3, 118.7]);
        const walls = wallsAbove(mesh, 1.0);
        expect(walls.size).toBeGreaterThan(8);
        const plane = planeOf(mesh, walls);
        expect(plane.coherence).toBeLessThan(0.1);
        expect(notFlatReason(plane)).toContain('not one flat face');
        expect(() => pushPull(mod, mesh, walls, -0.5)).toThrow('not one flat face');
    });

    test('a flat face passes, at any placement', () => {
        for (const [rot, at] of [[0, [0, 0]], [17, [102.3, 118.7]]] as [number, [number, number]][]) {
            const { mesh, ringTop } = nameplate(rot, at);
            const plane = planeOf(mesh, ringTop);
            expect(plane.coherence).toBeCloseTo(1, 6);
            expect(notFlatReason(plane)).toBeNull();
        }
    });
});

describe('flattenGap', () => {
    test('down: a raised border snaps fully flush to the background, past the wall', () => {
        const { mesh, ringTop } = nameplate();
        // ring top z=2.5, background (slab top) z=1.0: the full drop, not a mean partway down the wall
        const gap = flattenGap(mesh, ringTop, { direction: 'down' });
        expect(gap).not.toBeNull();
        expect(gap!).toBeCloseTo(-1.5, 3);
        expect(Math.round(vol(pushPull(mod, mesh, ringTop, gap!)))).toBe(1920); // the ring is gone, slab alone
    });

    test('flush leaves no zero-thickness skin where the cut meets the outer wall', () => {
        // The cutter's side lay exactly on the plate's outer wall, so the subtract kept a 0-volume double-sided
        // fin there (seen on the real Yoto nametag: 341 wall triangles still reaching the old border height).
        for (const [rot, at] of [[0, [0, 0]], [17, [102.3, 118.7]]] as [number, [number, number]][]) {
            const { mesh, ringTop } = nameplate(rot, at);
            const out = pushPull(mod, mesh, ringTop, flattenGap(mesh, ringTop, { direction: 'down' })!);
            let zmax = -Infinity;
            for (let i = 2; i < out.positions.length; i += 3) zmax = Math.max(zmax, out.positions[i]);
            expect(zmax).toBeCloseTo(1.0, 4); // nothing at all left above the background (z=1.0)
            expect(Math.round(vol(out))).toBe(1920);
        }
    });

    test('nearest picks the same level for the border', () => {
        const { mesh, ringTop } = nameplate();
        expect(flattenGap(mesh, ringTop)!).toBeCloseTo(-1.5, 3);
    });

    test('up: a recess fills to the surrounding level', () => {
        const { mesh } = nameplate();
        const floor = upFacingAt(mesh, 1.0); // the background inside the frame is a 1.5 mm recess
        expect(floor.size).toBeGreaterThan(0);
        const gap = flattenGap(mesh, floor, { direction: 'up' });
        expect(gap!).toBeCloseTo(1.5, 3);
        expect(Math.round(vol(pushPull(mod, mesh, floor, gap!)))).toBe(2640 + 30 * 16 * 1.5); // a solid block
    });

    test('fill and pull stay one exact solid off-axis (the pull prism dips into the body)', () => {
        for (const [rot, at] of [[0, [0, 0]], [17, [102.3, 118.7]]] as [number, [number, number]][]) {
            const { mesh, ringTop } = nameplate(rot, at);
            const filled = pushPull(mod, mesh, upFacingAt(mesh, 1.0), flattenGap(mesh, upFacingAt(mesh, 1.0), { direction: 'up' })!);
            expect(vol(filled)).toBeCloseTo(3360, 1); // a solid block: the recess filled to the border top
            const pulled = pushPull(mod, mesh, ringTop, 2);
            // +2 mm over the ring's 480 mm² footprint, plus the 0.01 mm lip (≈ 220 mm of outline × 2 mm × 0.01)
            expect(Math.abs(vol(pulled) - (2640 + 480 * 2))).toBeLessThan(5);
            for (const out of [filled, pulled]) {
                const m = new mod.Manifold(new mod.Mesh({ numProp: 3, vertProperties: out.positions, triVerts: out.indices }));
                expect(m.genus()).toBe(0);
                expect(m.decompose().length).toBe(1);
            }
        }
    });

    test('up from the border top finds nothing (the plate bottom faces the other way)', () => {
        const { mesh, ringTop } = nameplate();
        expect(flattenGap(mesh, ringTop, { direction: 'up' })).toBeNull();
    });

    test('a single-triangle selection skips its coplanar neighbours instead of returning 0', () => {
        const { mesh, ringTop } = nameplate();
        const one = new Set([ringTop.values().next().value as number]);
        expect(flattenGap(mesh, one, { direction: 'down' })!).toBeCloseTo(-1.5, 3);
        expect(flattenGap(mesh, one)!).toBeCloseTo(-1.5, 3);
    });

    test('builds the edge map once into a supplied cache', () => {
        const { mesh, ringTop } = nameplate();
        const cache: RegionCache = {};
        flattenGap(mesh, ringTop, { cache });
        const edges = cache.edges;
        expect(edges).toBeDefined();
        flattenGap(mesh, ringTop, { direction: 'down', cache });
        expect(cache.edges).toBe(edges);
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
