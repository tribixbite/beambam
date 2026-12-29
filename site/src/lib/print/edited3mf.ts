/**
 * Write edited meshes back out as a minimal Bambu project 3MF, client-side, for mesh edit mode.
 *
 * Edit mode works on the preview parts (plate coordinates), not on the original archive, so the
 * result is a new file rather than a rewrite of the old one: one `<object>` with an inline `<mesh>`
 * per part, every build item at the identity transform (the positions already are plate
 * coordinates), and just enough Bambu metadata for the daemon to slice it as a project and for
 * each part to keep its filament:
 *
 *   3D/3dmodel.model                 the meshes + build items (tags exactly as model.ts scans them)
 *   Metadata/model_settings.config   per object: extruder (1-based filament); one plate holding them all
 *   Metadata/project_settings.config JSON: filament_colour / filament_type, printable_area, the printer
 *
 * `loadModel` (load.ts) reads the result back as a `project` with the same parts and filaments.
 *
 * The project settings are deliberately few: the file names its filaments, bed and printer, and one
 * bundled preset per filament (`filament_settings_id` / `filament_ids`, which the daemon's project_sync
 * and retarget code count and match filaments by). It carries no process or machine settings.
 *
 * TODO: Bambu Studio's CLI does not complete such a sparse project from the presets it names. Sliced
 * as it is ("a project for this printer", slice_service.py), bs-bionic segfaults in the flush-volume
 * step that `filament_colour` triggers. The same file slices correctly, both filaments used, through
 * the daemon's retarget path (bundled machine / process / filament profiles loaded on the command
 * line), which it only takes when `printer_settings_id` is not an X2D. The daemon needs to route a
 * sparse project that way, or the file needs a real project's full settings (verified 2026-11-28).
 */
import { strToU8, zipSync } from 'fflate';

import { normHex } from './colour';
import { IDENTITY, NEUTRAL } from './model';

/** One edited mesh to write. */
export interface EditedPart {
    /** World/plate coordinates (x, y, z triples), mm. */
    positions: Float32Array;
    /** Triangle vertex indices. */
    indices: Uint32Array;
    /** 1-based filament number (colour), from `PreviewPart.filament`. */
    filament: number;
    name?: string;
    /**
     * Assembly key: parts sharing a `group` are volumes of ONE printed object (e.g. a two-colour
     * nameplate's base and raised text), written as one `<object>` with a `<part>` per volume so the
     * slicer never treats overlapping co-parts as separate objects (bs-bionic -101, "gcode path
     * conflicts"). From `PreviewPart.buildObjectId`. Undefined: the part is its own object.
     */
    group?: string;
    /**
     * 1-based plate the part goes on (default 1). Its positions are that plate's own coordinates; the writer
     * moves it to where Bambu Studio draws the plate (`plateOrigin`). Grouped parts follow their first part.
     */
    plate?: number;
}

/** Bambu Studio's gap between plates, as a share of the plate size (PartPlate.cpp `LOGICAL_PART_PLATE_GAP`). */
const PLATE_GAP = 1 / 5;

/**
 * Where Bambu Studio puts plate `index` (0-based) of `count` in world coordinates: a grid of
 * `compute_colum_count(count)` columns (ceil of the square root), each plate 1.2 x its size from the last, rows
 * going toward -Y (PartPlate.cpp `compute_shape_position`). A project's objects carry these offsets.
 */
export function plateOrigin(index: number, count: number, w: number, d: number): [number, number] {
    const root = Math.sqrt(count);
    const cols = root > Math.round(root) ? Math.round(root) + 1 : Math.round(root);
    return [(index % cols) * w * (1 + PLATE_GAP), -Math.floor(index / cols) * d * (1 + PLATE_GAP)];
}

/** What the file says about the print besides its geometry. */
export interface EditedModelMeta {
    /** 1-based list: `filaments[f - 1]` is the filament a part with `filament === f` prints with. */
    filaments: { colour: string; type: string }[];
    bed: { minX: number; minY: number; maxX: number; maxY: number };
    /** The build plate (`curr_bed_type`), e.g. "Supertack Plate"; null/undefined: the file names none. */
    plateType?: string | null;
    /**
     * `enable_prime_tower` for the print (the daemon keeps a project's own); undefined: the X2D process's (on).
     * False for a plate whose parts fill the bed: Bambu's tower then has nowhere to go and the slice fails.
     * A position turns it on there (`wipe_tower_x` / `wipe_tower_y`, the tower's lower-left corner: `towerSpot`).
     */
    primeTower?: boolean | { x: number; y: number };
}

