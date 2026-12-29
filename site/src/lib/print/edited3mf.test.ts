import { describe, expect, test } from 'bun:test';
import { strFromU8, unzipSync } from 'fflate';

import { EDITED_PRINTER, plateOrigin, writeEdited3mf, type EditedModelMeta, type EditedPart } from './edited3mf';
import { loadModel } from './load';
import { bounds } from './model';

/** An axis-aligned cube (8 vertices, 12 outward-wound triangles) with its minimum corner at (x, y, z). */
function cube(x: number, y: number, z: number, size: number, filament: number, name?: string): EditedPart {
    const s = size;
    // prettier-ignore
    const positions = new Float32Array([
        x, y, z,          x + s, y, z,          x + s, y + s, z,          x, y + s, z,
        x, y, z + s,      x + s, y, z + s,      x + s, y + s, z + s,      x, y + s, z + s
    ]);
    // prettier-ignore
    const indices = new Uint32Array([
        0, 2, 1,  0, 3, 2, // bottom
        4, 5, 6,  4, 6, 7, // top
        0, 1, 5,  0, 5, 4, // front
        1, 2, 6,  1, 6, 5, // right
        2, 3, 7,  2, 7, 6, // back
        3, 0, 4,  3, 4, 7  // left
    ]);
    return { positions, indices, filament, name };
}

const META: EditedModelMeta = {
    filaments: [
        { colour: '#ff0000', type: 'PLA' },
        { colour: '00FF00FF', type: 'PETG' }
    ],
    bed: { minX: 0, minY: 0, maxX: 256, maxY: 256 },
    plateType: 'Supertack Plate'
};

const PARTS: EditedPart[] = [cube(100, 100, 0, 10, 1, 'base'), cube(120.5, 100.25, 0, 20, 2, 'top & "lid"')];

async function entries(blob: Blob): Promise<Record<string, string>> {
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strFromU8(v)]));
}

