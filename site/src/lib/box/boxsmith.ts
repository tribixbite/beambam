/**
 * Read a Boxsmith (boxsmith.svideo.org) project into a printable `BoxSpec`.
 *
 * Boxsmith designs laser-cut boxes. Its "Export" file is JSON: `{format: "boxsmith", version: 1, project}` with the
 * design in `project.cfg` (the bare `project` object is accepted too). beambam reads that file only: it does not
 * decode Boxsmith's `#box=` share links, whose packed format belongs to Boxsmith (open the link in Boxsmith and
 * export the project).
 *
 * What carries over: inside size, the lid's skirt depth, double top / double bottom, the separator grid, the two woods'
 * colours, and every face's custom artwork (`patterns[face].kind === "custom"`: the shapes of
 * `artwork[patterns[face].motif.collection]` at `artWidth` mm wide, cut or engraved by `process`). Laser-only
 * settings (kerf, fit, finger-joint tabs, stock sheet, machine) do not apply to a print. Procedural patterns
 * (kumiko, and the like), ribbons, bows, lettering and motifs are not rebuilt: each is reported in `warnings`.
 */
import {
    FACE_NAMES,
    PRINT_DEFAULTS,
    type ArtShape,
    type BoxSpec,
    type FaceArt,
    type FaceName,
    type Region,
    type Stroke
} from './spec';

/** Colours for Boxsmith's wood names (close to the woods' natural tones). */
export const WOOD_COLOURS: Readonly<Record<string, string>> = {
    birch: '#E9D0BF',
    basswood: '#EBDCC0',
    maple: '#E8CFA6',
    poplar: '#D9CBA0',
    cherry: '#A9573A',
    oak: '#C49A6C',
    walnut: '#5A3A22',
    mdf: '#B08B62',
    acrylic: '#F2F2F2'
};

/** The part of a Boxsmith face pattern this reader uses. */
interface BoxsmithPattern {
    kind?: string;
    process?: string;
    artWidth?: number;
    motif?: { collection?: number };
}

/** The part of a Boxsmith shape this reader uses. */
interface BoxsmithShape {
    name?: string;
    regions?: unknown;
    strokes?: unknown;
    engraving?: { regions?: unknown; strokes?: unknown };
}

/** The part of `project.cfg` this reader uses. */
interface BoxsmithCfg {
    width?: number;
    depth?: number;
    height?: number;
    /** Laser stock thickness (mm) and finger-joint web (mm): they set Boxsmith's automatic lid depth. */
    thickness?: number;
    web?: number;
    innerThickness?: number | null;
    /** "Total lid depth" (mm, outside: lid top + skirt); null = Boxsmith's automatic depth. */
    lidHeight?: number | null;
    layered?: boolean;
    doubleTop?: boolean;
    doubleBottom?: boolean;
    separators?: boolean;
    gridX?: number;
    gridY?: number;
    gridHeight?: number;
    wood?: string;
    insideWood?: string;
    ribbon?: boolean;
    lettering?: Record<string, unknown>;
    motifs?: Record<string, unknown>;
    patterns?: Record<string, BoxsmithPattern>;
    artwork?: BoxsmithShape[][];
}