/** The printer the daemon slices for (beambam/slice_options.py `MESH_PRINTER`). */
// Written as an A1 project on purpose: the daemon slices a native-X2D *sparse* project through a path that
// crashes bs-bionic on filament_colour (the CLI doesn't fill the presets), whereas a non-X2D project goes
// through the proven retarget branch (made_for_another_printer) that re-targets it to the X2D and fills the
// filaments — exactly like every imported MakerWorld project. Verified: 2 filaments slice with their colours.
export const EDITED_PRINTER = 'Bambu Lab A1 0.4 nozzle';
/** Its model name (Bambu's `printer_model`). */
const EDITED_PRINTER_MODEL = 'Bambu Lab A1';
/** The preset-name suffix of that printer's bundled filament profiles. */
const FILAMENT_SUFFIX = '@BBL X2D 0.4 nozzle';
/** The filament a slot gets when its material has no generic preset (slice_options.py `DEFAULT_FILAMENT`). */
const FALLBACK_FILAMENT = { preset: `Bambu PLA Basic ${FILAMENT_SUFFIX}`, id: 'GFA00' };
/**
 * Bambu's filament id of the bundled `Generic <material> @BBL X2D 0.4 nozzle` preset, by material
 * (upper case). A slot starts on its material's generic preset; the daemon replaces it with the
 * chosen spool's own preset when it slices.
 */
const GENERIC_FILAMENT_IDS: Readonly<Record<string, string>> = {
    ABS: 'GFB99',
    ASA: 'GFB98',
    BVOH: 'GFS97',
    EVA: 'GFR99',
    HIPS: 'GFS98',
    PA: 'GFN99',
    'PA-CF': 'GFN98',
    PC: 'GFC99',
    PCTG: 'GFG97',
    PE: 'GFP99',
    'PE-CF': 'GFP98',
    PETG: 'GFG99',
    'PETG-CF': 'GFG98',
    PHA: 'GFR98',
    PLA: 'GFL99',
    'PLA-CF': 'GFL98',
    PP: 'GFP97',
    'PP-CF': 'GFP96',
    'PP-GF': 'GFP95',
    'PPA-CF': 'GFN97',
    'PPA-GF': 'GFN96',
    PVA: 'GFS99',
    TPU: 'GFU99'
};
/**
 * What the bundled X2D 0.4 mm machine profile says of the printer, and its default process preset:
 * the few machine facts Bambu Studio's CLI reads from a project before it has loaded any profile.
 */
const SLICER_REQUIRED = {
    print_settings_id: '0.20mm Standard @BBL X2D',
    nozzle_diameter: ['0.4', '0.4'],
    printable_height: '261'
} as const;

const MIME_3MF = 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
/** Row-vector identity, as a 3MF `transform` attribute. */
const IDENTITY_ATTR = IDENTITY.join(' ');
/** Row-major 4x4 identity: the `matrix` of a model_settings part. */
const IDENTITY_4X4 = '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1';
/** Vertices / triangles per encoded text chunk (keeps each string small; a mesh can have millions). */
const CHUNK = 16_384;

