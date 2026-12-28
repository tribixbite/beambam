/**
 * Boxsmith cut sheets -> 3D: `bun scripts/boxsheets.ts <sheets.zip | a.svg b.svg ...> <out-dir> [--kerf 0.15] [--lid-turn 0|2] [--title NAME]`.
 * Writes `assembled.3mf` (the closed box, three colours), `assembled_open.3mf` (lid lifted), `assembled.obj`
 * (vertex colours, for renders) and one 3MF per print plate of flat panels.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import Module from 'manifold-3d';

import { allFlatPlates3mf, assembled3mf, flatPlate3mf, flatPlateFileName, layOutFlat } from '../src/lib/box/plates';
import { assembleSheets, DEFAULT_KERF, flatPanels, readSheets } from '../src/lib/box/sheets';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string): string => {
    const i = args.indexOf(name);
    if (i < 0) return dflt;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
};
const kerf = Number(opt('--kerf', String(DEFAULT_KERF)));
const lidTurn = Number(opt('--lid-turn', '0')) as 0 | 2;
const title = opt('--title', '');
const outDir = args.pop();
if (!outDir || !args.length) {
    console.error('usage: bun scripts/boxsheets.ts <sheets.zip | a.svg ...> <out-dir> [--kerf 0.15] [--lid-turn 0|2]');
    process.exit(2);
}
const files: { name: string; text: string }[] = [];
for (const a of args) {
    if (a.toLowerCase().endsWith('.zip')) {
        for (const [name, data] of Object.entries(unzipSync(new Uint8Array(readFileSync(a))))) if (name.toLowerCase().endsWith('.svg')) files.push({ name, text: strFromU8(data) });
    } else files.push({ name: basename(a), text: readFileSync(a, 'utf8') });
}
const wasm = await Module();
wasm.setup();
const mod = { Manifold: wasm.Manifold, CrossSection: wasm.CrossSection, Mesh: wasm.Mesh };

const t0 = performance.now();
const sheets = readSheets(files);
if (title) sheets.title = title;
const box = assembleSheets(mod, sheets, kerf, lidTurn);
console.log(`${box.panels.length} panels in ${((performance.now() - t0) / 1000).toFixed(1)} s; outside ${box.outside.map((v) => v.toFixed(1)).join(' x ')} mm`);
for (const n of box.notes) console.log('note:', n);
mkdirSync(outDir, { recursive: true });
const save = async (name: string, blob: Promise<Blob>): Promise<void> => {
    writeFileSync(join(outDir, name), new Uint8Array(await (await blob).arrayBuffer()));
    console.log('wrote', name);
};
await save('assembled.3mf', assembled3mf(box));
await save('assembled_open.3mf', assembled3mf(box, 60));

const flat = flatPanels(mod, box, kerf);
for (const n of flat.notes) console.log('note:', n);
const plates = layOutFlat(flat.pieces);
for (const [i, p] of plates.entries()) {
    console.log(`plate ${i + 1} (${p.layer}): ${p.pieces.map((x) => `${x.piece.name}${x.piece.turn ? ` @${x.piece.turn}°` : ''}`).join(', ')}`);
    await save(flatPlateFileName(box.title, p, i), flatPlate3mf(p, box));
}
await save(`${box.title} - all plates.3mf`, allFlatPlates3mf(plates, box));

// OBJ with vertex colours for renders: closed box.
const hex = (h: string): number[] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lines: string[] = [];
let base = 1;
const emit = (name: string, m: { positions: Float32Array; indices: Uint32Array }, colour: string): void => {
    const [r, g, b] = hex(colour);
    lines.push(`g ${name}`);
    for (let i = 0; i < m.positions.length; i += 3) lines.push(`v ${m.positions[i]} ${m.positions[i + 1]} ${m.positions[i + 2]} ${r} ${g} ${b}`);
    for (let i = 0; i < m.indices.length; i += 3) lines.push(`f ${m.indices[i] + base} ${m.indices[i + 1] + base} ${m.indices[i + 2] + base}`);
    base += m.positions.length / 3;
};
for (const p of box.panels) {
    emit(p.id, p.solid, p.layer === 'outer' ? box.colours.outer : box.colours.inner);
    if (p.inlay) emit(`${p.id}_engraving`, p.inlay, box.colours.engrave);
}
writeFileSync(join(outDir, 'assembled.obj'), lines.join('\n'));
console.log('wrote assembled.obj');
