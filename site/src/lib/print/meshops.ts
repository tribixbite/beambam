/**
 * meshops — pure mesh-editing operations for the print-page edit mode, built on `manifold-3d` (a WASM CSG
 * kernel). Imported models are triangle meshes; these functions let the user tweak one before slicing:
 * push/pull a flat (coplanar) region, cut/union with another solid, scale/move/rotate, and split/remove a
 * segment. Everything here is pure and headless-testable (`meshops.test.ts` runs under bun) — the Web Worker
 * (`mesh-worker.ts`) only marshals messages to these functions, and the manifold module is injected so tests
 * can load it once.
 *
 * Geometry note: a push/pull of an arbitrary coplanar region is done the robust way — extract the region's
 * boundary loop(s), build a 2D cross-section in the region's plane, `extrude` a prism along the plane normal,
 * and boolean it with the body (union to pull material out, difference to push in). manifold handles the hard
 * re-meshing and keeps the result watertight.
 */

import { ringAround, triangleNormal, type RegionCache } from './paintregion';

export interface SimpleMesh {
    positions: Float32Array;
    indices: Uint32Array;
}

/** The manifold-3d module surface we use (injected so tests/worker load it once). */
export interface ManifoldModule {
    Manifold: any;
    CrossSection: any;
    Mesh: any;
}

const EPS = 1e-6;

// --------------------------------------------------------------------------- manifold <-> mesh

/** A triangle mesh as a watertight `Manifold`. Coincident vertices are merged first (STL/OBJ meshes are
 * usually vertex-split and non-manifold); manifold's own `merge` then welds any remaining seams. */
export function toManifold(mod: ManifoldModule, mesh: SimpleMesh, tol = 1e-4): any {
    const { verts, tris } = weldVertices(mesh, tol);
    const gl = new mod.Mesh({ numProp: 3, vertProperties: verts, triVerts: tris });
    gl.merge();
    return new mod.Manifold(gl);
}

/** A `Manifold` back to a plain triangle mesh ({positions, indices}) for the preview/serialisation. */
export function fromManifold(manifold: any): SimpleMesh {
    const gl = manifold.getMesh();
    const n = gl.numProp as number;
    const vp = gl.vertProperties as Float32Array;
    const positions = n === 3 ? new Float32Array(vp) : extractXYZ(vp, n);
    return { positions, indices: new Uint32Array(gl.triVerts) };
}

function extractXYZ(vp: Float32Array, stride: number): Float32Array {
    const out = new Float32Array((vp.length / stride) * 3);
    for (let i = 0, o = 0; i < vp.length; i += stride, o += 3) {
        out[o] = vp[i];
        out[o + 1] = vp[i + 1];
        out[o + 2] = vp[i + 2];
    }
    return out;
}

/** Merge vertices that share a position (within `tol`), returning compact vert/tri arrays for manifold. */
export function weldVertices(mesh: SimpleMesh, tol = 1e-4): { verts: Float32Array; tris: Uint32Array } {
    const { positions, indices } = mesh;
    const q = 1 / tol;
    const map = new Map<string, number>();
    const verts: number[] = [];
    const remap = new Uint32Array(positions.length / 3);
    for (let v = 0; v < positions.length / 3; v++) {
        const x = positions[v * 3];
        const y = positions[v * 3 + 1];
        const z = positions[v * 3 + 2];
        const key = `${Math.round(x * q)}|${Math.round(y * q)}|${Math.round(z * q)}`;
        let idx = map.get(key);
        if (idx === undefined) {
            idx = verts.length / 3;
            verts.push(x, y, z);
            map.set(key, idx);
        }
        remap[v] = idx;
    }
    const tris = new Uint32Array(indices.length);
    for (let i = 0; i < indices.length; i++) tris[i] = remap[indices[i]];
    return { verts: new Float32Array(verts), tris };
}

// --------------------------------------------------------------------------- region geometry

export interface Plane {
    /** Unit normal of the best-fit plane of the selected triangles. */
    normal: [number, number, number];
    /** A point on the plane (the region centroid). */
    origin: [number, number, number];
    /** In-plane orthonormal axes, so (u, v, normal) is a right-handed frame. */
    u: [number, number, number];
    v: [number, number, number];
    /** Max distance of any region vertex from the plane — small ⇒ the region is flat. Only meaningful when
     * `coherence` is high: with no common direction the normal is zero and every distance reads 0. */
    flatness: number;
    /** |Σ area-weighted normals| / Σ |area-weighted normals|: 1 when every selected triangle faces the same way,
     * near 0 when the selection wraps round a wall or corner (its normals cancel). */
    coherence: number;
}

