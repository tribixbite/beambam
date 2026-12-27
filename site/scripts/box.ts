/**
 * Build a printable box from a shell: `bun scripts/box.ts <boxsmith-export.json> <out-dir>`.
 * Writes one 3MF per plate (what the print page would load) and `assembled.obj` (the closed box with each
 * piece as a named group, for checking). Prints the notes and every piece's size.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Module from 'manifold-3d';

import { readBoxsmith } from '../src/lib/box/boxsmith';
import { buildBox } from '../src/lib/box/build';
import { layOut, plate3mf, plateFileName } from '../src/lib/box/plates';
import { specProblems } from '../src/lib/box/spec';

const [input, outDir] = process.argv.slice(2);
if (!input || !outDir) {
    console.error('usage: bun scripts/box.ts <boxsmith-export.json> <out-dir>');
    process.exit(2);
}
const wasm = await Module();
wasm.setup();
const mod = { Manifold: wasm.Manifold, CrossSection: wasm.CrossSection, Mesh: wasm.Mesh };

const { spec, warnings } = readBoxsmith(readFileSync(input, 'utf8'));
for (const w of warnings) console.log('warning:', w);
const problems = specProblems(spec);
if (problems.length) {
    console.error('cannot build:', problems.join('; '));
    process.exit(1);
}
const t0 = performance.now();
const built = buildBox(mod, spec);
console.log(`built in ${((performance.now() - t0) / 1000).toFixed(1)} s; outside ${built.outside.map((v) => v.toFixed(1)).join(' x ')} mm`);
for (const n of built.notes) console.log('note:', n);
for (const p of built.pieces) {
    console.log(`  ${p.name.padEnd(9)} ${p.colour.padEnd(5)} ${p.size.map((v) => v.toFixed(1)).join(' x ')} mm, ${p.mesh.indices.length / 3} triangles`);
}

mkdirSync(outDir, { recursive: true });
const plates = layOut(built);
for (const [i, plate] of plates.entries()) {
    const name = plateFileName(spec, plate, i);
    writeFileSync(join(outDir, name), new Uint8Array(await (await plate3mf(plate, spec)).arrayBuffer()));
    console.log(`plate ${i + 1}: ${name}${plate.oversize ? ` (${plate.oversize})` : ''}`);
}

// The closed box as OBJ groups (vertex colours as "v x y z r g b").
const hex = (h: string): number[] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lines: string[] = [];
let base = 1;
for (const p of built.pieces) {
    const [r, g, b] = hex(p.colour === 'outer' ? spec.colours.outer : spec.colours.inner);
    lines.push(`g ${p.name.replace(' ', '_')}`);
    const { positions, indices } = p.assembled;
    for (let i = 0; i < positions.length; i += 3) lines.push(`v ${positions[i]} ${positions[i + 1]} ${positions[i + 2]} ${r} ${g} ${b}`);
    for (let i = 0; i < indices.length; i += 3) lines.push(`f ${indices[i] + base} ${indices[i + 1] + base} ${indices[i + 2] + base}`);
    base += positions.length / 3;
}
writeFileSync(join(outDir, 'assembled.obj'), lines.join('\n'));
console.log('wrote', join(outDir, 'assembled.obj'));
