/**
 * Boxsmith cut sheets -> a 3D replica of the laser-cut box, and the same panels laid flat for printing.
 *
 * Boxsmith (boxsmith.svideo.org) exports its cut sheets as SVG: one file per wood, each part a `<path id="front">`
 * (outline + cut-outs, even-odd, finger joints included, grown by half the laser kerf) and its engraving a
 * `<path id="front-engrave">` (filled). Reading those files, not Boxsmith's code, gives the exact panels the
 * laser would cut. Each panel is turned upright (`orient`), shrunk back by half the kerf, extruded to the sheet's
 * thickness and put where it sits in the closed box (`place`), so the assembled model looks like Boxsmith's own
 * preview: finger joints, the lid's caps standing proud of the walls, separators in the top of the box.
 *
 * Square boxes only (front/back/left/right walls, liner walls, lid with caps, inner lid, base, separators). An
 * engraving becomes a shallow recess filled by an inlay part of a third colour (dark like a laser burn), so it
 * reads the same; printed face down, the inlay is the first layers only.
 *
 * Printing (`flatPanels`): every panel lies outside face down. A panel wider than the plate is cut in two along a
 * line that crosses the fewest cut-outs, with dovetail keys where the seam is solid (`splitPanel`).
 */
import { fromManifold, type ManifoldModule, type SimpleMesh } from '../print/meshops';
import type { Contour } from './spec';

type V2 = [number, number];
type V3 = [number, number, number];
type CS = any;     // manifold CrossSection
type M = any;      // manifold Manifold

/** Laser kerf Boxsmith grows each part by (half on each side) when nothing else is known, mm. */
export const DEFAULT_KERF = 0.15;
/** Extra clearance per side on printed finger joints (tabs shrink, slots grow), mm. */
export const PRINT_FIT = 0.05;
/** Engraving depth: recess and inlay, mm (two 0.2 mm layers). */
export const INLAY_DEPTH = 0.4;
/** Dark brown of a laser-burnt engraving. */
export const BURNT = '#3B2416';
/** Overlap so booleans never leave zero-thickness skins, mm. */
const EPS = 0.01;
/** Least space between a panel and the plate's edge / between panels, mm. */
const EDGE = 1;
const GAP = 3;

/** Wood colours close to Boxsmith's renders (sampled from its preview), by lower-case wood name. */
export const SHEET_WOOD: Readonly<Record<string, string>> = {
    birch: '#E9BA80',
    'birch ply': '#E9BA80',
    basswood: '#EBD2A6',
    maple: '#E6C48F',
    poplar: '#D8C292',
    cherry: '#A65A38',
    oak: '#C8975F',
    walnut: '#7A4B2E',
    mdf: '#B08B62'
};

/** One part read from a sheet. */
export interface SheetPart {
    id: string;
    /** Which sheet: outer wood or inner (liner) wood. */
    layer: 'outer' | 'inner';
    thickness: number;
    /** Outline + holes in sheet coordinates (SVG, y down). */
    contours: Contour[];
    /** Engraved area in sheet coordinates (even-odd), possibly empty. */
    engrave: Contour[];
}

/** What a set of sheets holds. */
export interface Sheets {
    parts: SheetPart[];
    /** Wood colour per layer (from the sheet titles). */
    colours: { outer: string; inner: string };
    title: string;
    notes: string[];
}

