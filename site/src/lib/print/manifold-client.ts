/**
 * manifold-client — a lazily-loaded `manifold-3d` singleton and thin async wrappers around `meshops`, for the
 * print-page edit mode. manifold's WASM is loaded once on first use (a few hundred KB) and reused. Operations
 * run on the main thread; they are fast for the meshes people tweak for printing (a nameplate, a bracket), and
 * a caller warns before a large one. The `meshops` functions stay pure and headless-testable — this module
 * only owns the module instance and the Promise surface the UI calls.
 */
import {
    boolean,
    boxTool,
    cylinderTool,
    pushPull,
    removeTriangles,
    splitTriangles,
    transformMesh,
    type ManifoldModule,
    type SimpleMesh,
} from './meshops';

let modP: Promise<ManifoldModule> | null = null;

/** Load (once) and return the manifold-3d module surface meshops needs. */
export async function manifold(): Promise<ManifoldModule> {
    if (!modP) {
        modP = (async () => {
            const Module = (await import('manifold-3d')).default;
            const wasm = await Module();
            wasm.setup();
            return { Manifold: wasm.Manifold, CrossSection: wasm.CrossSection, Mesh: wasm.Mesh };
        })();
    }
    return modP;
}

/** Push/pull a coplanar region by `dist` mm (>0 pulls material out, <0 pushes in / flattens). */
export async function editPushPull(mesh: SimpleMesh, region: Set<number>, dist: number): Promise<SimpleMesh> {
    return pushPull(await manifold(), mesh, region, dist);
}

/** Cut a box or cylinder tool out of the mesh (bore a hole / notch). */
export async function editCut(mesh: SimpleMesh, tool: SimpleMesh): Promise<SimpleMesh> {
    return boolean(await manifold(), mesh, tool, 'subtract');
}

/** Union the mesh with another solid (weld a second part on). */
export async function editUnion(mesh: SimpleMesh, other: SimpleMesh): Promise<SimpleMesh> {
    return boolean(await manifold(), mesh, other, 'union');
}

/** Scale / rotate / translate the mesh (resize, move, rotate). */
export async function editTransform(mesh: SimpleMesh, opts: {
    scale?: [number, number, number];
    rotateDeg?: [number, number, number];
    translate?: [number, number, number];
}): Promise<SimpleMesh> {
    return transformMesh(await manifold(), mesh, opts);
}

/** Drop a selected segment from the mesh (no manifold needed). */
export function editRemove(mesh: SimpleMesh, segment: Set<number>): SimpleMesh {
    return removeTriangles(mesh, segment);
}

/** Split a selected segment off into its own part (no manifold needed). */
export function editSplit(mesh: SimpleMesh, segment: Set<number>): { segment: SimpleMesh; rest: SimpleMesh } {
    return splitTriangles(mesh, segment);
}

/** A box tool centred at `center` with `size` [x,y,z]. */
export async function tooling(kind: 'box', size: [number, number, number], center: [number, number, number]): Promise<SimpleMesh>;
/** A cylinder tool: radius, height (Z), centred at `center`. */
export async function tooling(kind: 'cylinder', radiusHeight: [number, number], center: [number, number, number]): Promise<SimpleMesh>;
export async function tooling(kind: 'box' | 'cylinder', a: [number, number] | [number, number, number], center: [number, number, number]): Promise<SimpleMesh> {
    const mod = await manifold();
    if (kind === 'box') return boxTool(mod, a as [number, number, number], center);
    const [r, h] = a as [number, number];
    return cylinderTool(mod, r, h, center);
}
