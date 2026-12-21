<script lang="ts">
  /**
   * The expectations of an eval case as rows: a kind, its value, remove. Suggestions (tools the run
   * called) add a row in one click. Rows are plain text here; `expectationsOfRows` in
   * `lib/eval-cases.ts` turns them into the case's checks and says what is wrong.
   */
  import Select from "$lib/components/kit/Select.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import { KIND_VIEWS, describeExpectation, kindView, newRow, rowOfExpectation, type Expectation, type ExpectationKind, type ExpectationRow } from "$lib/eval-cases.js";

  interface Props {
    /** Prefix for element ids (two editors never share a page, but a drawer can sit over a page). */
    idBase: string;
    rows: readonly ExpectationRow[];
    onchange: (rows: readonly ExpectationRow[]) => void;
    /** One-click additions, hidden once added. */
    suggestions?: readonly Expectation[];
  }
  const { idBase, rows, onchange, suggestions = [] }: Props = $props();

  const kindOptions = KIND_VIEWS.map((k) => ({ value: k.kind, label: k.label }));
  const textKinds: ReadonlySet<ExpectationKind> = new Set(["includes", "excludes", "output-equals"]);

  const patch = (key: number, p: Partial<ExpectationRow>) => onchange(rows.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const unused = $derived(suggestions.filter((s) => !rows.some((r) => r.kind === s.kind && r.value === rowOfExpectation(s).value)));
</script>

<div class="ee" data-testid="expectations-editor">
  {#each rows as row, i (row.key)}
    <div class="row">
      <div class="kind">
        <Select id="{idBase}-kind-{i}" aria-label="Kind of expectation {i + 1}" value={row.kind} options={kindOptions} searchable={false} onchange={(v) => patch(row.key, { kind: v as ExpectationKind })} />
      </div>
      <div class="val">
        <Input
          id="{idBase}-value-{i}"
          aria-label="Value of expectation {i + 1}"
          mono={row.kind === "regex" || row.kind === "tool-called" || row.kind === "tool-not-called" || row.kind === "structured-output"}
          placeholder={kindView(row.kind).placeholder}
          autocomplete="off"
          value={row.value}
          oninput={(e) => patch(row.key, { value: e.currentTarget.value })}
        />
      </div>
      {#if textKinds.has(row.kind)}
        <Chip on={row.caseInsensitive} title="Ignore upper and lower case" onclick={() => patch(row.key, { caseInsensitive: !row.caseInsensitive })}>any case</Chip>
      {/if}
      <IconButton icon="trash" label="Remove expectation {i + 1}" onclick={() => onchange(rows.filter((r) => r.key !== row.key))} />
    </div>
  {/each}
  <div class="add">
    <Button size="sm" icon="plus" onclick={() => onchange([...rows, newRow()])}>Add expectation</Button>
    {#each unused as s (describeExpectation(s))}
      <Chip icon="plus" title="Add this expectation" onclick={() => onchange([...rows, rowOfExpectation(s)])}>{describeExpectation(s)}</Chip>
    {/each}
  </div>
</div>

<style>
  .ee { display: grid; gap: 8px; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .kind { flex: 0 0 200px; max-width: 100%; }
  /* The value keeps at least 140px: below that it wraps under the kind picker instead of shrinking to a sliver. */
  .val { flex: 1 1 140px; min-width: 0; }
  .add { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
</style>