/** The M/L/Z (also H/V, relative) subset Boxsmith writes, as closed contours. */
function pathContours(d: string): Contour[] {
    const out: Contour[] = [];
    let cur: Contour = [];
    let x = 0, y = 0, sx = 0, sy = 0;
    const tok = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
    let i = 0, cmd = '';
    const num = (): number => Number(tok[i++]);
    const more = (): boolean => i < tok.length && !/[a-zA-Z]/.test(tok[i]);
    const close = (): void => { if (cur.length >= 3) out.push(cur); cur = []; };
    while (i < tok.length) {
        if (/[a-zA-Z]/.test(tok[i])) cmd = tok[i++];
        const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
        if (C === 'Z') { close(); x = sx; y = sy; continue; }
        if (!more()) { i++; continue; }
        if (C === 'M') { close(); x = (rel ? x : 0) + num(); y = (rel ? y : 0) + num(); sx = x; sy = y; cur.push([x, y]); cmd = rel ? 'l' : 'L'; }
        else if (C === 'L') { x = (rel ? x : 0) + num(); y = (rel ? y : 0) + num(); cur.push([x, y]); }
        else if (C === 'H') { x = (rel ? x : 0) + num(); cur.push([x, y]); }
        else if (C === 'V') { y = (rel ? y : 0) + num(); cur.push([x, y]); }
        else throw new Error(`unexpected path command ${cmd} (Boxsmith sheets use straight lines only)`);
    }
    close();
    return out;
}

/** Read Boxsmith SVG cut sheets (`files`: name + text). Throws an Error in plain words when none is one. */
export function readSheets(files: { name: string; text: string }[]): Sheets {
    const parts: SheetPart[] = [];
    const colours = { outer: '', inner: '' };
    const notes: string[] = [];
    for (const f of files) {
        const head = f.text.match(/<title>([^<]*)<\/title>/)?.[1] ?? '';
        // "Boxsmith · Sheet 1 - Outer Birch ply 3 mm" (file: boxsmith-01-outer-birch-3mm.svg)
        const m = head.match(/(Outer|Inner)\s+(.+?)\s+([\d.]+)\s*mm/i) ?? f.name.match(/(outer|inner)-(.+?)-([\d.]+)mm/i);
        if (!m) continue;
        const layer = m[1].toLowerCase() as 'outer' | 'inner';
        const thickness = Number(m[3]);
        const wood = m[2].replace(/-/g, ' ').toLowerCase();
        colours[layer] = SHEET_WOOD[wood] ?? SHEET_WOOD[wood.split(' ')[0]] ?? (layer === 'outer' ? SHEET_WOOD.birch : SHEET_WOOD.walnut);
        const paths = new Map<string, string>();
        for (const [, id, d] of f.text.matchAll(/<path\b[^>]*?\bid="([^"]+)"[^>]*?\bd="([^"]*)"/g)) paths.set(id, d);
        for (const [id, d] of paths) {
            if (id.endsWith('-engrave')) continue;
            if (id.startsWith('guideQR')) { notes.push('the assembly QR card is left out'); continue; }
            parts.push({ id, layer, thickness, contours: pathContours(d), engrave: paths.has(`${id}-engrave`) ? pathContours(paths.get(`${id}-engrave`)!) : [] });
        }
    }
    if (!parts.length) throw new Error('no Boxsmith cut sheets found: export "SVG · All sheets" from Boxsmith and open the .zip or its .svg files');
    colours.outer ||= SHEET_WOOD.birch;
    colours.inner ||= colours.outer;
    // The sheets do not carry the project's name: the caller may set `title` (e.g. from the zip's name).
    return { parts, colours, title: 'Boxsmith box', notes };
}

/** What a part is, from its id. */
type Kind = 'wall' | 'liner' | 'cap' | 'lid' | 'innerlid' | 'base' | 'innerbase' | 'row' | 'column' | 'unknown';
function kindOf(id: string): Kind {
    if (/^(front|back|left|right)$/.test(id)) return 'wall';
    if (/^inner(front|back|left|right)$/.test(id)) return 'liner';
    if (/^cap(front|back|left|right)$/.test(id)) return 'cap';
    if (id === 'lid') return 'lid';
    if (id === 'innerlid') return 'innerlid';
    if (id === 'base') return 'base';
    if (id === 'innerbase') return 'innerbase';
    if (/^row\d+$/.test(id)) return 'row';
    if (/^column\d+$/.test(id)) return 'column';
    return 'unknown';
}

/** A part in its own frame: u right, v up as seen from its outside face, origin at the bounding box's corner. */
export interface LocalPart {
    id: string;
    kind: Kind;
    layer: 'outer' | 'inner';
    thickness: number;
    contours: Contour[];
    engrave: Contour[];
    w: number;
    h: number;
    /** The quarter turn (clockwise as drawn) that stood it upright. */
    q: number;
}

