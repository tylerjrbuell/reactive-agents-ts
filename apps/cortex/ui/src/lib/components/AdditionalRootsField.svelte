<script lang="ts">
  /**
   * "Extra directories" editor: folders the agent may use beside its workspace, each
   * Read only or Read and write (`.withTools({ additionalRoots })`). Wider access is an
   * explicit per-agent opt-in: nothing is granted unless listed here, and a writable
   * folder carries a visible warning badge. A path is kept as typed (`~/Downloads` is
   * fine; the framework expands it). List logic lives in `$lib/additional-roots.ts`.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import WorkspaceBrowser from "$lib/components/WorkspaceBrowser.svelte";
  import {
    accessLabel,
    accessOf,
    addRoot,
    isRootListed,
    removeRoot,
    rootIssues,
    setRootAccess,
    type ExtraRoot,
    type RootAccess,
  } from "$lib/additional-roots.js";

  interface Props {
    id: string;
    roots: readonly ExtraRoot[];
    onChange: (next: ExtraRoot[]) => void;
  }
  let { id, roots, onChange }: Props = $props();

  let draft = $state("");
  let draftAccess = $state<RootAccess>("read");
  let browsing = $state(false);

  const issues = $derived(rootIssues(roots));
  // Add ignores a path that is already listed; say so instead of doing nothing.
  const alreadyListed = $derived(isRootListed(roots, draft));
  const accessOptions = [
    { value: "read", label: accessLabel("read"), description: "List and read files" },
    { value: "read-write", label: accessLabel("read-write"), description: "Also create, edit and delete" },
  ];

  function add(path = draft, access = draftAccess) {
    const next = addRoot(roots, path, access);
    if (next.length === roots.length) return;
    onChange(next);
    draft = "";
    browsing = false;
  }
</script>

<div class="roots">
  {#if roots.length > 0}
    <ul class="roots-list" aria-label="Extra directories">
      {#each roots as root, i (`${i}:${root.path}`)}
        {@const problems = issues.filter((x) => x.index === i)}
        <li class="roots-row">
          <span class="roots-path cx-mono" use:tooltip={root.path}>{root.path || "(empty)"}</span>
          <Select
            id={`${id}-access-${i}`}
            class="roots-access"
            aria-label={`Access for ${root.path}`}
            value={accessOf(root)}
            options={accessOptions}
            onchange={(v) => onChange(setRootAccess(roots, i, v === "read-write" ? "read-write" : "read"))}
          />
          {#if accessOf(root) === "read-write"}<Badge tone="warn">Can change files</Badge>{/if}
          <IconButton icon="x" size="sm" label={`Remove ${root.path}`} onclick={() => onChange(removeRoot(roots, i))} />
          {#each problems as p (p.message)}<p class="roots-problem" role="alert">{p.message}</p>{/each}
        </li>
      {/each}
    </ul>
  {/if}
  <div class="roots-add">
    <input
      {id}
      type="text"
      class="cx-control cx-mono roots-input"
      placeholder="/absolute/path or ~/folder"
      aria-label="Extra directory path"
      bind:value={draft}
      onkeydown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
    />
    <Select
      id={`${id}-draft-access`}
      class="roots-access"
      aria-label="Access for the new directory"
      value={draftAccess}
      options={accessOptions}
      onchange={(v) => (draftAccess = v === "read-write" ? "read-write" : "read")}
    />
    <Button size="sm" icon={browsing ? "x" : "folder"} aria-expanded={browsing} onclick={() => (browsing = !browsing)}>{browsing ? "Close" : "Browse"}</Button>
    <Button size="sm" onclick={() => add()}>Add</Button>
  </div>
  {#if alreadyListed}<p class="roots-problem" role="status">{draft.trim()} is already listed.</p>{/if}
  {#if browsing}
    <div class="roots-browser">
      <WorkspaceBrowser current="" onUse={(p) => add(p, draftAccess)} onCancel={() => (browsing = false)} />
    </div>
  {/if}
</div>

<style>
  .roots { display: grid; gap: 6px; }
  .roots-list { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
  .roots-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .roots-path { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--cortex-t-sm); }
  .roots-problem { flex-basis: 100%; margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  .roots-add { display: flex; align-items: center; gap: 6px; }
  .roots-input { min-width: 0; flex: 1; }
  .roots-browser { padding-top: 4px; }
  :global(.roots-access) { width: 11rem; }
</style>