const CONTENT_TYPES = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="${MIME_3MF}"/>
</Types>`;

const ROOT_RELS = `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>`;

/** The meshes are inline in 3D/3dmodel.model, so it references no other model file. */
const MODEL_RELS = `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
</Relationships>`;

/** Text safe inside a double-quoted XML attribute. */
function xmlAttr(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        // Control characters are not allowed in XML 1.0 (tab/newline would be normalised away anyway).
        .replace(/[\u0000-\u001f]/g, ' ');
}

/** A coordinate as text: micrometre-exact is far below what a printer resolves, and trailing zeros are dropped. */
function coord(v: number): string {
    return String(+v.toFixed(6));
}

/** Refuse a part that cannot be written as a valid mesh, with a plain-words reason. */
function validate(part: EditedPart, n: number, filamentCount: number): void {
    const label = part.name ? `part ${n} (${part.name})` : `part ${n}`;
    if (part.positions.length === 0 || part.positions.length % 3 !== 0) {
        throw new Error(`${label} has no vertices, or a vertex list that is not x,y,z triples`);
    }
    if (part.indices.length === 0 || part.indices.length % 3 !== 0) {
        throw new Error(`${label} has no triangles, or an index list that is not triangles`);
    }
    if (!Number.isInteger(part.filament) || part.filament < 1 || part.filament > filamentCount) {
        throw new Error(`${label} uses filament ${part.filament}, but the model has ${filamentCount}`);
    }
    for (let i = 0; i < part.positions.length; i++) {
        if (!Number.isFinite(part.positions[i])) throw new Error(`${label} has a vertex that is not a number`);
    }
    const verts = part.positions.length / 3;
    for (let i = 0; i < part.indices.length; i++) {
        if (part.indices[i] >= verts) throw new Error(`${label} has a triangle pointing past its last vertex`);
    }
}

/** UTF-8 pieces of 3D/3dmodel.model, appended to as the meshes are written. */
class Pieces {
    private readonly parts: Uint8Array[] = [];
    private size = 0;

    add(text: string): void {
        const bytes = strToU8(text);
        this.parts.push(bytes);
        this.size += bytes.length;
    }

    /** Everything added, as one array. */
    join(): Uint8Array {
        const out = new Uint8Array(this.size);
        let at = 0;
        for (const p of this.parts) {
            out.set(p, at);
            at += p.length;
        }
        return out;
    }
}

/** One part's `<object>` with its inline mesh, in the attribute order model.ts's fast path matches. */
function writeObject(out: Pieces, id: number, part: EditedPart): void {
    out.add(`  <object id="${id}" type="model">\n   <mesh>\n    <vertices>\n`);
    const pos = part.positions;
    for (let from = 0; from < pos.length; from += CHUNK * 3) {
        const to = Math.min(pos.length, from + CHUNK * 3);
        let s = '';
        for (let i = from; i < to; i += 3) {
            s += `     <vertex x="${coord(pos[i])}" y="${coord(pos[i + 1])}" z="${coord(pos[i + 2])}"/>\n`;
        }
        out.add(s);
    }
    out.add('    </vertices>\n    <triangles>\n');
    const idx = part.indices;
    for (let from = 0; from < idx.length; from += CHUNK * 3) {
        const to = Math.min(idx.length, from + CHUNK * 3);
        let s = '';
        for (let i = from; i < to; i += 3) {
            s += `     <triangle v1="${idx[i]}" v2="${idx[i + 1]}" v3="${idx[i + 2]}"/>\n`;
        }
        out.add(s);
    }
    out.add('    </triangles>\n   </mesh>\n  </object>\n');
}

/** One built unit: either a single part's own mesh object, or a container of several part volumes. */
interface BuiltObject {
    /** The object id a `<build><item>` references (a volume id, or a container id for a multi-part group). */
    objId: number;
    /** The part indices (into `parts`) this unit prints — one for a lone part, several for an assembly. */
    members: number[];
    /** Volume object ids this container composes (only set when `members.length > 1`). */
    components?: number[];
}

/**
 * Assign object ids and group parts by their assembly key. Every part's mesh gets a volume object id
 * (1…N, in part order, so `writeObject`'s simple one-object-per-mesh layout is unchanged). Parts that
 * share a `group` become one container object (ids after N) composed of their volumes via `<components>`;
 * a part with no shared group is built directly as its own volume. Shared between the model file and
 * model_settings so their ids line up.
 */
function planObjects(parts: EditedPart[]): { volumeIds: number[]; built: BuiltObject[] } {
    const volumeIds = parts.map((_, i) => i + 1);
    const order: string[] = [];
    const groups = new Map<string, number[]>();
    parts.forEach((p, i) => {
        const key = p.group ?? `\u0000solo-${i}`; // undefined group: each part is its own object
        const members = groups.get(key);
        if (members) members.push(i);
        else {
            groups.set(key, [i]);
            order.push(key);
        }
    });
    let nextId = parts.length + 1;
    const built = order.map((key): BuiltObject => {
        const members = groups.get(key)!;
        if (members.length === 1) return { objId: volumeIds[members[0]], members };
        return { objId: nextId++, members, components: members.map((i) => volumeIds[i]) };
    });
    return { volumeIds, built };
}

/**
 * 3D/3dmodel.model: a mesh `<object>` (ids from 1) per part; parts sharing a `group` are then wrapped in
 * one container `<object>` of `<components>` so the assembly prints as a single object. Each built object
 * (a lone part's mesh, or a container) gets one `<build><item>` at the identity transform.
 */
function modelXml(parts: EditedPart[], bed: EditedModelMeta['bed']): Uint8Array {
    const { volumeIds, built } = planObjects(parts);
    const plates = plateCount(parts);
    const out = new Pieces();
    // The Application / 3mfVersion metadata is what makes Bambu Studio read the file as its own
    // project (and so read Metadata/*.config) instead of as bare geometry.
    out.add(
        `${XML_HEAD}<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n` +
            ' <metadata name="Application">BambuStudio-02.00.00.00</metadata>\n' +
            ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n' +
            ' <resources>\n'
    );
    parts.forEach((part, i) => writeObject(out, volumeIds[i], part));
    // Container objects reference their part volumes by object id in the same file (no p:path), which
    // load.ts resolves to this model and the slicer prints as one object.
    for (const b of built) {
        if (!b.components) continue;
        out.add(`  <object id="${b.objId}" type="model">\n   <components>\n`);
        out.add(b.components.map((v) => `    <component objectid="${v}" transform="${IDENTITY_ATTR}"/>\n`).join(''));
        out.add('   </components>\n  </object>\n');
    }
    out.add(' </resources>\n <build>\n');
    out.add(
        built
            .map((b) => {
                const [x, y] = plateOrigin(plateOf(parts[b.members[0]]) - 1, plates, bed.maxX - bed.minX, bed.maxY - bed.minY);
                const at = x || y ? [...IDENTITY.slice(0, 9), x, y, 0].join(' ') : IDENTITY_ATTR;
                return `  <item objectid="${b.objId}" transform="${at}" printable="1"/>\n`;
            })
            .join('')
    );
    out.add(' </build>\n</model>\n');
    return out.join();
}

/** The plate a part is on (1-based). */
const plateOf = (part: EditedPart): number => part.plate ?? 1;
/** How many plates the file has: the highest plate any part names. */
const plateCount = (parts: EditedPart[]): number => Math.max(1, ...parts.map(plateOf));

/** The name a part is written with. */
function partName(part: EditedPart, id: number): string {
    return part.name?.trim() || `object ${id}`;
}

/**
 * Metadata/model_settings.config: one `<object>` per built unit, with a `<part>` (the inline volume
 * object's id) per member carrying that volume's filament; and one plate holding every object. Grouped
 * parts share an object so bs-bionic prints them as one object (no overlapping-object gcode conflict).
 */
function modelSettingsXml(parts: EditedPart[]): string {
    const { volumeIds, built } = planObjects(parts);
    const objects = built
        .map((b) => {
            const head = parts[b.members[0]];
            const objName = xmlAttr(partName(head, b.objId));
            const partsXml = b.members
                .map((i) => {
                    const part = parts[i];
                    const name = xmlAttr(partName(part, volumeIds[i]));
                    return (
                        `    <part id="${volumeIds[i]}" subtype="normal_part">\n` +
                        `      <metadata key="name" value="${name}"/>\n` +
                        `      <metadata key="matrix" value="${IDENTITY_4X4}"/>\n` +
                        `      <metadata key="extruder" value="${part.filament}"/>\n` +
                        '    </part>\n'
                    );
                })
                .join('');
            return (
                `  <object id="${b.objId}">\n` +
                `    <metadata key="name" value="${objName}"/>\n` +
                `    <metadata key="extruder" value="${head.filament}"/>\n` +
                partsXml +
                '  </object>\n'
            );
        })
        .join('');
    const instances = (plate: number): string =>
        built
            .filter((b) => plateOf(parts[b.members[0]]) === plate)
            .map(
                (b) =>
                    '    <model_instance>\n' +
                    `      <metadata key="object_id" value="${b.objId}"/>\n` +
                    '      <metadata key="instance_id" value="0"/>\n' +
                    `      <metadata key="identify_id" value="${b.objId}"/>\n` +
                    '    </model_instance>\n'
            )
            .join('');
    let plates = '';
    for (let n = 1; n <= plateCount(parts); n++) {
        plates +=
            '  <plate>\n' +
            `    <metadata key="plater_id" value="${n}"/>\n` +
            '    <metadata key="plater_name" value=""/>\n' +
            '    <metadata key="locked" value="false"/>\n' +
            `${instances(n)}  </plate>\n`;
    }
    return `${XML_HEAD}<config>\n${objects}${plates}</config>\n`;
}

/** The bundled preset (name + Bambu filament id) a filament of this material starts on. */
function filamentPreset(type: string): { preset: string; id: string } {
    const material = type.trim().toUpperCase();
    const id = GENERIC_FILAMENT_IDS[material];
    return id ? { preset: `Generic ${material} ${FILAMENT_SUFFIX}`, id } : FALLBACK_FILAMENT;
}

/** Metadata/project_settings.config: the filaments, the bed and the printer the file is for. */
function projectSettingsJson(meta: EditedModelMeta): string {
    const { minX, minY, maxX, maxY } = meta.bed;
    const presets = meta.filaments.map((f) => filamentPreset(f.type));
    const settings: Record<string, string | string[]> = {
        filament_colour: meta.filaments.map((f) => normHex(f.colour) || NEUTRAL),
        filament_type: meta.filaments.map((f) => f.type),
        filament_settings_id: presets.map((p) => p.preset),
        filament_ids: presets.map((p) => p.id),
        printable_area: [`${minX}x${minY}`, `${maxX}x${minY}`, `${maxX}x${maxY}`, `${minX}x${maxY}`],
        printer_model: EDITED_PRINTER_MODEL,
        printer_settings_id: EDITED_PRINTER,
        print_settings_id: SLICER_REQUIRED.print_settings_id,
        nozzle_diameter: [...SLICER_REQUIRED.nozzle_diameter],
        printable_height: SLICER_REQUIRED.printable_height
    };
    if (meta.plateType) settings.curr_bed_type = meta.plateType;
    if (meta.primeTower !== undefined) settings.enable_prime_tower = meta.primeTower ? '1' : '0';
    if (typeof meta.primeTower === 'object') {
        settings.wipe_tower_x = [String(meta.primeTower.x)];          // per plate in Bambu's project settings
        settings.wipe_tower_y = [String(meta.primeTower.y)];
    }
    return JSON.stringify(settings, null, 4);
}

/**
 * Write a minimal Bambu 3MF (one object per part or group) from the edited meshes. Parts are written where they
 * are on their plate (`EditedPart.plate`, default 1: a one-plate file has identity transforms).
 * Throws an Error in plain words for no parts, no filaments, or a part that is not a valid mesh.
 */
export function writeEdited3mf(parts: EditedPart[], meta: EditedModelMeta): Promise<Blob> {
    try {
        if (!parts.length) throw new Error('there are no parts to write');
        if (!meta.filaments.length) throw new Error('the model names no filaments');
        const bed = [meta.bed.minX, meta.bed.minY, meta.bed.maxX, meta.bed.maxY];
        if (!bed.every(Number.isFinite) || meta.bed.maxX <= meta.bed.minX || meta.bed.maxY <= meta.bed.minY) {
            throw new Error('the bed size is not usable');
        }
        parts.forEach((part, i) => validate(part, i + 1, meta.filaments.length));
        const badPlate = parts.findIndex((p) => p.plate !== undefined && !(Number.isInteger(p.plate) && p.plate >= 1 && p.plate <= 36));
        if (badPlate >= 0) throw new Error(`part ${badPlate + 1} names plate ${parts[badPlate].plate}: plates are 1 to 36`);
        const zipped = zipSync(
            {
                '[Content_Types].xml': strToU8(CONTENT_TYPES),
                '_rels/.rels': strToU8(ROOT_RELS),
                '3D/_rels/3dmodel.model.rels': strToU8(MODEL_RELS),
                '3D/3dmodel.model': modelXml(parts, meta.bed),
                'Metadata/model_settings.config': strToU8(modelSettingsXml(parts)),
                'Metadata/project_settings.config': strToU8(projectSettingsJson(meta))
            },
            { level: 6 }
        );
        return Promise.resolve(new Blob([zipped as BlobPart], { type: MIME_3MF }));
    } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
}