function sub(a: number[], b: number[]): [number, number, number] {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a: number[], b: number[]): [number, number, number] {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot(a: number[], b: number[]): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function norm(a: [number, number, number]): [number, number, number] {
    const l = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
}

/** Below this `Plane.coherence` the selection has no single facing direction (two equal faces 0.9 → ~52° apart). */
export const MIN_COHERENCE = 0.9;

/**
 * Why a selection cannot be pushed, pulled, flattened or bored along one normal, or null when it can: its
 * triangles must face one way (`coherence`) and lie within `maxBow` mm of their plane. A region tap that
 * spreads round a wall (a raised border's inner side, with rounded corners under the crease angle) fails
 * the first test, and its plane normal is zero, so it must be caught before any operation uses that normal.
 */
export function notFlatReason(plane: Plane, maxBow = 0.2): string | null {
    // The Sensitivity slider is the crease angle: a lower angle stops the spread at gentler bends.
    if (plane.coherence < MIN_COHERENCE) {
        return 'the selection is not one flat face (it wraps round a wall or corner) — tap the flat top itself, use "face" mode, or lower the sensitivity angle';
    }
    if (plane.flatness > maxBow + 1e-4) {
        return `the selected region is not flat (bows ${plane.flatness.toFixed(2)} mm) — pick a flatter face or lower the sensitivity angle`;
    }
    return null;
}

/** Best-fit plane of the triangles `tris` of `mesh`: area-weighted average normal through the region
 * centroid, plus in-plane axes and the region's flatness (max off-plane distance). */
export function planeOf(mesh: SimpleMesh, tris: Iterable<number>, welded?: { verts: Float32Array; tris: Uint32Array }): Plane {
    const p = mesh.positions;
    const idx = mesh.indices;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let count = 0;
    let areaSum = 0; // Σ |n|, for the coherence ratio
    for (const t of tris) {
        const a = idx[t * 3] * 3;
        const b = idx[t * 3 + 1] * 3;
        const c = idx[t * 3 + 2] * 3;
        const n = cross(sub([p[b], p[b + 1], p[b + 2]], [p[a], p[a + 1], p[a + 2]]),
                        sub([p[c], p[c + 1], p[c + 2]], [p[a], p[a + 1], p[a + 2]])); // area-weighted (×2A)
        nx += n[0];
        ny += n[1];
        nz += n[2];
        areaSum += Math.hypot(n[0], n[1], n[2]);
        cx += (p[a] + p[b] + p[c]) / 3;
        cy += (p[a + 1] + p[b + 1] + p[c + 1]) / 3;
        cz += (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
        count++;
    }
    if (!count) throw new Error('no triangles selected');
    const normal = norm([nx, ny, nz]);
    const origin: [number, number, number] = [cx / count, cy / count, cz / count];
    // in-plane axes
    const seed: [number, number, number] = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const u = norm(cross(normal, seed));
    const v = norm(cross(normal, u));
    // flatness: max |distance to plane| over the region's vertices
    let flat = 0;
    const seen = new Set<number>();
    for (const t of tris) {
        for (let k = 0; k < 3; k++) {
            const vi = idx[t * 3 + k];
            if (seen.has(vi)) continue;
            seen.add(vi);
            const d = Math.abs(dot(sub([p[vi * 3], p[vi * 3 + 1], p[vi * 3 + 2]], origin), normal));
            if (d > flat) flat = d;
        }
    }
    void welded;
    const coherence = areaSum > 0 ? Math.hypot(nx, ny, nz) / areaSum : 0;
    return { normal, origin, u, v, flatness: flat, coherence };
}

/** The boundary loops of a triangle set: each loop is an ordered ring of welded-vertex indices. An edge is on
 * the boundary when exactly one selected triangle uses it. Loops are ordered consistently with the triangle
 * winding so the outer loop and any holes get opposite 2D orientations. */
export function boundaryLoops(welded: { verts: Float32Array; tris: Uint32Array }, selected: Set<number>): number[][] {
    const tris = welded.tris;
    // directed boundary edges (a→b) from selected triangles whose reverse (b→a) is not also selected-interior
    const edgeCount = new Map<string, number>();
    const key = (a: number, b: number) => `${a}_${b}`;
    for (const t of selected) {
        const a = tris[t * 3];
        const b = tris[t * 3 + 1];
        const c = tris[t * 3 + 2];
        for (const [x, y] of [[a, b], [b, c], [c, a]] as [number, number][]) {
            edgeCount.set(key(x, y), (edgeCount.get(key(x, y)) ?? 0) + 1);
        }
    }
    // a directed edge a→b is on the boundary when its opposite b→a was not emitted by another selected tri
    const next = new Map<number, number>();
    for (const [k] of edgeCount) {
        const [a, b] = k.split('_').map(Number);
        if (!edgeCount.has(key(b, a))) next.set(a, b);
    }
    const loops: number[][] = [];
    const used = new Set<number>();
    for (const start of next.keys()) {
        if (used.has(start)) continue;
        const loop: number[] = [];
        let cur = start;
        let guard = 0;
        while (cur !== undefined && !used.has(cur) && guard++ < next.size + 1) {
            used.add(cur);
            loop.push(cur);
            cur = next.get(cur)!;
        }
        if (loop.length >= 3) loops.push(loop);
    }
    return loops;
}

/** Signed area of a loop projected onto (u, v); sign tells CCW vs CW so holes can be flipped. */
function loop2D(welded: { verts: Float32Array }, loop: number[], plane: Plane): { pts: [number, number][]; area: number } {
    const vp = welded.verts;
    const pts = loop.map((vi): [number, number] => {
        const r = sub([vp[vi * 3], vp[vi * 3 + 1], vp[vi * 3 + 2]], plane.origin);
        return [dot(r, plane.u), dot(r, plane.v)];
    });
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[(i + 1) % pts.length];
        area += x1 * y2 - x2 * y1;
    }
    return { pts, area: area / 2 };
}

// --------------------------------------------------------------------------- operations

/** Overlap (mm) a push/pull tool gets past the faces it would otherwise lie exactly on (see pushPull). */
const CUT_MARGIN = 0.01;

/** Push/pull the coplanar region `selected` (triangle indices into the ORIGINAL mesh) by `dist` mm along the
 * region normal: `dist > 0` pulls material out (union a prism), `dist < 0` pushes in (subtract a prism). The
 * prism's footprint is the region's boundary loops. Returns the new mesh. Throws if the region is not flat
 * enough or has no boundary. */
export function pushPull(mod: ManifoldModule, mesh: SimpleMesh, selected: Set<number>, dist: number, maxBow = 0.2): SimpleMesh {
    if (Math.abs(dist) < EPS) return mesh;
    const plane = planeOf(mesh, selected);
    const problem = notFlatReason(plane, maxBow);
    if (problem) throw new Error(problem);
    const welded = weldVertices(mesh);
    // map ORIGINAL triangle indices to welded triangle indices (same triangle order; weld only remaps verts)
    const sel = selected; // triangle order is preserved by weldVertices
    const loops = boundaryLoops(welded, sel);
    if (!loops.length) throw new Error('could not trace the region boundary');
    // Outer loop = largest |area|; build a cross-section (outer CCW, holes CW).
    const twod = loops.map((l) => ({ loop: l, ...loop2D(welded, l, plane) }));
    twod.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
    const outerSign = Math.sign(twod[0].area) || 1;
    const polys = twod.map((d) => {
        const pts = outerSign > 0 ? d.pts : d.pts.slice().reverse(); // outer CCW
        // holes opposite to outer
        return d === twod[0] ? pts : (Math.sign(d.area) === outerSign ? pts.slice().reverse() : pts);
    });
    const cs = new mod.CrossSection(polys, 'EvenOdd');
    // A cutter/filler face lying exactly on an existing face is the classic CSG trap: rounding (the part is
    // rarely axis-aligned at the origin) puts the two a hair apart, and the boolean keeps a zero-volume,
    // double-sided sheet there (the real Yoto nametag kept a 0.8 mm-tall fin along its outer wall after a flush
    // push). So a PUSH cutter grows CUT_MARGIN past the outline and above the face, keeping only its floor exact
    // (the target depth). Where the outline borders a wall or drop that margin is air; where it borders more of
    // the same flat face (a pocket pushed into a larger top) the pocket comes out 2×CUT_MARGIN wider, far below
    // print resolution. A PULL prism likewise grows CUT_MARGIN past the outline and dips CUT_MARGIN into the
    // body, so the union fuses through volume: filling a recess, its sides would otherwise lie on the recess
    // walls and leave zero-volume sheets there (seen off-axis). Pulling an exposed face, that margin is a
    // 0.01 mm lip around the new material, again far below print resolution.
    const depth = Math.abs(dist);
    const footprint = cs.offset(CUT_MARGIN, 'Miter', 2);
    let prism = dist < 0
        ? mod.Manifold.extrude(footprint, depth + CUT_MARGIN).translate([0, 0, -depth])
        : mod.Manifold.extrude(footprint, depth + CUT_MARGIN).translate([0, 0, -CUT_MARGIN]);
    // extrude builds z∈[0,h] along +local-z; the translates above place it at z∈[−depth, +margin] (push) or
    // [−margin, depth] (pull). Keep the RIGHT-HANDED frame (u, v, normal): flipping the normal for a push would
    // mirror the frame (negative determinant), which manifold collapses to nothing.
    prism = prism.transform(frameMatrix(plane.u, plane.v, plane.normal, plane.origin));
    const body = toManifold(mod, mesh);
    const out = dist > 0 ? body.add(prism) : body.subtract(prism);
    return fromManifold(out);
}

/** manifold's 4×4 column-major affine transform placing local (x→u, y→v, z→w) at `origin`. */
function frameMatrix(u: number[], v: number[], w: number[], origin: number[]): number[] {
    return [
        u[0], u[1], u[2], 0,
        v[0], v[1], v[2], 0,
        w[0], w[1], w[2], 0,
        origin[0], origin[1], origin[2], 1,
    ];
}

/** Flatten a raised/recessed region to the level of an adjacent reference: push it by the signed gap so its
 * face ends up at `targetOffset` mm along the normal from the region plane (negative = down). Equivalent to a
 * push/pull with that exact distance; separated so the UI can compute the snap target. */
export function flattenTo(mod: ManifoldModule, mesh: SimpleMesh, selected: Set<number>, signedGap: number): SimpleMesh {
    return pushPull(mod, mesh, selected, signedGap);
}

/** Which way {@link flattenGap} may move the selection: `down` (into the part, a negative gap — flattening a
 * raised border), `up` (out of the part — filling a recess), or `nearest` (whichever flat level is closer). */
export type FlattenDirection = 'down' | 'up' | 'nearest';

/** Options for {@link flattenGap}. */
export interface FlattenGapOptions {
    /** Allowed directions of travel (default `nearest`). */
    direction?: FlattenDirection;
    /** Max 1−cosθ between a candidate face and the region normal (default 0.02 ≈ 11°). */
    parallelTol?: number;
    /** Gaps smaller than this (mm) are a coplanar continuation of the selection, not a target (default 1e-3). */
    minGap?: number;
    /** BFS rings to search before giving up (default 16; each ring crosses one row of wall triangles). */
    maxRings?: number;
    /** Per-mesh edge-map cache from paintregion, so repeated flattens do not rebuild it. */
    cache?: RegionCache;
}

/** Signed distance (mm, along the region normal; negative = push into the part) that brings a selected flat
 * region flush with the nearest flat surface beyond it — SketchUp push/pull. Pass the result to
 * {@link pushPull}/{@link flattenTo}.
 *
 * The surface to sit flush with is usually not edge-adjacent: a raised border meets its background through a
 * vertical wall. So the search grows outward ring by ring from the selection, crossing faces that are not
 * candidates (walls, slopes), and stops at the first ring holding a candidate: a face that faces the SAME way as
 * the region (an underside facing the opposite way is never a target), whose level is at least `minGap` away and
 * on an allowed side. Of the candidates in that ring the nearest level wins. Returns `null` when none is found. */
export function flattenGap(mesh: SimpleMesh, selected: Set<number>, opts: FlattenGapOptions = {}): number | null {
    const { direction = 'nearest', parallelTol = 0.02, minGap = 1e-3, maxRings = 16, cache } = opts;
    if (!selected.size) return null;
    const region = planeOf(mesh, selected);
    const pos = mesh.positions;
    const idx = mesh.indices;
    const [nx, ny, nz] = region.normal;
    const [ox, oy, oz] = region.origin;
    /** Mean signed height of triangle t above the region plane. */
    const levelOf = (t: number): number => {
        let h = 0;
        for (let k = 0; k < 3; k++) {
            const v = idx[t * 3 + k] * 3;
            h += (pos[v] - ox) * nx + (pos[v + 1] - oy) * ny + (pos[v + 2] - oz) * nz;
        }
        return h / 3;
    };
    const allowed = (gap: number): boolean =>
        Math.abs(gap) >= minGap && (direction === 'nearest' || (direction === 'down' ? gap < 0 : gap > 0));

    const visited = new Set<number>(selected);
    let frontier: Set<number> = selected;
    for (let ring = 0; ring < maxRings && frontier.size; ring++) {
        const next = new Set<number>(); // triangles first reached in this ring
        let best: number | null = null;
        for (const t of ringAround(mesh, frontier, cache)) {
            if (visited.has(t)) continue; // already searched (an earlier ring, or the selection)
            visited.add(t);
            next.add(t);
            const [ax, ay, az] = triangleNormal(pos, idx, t);
            if (1 - (ax * nx + ay * ny + az * nz) > parallelTol) continue; // wall, slope or underside
            const gap = levelOf(t);
            if (allowed(gap) && (best === null || Math.abs(gap) < Math.abs(best))) best = gap;
        }
        if (best !== null) return best;
        frontier = next;
    }
    return null;
}

/** Boolean the mesh with another solid: 'subtract' (cut a hole/notch), 'union' (weld on), 'intersect'. */
export function boolean(mod: ManifoldModule, mesh: SimpleMesh, tool: SimpleMesh, op: 'subtract' | 'union' | 'intersect'): SimpleMesh {
    const a = toManifold(mod, mesh);
    const b = toManifold(mod, tool);
    const out = op === 'subtract' ? a.subtract(b) : op === 'union' ? a.add(b) : a.intersect(b);
    return fromManifold(out);
}

/** Scale (per-axis or uniform), rotate (degrees, XYZ) and translate a mesh — move/rotate/resize. */
export function transformMesh(mod: ManifoldModule, mesh: SimpleMesh, opts: {
    scale?: [number, number, number];
    rotateDeg?: [number, number, number];
    translate?: [number, number, number];
}): SimpleMesh {
    let m = toManifold(mod, mesh);
    if (opts.scale) m = m.scale(opts.scale);
    if (opts.rotateDeg) m = m.rotate(opts.rotateDeg);
    if (opts.translate) m = m.translate(opts.translate);
    return fromManifold(m);
}

/** Remove a set of triangles from the mesh (drop a selected segment), re-compacting the vertices. The result
 * may be an open mesh — fine for preview and for a mesh slice, but mark it non-solid for later booleans. */
export function removeTriangles(mesh: SimpleMesh, drop: Set<number>): SimpleMesh {
    const keepTris: number[] = [];
    for (let t = 0; t < mesh.indices.length / 3; t++) {
        if (!drop.has(t)) keepTris.push(mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]);
    }
    return compact({ positions: mesh.positions, indices: new Uint32Array(keepTris) });
}