function bounds(cs: Contour[]): { x0: number; y0: number; x1: number; y1: number } {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const c of cs) for (const [x, y] of c) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    return { x0, y0, x1, y1 };
}

/** Share of the bottom edge (v = 0) the outline runs along. */
function bottomCoverage(cs: Contour[], w: number): number {
    let len = 0;
    for (const c of cs) for (let i = 0; i < c.length; i++) {
        const a = c[i], b = c[(i + 1) % c.length];
        if (Math.abs(a[1]) < 0.05 && Math.abs(b[1]) < 0.05) len += Math.abs(b[0] - a[0]);
    }
    return len / w;
}

/**
 * Turn a sheet part upright in its own frame. Quarter turn `q` (0..3, clockwise as drawn) then y flipped up.
 * Walls and liner walls stand on the long edge the outline covers least (their tabs); lid caps and separators on
 * the edge covered most (caps hang from their fingered top edge, separators from posts hooked into the liner). Flat panels keep the long side along u and
 * `flat` gives the quarter turn Boxsmith's packer used: `rotated` for a flat panel lying across the sheet,
 * `plain` for one lying along it (`assembleSheets` reads both off the walls), plus `extra` (0 or 2) to turn it round.
 */
export function orient(p: SheetPart, flat: { rotated: number; plain: number; extra?: number } = { rotated: 3, plain: 0 }): LocalPart {
    const kind = kindOf(p.id);
    const all = [p.contours, p.engrave];
    const { x0, y0, x1, y1 } = bounds(p.contours);
    const turn = (q: number): { c: Contour[][]; w: number; h: number; q: number } => {
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
        const rot = ([x, y]: V2): V2 => {
            let u = x - cx, v = y - cy;
            for (let k = 0; k < q; k++) [u, v] = [-v, u];       // clockwise quarter turn on screen (y down)
            return [u, v];
        };
        const turned = all.map((cs) => cs.map((c) => c.map(rot)));
        const b = bounds(turned[0]);
        // Origin at the corner, y up (SVG y runs down).
        const fixed = turned.map((cs) => cs.map((c) => c.map(([u, v]) => [u - b.x0, b.y1 - v] as V2)));
        return { c: fixed, w: b.x1 - b.x0, h: b.y1 - b.y0, q };
    };
    let best = turn(0);
    if (kind === 'wall' || kind === 'liner' || kind === 'row' || kind === 'column' || kind === 'cap') {
        // Walls and liner walls stand on their tabs (least covered long edge). Caps hang from the lid by their
        // fingers, and separators hook into slots in the liner's top by their end posts: both stand on the edge
        // covered most.
        const want = kind === 'cap' || kind === 'row' || kind === 'column' ? 1 : -1;
        let score = -Infinity;
        for (let q = 0; q < 4; q++) {
            const t = turn(q);
            if (t.w < t.h) continue;               // long side along u
            const s = want * bottomCoverage(t.c[0], t.w);
            if (s > score + 1e-6) { score = s; best = t; }
        }
    } else {
        const q0 = x1 - x0 >= y1 - y0 ? 0 : 1;
        best = turn(((q0 === 1 ? flat.rotated : flat.plain) + (flat.extra ?? 0)) % 4);
    }
    return { id: p.id, kind, layer: p.layer, thickness: p.thickness, contours: best.c[0], engrave: best.c[1], w: best.w, h: best.h, q: best.q };
}

/** A panel placed in the box: its outside face's frame (origin = the part's (0,0) corner) and outward normal. */
interface Frame { origin: V3; right: V3; up: V3; normal: V3 }

function frameMatrix(f: Frame): number[] {
    const { origin: o, right: r, up: u, normal: n } = f;
    return [r[0], r[1], r[2], 0, u[0], u[1], u[2], 0, n[0], n[1], n[2], 0, o[0], o[1], o[2], 1];
}

