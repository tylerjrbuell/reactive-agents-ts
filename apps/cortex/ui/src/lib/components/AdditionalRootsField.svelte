<script lang="ts">
  /**
   * "Extra directories" editor: folders the agent may use beside its workspace, each
   * Read only or Read and write (`.withTools({ additionalRoots })`). Wider access is an
   * explicit per-agent opt-in: nothing is granted unless listed here, and a writable
   * folder carries a visible warning badge. A path is kept as typed (`~/Downloads` is
   * fine; the framework expands it). The list editor is the package's `ListField` (entries,
   * remove, add box, issues); this component supplies the entry row (path, access, warning badge),
   * the access picker and Browse. List logic lives in `$lib/additional-roots.ts` over ui-core.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import { ListField } from "@reactive-agents/svelte/components";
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

  /** Add `path` with the draft access; `false` (the list did not grow) keeps the typed text. */
  function add(path: string): boolean {
    const next = addRoot(roots, path, draftAccess);
    if (next.length === roots.length) return false;
    onChange(next);
    browsing = false;
    return true;
  }
</script>

<ListField
  {id}
  items={roots}
  text={(r) => r.path || "(empty)"}
  variant="rows"
  {issues}
  bind:draft
  labels={{ entry: "Extra directory path", placeholder: "/absolute/path or ~/folder", list: "Extra directories" }}
  onAdd={add}
  onRemove={(i) => onChange(removeRoot(roots, i))}
>
  {#snippet item({ item: root, index, text, remove })}
    <span class="roots-path cx-mono" use:tooltip={root.path}>{text}</span>
    <Select
      id={`${id}-access-${index}`}
      class="roots-access"
      aria-label={`Access for ${root.path}`}
      value={accessOf(root)}
      options={accessOptions}
      onchange={(v) => onChange(setRootAccess(roots, index, v === "read-write" ? "read-write" : "read"))}
    />
    {#if accessOf(root) === "read-write"}<Badge tone="warn">Can change files</Badge>{/if}
    <IconButton icon="x" size="sm" label={`Remove ${root.path}`} onclick={remove} />
  {/snippet}
  {#snippet draftExtras()}
    <Select
      id={`${id}-draft-access`}
      class="roots-access"
      aria-label="Access for the new directory"
      value={draftAccess}
      options={accessOptions}
      onchange={(v) => (draftAccess = v === "read-write" ? "read-write" : "read")}
    />
    <Button size="sm" icon={browsing ? "x" : "folder"} aria-expanded={browsing} onclick={() => (browsing = !browsing)}>{browsing ? "Close" : "Browse"}</Button>
  {/snippet}
  {#snippet below()}
    {#if alreadyListed}<p class="roots-problem" role="status">{draft.trim()} is already listed.</p>{/if}
    {#if browsing}
      <div class="roots-browser">
        <WorkspaceBrowser current="" onUse={(p) => { add(p); draft = ""; }} onCancel={() => (browsing = false)} />
      </div>
    {/if}
  {/snippet}
</ListField>

<style>
  .roots-path { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--cortex-t-sm); }
  .roots-problem { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  .roots-browser { padding-top: 4px; }
  :global(.roots-access) { width: 11rem; max-width: 100%; }
</style>
