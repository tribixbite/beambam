/**
 * SVG -> box artwork. Reads the filled shapes of an SVG (path, polygon, polyline, rect, circle, ellipse; nested
 * <g> and element `transform`s) into `ArtShape` regions in artwork units (0..100 across the drawing's width, y down),
 * the same form Boxsmith artwork takes, so an SVG can be cut through or engraved on any face.
 *
 * Each element is one region filled even-odd (an "O" keeps its hole). Curves are flattened to `TOLERANCE` of the
 * drawing's width. Strokes, text, images, clip paths and masks are ignored (convert text and strokes to paths in a
 * drawing program first); `notes` says what was skipped. No DOM is needed, so it also runs under bun and in workers.
 */
import type { ArtShape, Contour, Region } from './spec';

type Mat = [number, number, number, number, number, number];   // a b c d e f (SVG matrix)
const IDENT: Mat = [1, 0, 0, 1, 0, 0];
/** Curve flattening: segments per curve scale with its size, at least this many. */
const MIN_CURVE_SEGMENTS = 8;
/** Flattening tolerance as a share of the drawing's width (0.1 % of 100 mm art = 0.1 mm). */
const TOLERANCE = 0.001;

function mul(m: Mat, n: Mat): Mat {
    return [
        m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
        m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
        m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]
    ];
}