/** One panel of the model: the solid, its inlay (if engraved) and both in print orientation. */
export interface Panel {
    id: string;
    layer: 'outer' | 'inner';
    /** Assembled position. */
    solid: SimpleMesh;
    inlay: SimpleMesh | null;
    /** The local part (for printing). */
    local: LocalPart;
}

/** The assembled replica. */
export interface SheetBox {
    panels: Panel[];
    colours: { outer: string; inner: string; engrave: string };
    /** Outside size, lid on, mm. */
    outside: V3;
    notes: string[];
    title: string;
}

/** The part's even-odd section in its frame, shrunk by `shrink` per side (half kerf, plus print fit). */
function section(mod: ManifoldModule, cs: Contour[], shrink: number): CS {
    const s = new mod.CrossSection(cs, 'EvenOdd');
    return shrink ? s.offset(-shrink, 'Miter', 2) : s;
}

/** Extrude a part's local section into its panel: thickness behind the outside face, engraving recessed. */
function panelSolid(mod: ManifoldModule, p: LocalPart, shrink: number, inlay: boolean): { solid: M; inlay: M | null } {
    const body = section(mod, p.contours, shrink);
    // Outside face at z = 0, material from -t to 0 (frameMatrix maps +z to the outward normal).
    let solid = body.extrude(p.thickness).translate([0, 0, -p.thickness]);
    let ink: M | null = null;
    if (p.engrave.length) {
        const eng = new mod.CrossSection(p.engrave, 'EvenOdd').intersect(body);
        if (eng.area() > 0.01) {
            const recess = eng.extrude(INLAY_DEPTH + EPS).translate([0, 0, -INLAY_DEPTH]);
            solid = solid.subtract(recess);
            if (inlay) ink = eng.extrude(INLAY_DEPTH).translate([0, 0, -INLAY_DEPTH]);
        }
    }
    return { solid, inlay: ink };
}

/**
 * Assemble the panels into the closed box. `kerf`: the laser kerf the sheets were drawn for (each part is shrunk
 * back by half of it). Flat panels (lid, base) are turned back the way the packer turned the walls; `lidTurn` 2
 * turns the lid round if that guess is wrong for a file. The inner lid follows the lid's cut-outs.
 */
