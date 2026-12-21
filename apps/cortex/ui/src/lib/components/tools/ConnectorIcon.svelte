<script lang="ts">
  /**
   * Crisp monochrome inline SVG marks for the 8 curated Connector Gallery presets.
   * Zero external network requests, zero emoji, inherits `currentColor`.
   */
  interface Props {
    id: string;
    size?: number;
  }
  const { id, size = 18 }: Props = $props();
</script>

<svg
  class="cg-brand-svg"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.75"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  focusable="false"
>
  {#if id === "github"}
    <path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />
  {:else if id === "slack"}
    <path d="M14.5 10c-.83 0-1.5-.67-1.5-1.5v-5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5v5c0 .83-.67 1.5-1.5 1.5z" />
    <path d="M20.5 10H19V8.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z" />
    <path d="M9.5 14c.83 0 1.5.67 1.5 1.5v5c0 .83-.67 1.5-1.5 1.5S8 21.33 8 20.5v-5c0-.83.67-1.5 1.5-1.5z" />
    <path d="M3.5 14H5v1.5c0 .83-.67 1.5-1.5 1.5S2 16.33 2 15.5 2.67 14 3.5 14z" />
    <path d="M14 14.5c0-.83.67-1.5 1.5-1.5h5c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5h-5c-.83 0-1.5-.67-1.5-1.5z" />
    <path d="M15.5 19H14v1.5c0 .83.67 1.5 1.5 1.5s1.5-.67 1.5-1.5-.67-1.5-1.5-1.5z" />
    <path d="M10 9.5C10 8.67 9.33 8 8.5 8h-5C2.67 8 2 8.67 2 9.5S2.67 11 3.5 11h5c.83 0 1.5-.67 1.5-1.5z" />
    <path d="M8.5 5H10V3.5C10 2.67 9.33 2 8.5 2S7 2.67 7 3.5 7.67 5 8.5 5z" />
  {:else if id === "linear"}
    <circle cx="12" cy="12" r="9" />
    <path d="M5.5 14.5 9.5 18.5" />
    <path d="M4.2 10.6 13.4 19.8" />
    <path d="M6.4 6.4 17.6 17.6" />
  {:else if id === "notion"}
    <rect x="4" y="3.5" width="16" height="17" rx="2.5" />
    <path d="M9 16V8l6 8V8" />
  {:else if id === "google"}
    <path d="M20.5 12.2c0-.6-.1-1.2-.2-1.7H12v3.4h4.8c-.2 1.1-.8 2-1.8 2.6v2.2h2.9c1.7-1.6 2.6-3.9 2.6-6.5z" />
    <path d="M12 21c2.4 0 4.4-.8 5.9-2.1l-2.9-2.2c-.8.5-1.8.9-3 .9-2.3 0-4.3-1.6-5-3.7H4v2.3A9 9 0 0 0 12 21z" />
    <path d="M7 13.9a5.4 5.4 0 0 1 0-3.8V7.8H4a9 9 0 0 0 0 8.4l3-2.3z" />
    <path d="M12 6.4c1.3 0 2.5.5 3.4 1.3l2.6-2.6A9 9 0 0 0 4 7.8l3 2.3c.7-2.1 2.7-3.7 5-3.7z" />
  {:else if id === "discord"}
    <path d="M8.5 15.5c-1.8-.4-3.1-1.2-4-2.2.3-3.4 1.1-6.2 2.4-8.3 1.4-.7 2.8-1 4.1-1l.5 1.1c.5-.1 1-.1 1.5 0L13.5 4c1.3 0 2.7.3 4.1 1 1.3 2.1 2.1 4.9 2.4 8.3-.9 1-2.2 1.8-4 2.2l-.9-1.5c.6-.2 1.1-.5 1.6-.8" />
    <path d="M7.3 13.2c.5.3 1 .6 1.6.8l-.9 1.5" />
    <circle cx="9.5" cy="11.5" r="1" />
    <circle cx="14.5" cy="11.5" r="1" />
  {:else if id === "playwright"}
    <rect x="3" y="4" width="18" height="14" rx="2" />
    <path d="M8 21h8" />
    <path d="M12 18v3" />
    <path d="m10 9 4 2-4 2V9z" />
  {:else if id === "umami"}
    <path d="M4 19V5" />
    <path d="M4 19h16" />
    <path d="M8 15v-3" />
    <path d="M12 15V9" />
    <path d="M16 15v-5" />
    <path d="M20 15V7" />
  {:else}
    <rect x="4" y="4" width="16" height="16" rx="3" />
    <path d="M9 12h6" />
  {/if}
</svg>

<style>
  .cg-brand-svg { flex: none; display: block; }
</style>