/** A Boxsmith project read for printing. */
export interface BoxsmithImport {
    spec: BoxSpec;
    /** What did not carry over, in plain words. */
    warnings: string[];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Points as [x, y] pairs; throws on anything else (the file is not one we understand). */
function points(v: unknown, what: string): [number, number][] {
    if (!Array.isArray(v)) throw new Error(`${what} is not a list of points`);
    return v.map((p) => {
        if (!Array.isArray(p) || p.length < 2 || !isNum(p[0]) || !isNum(p[1])) throw new Error(`${what} has a bad point`);
        return [p[0], p[1]] as [number, number];
    });
}

function regions(v: unknown, what: string): Region[] {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new Error(`${what} regions are not a list`);
    return v.map((region, i) => {
        if (!Array.isArray(region)) throw new Error(`${what} region ${i + 1} is not a list of contours`);
        return region.map((c, j) => points(c, `${what} region ${i + 1} contour ${j + 1}`)).filter((c) => c.length >= 3);
    }).filter((r) => r.length > 0);
}

function strokes(v: unknown, what: string): Stroke[] {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new Error(`${what} strokes are not a list`);
    return v.map((s, i) => {
        if (!Array.isArray(s) || !isNum(s[0])) throw new Error(`${what} stroke ${i + 1} has no width`);
        return [s[0], points(s[1], `${what} stroke ${i + 1}`)] as Stroke;
    }).filter(([w, pts]) => w > 0 && pts.length >= 2);
}

function shape(v: BoxsmithShape, what: string): ArtShape {
    const name = typeof v.name === 'string' && v.name ? v.name : what;
    const out: ArtShape = { name, regions: regions(v.regions, name), strokes: strokes(v.strokes, name) };
    if (v.engraving) {
        out.engraving = { regions: regions(v.engraving.regions, `${name} engraving`), strokes: strokes(v.engraving.strokes, `${name} engraving`) };
    }
    return out;
}

/** The `project` object of a Boxsmith export (or a bare project). */
function projectOf(data: unknown): { cfg: BoxsmithCfg; title: string } {
    if (!data || typeof data !== 'object') throw new Error('this is not a Boxsmith project file');
    const d = data as Record<string, unknown>;
    const project = (d.format === 'boxsmith' ? d.project : d) as Record<string, unknown> | undefined;
    if (!project || typeof project !== 'object' || !project.cfg || typeof project.cfg !== 'object') {
        throw new Error('this is not a Boxsmith project file (no "cfg")');
    }
    return { cfg: project.cfg as BoxsmithCfg, title: typeof project.title === 'string' ? project.title : 'Boxsmith box' };
}

/** Thickness of Boxsmith's double bottom (mm), 0 without one. */
function insertThickness(cfg: BoxsmithCfg): number {
    const t = isNum(cfg.thickness) ? cfg.thickness : 0;
    return cfg.doubleBottom ? (isNum(cfg.innerThickness) ? cfg.innerThickness : t) : 0;
}

/**
 * Boxsmith's lid skirt depth (mm): "Total lid depth" minus the lid top (and the double top's inner layer), or, when
 * the depth is automatic, Boxsmith's own rule `max(3.3 t, 3.3 web, min(0.235 h, 8 t))` (t = stock thickness,
 * h = inside height + double bottom; read from its studio.js `updateLidDepth`, 2026-12-29).
 */
export function lidSkirt(cfg: BoxsmithCfg): number {
    const t = isNum(cfg.thickness) ? cfg.thickness : 3;
    const web = isNum(cfg.web) ? cfg.web : 0;
    const h = (cfg.height ?? 0) + insertThickness(cfg);
    const top = t + (cfg.doubleTop ? (isNum(cfg.innerThickness) ? cfg.innerThickness : t) : 0);
    if (isNum(cfg.lidHeight) && cfg.lidHeight > top) return cfg.lidHeight - top;
    return Math.max(t * 3.3, web * 3.3, Math.min(h * 0.235, 8 * t));
}

/**
 * Read Boxsmith export JSON (text or parsed) into a printable spec. Print-only settings (wall thicknesses,
 * clearances, engraving depth) take `PRINT_DEFAULTS`. Throws an Error in plain words for a file it cannot read.
 */
export function readBoxsmith(input: string | unknown): BoxsmithImport {
    let data: unknown = input;
    if (typeof input === 'string') {
        if (/#box=/.test(input)) {
            throw new Error('that is a Boxsmith share link: open it in Boxsmith and export the project, then load the file here');
        }
        try {
            data = JSON.parse(input);
        } catch {
            throw new Error('this file is not JSON (expected a Boxsmith project export)');
        }
    }
    const { cfg, title } = projectOf(data);
    const warnings: string[] = [];
    if (!isNum(cfg.width) || !isNum(cfg.depth) || !isNum(cfg.height)) throw new Error('the project has no box size');

    // Lid: the printed lid's skirt is as deep as Boxsmith's, so the shell covers the rest of the height.
    // (Boxsmith's `reveal`, "Outer opening boost", spaces the openings of its generated patterns on a layered box:
    // it has nothing to do with the lid and is not read.)
    const reveal = Math.min(0.9, Math.max(0.15, 1 - lidSkirt(cfg) / (cfg.height + insertThickness(cfg))));

    const layered = cfg.layered !== false;
    const outer = WOOD_COLOURS[(cfg.wood ?? 'birch').toLowerCase()] ?? PRINT_DEFAULTS.colours.outer;
    const inner = layered ? (WOOD_COLOURS[(cfg.insideWood ?? 'walnut').toLowerCase()] ?? PRINT_DEFAULTS.colours.inner) : outer;

    const grid = cfg.separators && isNum(cfg.gridX) && isNum(cfg.gridY) && (cfg.gridX > 1 || cfg.gridY > 1)
        ? {
            cols: Math.round(cfg.gridX),
            rows: Math.round(cfg.gridY),
            height: isNum(cfg.gridHeight) && cfg.gridHeight > 0 ? Math.min(cfg.gridHeight, cfg.height) : cfg.height,
            wall: PRINT_DEFAULTS.linerWall
        }
        : null;

    const faces: Partial<Record<FaceName, FaceArt>> = {};
    const artwork = Array.isArray(cfg.artwork) ? cfg.artwork : [];
    for (const [face, p] of Object.entries(cfg.patterns ?? {})) {
        if (!p || p.kind === 'plain' || p.kind === undefined) continue;
        if (!(FACE_NAMES as readonly string[]).includes(face)) {
            if (p.kind !== 'plain') warnings.push(`the "${face}" panel's pattern is not part of a printed box`);
            continue;
        }
        if (p.kind !== 'custom') {
            warnings.push(`the ${face} face's generated "${p.kind}" pattern is not rebuilt (only imported artwork is)`);
            continue;
        }
        const set = artwork[p.motif?.collection ?? -1];
        if (!Array.isArray(set) || !set.length || !isNum(p.artWidth) || p.artWidth <= 0) {
            warnings.push(`the ${face} face's artwork is missing from the file`);
            continue;
        }
        faces[face as FaceName] = {
            process: p.process === 'engrave' ? 'engrave' : 'cut',
            width: p.artWidth,
            shapes: set.map((s, i) => shape(s, `${face} artwork ${i + 1}`))
        };
    }
    if (!layered) {
        for (const f of FACE_NAMES) if (f.startsWith('inner') && faces[f]) {
            warnings.push(`the ${f} artwork needs a layered box: it is engraved on the single-colour liner`);
        }
    }
    if (cfg.ribbon) warnings.push('the ribbon and bow are not part of a printed box');
    if (cfg.lettering && Object.keys(cfg.lettering).length) warnings.push('generated lettering is not rebuilt');
    if (cfg.motifs && Object.keys(cfg.motifs).length) warnings.push('generated motifs are not rebuilt');

    const spec: BoxSpec = {
        title,
        inside: { w: cfg.width, d: cfg.depth, h: cfg.height },
        shellWall: PRINT_DEFAULTS.shellWall,
        linerWall: PRINT_DEFAULTS.linerWall,
        floor: PRINT_DEFAULTS.floor,
        lidTop: PRINT_DEFAULTS.lidTop,
        lidLinerThickness: PRINT_DEFAULTS.lidLinerThickness,
        clearance: PRINT_DEFAULTS.clearance,
        lidClearance: PRINT_DEFAULTS.lidClearance,
        reveal,
        doubleTop: !!cfg.doubleTop,
        insert: !!cfg.doubleBottom,
        grid,
        engraveDepth: PRINT_DEFAULTS.engraveDepth,
        faces,
        colours: { outer, inner }
    };
    return { spec, warnings };
}
