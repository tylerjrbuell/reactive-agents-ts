<script lang="ts">
  /**
   * One icon by string id, drawn as inline SVG stroked with `currentColor`. The id resolves through
   * the `icons` prop, then the registry in context (`setIconRegistry`), then the built-in set.
   * An unknown id renders nothing. Always `aria-hidden`: the control around it carries the name.
   */
  import { getIconRegistry, iconMarkup, type IconRegistry } from "./icons.js";

  interface Props {
    /** The icon id. */
    name: string;
    /** Pixel size (square). */
    size?: number;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    class?: string;
  }

  const { name, size = 14, icons, class: className = "" }: Props = $props();
  const inherited = getIconRegistry();
  const markup = $derived(iconMarkup(name, icons, inherited));
</script>

{#if markup !== undefined}
  <svg class="ra-icon {className}" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-ra-icon={name}>{@html markup}</svg>
{/if}

<style>
  .ra-icon {
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
</style>
