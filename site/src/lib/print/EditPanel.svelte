<script lang="ts" module>
    import type { LoadedModel, PreviewPart } from './model';

    /** What the edit panel reports to the page after a geometry change. */
    export interface EditInfo {
        /** Any part's geometry was changed from the loaded mesh. */
        dirty: boolean;
        /** The parts (mutated in place) to serialise for slicing. */
        parts: PreviewPart[];
    }
</script>

<script lang="ts">
    import { regionAround, type PaintMode, type RegionCache } from './paintregion';
    import { planeOf, flattenGap, notFlatReason, type FlattenDirection } from './meshops';
    import {
        editCut,
        editPushPull,
        editRemove,
        editSplit,
        editTransform,
        tooling,
    } from './manifold-client';

    interface Props {
        model: LoadedModel | null;
        /** Edit mode on/off (the preview picks on tap while true). */
        active?: boolean;
        /** Highlight the current selection in the preview. */
        onselect?: (part: PreviewPart, tris: Set<number>) => void;
        /** A part's mesh was replaced — the page swaps its buffers and rebuilds the preview mesh. */
        onapply?: (oldPart: PreviewPart, newPart: PreviewPart) => void;
        onedit?: (info: EditInfo) => void;
    }
    let { model, active = $bindable(false), onselect, onapply, onedit }: Props = $props();

    type EditMode = PaintMode;
    const MODES: EditMode[] = ['region', 'face', 'part', 'fill', 'brush'];

    let mode = $state<EditMode>('region');
    let crease = $state(30);
    let brushRadius = $state(10);
    let dist = $state(1); // push/pull distance (mm)
    let busy = $state(false);
    let error = $state('');
    let note = $state(''); // result of the last flatten (the distance it moved)

    let part = $state<PreviewPart | null>(null); // the selected part
    let tris = $state<Set<number>>(new Set()); // selected triangle indices
    const edited = new Set<PreviewPart>(); // parts whose geometry changed
    /** Edge maps per part, shared by tap selection and flatten; dropped when a part's geometry changes. */
    let caches = new WeakMap<PreviewPart, RegionCache>();
    function cacheFor(p: PreviewPart): RegionCache {
        let c = caches.get(p);
        if (!c) caches.set(p, (c = {}));
        return c;
    }

    /** Triangle indices for a part (synthesise 0,1,2… when the mesh is non-indexed). */
    function indicesOf(p: PreviewPart): Uint32Array {
        return p.indices ?? Uint32Array.from({ length: p.positions.length / 3 }, (_, i) => i);
    }

    /** Called by the page when the preview is tapped in edit mode. Selects the region around the tap. */
    export function pick(p: PreviewPart, face: number): void {
        const indices = indicesOf(p);
        tris = regionTris({ positions: p.positions, indices }, face, cacheFor(p));
        part = p;
        onselect?.(p, tris);
        error = '';
        note = '';
    }

    function regionTris(mesh: { positions: Float32Array; indices: Uint32Array }, seed: number, cache: RegionCache): Set<number> {
        // mode/crease/brush drive the spread identically to the colour picker (shared code in paintregion.ts)
        return regionAround(mesh, seed, mode, crease, cache, undefined, brushRadius);
    }

    const canEdit = $derived(!!part && tris.size > 0);

    /** Swap a part's mesh buffers in place and tell the page to rebuild the preview mesh + re-pick nothing. */
    function applyMesh(p: PreviewPart, m: { positions: Float32Array; indices: Uint32Array }): void {
        const next: PreviewPart = { ...p, positions: m.positions, indices: m.indices, normals: undefined };
        // mutate in place so model.parts (shared with the page) sees it
        p.positions = m.positions;
        p.indices = m.indices;
        p.normals = undefined;
        caches.delete(p); // new triangles: the old edge map is stale
        edited.add(p);
        onapply?.(p, p);
        void next;
        part = p;
        tris = new Set();
        onselect?.(p, tris);
        onedit?.({ dirty: edited.size > 0, parts: [...edited] });
    }

    async function run(fn: () => Promise<{ positions: Float32Array; indices: Uint32Array }> | { positions: Float32Array; indices: Uint32Array }): Promise<void> {
        if (!part || busy) return;
        busy = true;
        error = '';
        try {
            const out = await fn();
            applyMesh(part, out);
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        } finally {
            busy = false;
        }
    }

    function pushPullBy(d: number): void {
        if (!canEdit || !part) return;
        const indices = indicesOf(part);
        note = '';
        void run(() => editPushPull({ positions: part!.positions, indices }, tris, d));
    }

    /** Push/pull the selection flush with the nearest flat surface beyond it, in `direction`: `down` flattens a
     * raised border onto its background, `up` fills a recess to the surrounding level. See meshops.flattenGap. */
    function flatten(direction: FlattenDirection): void {
        if (!canEdit || !part) return;
        const p = part;
        const mesh = { positions: p.positions, indices: indicesOf(p) };
        // A selection with no single facing direction has a zero plane normal: say so, rather than
        // "no flat surface below", which blames the target instead of the selection.
        const problem = notFlatReason(planeOf(mesh, tris));
        if (problem) {
            error = problem;
            note = '';
            return;
        }
        const gap = flattenGap(mesh, tris, { direction, cache: cacheFor(p) });
        if (gap === null) {
            error = `no flat surface ${direction === 'up' ? 'above' : 'below'} the selection to flatten to — enter a distance instead`;
            return;
        }
        note = `Flattened ${direction} ${Math.abs(gap).toFixed(2)} mm`;
        void run(() => editPushPull(mesh, tris, gap));
    }

    /** Bore a cylinder down through the selection centre (a quick hole). */
    function boreHole(): void {
        if (!canEdit || !part) return;
        const p = part;
        const indices = indicesOf(p);
        const pl = planeOf({ positions: p.positions, indices }, tris);
        void run(async () => {
            const drill = await tooling('cylinder', [Math.max(1, Math.abs(dist)), 60], [pl.origin[0], pl.origin[1], pl.origin[2]]);
            return editCut({ positions: p.positions, indices }, drill);
        });
    }

    function scaleBy(f: number): void {
        if (!part) return;
        const p = part;
        void run(() => editTransform({ positions: p.positions, indices: indicesOf(p) }, { scale: [f, f, f] }));
    }

    function removeSegment(): void {
        if (!canEdit || !part) return;
        const p = part;
        applyMesh(p, editRemove({ positions: p.positions, indices: indicesOf(p) }, tris));
    }

    function splitSegment(): void {
        if (!canEdit || !part) return;
        const p = part;
        const { rest } = editSplit({ positions: p.positions, indices: indicesOf(p) }, tris);
        applyMesh(p, rest); // keep the rest on this part (splitting a copy off is a later refinement)
    }

    /** Reset everything when the model changes. */
    $effect(() => {
        void model;
        part = null;
        tris = new Set();
        edited.clear();
        caches = new WeakMap();
        note = '';
    });