export function assembleSheets(mod: ManifoldModule, sheets: Sheets, kerf = DEFAULT_KERF, lidTurn: 0 | 2 = 0): SheetBox {
    const notes = [...new Set(sheets.notes)];
    // The packer's quarter turns: what stood the walls upright, for walls drawn across the sheet and along it.
    const standing = sheets.parts.filter((p) => /^(inner|cap)?(front|back|left|right)$/.test(p.id)).map((p) => {
        const b = bounds(p.contours);
        return { across: b.x1 - b.x0 < b.y1 - b.y0, q: orient(p).q };
    });
    const mode = (qs: number[], dflt: number): number => {
        const n = [0, 0, 0, 0];
        for (const q of qs) n[q]++;
        return qs.length ? n.indexOf(Math.max(...n)) : dflt;
    };
    const flat = { rotated: mode(standing.filter((x) => x.across).map((x) => x.q), 3), plain: mode(standing.filter((x) => !x.across).map((x) => x.q), 0) };
    const local = sheets.parts.map((p) => orient(p, { ...flat, extra: p.id === 'lid' ? lidTurn : 0 }));
    // The inner lid shows through the lid's cut-outs: lay it whichever way round puts more of its engraving under
    // them (the two are drawn independently on their sheets).
    const lidPart = local.find((p) => p.id === 'lid');
    const innerIdx = local.findIndex((p) => p.id === 'innerlid');
    if (lidPart && innerIdx >= 0) {
        const raw = sheets.parts.find((p) => p.id === 'innerlid')!;
        const holes = mod.CrossSection.square([lidPart.w, lidPart.h]).subtract(new mod.CrossSection(lidPart.contours, 'EvenOdd'));
        const shown = (q: 0 | 2): { part: LocalPart; area: number } => {
            const part = orient(raw, { ...flat, extra: q });
            const area = part.engrave.length ? holes.intersect(new mod.CrossSection(part.engrave, 'EvenOdd')).area() : 0;
            return { part, area };
        };
        const a = shown(0), b = shown(2);
        local[innerIdx] = (b.area > a.area ? b : a).part;
    }
    const get = (id: string): LocalPart | undefined => local.find((p) => p.id === id);
    const k = kerf / 2;
    const front = get('front'), right = get('right');
    if (!front || !right) throw new Error('the sheets have no front and right walls (only square Boxsmith boxes are read)');
    const t = front.thickness;
    const W = front.w - 2 * k, D = right.w - 2 * k, H = front.h - 2 * k;
    const iF = get('innerfront'), iR = get('innerright');
    const ti = iF?.thickness ?? 0;
    const Wi = iF ? iF.w - 2 * k : W - 2 * t, Di = iR ? iR.w - 2 * k : D - 2 * t;
    const inW = Wi - 2 * ti, inD = Di - 2 * ti;           // inside
    const capF = get('capfront'), capR = get('capright');
    const Wl = capF ? capF.w - 2 * k : W, Dl = capR ? capR.w - 2 * k : D, Hc = capF ? capF.h - 2 * k : 0;
    const innerLid = get('innerlid');
    const baseT = get('base')?.thickness ?? t;
    const lidTop = H + (innerLid ? innerLid.thickness : 0) + (get('lid')?.thickness ?? t);
    const rows = local.filter((p) => p.kind === 'row').sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const cols = local.filter((p) => p.kind === 'column').sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const cellY = (inD - rows.length * ti) / (rows.length + 1);
    const cellX = (inW - cols.length * ti) / (cols.length + 1);

    // Frames (see `Frame`): right x up = normal for every panel. Origins sit at each part's corner as drawn; the
    // part's half-kerf margin is shifted out so the shrunk outline lands on the nominal size.
    const X: V3 = [1, 0, 0], Y: V3 = [0, 1, 0], Z: V3 = [0, 0, 1];
    const neg = (v: V3): V3 => [-v[0], -v[1], -v[2]];
    const frameOf = (p: LocalPart): Frame | null => {
        const s = p.id.replace(/^(inner|cap)/, '');
        switch (p.kind) {
            case 'wall': case 'liner': case 'cap': {
                const [w, d, z0] = p.kind === 'wall' ? [W, D, 0] : p.kind === 'liner' ? [Wi, Di, 0] : [Wl, Dl, lidTop - Hc];
                if (s === 'front') return { origin: [-w / 2 - k, -d / 2, z0 - k], right: X, up: Z, normal: neg(Y) };
                if (s === 'back') return { origin: [w / 2 + k, d / 2, z0 - k], right: neg(X), up: Z, normal: Y };
                if (s === 'right') return { origin: [w / 2, -d / 2 - k, z0 - k], right: Y, up: Z, normal: X };
                if (s === 'left') return { origin: [-w / 2, d / 2 + k, z0 - k], right: neg(Y), up: Z, normal: neg(X) };
                return null;
            }
            case 'lid': return { origin: [-Wl / 2 - k, -Dl / 2 - k, lidTop], right: X, up: Y, normal: Z };
            case 'innerlid': return { origin: [-Wl / 2 - k, -Dl / 2 - k, H + innerLid!.thickness], right: X, up: Y, normal: Z };
            // Seen from below: right = x, up = -y.
            case 'base': return { origin: [-W / 2 - k, D / 2 + k, 0], right: X, up: neg(Y), normal: neg(Z) };
            case 'innerbase': return { origin: [-inW / 2 - k, -inD / 2 - k, baseT + p.thickness], right: X, up: Y, normal: Z };
            case 'row': {
                const j = Number(p.id.slice(3));
                const yc = -inD / 2 + j * cellY + (j - 0.5) * ti;
                return { origin: [-Wi / 2 - k, yc - ti / 2, baseT - k], right: X, up: Z, normal: neg(Y) };
            }
            case 'column': {
                const j = Number(p.id.slice(6));
                const xc = -inW / 2 + j * cellX + (j - 0.5) * ti;
                return { origin: [xc + ti / 2, -Di / 2 - k, baseT - k], right: Y, up: Z, normal: X };
            }
            default: return null;
        }
    };

    const panels: Panel[] = [];
    for (const p of local) {
        const f = frameOf(p);
        if (!f) { notes.push(`part "${p.id}" is not part of a square box and is left out`); continue; }
        const { solid, inlay } = panelSolid(mod, p, k, true);
        const m = frameMatrix(f);
        panels.push({ id: p.id, layer: p.layer, local: p, solid: fromManifold(solid.transform(m)), inlay: inlay ? fromManifold(inlay.transform(m)) : null });
    }
    if (rows.length || cols.length) notes.push(`cells ${cellX.toFixed(1)} x ${cellY.toFixed(1)} mm (${cols.length + 1} x ${rows.length + 1})`);
    return {
        panels,
        colours: { ...sheets.colours, engrave: BURNT },
        outside: [Math.max(Wl, W), Math.max(Dl, D), lidTop],
        notes,
        title: sheets.title
    };
}

