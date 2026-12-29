<!--
  Make a box (print page, step 02): a storage box with a lid, separators and SVG artwork, built for printing.
  Copy a Boxsmith box exactly from its exported cut sheets (panels with finger joints, `sheets.ts`), or design one
  here: start from a Boxsmith project export or from scratch; add SVG artwork to any face (cut through or engraved);
  Build lays the pieces out on one-colour plates, and each plate opens in the print flow like a dropped file.
-->
<script lang="ts">
    import { manifold } from '../print/manifold-client';
    import { readBoxsmith } from './boxsmith';
    import { buildBox, type BuiltBox } from './build';
    import { strFromU8, unzipSync } from 'fflate';
    import { allFlatPlates3mf, assembled3mf, flatPlate3mf, flatPlateFileName, layOut, layOutFlat, plate3mf, plateFileName, type FlatPlate, type Plate } from './plates';
    import { assembleSheets, DEFAULT_KERF, flatPanels, readSheets, type SheetBox } from './sheets';
    import { defaultSpec, FACE_NAMES, specProblems, type BoxSpec, type FaceName } from './spec';
    import { readSvg } from './svgart';

    interface Props {
        /** Open a built plate in the print flow (the page's own file path). */
        onfile: (file: File) => void;
        disabled?: boolean;
    }
    let { onfile, disabled = false }: Props = $props();

    /** Face labels for people (inner faces are the liner behind the shell's cut-outs). */
    const FACE_LABEL: Record<FaceName, string> = {
        front: 'Front', back: 'Back', left: 'Left', right: 'Right', lid: 'Lid', base: 'Base',
        innerfront: 'Front, inner layer', innerback: 'Back, inner layer', innerleft: 'Left, inner layer',
        innerright: 'Right, inner layer', innerlid: 'Lid, inner plate', innerbase: 'Floor, inside'
    };

    let open = $state(false);
    let spec = $state<BoxSpec>(defaultSpec());
    let useGrid = $state(false);
    let grid = $state({ cols: 4, rows: 2, height: 20, wall: 1.6 });
    let importNotes = $state<string[]>([]);
    let error = $state('');
    let busy = $state(false);
    let built = $state<{ box: BuiltBox; plates: Plate[]; specTitle: string } | null>(null);
    let svgFace = $state<FaceName>('lid');
    let svgProcess = $state<'cut' | 'engrave'>('cut');
    let svgWidth = $state(60);
    let svgInput: HTMLInputElement | undefined = $state();

    const artFaces = $derived((Object.keys(spec.faces) as FaceName[]).filter((f) => spec.faces[f]));
    const problems = $derived(specProblems({ ...spec, grid: useGrid ? grid : null }));

    // ---- Exact copy from Boxsmith cut sheets --------------------------------------------------------------
    let sheetFiles = $state<{ name: string; text: string }[]>([]);
    let sheetTitle = $state('');
    let kerf = $state(DEFAULT_KERF);
    let copy = $state<{ box: SheetBox; plates: FlatPlate[]; notes: string[] } | null>(null);

    async function takeSheets(e: Event): Promise<void> {
        const input = e.currentTarget as HTMLInputElement;
        const list = [...(input.files ?? [])];
        input.value = '';
        if (!list.length) return;
        error = '';
        copy = null;
        const files: { name: string; text: string }[] = [];
        try {
            for (const f of list) {
                if (/\.zip$/i.test(f.name)) {
                    for (const [name, data] of Object.entries(unzipSync(new Uint8Array(await f.arrayBuffer())))) {
                        if (/\.svg$/i.test(name)) files.push({ name, text: strFromU8(data) });
                    }
                } else files.push({ name: f.name, text: await f.text() });
            }
            readSheets(files);     // fail now, in words, if these are not Boxsmith sheets
            sheetFiles = files;
            sheetTitle ||= list[0].name.replace(/\.(zip|svg)$/i, '').replace(/[-_ ]*(svg|sheets?)$/i, '');
        } catch (err) {
            error = `${list[0].name}: ${err instanceof Error ? err.message : String(err)}`;
        }
    }

    async function buildCopy(): Promise<void> {
        error = '';
        busy = true;
        copy = null;
        try {
            const mod = await manifold();
            const sheets = readSheets($state.snapshot(sheetFiles));
            sheets.title = sheetTitle.trim() || sheets.title;
            const box = assembleSheets(mod, sheets, kerf);
            const flat = flatPanels(mod, box, kerf);
            copy = { box, plates: layOutFlat(flat.pieces), notes: [...box.notes, ...flat.notes] };
        } catch (err) {
            error = `Could not build the copy: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
            busy = false;
        }
    }

    const safeName = (t: string): string => t.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'box';
    async function assembledFile(lift: number): Promise<File> {
        const box = copy!.box;
        return new File([await assembled3mf(box, lift)], `${safeName(box.title)} - assembled${lift ? ' open' : ''}.3mf`, { type: 'model/3mf' });
    }
    async function flatFile(p: FlatPlate, i: number): Promise<File> {
        return new File([await flatPlate3mf(p, copy!.box)], flatPlateFileName(copy!.box.title, p, i), { type: 'model/3mf' });
    }
    async function allPlatesFile(): Promise<File> {
        return new File([await allFlatPlates3mf(copy!.plates, copy!.box)], `${safeName(copy!.box.title)} - all plates.3mf`, { type: 'model/3mf' });
    }
    function save(f: File): void {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(f);
        a.download = f.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    }

    async function importBoxsmith(e: Event): Promise<void> {
        const f = (e.currentTarget as HTMLInputElement).files?.[0];
        (e.currentTarget as HTMLInputElement).value = '';
        if (!f) return;
        error = '';
        try {
            const { spec: s, warnings } = readBoxsmith(await f.text());
            spec = s;
            useGrid = !!s.grid;
            if (s.grid) grid = { ...s.grid };
            importNotes = warnings;
            built = null;
        } catch (err) {
            error = `${f.name}: ${err instanceof Error ? err.message : String(err)}`;
        }
    }

    async function addSvg(e: Event): Promise<void> {
        const f = (e.currentTarget as HTMLInputElement).files?.[0];
        (e.currentTarget as HTMLInputElement).value = '';
        if (!f) return;
        error = '';
        try {
            const art = readSvg(await f.text(), f.name.replace(/\.svg$/i, ''));
            spec.faces[svgFace] = { process: svgProcess, width: svgWidth, shapes: art.shapes };
            importNotes = [...importNotes, ...art.notes.map((n) => `${f.name}: ${n}`)];
            built = null;
        } catch (err) {
            error = `${f.name}: ${err instanceof Error ? err.message : String(err)}`;
        }
    }

    function removeArt(face: FaceName): void {
        delete spec.faces[face];
        spec.faces = { ...spec.faces };
        built = null;
    }

    async function build(): Promise<void> {
        error = '';
        busy = true;
        built = null;
        try {
            const s: BoxSpec = $state.snapshot({ ...spec, grid: useGrid ? grid : null }) as BoxSpec;
            const box = buildBox(await manifold(), s);
            built = { box, plates: layOut(box), specTitle: s.title };
        } catch (err) {
            error = `Could not build the box: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
            busy = false;
        }
    }

    async function plateFile(p: Plate, i: number): Promise<File> {
        const s = $state.snapshot(spec) as BoxSpec;
        return new File([await plate3mf(p, s)], plateFileName(s, p, i), { type: 'model/3mf' });
    }

    async function openPlate(p: Plate, i: number): Promise<void> {
        onfile(await plateFile(p, i));
    }

    async function download(p: Plate, i: number): Promise<void> {
        const f = await plateFile(p, i);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(f);
        a.download = f.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    }

    const mm = (v: number): string => `${v.toFixed(1)} mm`;