/** The two meshes: the selected segment on its own, and the rest. Used to split one part into two. */
export function splitTriangles(mesh: SimpleMesh, segment: Set<number>): { segment: SimpleMesh; rest: SimpleMesh } {
    const segTris: number[] = [];
    const restTris: number[] = [];
    for (let t = 0; t < mesh.indices.length / 3; t++) {
        const tri = [mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]];
        (segment.has(t) ? segTris : restTris).push(...tri);
    }
    return {
        segment: compact({ positions: mesh.positions, indices: new Uint32Array(segTris) }),
        rest: compact({ positions: mesh.positions, indices: new Uint32Array(restTris) }),
    };
}

/** Drop vertices no triangle references, remapping indices. */
function compact(mesh: SimpleMesh): SimpleMesh {
    const used = new Map<number, number>();
    const positions: number[] = [];
    const indices = new Uint32Array(mesh.indices.length);
    for (let i = 0; i < mesh.indices.length; i++) {
        const v = mesh.indices[i];
        let n = used.get(v);
        if (n === undefined) {
            n = positions.length / 3;
            positions.push(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
            used.set(v, n);
        }
        indices[i] = n;
    }
    return { positions: new Float32Array(positions), indices };
}

/** An axis-aligned box tool (for cut/union): size [x,y,z] centred at `center`. */
export function boxTool(mod: ManifoldModule, size: [number, number, number], center: [number, number, number]): SimpleMesh {
    return fromManifold(mod.Manifold.cube(size, true).translate(center));
}

/** A cylinder tool (for boring a round hole): radius, height along Z, centred at `center`. */
export function cylinderTool(mod: ManifoldModule, radius: number, height: number, center: [number, number, number], segments = 48): SimpleMesh {
    return fromManifold(mod.Manifold.cylinder(height, radius, radius, segments, true).translate(center));
}
