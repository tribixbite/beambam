/**
 * "Import from Thingiverse" helpers for the print page (ThingiversePanel.svelte). The daemon does the fetching
 * (POST /import/thingiverse, /import/thingiverse/file: Daemon.thingiverse / thingiverseFile); this module
 * only reads a pasted link and turns several downloaded meshes into one file the print flow opens.
 *
 * Several STL / OBJ files become ONE multi-part 3MF (writeEdited3mf, the writer mesh edit mode uses): each file
 * a separate object, laid out side by side on the plate clear of the X2D's right-nozzle exclusion, all on
 * filament 1. The flow then previews, edits, slices and prints it like any project. A 3MF is a whole project
 * already and opens alone.
 */
import { shelfPack } from './arrange';
import { writeEdited3mf, type EditedPart } from './edited3mf';
import { DEFAULT_BED, NEUTRAL, parseObj, parseStl } from './model';

/** The thing number in a pasted link (`https://www.thingiverse.com/thing:5421631[/files]`, `thing:5421631`,
 * or the bare number), or null. The daemon checks again; this gives the page an answer before any request. */
export function parseThingRef(text: string): number | null {
    const t = text.trim();
    if (/^\d{1,12}$/.test(t)) return Number(t) > 0 ? Number(t) : null;
    let path = t;
    if (/^[a-z]+:\/\//i.test(t) || /^(www\.)?thingiverse\.com\b/i.test(t)) {
        let u: URL;
        try {
            u = new URL(/^[a-z]+:\/\//i.test(t) ? t : `https://${t}`);
        } catch {
            return null;
        }
        const host = u.hostname.toLowerCase();
        if (!/^https?:$/.test(u.protocol) || (host !== 'www.thingiverse.com' && host !== 'thingiverse.com')) return null;
        path = u.pathname;
    }
    const m = /(?:^|[/:])thing:(\d{1,12})(?:$|[/?#])/i.exec(path);
    if (!m) return null;
    const id = Number(m[1]);
    return id > 0 ? id : null;
}

/** "806 KB" / "1.2 MB" for a byte count; '' when unknown. */
export function sizeText(bytes: number | null): string {
    if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 2 ** 20).toFixed(1)} MB`;
}

/** Whether a file name is a mesh that can be combined with others (a 3MF opens alone). */
export function isMeshName(name: string): boolean {
    return /\.(stl|obj)$/i.test(name);
}

/** The plate area parts are laid out on: the X2D bed minus its right-nozzle exclusion (x < 20.5 mm, which the
 * daemon's plate extractor also keeps clear) and a little edge room. */
export const LAYOUT_BED = { minX: 25, minY: 5, maxX: DEFAULT_BED.maxX - 5, maxY: DEFAULT_BED.maxY - 5 };
/** Space between laid-out parts (each side), mm. */
const LAYOUT_MARGIN = 4;

/** One downloaded file. */
export interface MeshFile {
    name: string;
    bytes: Uint8Array;
}

/** A mesh file's triangles as an indexed part (STL: sequential indices). */
function readMesh(f: MeshFile): { positions: Float32Array; indices: Uint32Array } {
    if (/\.stl$/i.test(f.name)) {
        const positions = parseStl(f.bytes);
        if (!positions.length) throw new Error(`${f.name} has no triangles`);
        return { positions, indices: Uint32Array.from({ length: positions.length / 3 }, (_, i) => i) };
    }
    if (/\.obj$/i.test(f.name)) return parseObj(new TextDecoder().decode(f.bytes));
    throw new Error(`${f.name}: only .stl and .obj files can be combined (a .3mf opens on its own)`);
}

/** Axis-aligned bounds of a position array. */
function extent(p: Float32Array): { min: [number, number, number]; max: [number, number, number] } {
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            const v = p[i + k];
            if (v < min[k]) min[k] = v;
            if (v > max[k]) max[k] = v;
        }
    }
    return { min, max };
}

/**
 * Several STL / OBJ files as one 3MF: each file its own object, packed side by side on `LAYOUT_BED` (standing on
 * z = 0), all printing with filament 1. Throws an Error in plain words when a file cannot be read or the parts do
 * not fit one plate together (then they are better opened one at a time).
 */
export async function combineMeshes(files: MeshFile[]): Promise<Blob> {
    if (files.length < 2) throw new Error('combine needs two or more files');
    const meshes = files.map((f) => ({ ...readMesh(f), name: f.name }));
    const boxes = meshes.map((m) => extent(m.positions));
    const { places, fits } = shelfPack(
        boxes.map((b) => ({ w: b.max[0] - b.min[0], h: b.max[1] - b.min[1] })),
        LAYOUT_BED,
        LAYOUT_MARGIN
    );
    if (!fits) {
        throw new Error('these parts do not fit on one plate together: open them one at a time');
    }
    const parts: EditedPart[] = meshes.map((m, i) => {
        const b = boxes[i];
        const dx = places[i].cx - (b.min[0] + b.max[0]) / 2;
        const dy = places[i].cy - (b.min[1] + b.max[1]) / 2;
        const dz = -b.min[2];
        const positions = new Float32Array(m.positions.length);
        for (let v = 0; v < positions.length; v += 3) {
            positions[v] = m.positions[v] + dx;
            positions[v + 1] = m.positions[v + 1] + dy;
            positions[v + 2] = m.positions[v + 2] + dz;
        }
        // Each file is its own object (group by index: two files may share a name).
        return { positions, indices: m.indices, filament: 1, name: m.name, group: `file-${i}` };
    });
    // TODO: filament 1 is written as PLA; the flow's "slice with the spools' filaments" replaces it with the
    // chosen spool's material, but a user who keeps the file's own filament slices these parts as PLA.
    return writeEdited3mf(parts, { filaments: [{ colour: NEUTRAL, type: 'PLA' }], bed: { ...DEFAULT_BED } });
}

/** The name of a combined file: the thing's name, made safe for a file name. */
export function combinedName(thingName: string, thingId: number): string {
    const base = thingName.replace(/[^A-Za-z0-9._ -]+/g, '').trim().replace(/\s+/g, '_').slice(0, 80);
    return `${base || `thing_${thingId}`}.3mf`;
}