describe('writeEdited3mf round-trips through loadModel', () => {
    test('two cubes come back as two parts with their filaments, geometry and colours', async () => {
        const blob = await writeEdited3mf(PARTS, META);
        const model = await loadModel('edited.3mf', blob);

        expect(model.kind).toBe('project');
        expect(model.plates).toBe(1);
        expect(model.plate).toBe('Supertack Plate');
        expect(model.bed).toEqual(META.bed);
        expect(model.triangles).toBe(24);

        expect(model.parts).toHaveLength(2);
        expect(model.parts.map((p) => p.filament)).toEqual([1, 2]);
        expect(model.parts.map((p) => p.name)).toEqual(['base', 'top & "lid"']);
        expect(model.parts.map((p) => p.objectId)).toEqual(['1', '2']);
        model.parts.forEach((part, i) => {
            expect(part.positions.length).toBeGreaterThan(0);
            // Identity transforms: the plate coordinates come back as written.
            expect(Array.from(part.positions)).toEqual(Array.from(PARTS[i].positions));
            expect(Array.from(part.indices ?? [])).toEqual(Array.from(PARTS[i].indices));
            expect(part.states).toBeNull();
            expect(part.plate).toBe(1);
        });
        // The parts stay where they were, inside the bed.
        const { min, max } = bounds(model.parts);
        expect(min).toEqual([100, 100, 0]);
        expect(max).toEqual([140.5, 120.25, 20]);

        expect(model.filaments.map((f) => f.colour)).toEqual(['#FF0000', '#00FF00']);
        expect(model.filaments.map((f) => f.type)).toEqual(['PLA', 'PETG']);
    });

    test('the archive holds the files and settings the daemon needs', async () => {
        const files = await entries(await writeEdited3mf(PARTS, META));
        expect(Object.keys(files).sort()).toEqual([
            '3D/3dmodel.model',
            '3D/_rels/3dmodel.model.rels',
            'Metadata/model_settings.config',
            'Metadata/project_settings.config',
            '[Content_Types].xml',
            '_rels/.rels'
        ]);

        const model = files['3D/3dmodel.model'];
        expect(model.match(/<object id="\d+" type="model">/g)).toEqual([
            '<object id="1" type="model">',
            '<object id="2" type="model">'
        ]);
        expect(model.match(/<item [^>]*>/g)).toEqual([
            '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0" printable="1"/>',
            '<item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 0" printable="1"/>'
        ]);
        expect(model).toContain('<vertex x="120.5" y="100.25" z="0"/>');

        const settings = files['Metadata/model_settings.config'];
        expect(settings.match(/<plate>/g)).toHaveLength(1);
        expect(settings.match(/<model_instance>/g)).toHaveLength(2);
        expect(settings).toContain('<metadata key="name" value="top &amp; &quot;lid&quot;"/>');

        const project = JSON.parse(files['Metadata/project_settings.config']) as Record<string, unknown>;
        expect(project.filament_colour).toEqual(['#FF0000', '#00FF00']);
        expect(project.filament_type).toEqual(['PLA', 'PETG']);
        expect(project.printable_area).toEqual(['0x0', '256x0', '256x256', '0x256']);
        expect(project.printer_settings_id).toBe(EDITED_PRINTER);
        expect(project.printer_model).toBe('Bambu Lab A1'); // written as A1 so the daemon retargets it to the X2D (native-X2D sparse projects crash the CLI)
        expect(project.curr_bed_type).toBe('Supertack Plate');
        // A bundled preset per filament (the daemon counts and matches filaments by these), and the
        // printer's process preset, nozzles and height.
        expect(project.filament_settings_id).toEqual([
            'Generic PLA @BBL X2D 0.4 nozzle',
            'Generic PETG @BBL X2D 0.4 nozzle'
        ]);
        expect(project.filament_ids).toEqual(['GFL99', 'GFG99']);
        expect(project.print_settings_id).toBe('0.20mm Standard @BBL X2D');
        expect(project.nozzle_diameter).toEqual(['0.4', '0.4']);
        expect(project.printable_height).toBe('261');
    });

    test('a prime tower position turns the tower on there; false turns it off', async () => {
        const at = JSON.parse((await entries(await writeEdited3mf(PARTS, { ...META, primeTower: { x: 78.5, y: 93 } })))[
            'Metadata/project_settings.config']) as Record<string, unknown>;
        expect([at.enable_prime_tower, at.wipe_tower_x, at.wipe_tower_y]).toEqual(['1', ['78.5'], ['93']]);
        const off = JSON.parse((await entries(await writeEdited3mf(PARTS, { ...META, primeTower: false })))[
            'Metadata/project_settings.config']) as Record<string, unknown>;
        expect([off.enable_prime_tower, off.wipe_tower_x]).toEqual(['0', undefined]);
    });

    test('a material with no generic preset starts on the default filament preset, its type kept', async () => {
        const meta: EditedModelMeta = { ...META, filaments: [{ colour: '#112233', type: '' }, { colour: 'nope', type: 'Wood' }] };
        const blob = await writeEdited3mf(PARTS, meta);
        const project = JSON.parse((await entries(blob))['Metadata/project_settings.config']) as Record<string, unknown>;
        expect(project.filament_settings_id).toEqual([
            'Bambu PLA Basic @BBL X2D 0.4 nozzle',
            'Bambu PLA Basic @BBL X2D 0.4 nozzle'
        ]);
        expect(project.filament_ids).toEqual(['GFA00', 'GFA00']);
        expect(project.filament_type).toEqual(['', 'Wood']);
        // An unreadable colour is written as the neutral grey a mesh shows before a spool is chosen.
        expect(project.filament_colour).toEqual(['#112233', '#C8C8C8']);
    });

    test('no plate type: the file names none', async () => {
        const blob = await writeEdited3mf(PARTS, { ...META, plateType: null });
        const files = await entries(blob);
        expect('curr_bed_type' in JSON.parse(files['Metadata/project_settings.config'])).toBe(false);
        expect((await loadModel('edited.3mf', blob)).plate).toBeNull();
    });

    test('a part with no name gets one from its object id', async () => {
        const model = await loadModel('edited.3mf', await writeEdited3mf([cube(10, 10, 0, 5, 2)], META));
        expect(model.parts[0].name).toBe('object 1');
        expect(model.parts[0].filament).toBe(2);
    });
});