/** A printable flat piece: a panel (or half of one) lying outside face down. */
export interface FlatPiece {
    name: string;
    layer: 'outer' | 'inner';
    /** Resting on z = 0, centred on x/y. */
    body: SimpleMesh;
    inlay: SimpleMesh | null;
    /** Footprint, mm, and the turn about z it was laid at to fit the plate (degrees). */
    size: [number, number];
    turn: number;
}

/** Whether a w x h footprint fits the bed turned by `deg`. */
function fitsTurned(w: number, h: number, deg: number, bw: number, bh: number): [number, number] | null {
    const a = (deg * Math.PI) / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    const W = w * c + h * s, H = w * s + h * c;
    return W <= bw && H <= bh ? [W, H] : null;
}

/** The least turn (0..45 degrees, then 90) at which a footprint fits, or null. */
function turnToFit(w: number, h: number, bw: number, bh: number): number | null {
    for (let d = 0; d <= 45; d += 0.5) if (fitsTurned(w, h, d, bw, bh)) return d;
    if (fitsTurned(w, h, 90, bw, bh)) return 90;
    return null;
}

/** Dovetail key (local coordinates): neck on the seam at u = c, widening into the far side. */
function dovetail(c: number, v: number, dir: 1 | -1): Contour {
    const neck = 3, flare = 5, depth = KEY_DEPTH;
    return [[c - dir * EPS, v - neck], [c + dir * depth, v - flare], [c + dir * depth, v + flare], [c - dir * EPS, v + neck]].map(([x, y]) => [x, y] as V2);
}

/** Narrowest piece a split may leave, mm (room for the dovetail pockets). */
const MIN_STRIP = 20;
/** How far a dovetail key reaches past the seam, mm (see `dovetail`). */
const KEY_DEPTH = 6;

/**
 * Cut a flat section in two along u = c so both pieces fit `maxW`. The seam goes where it crosses no cut-out if it
 * can (on a lid that is past the end of the artwork, leaving a strip), nearest an end; else where it crosses
 * least. `avoid`: a seam position to stay 25 mm away from (the other layer of a glued pair). Dovetail keys join
 * the pieces where the seam is solid round them. Returns the two pieces (the first carries the keys).
 */
