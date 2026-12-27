<script lang="ts">
    /**
     * "Import from Thingiverse" on the print page (step 02). The user pastes a thing's link; the daemon reads
     * the thing through Thingiverse's API with the user's app token (a page cannot reach Thingiverse itself)
     * and lists its files; the chosen ones are downloaded through the daemon and handed to `onopen` as one File,
     * the same path a dropped file takes. Several STL / OBJ files are combined into one multi-part 3MF
     * (thingiverse.ts `combineMeshes`); a 3MF opens alone. The thing's licence and creator stay on show:
     * Creative Commons licences need attribution, and "Non-Commercial" ones forbid selling the prints.
     */
    import CodeBlock from '$lib/CodeBlock.svelte';
    import { DaemonError, type Daemon, type Health, type ThingFile, type ThingListing } from './daemon';
    import { combinedName, combineMeshes, isMeshName, parseThingRef, sizeText } from './thingiverse';

    interface Props {
        /** The connected daemon (null: not connected yet). */
        daemon: Daemon | null;
        health: Health | null;
        /** A print is being sent: opening another file must wait. */
        disabled?: boolean;
        /** Open a file in the print flow (the page's own drop handler). */
        onopen: (file: File) => void | Promise<void>;
    }

    let { daemon, health, disabled = false, onopen }: Props = $props();

    const supported = $derived(!!health?.capabilities.includes('thingiverse-import'));
    /** false: the daemon says it has no token (asked before the first request, so the steps show at once). */
    const noToken = $derived(health?.thingiverseToken === false);

    let link = $state('');
    let listing = $state<ThingListing | null>(null);
    let selected = $state<number[]>([]);
    let busy = $state('');
    let error = $state('');
    let tokenHelp = $state('');
    /** Guards against a listing / download that lands after another link was imported. */
    let serial = 0;

    const chosen = $derived(listing ? listing.files.filter((f) => selected.includes(f.id)) : []);
    /** Why the selection cannot open as it is ('' when it can). */
    const selectionProblem = $derived.by(() => {
        if (chosen.length < 2) return '';
        if (chosen.some((f) => !isMeshName(f.name))) return 'A 3MF opens on its own: choose it alone.';
        return '';
    });
    const tokenCommand = $derived(daemon ? `${daemon.command()} --thingiverse-token YOUR_APP_TOKEN` : '');

    function toggle(f: ThingFile): void {
        if (f.kind !== 'printable') return;
        selected = selected.includes(f.id) ? selected.filter((id) => id !== f.id) : [...selected, f.id];
    }

    function fail(e: unknown): void {
        if (e instanceof DaemonError && e.kind === 'thingiverse-token') {
            tokenHelp = e.message;
            error = '';
            return;
        }
        error = e instanceof Error ? e.message : String(e);
    }

    async function importLink(): Promise<void> {
        if (!daemon || busy) return;
        error = '';
        tokenHelp = '';
        if (parseThingRef(link) === null) {
            error = 'Paste a Thingiverse link, e.g. https://www.thingiverse.com/thing:5421631';
            return;
        }
        const mine = ++serial;
        busy = 'Asking Thingiverse for the files…';
        listing = null;
        selected = [];
        try {
            const got = await daemon.thingiverse(link.trim());
            if (mine !== serial) return;
            listing = got;
            const printable = got.files.filter((f) => f.kind === 'printable');
            // One printable file: pre-select it, so opening is one more tap.
            if (printable.length === 1) selected = [printable[0].id];
            if (!printable.length) {
                error = got.files.some((f) => f.kind === 'zip')
                    ? 'This thing has its files only in a .zip: download it from Thingiverse, unzip it and drop a file above.'
                    : 'This thing has no .stl, .3mf or .obj file to print.';
            }
        } catch (e) {
            if (mine === serial) fail(e);
        } finally {
            if (mine === serial) busy = '';
        }
    }

    async function openSelected(): Promise<void> {
        if (!daemon || !listing || !chosen.length || busy || selectionProblem) return;
        const mine = ++serial;
        const thing = listing.thing;
        const files = [...chosen];
        error = '';
        try {
            const got: { name: string; bytes: Uint8Array }[] = [];
            for (const [i, f] of files.entries()) {
                busy = files.length > 1 ? `Downloading ${f.name} (${i + 1} of ${files.length})…` : `Downloading ${f.name}…`;
                const { name, blob } = await daemon.thingiverseFile(thing.id, f.id, f.name);
                if (mine !== serial) return;
                got.push({ name, bytes: new Uint8Array(await blob.arrayBuffer()) });
            }
            let file: File;
            if (got.length === 1) {
                file = new File([got[0].bytes as BlobPart], got[0].name);
            } else {
                busy = `Putting ${got.length} parts on one plate…`;
                file = new File([await combineMeshes(got)], combinedName(thing.name, thing.id));
            }
            if (mine !== serial) return;
            busy = '';
            await onopen(file);
        } catch (e) {
            if (mine === serial) fail(e);
        } finally {
            if (mine === serial) busy = '';
        }
    }