describe('writeEdited3mf groups assembly parts into one object', () => {
    // A two-colour nameplate: base + raised text overlap in space. Slicing them as SEPARATE objects
    // makes bs-bionic -101 ("gcode path conflicts"); as parts of ONE object they print fine.
    const GROUPED: EditedPart[] = [
        { ...cube(100, 100, 0, 20, 1, 'NameTag'), group: 'asm' },
        { ...cube(105, 105, 1, 10, 2, 'text'), group: 'asm' }
    ];

    test('shared group → one build item, one container object of component volumes', async () => {
        const files = await entries(await writeEdited3mf(GROUPED, META));
        const model = files['3D/3dmodel.model'];
        // Two mesh volumes (ids 1, 2) plus one container (id 3) that composes them.
        expect(model.match(/<object id="\d+" type="model">/g)).toEqual([
            '<object id="1" type="model">',
            '<object id="2" type="model">',
            '<object id="3" type="model">'
        ]);
        expect(model.match(/<component objectid="\d+"[^>]*>/g)).toEqual([
            '<component objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>',
            '<component objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>'
        ]);
        // Only the container is built — so the slicer sees one object, not two overlapping ones.
        expect(model.match(/<item [^>]*>/g)).toEqual([
            '<item objectid="3" transform="1 0 0 0 1 0 0 0 1 0 0 0" printable="1"/>'
        ]);

        const settings = files['Metadata/model_settings.config'];
        expect(settings.match(/<object id="\d+">/g)).toEqual(['<object id="3">']);
        expect(settings.match(/<part id="\d+"/g)).toEqual(['<part id="1"', '<part id="2"']);
        expect(settings.match(/<model_instance>/g)).toHaveLength(1);
        // Each volume keeps its own filament.
        expect(settings).toContain('<part id="1" subtype="normal_part">');
        expect(settings.match(/key="extruder" value="2"/g)?.length).toBeGreaterThanOrEqual(1);
    });

    test('grouped parts round-trip to the same two meshes and filaments', async () => {
        const model = await loadModel('edited.3mf', await writeEdited3mf(GROUPED, META));
        expect(model.parts).toHaveLength(2);
        expect(model.parts.map((p) => p.filament)).toEqual([1, 2]);
        expect(model.triangles).toBe(24);
        model.parts.forEach((p) => expect(p.plate).toBe(1));
    });
});

describe('writeEdited3mf refuses what it cannot write', () => {
    test('no parts, no filaments, a filament the model lacks, a broken mesh', async () => {
        await expect(writeEdited3mf([], META)).rejects.toThrow('no parts');
        await expect(writeEdited3mf(PARTS, { ...META, filaments: [] })).rejects.toThrow('no filaments');
        await expect(writeEdited3mf([cube(0, 0, 0, 5, 3)], META)).rejects.toThrow('filament 3');
        await expect(writeEdited3mf([cube(0, 0, 0, 5, 0)], META)).rejects.toThrow('filament 0');
        const past = cube(0, 0, 0, 5, 1);
        past.indices[0] = 8;
        await expect(writeEdited3mf([past], META)).rejects.toThrow('past its last vertex');
        const nan = cube(0, 0, 0, 5, 1);
        nan.positions[4] = NaN;
        await expect(writeEdited3mf([nan], META)).rejects.toThrow('not a number');
        const empty: EditedPart = { positions: new Float32Array(0), indices: new Uint32Array(0), filament: 1 };
        await expect(writeEdited3mf([empty], META)).rejects.toThrow('no vertices');
    });
});

describe('writeEdited3mf writes several plates', () => {
    test('plates sit where Bambu Studio draws them (ceil(sqrt n) columns, 1.2 x the plate apart, rows toward -Y)', () => {
        expect(plateOrigin(0, 7, 256, 256)).toEqual([0, -0]);
        expect(plateOrigin(2, 7, 256, 256)[0]).toBeCloseTo(614.4, 6);
        expect(plateOrigin(3, 7, 256, 256)).toEqual([0, -307.2]);
        expect(plateOrigin(1, 2, 256, 256)).toEqual([307.2, -0]);   // 2 plates: 2 columns
        expect(plateOrigin(3, 4, 256, 256)).toEqual([307.2, -307.2]); // 4 plates: 2 x 2
    });
    test('each object is listed on its plate and moved to it; a one-plate file is unchanged', async () => {
        const parts = [cube(10, 10, 0, 10, 1, 'a'), { ...cube(10, 10, 0, 10, 2, 'b'), plate: 3 }];
        const files = await entries(await writeEdited3mf(parts, META));
        expect(files['3D/3dmodel.model'].match(/<item [^>]*>/g)).toEqual([
            '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0" printable="1"/>',
            '<item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 -307.2 0" printable="1"/>'
        ]);
        const plates = [...files['Metadata/model_settings.config'].matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((m) => [
            ...m[1].matchAll(/key="object_id" value="(\d+)"/g)
        ].map((x) => x[1]));
        expect(plates).toEqual([['1'], [], ['2']]);
    });
    test('a plate number out of range is refused', async () => {
        await expect(writeEdited3mf([{ ...cube(0, 0, 0, 5, 1), plate: 0 }], META)).rejects.toThrow(/plates are 1 to 36/);
    });
});