export function splitPanel(mod: ManifoldModule, body: CS, w: number, h: number, maxW: number, avoid: number | null = null): { a: CS; b: CS; at: number } {
    let best = w / 2, bestScore = -Infinity;
    for (let c = MIN_STRIP; c <= w - MIN_STRIP; c += 0.5) {
        if (c + KEY_DEPTH > maxW || w - c > maxW) continue;
        if (avoid !== null && Math.abs(c - avoid) < 25) continue;
        const solid = body.intersect(mod.CrossSection.square([0.2, h + 2]).translate([c - 0.1, -1])).area() / 0.2;
        // Fully solid seams beat any crossing; among equals, the one nearest an end (one large piece + a strip).
        const score = (solid >= h - 0.5 ? 1e6 : solid * 100) - Math.min(c, w - c);
        if (score > bestScore) { bestScore = score; best = c; }
    }
    const left = mod.CrossSection.square([best, h + 2]).translate([0, -1]);
    const right = mod.CrossSection.square([w - best + 2, h + 2]).translate([best, -1]);
    let a = body.intersect(left), b = body.intersect(right);
    // Keys every ~40 mm where the seam is solid round them.
    const n = Math.max(1, Math.floor(h / 40));
    for (let i = 0; i < n; i++) {
        const v = (h * (i + 0.5)) / n;
        const key = new mod.CrossSection([dovetail(best, v, 1)], 'Positive');
        const room = key.offset(1.5, 'Round');
        if (Math.abs(room.intersect(body).area() - room.area()) > 0.05) continue;     // not solid round the key
        a = a.add(key.offset(-PRINT_FIT, 'Miter', 2));
        b = b.subtract(key.offset(PRINT_FIT, 'Miter', 2));
    }
    return { a, b, at: best };
}

/** Every panel laid flat for printing, outside face down; panels larger than the bed split in two. */
export function flatPanels(mod: ManifoldModule, box: SheetBox, kerf = DEFAULT_KERF, bed = { w: 256, d: 256 }): { pieces: FlatPiece[]; notes: string[] } {
    const pieces: FlatPiece[] = [];
    const notes: string[] = [];
    const shrink = kerf / 2 + PRINT_FIT;
    const bw = bed.w - 2 * EDGE, bh = bed.d - 2 * EDGE;
    let lidCut: number | null = null;
    // Lid before inner lid so their seams can be kept apart (they are glued together: a lap joint).
    const order = [...box.panels].sort((a, b) => (a.id === 'lid' ? -1 : b.id === 'lid' ? 1 : 0));
    for (const panel of order) {
        const p = panel.local;
        // Mirror u: the outside face lies on the bed, so from above the panel is seen from inside.
        const mirror = (cs: Contour[]): Contour[] => cs.map((c) => c.map(([u, v]) => [p.w - u, v] as V2).reverse());
        const body = section(mod, mirror(p.contours), shrink);
        const eng = p.engrave.length ? new mod.CrossSection(mirror(p.engrave), 'EvenOdd') : null;
        const make = (cs: CS, name: string): void => {
            const b = cs.bounds();
            const w = b.max[0] - b.min[0], h = b.max[1] - b.min[1];
            let solid: M = cs.extrude(p.thickness);
            let ink: M | null = null;
            if (eng) {
                const e = eng.intersect(cs);
                if (e.area() > 0.01) {
                    solid = solid.subtract(e.extrude(INLAY_DEPTH + EPS).translate([0, 0, -EPS]));
                    ink = e.extrude(INLAY_DEPTH);
                }
            }
            const turn = turnToFit(w, h, bw, bh) ?? 0;
            const centre = (m: M): M => m.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, 0]).rotate([0, 0, turn]);
            const a = (turn * Math.PI) / 180;
            const size: [number, number] = [w * Math.abs(Math.cos(a)) + h * Math.abs(Math.sin(a)), w * Math.abs(Math.sin(a)) + h * Math.abs(Math.cos(a))];
            pieces.push({ name, layer: p.layer, body: fromManifold(centre(solid)), inlay: ink ? fromManifold(centre(ink)) : null, size, turn });
        };
        if (turnToFit(p.w, p.h, bw, bh) !== null) { make(body, p.id); continue; }
        const { a, b, at } = splitPanel(mod, body, p.w, p.h, bw, p.id === 'innerlid' ? lidCut : null);
        if (p.id === 'lid') lidCut = at;
        make(a, `${p.id} (1 of 2)`);
        make(b, `${p.id} (2 of 2)`);
        notes.push(`the ${p.id} (${p.w.toFixed(0)} x ${p.h.toFixed(0)} mm) is larger than the plate: printed in two halves with dovetail keys, glue them`);
    }
    return { pieces, notes };
}
