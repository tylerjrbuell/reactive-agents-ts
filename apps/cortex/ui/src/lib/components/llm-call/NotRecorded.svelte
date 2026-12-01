<script lang="ts">
  /** The one "this trace did not record it" line: old and partial traces render this, never an error. */
  interface Props { what?: string }
  const { what = "This" }: Props = $props();
</script>

<p class="nr">{what} was not recorded in this trace.</p>

<style>
  .nr { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
</style>