</script>

{#if model}
    <button type="button" class="ep-toggle" class:on={active} aria-pressed={active} onclick={() => (active = !active)}>
        Edit shape{active ? ' — done' : ''}
    </button>
{/if}
{#if active && model}
    <div class="ep">
        <div class="ep-row">
            <span class="pp-legend">Select</span>
            {#each MODES as m (m)}
                <button type="button" class="ep-chip" class:on={mode === m} onclick={() => (mode = m)}>{m}</button>
            {/each}
        </div>
        <label class="ep-slider">Sensitivity <input type="range" min="5" max="80" bind:value={crease} /> {crease}°</label>
        {#if mode === 'brush'}
            <label class="ep-slider">Brush <input type="range" min="2" max="40" bind:value={brushRadius} /> {brushRadius} mm</label>
        {/if}

        <div class="ep-sel">{canEdit ? `${tris.size} triangle(s) selected on ${part?.name ?? 'part'}` : 'Tap a flat surface to select it.'}</div>

        <div class="ep-row">
            <span class="pp-legend">Push / pull</span>
            <button type="button" class="ep-op" disabled={!canEdit || busy} onclick={() => pushPullBy(-Math.abs(dist))}>Push in</button>
            <input class="ep-num" type="number" step="0.5" bind:value={dist} aria-label="distance mm" /> mm
            <button type="button" class="ep-op" disabled={!canEdit || busy} onclick={() => pushPullBy(Math.abs(dist))}>Pull out</button>
            <button type="button" class="ep-op primary" disabled={!canEdit || busy} onclick={() => flatten('down')} title="Lower the selection flush with the surface below it (a raised border onto its background)">Flatten down</button>
            <button type="button" class="ep-op" disabled={!canEdit || busy} onclick={() => flatten('up')} title="Raise the selection flush with the surface above it (fill a recess)">Flatten up</button>
        </div>
        <div class="ep-row">
            <span class="pp-legend">More</span>
            <button type="button" class="ep-op" disabled={!canEdit || busy} onclick={boreHole}>Bore hole (r={Math.abs(dist)})</button>
            <button type="button" class="ep-op" disabled={!part || busy} onclick={() => scaleBy(1.1)}>Scale +10%</button>
            <button type="button" class="ep-op" disabled={!part || busy} onclick={() => scaleBy(1 / 1.1)}>Scale −10%</button>
            <button type="button" class="ep-op" disabled={!canEdit || busy} onclick={removeSegment}>Remove segment</button>
            <button type="button" class="ep-op" disabled={!canEdit || busy} onclick={splitSegment}>Split off</button>
        </div>

        {#if busy}<div class="pp-msg info">Working…</div>{/if}
        {#if error}<div class="pp-msg warn">{error}</div>{:else if note && !busy}<div class="pp-msg info">{note}</div>{/if}
    </div>
{/if}

<style>
    .ep-toggle {
        width: 100%; margin-top: var(--space-sm); padding: 10px; border: 1px solid var(--line);
        background: var(--surface-2); color: var(--ink); border-radius: var(--radius-sm);
        letter-spacing: 0.06em; text-transform: uppercase; font-size: 0.8rem; cursor: pointer;
    }
    .ep-toggle.on { border-color: var(--accent); color: var(--accent); }
    .ep { display: grid; gap: var(--space-sm); margin-top: var(--space-sm); }
    .ep-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-sm); }
    .ep-chip, .ep-op {
        border: 1px solid var(--line); background: var(--surface-2); color: var(--ink);
        border-radius: var(--radius-sm); padding: 4px 10px; font-size: 0.85rem; cursor: pointer;
    }
    .ep-chip.on { background: var(--accent); color: #000; border-color: var(--accent); }
    .ep-op.primary { border-color: var(--accent); color: var(--accent); }
    .ep-op:disabled { opacity: 0.4; cursor: default; }
    .ep-slider { display: flex; align-items: center; gap: var(--space-sm); font-size: 0.85rem; color: var(--ink-2); }
    .ep-num { width: 4.5rem; padding: 3px 6px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--ink); }
    .ep-sel { font-size: 0.85rem; color: var(--ink-2); }
</style>