function apply(m: Mat, x: number, y: number): [number, number] {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

const NUM = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
const nums = (s: string): number[] => (s.match(NUM) ?? []).map(Number);

/** An SVG `transform` attribute as a matrix. */
export function parseTransform(t: string | undefined): Mat {
    let m: Mat = IDENT;
    if (!t) return m;
    for (const [, fn, args] of t.matchAll(/(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g)) {
        const a = nums(args);
        let n: Mat = IDENT;
        if (fn === 'matrix' && a.length >= 6) n = [a[0], a[1], a[2], a[3], a[4], a[5]];
        else if (fn === 'translate') n = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0];
        else if (fn === 'scale') n = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0];
        else if (fn === 'rotate') {
            const r = ((a[0] ?? 0) * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
            n = [c, s, -s, c, 0, 0];
            if (a.length >= 3) n = mul(mul([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
        } else if (fn === 'skewX') n = [1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
        else if (fn === 'skewY') n = [1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
        m = mul(m, n);
    }
    return m;
}

function segmentsFor(len: number, tol: number): number {
    return Math.max(MIN_CURVE_SEGMENTS, Math.min(256, Math.ceil(Math.sqrt(len / Math.max(tol, 1e-9)) * 2)));
}

/** Flatten an SVG path `d` into closed contours (open subpaths are closed: they are fills). */
export function pathContours(d: string, tol: number): Contour[] {
    const out: Contour[] = [];
    let cur: Contour = [];
    let x = 0, y = 0, sx = 0, sy = 0;
    let lastCtrl: [number, number] | null = null;
    let lastQ: [number, number] | null = null;
    const close = (): void => {
        if (cur.length >= 3) out.push(cur);
        cur = [];
    };
    const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
    let i = 0;
    let cmd = '';
    const next = (): number => Number(tokens[i++]);
    const more = (): boolean => i < tokens.length && !/[a-zA-Z]/.test(tokens[i]);
    const cubic = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void => {
        const n = segmentsFor(Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2), tol);
        for (let k = 1; k <= n; k++) {
            const t = k / n, u = 1 - t;
            cur.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
                u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
        }
        x = x3; y = y3;
    };
    const quad = (x1: number, y1: number, x2: number, y2: number): void => {
        const n = segmentsFor(Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1), tol);
        for (let k = 1; k <= n; k++) {
            const t = k / n, u = 1 - t;
            cur.push([u * u * x + 2 * u * t * x1 + t * t * x2, u * u * y + 2 * u * t * y1 + t * t * y2]);
        }
        x = x2; y = y2;
    };
    const arc = (rx: number, ry: number, phiDeg: number, large: number, sweep: number, x2: number, y2: number): void => {
        // SVG arc endpoint -> centre parameterisation (SVG 1.1 F.6.5), then sampled.
        if (rx === 0 || ry === 0 || (x === x2 && y === y2)) { cur.push([x2, y2]); x = x2; y = y2; return; }
        rx = Math.abs(rx); ry = Math.abs(ry);
        const phi = (phiDeg * Math.PI) / 180, cp = Math.cos(phi), sp = Math.sin(phi);
        const dx = (x - x2) / 2, dy = (y - y2) / 2;
        const x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy;
        const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
        if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
        const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
        const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
        const co = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
        const cxp = (co * rx * y1p) / ry, cyp = (-co * ry * x1p) / rx;
        const cx = cp * cxp - sp * cyp + (x + x2) / 2, cy = sp * cxp + cp * cyp + (y + y2) / 2;
        const ang = (ux: number, uy: number, vx: number, vy: number): number => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
        let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
        if (!sweep && dt > 0) dt -= 2 * Math.PI;
        if (sweep && dt < 0) dt += 2 * Math.PI;
        const n = segmentsFor(Math.abs(dt) * Math.max(rx, ry), tol);
        for (let k = 1; k <= n; k++) {
            const t = t1 + (dt * k) / n;
            cur.push([cx + rx * Math.cos(t) * cp - ry * Math.sin(t) * sp, cy + rx * Math.cos(t) * sp + ry * Math.sin(t) * cp]);
        }
        x = x2; y = y2;
    };
    while (i < tokens.length) {
        if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
        else if (!cmd) { i++; continue; }
        const rel = cmd === cmd.toLowerCase();
        const C = cmd.toUpperCase();
        const ox = rel ? x : 0, oy = rel ? y : 0;
        if (C === 'Z') { close(); x = sx; y = sy; lastCtrl = lastQ = null; continue; }
        if (!more()) continue;
        switch (C) {
            case 'M': {
                close();
                x = ox + next(); y = oy + next(); sx = x; sy = y;
                cur.push([x, y]);
                cmd = rel ? 'l' : 'L';      // later pairs are line-tos
                lastCtrl = lastQ = null;
                break;
            }
            case 'L': x = ox + next(); y = oy + next(); cur.push([x, y]); lastCtrl = lastQ = null; break;
            case 'H': x = ox + next(); cur.push([x, y]); lastCtrl = lastQ = null; break;
            case 'V': y = oy + next(); cur.push([x, y]); lastCtrl = lastQ = null; break;
            case 'C': {
                const a = [next(), next(), next(), next(), next(), next()];
                lastCtrl = [ox + a[2], oy + a[3]]; lastQ = null;
                cubic(ox + a[0], oy + a[1], ox + a[2], oy + a[3], ox + a[4], oy + a[5]);
                break;
            }
            case 'S': {
                const a = [next(), next(), next(), next()];
                const c1: [number, number] = lastCtrl ? [2 * x - lastCtrl[0], 2 * y - lastCtrl[1]] : [x, y];
                lastCtrl = [ox + a[0], oy + a[1]]; lastQ = null;
                cubic(c1[0], c1[1], ox + a[0], oy + a[1], ox + a[2], oy + a[3]);
                break;
            }
            case 'Q': {
                const a = [next(), next(), next(), next()];
                lastQ = [ox + a[0], oy + a[1]]; lastCtrl = null;
                quad(ox + a[0], oy + a[1], ox + a[2], oy + a[3]);
                break;
            }
            case 'T': {
                const a = [next(), next()];
                const c: [number, number] = lastQ ? [2 * x - lastQ[0], 2 * y - lastQ[1]] : [x, y];
                lastQ = c; lastCtrl = null;
                quad(c[0], c[1], ox + a[0], oy + a[1]);
                break;
            }
            case 'A': {
                const a = [next(), next(), next(), next(), next(), next(), next()];
                arc(a[0], a[1], a[2], a[3], a[4], ox + a[5], oy + a[6]);
                lastCtrl = lastQ = null;
                break;
            }
            default: i++;     // unknown command: skip a number
        }
    }
    close();
    return out;
}

function ellipse(cx: number, cy: number, rx: number, ry: number, tol: number): Contour {
    const n = segmentsFor(2 * Math.PI * Math.max(rx, ry), tol);
    return Array.from({ length: n }, (_, k) => [cx + rx * Math.cos((2 * Math.PI * k) / n), cy + ry * Math.sin((2 * Math.PI * k) / n)] as [number, number]);
}

/** One parsed element: tag name, attributes, and whether it closes itself / is a closing tag. */
interface Tag { name: string; attrs: Record<string, string>; close: boolean; self: boolean }

function tags(svg: string): Tag[] {
    const out: Tag[] = [];
    const clean = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    for (const [, close, name, body, self] of clean.matchAll(/<(\/?)([a-zA-Z][\w:.-]*)([^>]*?)(\/?)>/g)) {
        const attrs: Record<string, string> = {};
        for (const [, k, , v1, v2] of body.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[k] = v1 ?? v2 ?? '';
        out.push({ name: name.toLowerCase().replace(/^svg:/, ''), attrs, close: close === '/', self: self === '/' });
    }
    return out;
}

/** The drawing's box: the viewBox, else width/height, else the shapes' own bounds. */
function viewBox(root: Tag | undefined): [number, number, number, number] | null {
    const vb = root?.attrs.viewBox ? nums(root.attrs.viewBox) : [];
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) return [vb[0], vb[1], vb[2], vb[3]];
    const w = parseFloat(root?.attrs.width ?? ''), h = parseFloat(root?.attrs.height ?? '');
    return w > 0 && h > 0 ? [0, 0, w, h] : null;
}

/** Style lookup: a presentation attribute or the same property in `style`. */
function prop(t: Tag, key: string): string | undefined {
    const m = t.attrs.style?.match(new RegExp(`(?:^|;)\\s*${key}\\s*:\\s*([^;]+)`));
    return (m?.[1] ?? t.attrs[key])?.trim();
}

/** The result of reading an SVG. */
export interface SvgArt {
    shapes: ArtShape[];
    /** The drawing's width / height (for the default artwork width). */
    aspect: number;
    notes: string[];
}

/**
 * Read an SVG's filled shapes as artwork. The artwork spans 0..100 across the drawing's width (its viewBox, or the
 * shapes' bounds when it has none). Throws an Error in plain words when nothing fillable is found.
 */
export function readSvg(svg: string, name = 'SVG'): SvgArt {
    const all = tags(svg);
    const root = all.find((t) => t.name === 'svg' && !t.close);
    if (!root) throw new Error('this file is not an SVG');
    const notes = new Set<string>();
    const raw: { region: Contour[]; name: string }[] = [];
    const stack: Mat[] = [IDENT];
    const hidden: boolean[] = [false];
    let skipDepth = 0;           // inside <defs>, <clipPath>, <mask>, <symbol>, <style>
    const box = viewBox(root);
    const tol = (box ? box[2] : 100) * TOLERANCE;
    for (const t of all) {
        const top = stack[stack.length - 1];
        if (['defs', 'clippath', 'mask', 'symbol', 'style', 'metadata', 'title', 'desc', 'pattern', 'lineargradient', 'radialgradient'].includes(t.name)) {
            if (t.self) continue;
            skipDepth += t.close ? -1 : 1;
            continue;
        }
        if (skipDepth > 0) continue;
        if (t.name === 'g' || t.name === 'a' || (t.name === 'svg' && t !== root)) {
            if (t.close) { if (stack.length > 1) { stack.pop(); hidden.pop(); } }
            else if (!t.self) {
                stack.push(mul(top, parseTransform(t.attrs.transform)));
                hidden.push(hidden[hidden.length - 1] || prop(t, 'display') === 'none' || prop(t, 'fill') === 'none');
            }
            continue;
        }
        if (t.close) continue;
        if (t.name === 'text' || t.name === 'image' || t.name === 'use' || t.name === 'line') {
            notes.add(`<${t.name}> is not read (convert it to a filled path)`);
            continue;
        }
        const fill = prop(t, 'fill');
        if (hidden[hidden.length - 1] && fill === undefined) continue;
        if (fill === 'none' || prop(t, 'display') === 'none') {
            if (prop(t, 'stroke') && prop(t, 'stroke') !== 'none') notes.add('stroked outlines are not read (convert strokes to filled paths)');
            continue;
        }
        const m = mul(top, parseTransform(t.attrs.transform));
        const a = (k: string): number => parseFloat(t.attrs[k] ?? '0') || 0;
        let contours: Contour[] = [];
        switch (t.name) {
            case 'path': contours = pathContours(t.attrs.d ?? '', tol); break;
            case 'polygon': case 'polyline': {
                const v = nums(t.attrs.points ?? '');
                const c: Contour = [];
                for (let k = 0; k + 1 < v.length; k += 2) c.push([v[k], v[k + 1]]);
                if (c.length >= 3) contours = [c];
                break;
            }
            case 'rect': {
                const x = a('x'), y = a('y'), w = a('width'), h = a('height');
                // TODO: rounded corners (rx/ry) are drawn square.
                if (w > 0 && h > 0) contours = [[[x, y], [x + w, y], [x + w, y + h], [x, y + h]]];
                break;
            }
            case 'circle': if (a('r') > 0) contours = [ellipse(a('cx'), a('cy'), a('r'), a('r'), tol)]; break;
            case 'ellipse': if (a('rx') > 0 && a('ry') > 0) contours = [ellipse(a('cx'), a('cy'), a('rx'), a('ry'), tol)]; break;
            default: continue;
        }
        if (contours.length) raw.push({ region: contours.map((c) => c.map(([x, y]) => apply(m, x, y))), name: t.attrs.id ?? t.name });
    }
    if (!raw.length) throw new Error('the SVG has no filled shapes (paths, polygons, rectangles, circles)');
    // Normalise: 0..100 across the drawing's width.
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const { region } of raw) for (const c of region) for (const [x, y] of c) {
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    const [bx, by, bw, bh] = box ?? [x0, y0, x1 - x0, y1 - y0];
    const k = 100 / (bw || 1);
    const regions: Region[] = raw.map(({ region }) => region.map((c) => c.map(([x, y]) => [(x - bx) * k, (y - by) * k] as [number, number])));
    return { shapes: [{ name, regions, strokes: [] }], aspect: bw / (bh || 1), notes: [...notes] };
}
