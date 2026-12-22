<script lang="ts">
  /**
   * Cohesive bordered secondary link button for navigating to provider model
   * catalogs and model details across Settings (Defaults, Ollama endpoint,
   * and Providers). Matches `Button size="sm"` height (26px) and radius.
   */
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    href: string;
    label?: string;
    ariaLabel?: string;
  }

  const { href, label = "Models", ariaLabel }: Props = $props();
</script>

<a class="sm-link" {href} aria-label={ariaLabel ?? label} data-testid="settings-model-link">
  <Icon name="model" size="sm" />
  <span>{label}</span>
  <Icon name="chevron" size="sm" />
</a>

<style>
  .sm-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    height: 26px;
    padding: 0 8px;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    color: var(--cortex-text-2);
    text-decoration: none;
    transition:
      background-color var(--cortex-d-fast) ease,
      color var(--cortex-d-fast) ease,
      border-color var(--cortex-d-fast) ease;
  }
  .sm-link:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .sm-link:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
</style>