</script>

<div class="tv" role="group" aria-labelledby="tv-title">
    <h3 class="tv-title" id="tv-title">Or import from Thingiverse</h3>
    {#if !daemon}
        <p class="pp-muted pp-small">Connect to beambam (step 01) first: it fetches the files from Thingiverse for this page.</p>
    {:else if !supported}
        <p class="pp-muted pp-small">This beambam ({health?.version || 'an older version'}) cannot import from Thingiverse: update it and restart the daemon.</p>
    {:else}
        <form class="tv-form" onsubmit={(e) => { e.preventDefault(); void importLink(); }}>
            <label class="pp-field">
                <span>Thingiverse link</span>
                <input class="pp-input" type="url" inputmode="url" autocomplete="off" spellcheck="false"
                       bind:value={link} placeholder="https://www.thingiverse.com/thing:5421631" disabled={disabled || !!busy} />
            </label>
            <button type="submit" class="pp-btn primary" disabled={disabled || !!busy || !link.trim()}>Import</button>
        </form>

        {#if (noToken && !listing) || tokenHelp}
            <div class="pp-msg info tv-token" role={tokenHelp ? 'alert' : undefined}>
                <p><strong>beambam needs your Thingiverse app token</strong> to read a thing's files (Thingiverse's API asks for one).</p>
                <ol class="tv-steps">
                    <li>Sign in at <a href="https://www.thingiverse.com/apps/create" target="_blank" rel="noopener noreferrer">thingiverse.com/apps/create</a>.</li>
                    <li>Choose <strong>Desktop app</strong>, give it a name (e.g. "beambam"), accept the terms and create it.</li>
                    <li>Copy its <strong>App Token</strong>.</li>
                    <li>Restart beambam with it (or put <code>BEAMBAM_THINGIVERSE_TOKEN=…</code> in <code>~/.x2d/.env</code>), then press Import again:</li>
                </ol>
                <CodeBlock code={tokenCommand} ariaLabel="Copy the start command with a Thingiverse token" />
                <p class="pp-small pp-muted">The token stays on the daemon's machine: beambam sends it only to api.thingiverse.com, never to this page.</p>
                {#if tokenHelp}<p class="pp-small pp-muted">{tokenHelp}</p>{/if}
            </div>
        {/if}

        {#if busy}<p class="pp-small pp-muted" aria-live="polite">{busy}</p>{/if}
        {#if error}<div class="pp-msg err" role="alert">{error}</div>{/if}

        {#if listing}
            <div class="tv-thing">
                {#if listing.thing.thumbnail}
                    <img class="tv-thumb lg" src={listing.thing.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
                {/if}
                <div class="tv-meta">
                    <a class="tv-name" href={listing.thing.url} target="_blank" rel="noopener noreferrer">{listing.thing.name}</a>
                    {#if listing.thing.creator}
                        <span class="pp-small">by {#if listing.thing.creatorUrl}<a href={listing.thing.creatorUrl} target="_blank" rel="noopener noreferrer">{listing.thing.creator}</a>{:else}{listing.thing.creator}{/if}</span>
                    {/if}
                    <span class="pp-small pp-muted">
                        Licence: {listing.thing.license || 'not stated'}{#if /creative commons/i.test(listing.thing.license)}{' · credit the creator when you share it'}{/if}{#if listing.thing.nonCommercial}{' · '}<strong class="pp-warn-text">non-commercial: do not sell the prints</strong>{/if}
                    </span>
                </div>
            </div>

            <ul class="tv-files" aria-label="Files of this thing">
                {#each listing.files as f (f.id)}
                    {@const on = selected.includes(f.id)}
                    <li>
                        <label class="tv-file" class:off={f.kind !== 'printable'} class:on>
                            <input type="checkbox" checked={on} disabled={f.kind !== 'printable' || disabled || !!busy}
                                   onchange={() => toggle(f)} />
                            {#if f.thumbnail}
                                <img class="tv-thumb" src={f.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
                            {:else}
                                <span class="tv-thumb none" aria-hidden="true"></span>
                            {/if}
                            <span class="tv-fname">{f.name}</span>
                            <span class="pp-small pp-muted tv-fsize">
                                {sizeText(f.size)}{#if f.kind === 'zip'}{' · zip: unzip it yourself'}{:else if f.kind === 'other'}{' · not a model'}{/if}
                            </span>
                        </label>
                    </li>
                {/each}
            </ul>

            {#if selectionProblem}<div class="pp-msg warn">{selectionProblem}</div>{/if}
            <div class="tv-actions">
                <button type="button" class="pp-btn primary" disabled={disabled || !!busy || !chosen.length || !!selectionProblem}
                        onclick={() => void openSelected()}>
                    {chosen.length > 1 ? `Open ${chosen.length} files as one plate` : chosen.length ? 'Open this file' : 'Tick a file to open'}
                </button>
                {#if chosen.length > 1 && !selectionProblem}
                    <span class="pp-small pp-muted">They are laid out side by side on one plate; preview and edit them next.</span>
                {/if}
            </div>
        {/if}
    {/if}
</div>

<style>
    .tv { margin-top: var(--space-lg); display: grid; gap: var(--space-md); min-width: 0; }
    .tv-title { margin: 0; font-size: var(--text-sm); font-weight: 600; letter-spacing: 0.02em; }
    .tv-form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-sm); align-items: end; }
    .tv-token { display: grid; gap: var(--space-sm); }
    .tv-token p { margin: 0; }
    .tv-steps { margin: 0; padding-left: 1.2rem; display: grid; gap: var(--space-xs); overflow-wrap: anywhere; }
    .tv-thing { display: flex; gap: var(--space-md); align-items: flex-start; min-width: 0; }
    .tv-meta { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
    .tv-name { font-weight: 600; color: var(--color-accent); }
    .tv-files { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--space-xs); }
    .tv-file {
        display: grid; grid-template-columns: 24px 48px minmax(0, 1fr) auto; align-items: center;
        gap: var(--space-sm) var(--space-md); min-height: 56px; padding: var(--space-xs) var(--space-sm);
        border: 1px solid var(--color-hair); background: var(--color-surface-3); cursor: pointer;
    }
    .tv-file.on { border-color: var(--color-accent); }
    .tv-file.off { cursor: default; opacity: 0.6; }
    .tv-file input { width: 24px; height: 24px; accent-color: var(--color-accent); margin: 0; }
    .tv-thumb { width: 48px; height: 48px; object-fit: cover; background: var(--color-surface); border: 1px solid var(--color-hair); }
    .tv-thumb.lg { width: 72px; height: 72px; flex-shrink: 0; }
    .tv-thumb.none { display: block; }
    .tv-fname { font-family: var(--font-mono); font-size: var(--text-sm); overflow-wrap: anywhere; min-width: 0; }
    .tv-fsize { white-space: nowrap; }
    .tv-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm) var(--space-md); }
    @media (max-width: 480px) {
        .tv-form { grid-template-columns: 1fr; }
        .tv-file { grid-template-columns: 24px 40px minmax(0, 1fr); }
        .tv-thumb { width: 40px; height: 40px; }
        .tv-fsize { grid-column: 3; white-space: normal; }
    }
</style>