</script>

<button type="button" class="bx-toggle" class:on={open} aria-expanded={open} onclick={() => (open = !open)}>
    Make a box (lid, separators, SVG artwork)
</button>

{#if open}
    <div class="bx">
        <fieldset class="bx-art">
            <legend class="pp-legend">Copy a Boxsmith box exactly</legend>
            <label class="pp-field">
                <span>Boxsmith cut sheets (.zip or .svg)</span>
                <input class="pp-input" type="file" accept=".zip,.svg,application/zip,image/svg+xml" multiple {disabled} onchange={takeSheets} />
                <span class="pp-small pp-muted">In Boxsmith: Export files, then SVG · All sheets (.zip). Every panel is copied as cut, finger joints included, and printed flat.</span>
            </label>
            {#if sheetFiles.length}
                <div class="bx-grid3">
                    <label>Name<input class="pp-input" bind:value={sheetTitle} /></label>
                    <label>Laser kerf of the sheets (mm)<input class="pp-input" type="number" min="0" max="1" step="0.01" bind:value={kerf} /></label>
                </div>
                <button type="button" class="pp-btn primary wide" disabled={disabled || busy} onclick={buildCopy}>{busy ? 'Building…' : `Build the copy (${sheetFiles.length} sheet${sheetFiles.length > 1 ? 's' : ''})`}</button>
            {/if}
            {#if copy}
                <div class="pp-card bx-result" aria-live="polite">
                    <div>{copy.box.panels.length} panels · outside {copy.box.outside.map((v) => v.toFixed(1)).join(' x ')} mm (lid on)</div>
                    {#each copy.notes as n (n)}<div class="pp-small pp-muted">{n}</div>{/each}
                    <div class="pp-row">
                        <button type="button" class="pp-btn" {disabled} onclick={async () => onfile(await assembledFile(0))}>View the closed box</button>
                        <button type="button" class="pp-btn" {disabled} onclick={async () => onfile(await assembledFile(60))}>View it open</button>
                        <button type="button" class="pp-btn" onclick={async () => save(await assembledFile(0))}>Download assembled .3mf</button>
                    </div>
                    <span class="pp-small pp-muted">The assembled file is for looking at (panels in place, three colours); print the plates below.</span>
                    {#each copy.plates as p, i (i)}
                        <div class="bx-plate">
                            <span>Plate {i + 1} · {p.layer} wood · {p.pieces.map((x) => x.piece.name).join(', ')}</span>
                            <div class="pp-row">
                                <button type="button" class="pp-btn primary" {disabled} onclick={async () => onfile(await flatFile(p, i))}>Print this plate</button>
                                <button type="button" class="pp-btn" onclick={async () => save(await flatFile(p, i))}>Download .3mf</button>
                            </div>
                        </div>
                    {/each}
                    <button type="button" class="pp-btn wide" onclick={async () => save(await allPlatesFile())}>Download all {copy.plates.length} plates as one Bambu project</button>
                    <span class="pp-small pp-muted">Panels print face down: filament 1 is the wood colour, filament 2 the engraving (the first two layers only). Glue the finger joints; join split panels by their dovetails.</span>
                </div>
            {/if}
        </fieldset>

        <h3 class="pp-legend">Or design one here</h3>
        <label class="pp-field">
            <span>Start from a Boxsmith project</span>
            <input class="pp-input" type="file" accept=".json,application/json" {disabled} onchange={importBoxsmith} />
            <span class="pp-small pp-muted">In Boxsmith, export the project (a .json file). Share links can't be read here: open the link in Boxsmith first.</span>
        </label>

        <label class="pp-field"><span>Name</span><input class="pp-input" bind:value={spec.title} /></label>

        <fieldset class="bx-grid3">
            <legend class="pp-legend">Inside (mm)</legend>
            <label>Width<input class="pp-input" type="number" min="5" step="0.1" bind:value={spec.inside.w} /></label>
            <label>Depth<input class="pp-input" type="number" min="5" step="0.1" bind:value={spec.inside.d} /></label>
            <label>Height<input class="pp-input" type="number" min="5" step="0.1" bind:value={spec.inside.h} /></label>
        </fieldset>

        <label class="bx-check"><input type="checkbox" bind:checked={useGrid} /> Separators</label>
        {#if useGrid}
            <fieldset class="bx-grid3">
                <label>Columns<input class="pp-input" type="number" min="1" step="1" bind:value={grid.cols} /></label>
                <label>Rows<input class="pp-input" type="number" min="1" step="1" bind:value={grid.rows} /></label>
                <label>Height<input class="pp-input" type="number" min="1" step="0.5" bind:value={grid.height} /></label>
            </fieldset>
        {/if}

        <div class="bx-grid3">
            <label class="bx-check"><input type="checkbox" bind:checked={spec.doubleTop} /> Inner lid plate</label>
            <label class="bx-check"><input type="checkbox" bind:checked={spec.insert} /> Floor insert</label>
            <label>Shell covers<span class="bx-inline"><input class="pp-input" type="number" min="15" max="90" step="1"
                value={Math.round(spec.reveal * 100)} oninput={(e) => (spec.reveal = Number((e.currentTarget as HTMLInputElement).value) / 100)} />%</span></label>
        </div>

        <details class="bx-more">
            <summary>Walls, fit and colours</summary>
            <div class="bx-grid3">
                <label>Shell wall<input class="pp-input" type="number" min="0.4" step="0.1" bind:value={spec.shellWall} /></label>
                <label>Liner wall<input class="pp-input" type="number" min="0.4" step="0.1" bind:value={spec.linerWall} /></label>
                <label>Floor<input class="pp-input" type="number" min="0.4" step="0.1" bind:value={spec.floor} /></label>
                <label>Lid top<input class="pp-input" type="number" min="0.4" step="0.1" bind:value={spec.lidTop} /></label>
                <label>Plates<input class="pp-input" type="number" min="0.4" step="0.1" bind:value={spec.lidLinerThickness} /></label>
                <label>Engrave depth<input class="pp-input" type="number" min="0.2" step="0.1" bind:value={spec.engraveDepth} /></label>
                <label>Liner fit<input class="pp-input" type="number" min="0" step="0.05" bind:value={spec.clearance} /></label>
                <label>Lid fit<input class="pp-input" type="number" min="0" step="0.05" bind:value={spec.lidClearance} /></label>
                <span></span>
                <label>Outer colour<input class="bx-colour" type="color" bind:value={spec.colours.outer} /></label>
                <label>Inner colour<input class="bx-colour" type="color" bind:value={spec.colours.inner} /></label>
            </div>
        </details>

        <fieldset class="bx-art">
            <legend class="pp-legend">Artwork</legend>
            {#each artFaces as f (f)}
                {@const art = spec.faces[f]!}
                <div class="bx-art-row">
                    <span class="bx-art-face">{FACE_LABEL[f]}</span>
                    <span class="pp-small pp-muted">{art.shapes.map((s) => s.name).join(', ')}</span>
                    <select class="pp-select bx-small" bind:value={art.process} aria-label="How {FACE_LABEL[f]} artwork is made">
                        <option value="cut">cut through</option>
                        <option value="engrave">engraved</option>
                    </select>
                    <label class="bx-inline"><input class="pp-input bx-small" type="number" min="1" step="0.5" bind:value={art.width} aria-label="Artwork width, mm" />mm</label>
                    <button type="button" class="pp-btn" onclick={() => removeArt(f)} aria-label="Remove the {FACE_LABEL[f]} artwork">Remove</button>
                </div>
            {:else}
                <span class="pp-small pp-muted">No artwork yet.</span>
            {/each}
            <div class="bx-art-row">
                <select class="pp-select bx-small" bind:value={svgFace} aria-label="Face for the SVG">
                    {#each FACE_NAMES as f (f)}<option value={f}>{FACE_LABEL[f]}</option>{/each}
                </select>
                <select class="pp-select bx-small" bind:value={svgProcess} aria-label="Cut or engrave the SVG">
                    <option value="cut">cut through</option>
                    <option value="engrave">engraved</option>
                </select>
                <label class="bx-inline"><input class="pp-input bx-small" type="number" min="1" step="0.5" bind:value={svgWidth} aria-label="SVG width, mm" />mm</label>
                <button type="button" class="pp-btn" {disabled} onclick={() => svgInput?.click()}>Add SVG…</button>
                <input bind:this={svgInput} class="sr-only" type="file" accept=".svg,image/svg+xml" onchange={addSvg} />
            </div>
            <span class="pp-small pp-muted">Filled and stroked shapes are read (paths, polygons, lines, rectangles, circles); strokes print with round ends. Convert text to paths first. A cut needs the inner colour behind it to show; parts a cut leaves loose are left out.</span>
        </fieldset>

        {#each importNotes as n (n)}<div class="pp-msg warn">{n}</div>{/each}
        {#each problems as p (p)}<div class="pp-msg warn">{p}</div>{/each}
        {#if error}<div class="pp-msg err" role="alert">{error}</div>{/if}

        <button type="button" class="pp-btn primary wide" disabled={disabled || busy || problems.length > 0} onclick={build}>
            {busy ? 'Building…' : 'Build the box'}
        </button>

        {#if built}
            <div class="pp-card bx-result" aria-live="polite">
                <div>Outside {built.box.outside.map((v) => v.toFixed(1)).join(' x ')} mm (lid on)</div>
                {#each built.box.notes as n (n)}<div class="pp-small pp-muted">{n}</div>{/each}
                <ul class="bx-pieces">
                    {#each built.box.pieces as p (p.name)}
                        <li><span class="pp-sw" style:background={p.colour === 'outer' ? spec.colours.outer : spec.colours.inner}></span>
                            {p.name}: {p.size.map(mm).join(' x ')}</li>
                    {/each}
                </ul>
                {#each built.plates as p, i (i)}
                    <div class="bx-plate">
                        <span>Plate {i + 1} · {p.colour} colour · {p.pieces.map((x) => x.piece.name).join(', ')}</span>
                        {#if p.oversize}<span class="pp-small pp-warn-text">{p.oversize}</span>{/if}
                        <div class="pp-row">
                            <button type="button" class="pp-btn primary" {disabled} onclick={() => openPlate(p, i)}>Print this plate</button>
                            <button type="button" class="pp-btn" onclick={() => download(p, i)}>Download .3mf</button>
                        </div>
                    </div>
                {/each}
                <span class="pp-small pp-muted">Each plate is one colour and fits the full plate: map it to a spool on the left nozzle (the right one can't reach the plate's left edge).</span>
            </div>
        {/if}
    </div>
{/if}

<style>
    .bx-toggle {
        width: 100%; margin-top: var(--space-sm); padding: 10px; border: 1px solid var(--color-hair);
        background: var(--color-surface-3); color: var(--color-ink); letter-spacing: 0.06em; text-transform: uppercase;
        font-size: 0.8rem; cursor: pointer; min-height: 44px;
    }
    .bx-toggle.on { border-color: var(--color-accent); color: var(--color-accent); }
    .bx { display: grid; gap: var(--space-md, 12px); margin-top: var(--space-sm); }
    .bx-grid3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(6.5rem, 1fr)); gap: var(--space-sm); border: 0; padding: 0; margin: 0; }
    .bx-grid3 label { display: grid; gap: 4px; font-size: 0.8rem; color: var(--color-mute); }
    .bx-check { display: flex; align-items: center; gap: var(--space-sm); min-height: 44px; font-size: 0.9rem; }
    .bx-check input { width: 1.2rem; height: 1.2rem; }
    .bx-inline { display: inline-flex; align-items: center; gap: 4px; }
    .bx-more summary { cursor: pointer; min-height: 44px; display: flex; align-items: center; color: var(--color-mute); }
    .bx-colour { width: 100%; min-height: 44px; border: 1px solid var(--color-hair); background: var(--color-surface-3); }
    .bx-art { display: grid; gap: var(--space-sm); border: 1px solid var(--color-hair); padding: var(--space-sm); margin: 0; }
    .bx-art-row { display: flex; flex-wrap: wrap; gap: var(--space-sm); align-items: center; }
    .bx-art-face { min-width: 7rem; }
    .bx-small { width: auto; min-width: 5rem; }
    .bx-result { display: grid; gap: var(--space-sm); }
    .bx-pieces { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; font-size: 0.85rem; }
    .bx-pieces li { display: flex; align-items: center; gap: var(--space-sm); }
    .bx-plate { display: grid; gap: 6px; border-top: 1px solid var(--color-hair); padding-top: var(--space-sm); }
</style>
