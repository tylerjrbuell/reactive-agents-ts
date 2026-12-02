<script lang="ts">
  /**
   * Renders untrusted markdown as sanitised HTML (browser only; the server and the first paint
   * show the raw text, so the height does not jump). Import it from the optional subpath
   * `@reactive-agents/svelte/markdown`, with `marked` and `dompurify` installed.
   *
   * SECURITY: sanitising is on and cannot be turned off here. See `renderMarkdown` for the policy
   * (no scripts, images, frames, forms or `class`/`style`/`on*` attributes; links only http(s),
   * mailto and in-page; external links open with `rel="noopener noreferrer nofollow"`). Pass
   * `render` only to swap the whole pipeline for your own sanitised one.
   *
   * Beyond the base markdown it adds callouts (`> [!NOTE]`), a language label on code blocks, heading
   * ids that match `outlineOf`, a copy button on each code block and an optional one for the whole
   * source. Display math (`$$...$$`) renders when you pass `math`. Copy results come back through
   * `onCopy` so the host decides how to tell the user (a toast, a live region).
   *
   * Hooks: `data-ra-markdown`, `data-ra-markdown-body` (the rendered HTML), `data-ra-code-copy`,
   * `data-ra-markdown-copy`. Colours: `--ra-md-*` (all optional; they default to the `--ra-*` base).
   */
  import { outlineOf } from "@reactive-agents/ui-core";
  import { getIconRegistry, iconMarkup, type IconRegistry } from "../components/icons.js";
  import { tooltip } from "../components/tooltip.js";
  import RaIcon from "../components/RaIcon.svelte";
  import { renderMarkdown, type MathRenderer } from "./render.js";
  import { decorateRendered } from "./decorate.js";

  /** Every visible string, so a host can translate it. */
  interface MarkdownLabels {
    copy: string;
    copyCodeLabel: string;
    copySourceLabel: string;
    copySourceTip: string;
  }
  const DEFAULT_LABELS: MarkdownLabels = {
    copy: "Copy",
    copyCodeLabel: "Copy code block",
    copySourceLabel: "Copy markdown source",
    copySourceTip: "Copy as Markdown",
  };

  interface Props {
    markdown: string;
    class?: string;
    /** Show a button that copies the whole markdown source. Default false. */
    showCopy?: boolean;
    /** Put a copy button on each code block. Default true. */
    codeCopy?: boolean;
    /** Give headings the ids `outlineOf` computes, so an outline can scroll to them. Default true. */
    headingIds?: boolean;
    /** Renders `$$...$$` display math (trusted output). Without it `$$` stays literal. */
    math?: MathRenderer;
    /** Replace the whole markdown-to-safe-HTML step (it must sanitise). Default: `renderMarkdown` with `math`. */
    render?: (markdown: string) => Promise<string>;
    /** Called after each render with the container, for host-specific touches (attributes and text only). */
    onrendered?: (root: HTMLElement) => void;
    /** Result of a copy: a code block or the whole source. */
    onCopy?: (result: { kind: "code" | "source"; ok: boolean }) => void;
    /** Icon registry for the copy icon (id `copy`). */
    icons?: IconRegistry | undefined;
    labels?: Partial<MarkdownLabels>;
  }
  const { markdown, class: className = "", showCopy = false, codeCopy = true, headingIds = true, math, render, onrendered, onCopy, icons, labels }: Props = $props();

  const L = $derived({ ...DEFAULT_LABELS, ...labels });
  const inherited = getIconRegistry();
  let html = $state("");
  let renderError = $state(false);
  let root = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const md = markdown;
    if (!md.trim()) {
      html = "";
      renderError = false;
      return;
    }
    let cancelled = false;
    renderError = false;
    void (async () => {
      try {
        const safe = await (render ? render(md) : renderMarkdown(md, math ? { math } : {}));
        if (!cancelled) html = safe;
      } catch {
        if (!cancelled) {
          renderError = true;
          html = "";
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  async function writeClipboard(text: string, kind: "code" | "source"): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      onCopy?.({ kind, ok: true });
    } catch {
      onCopy?.({ kind, ok: false });
    }
  }

  // Decorate and add per-block copy buttons after each render.
  $effect(() => {
    if (!root || !html) return;
    decorateRendered(root, headingIds ? outlineOf(markdown, { minEntries: 0 }) : []);
    if (codeCopy) {
      const copyIcon = iconMarkup("copy", icons, inherited);
      for (const pre of Array.from(root.querySelectorAll("pre"))) {
        const code = pre.querySelector("code");
        if (!code || pre.querySelector("[data-ra-code-copy]")) continue;
        const wrap = document.createElement("div");
        wrap.className = "ra-md-copy-wrap";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ra-md-copy";
        button.setAttribute("data-ra-code-copy", "");
        button.setAttribute("aria-label", L.copyCodeLabel);
        if (copyIcon !== undefined) {
          const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          icon.setAttribute("viewBox", "0 0 24 24");
          icon.setAttribute("width", "14");
          icon.setAttribute("height", "14");
          icon.setAttribute("aria-hidden", "true");
          icon.setAttribute("class", "ra-md-copy-icon");
          // Registry markup is static developer-supplied SVG (see icons.ts), never model text.
          icon.innerHTML = copyIcon;
          button.appendChild(icon);
        }
        const label = document.createElement("span");
        label.textContent = L.copy;
        button.appendChild(label);
        button.addEventListener("click", (e) => {
          e.preventDefault();
          void writeClipboard(code.innerText, "code");
        });
        wrap.appendChild(button);
        pre.style.position = "relative";
        pre.insertBefore(wrap, code);
      }
    }
    onrendered?.(root);
  });
</script>

<div class="ra-md {className}" data-ra-markdown>
  {#if showCopy && markdown.trim()}
    <div class="ra-md-source">
      <button type="button" class="ra-md-copy" data-ra-markdown-copy aria-label={L.copySourceLabel} use:tooltip={L.copySourceTip} onclick={() => void writeClipboard(markdown, "source")}>
        <RaIcon name="copy" {icons} />
        {L.copy}
      </button>
    </div>
  {/if}

  {#if html}
    <div bind:this={root} class="body" class:padded={showCopy} data-ra-markdown-body>{@html html}</div>
  {:else if renderError}
    <pre class="raw err">{markdown}</pre>
  {:else if markdown.trim()}
    <!-- Server render and first paint: the raw text in place (no flash, no height jump). -->
    <p class="raw">{markdown}</p>
  {/if}
</div>

<style>
  .ra-md { position: relative; min-width: 0; }
  .ra-md-source { position: absolute; top: 0; right: 0; z-index: 1; display: flex; align-items: flex-start; padding-top: 2px; }
  .body.padded { padding-right: 5rem; }
  .raw { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ra-fg-muted); }
  .raw.err { font-family: var(--ra-font-mono); font-size: var(--ra-text-xs); color: var(--ra-fg); line-height: 1.6; }

  .ra-md-copy,
  .body :global(.ra-md-copy) {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 24px;
    padding: 0 8px;
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    background: var(--ra-surface);
    color: var(--ra-fg-muted);
    font: 500 var(--ra-text-2xs, 11px) var(--ra-font);
    cursor: pointer;
  }
  .ra-md-copy:hover,
  .body :global(.ra-md-copy:hover) { color: var(--ra-fg); background: var(--ra-surface-raised); }
  .ra-md-copy:focus-visible,
  .body :global(.ra-md-copy:focus-visible) { outline: 2px solid var(--ra-focus); outline-offset: 2px; }
  .body :global(.ra-md-copy-wrap) { position: absolute; top: 4px; right: 4px; z-index: 1; display: flex; align-items: center; gap: 4px; }
  .body :global(.ra-md-copy-icon) { fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }

  /* Prose: sizes are relative to the host, headings in the interface face, machine values in mono. */
  .body :global(p) { margin: 0 0 0.7em; line-height: var(--ra-lh-read, 1.6); color: var(--ra-md-text, var(--ra-fg)); }
  .body :global(p:first-child) { margin-top: 0; }
  .body :global(p:last-child) { margin-bottom: 0; }
  .body :global(h1), .body :global(h2), .body :global(h3) {
    font-family: var(--ra-font);
    font-weight: 600;
    color: var(--ra-md-heading, var(--ra-fg));
    margin: 1.2em 0 0.45em;
    line-height: 1.25;
    font-size: 1.12em;
  }
  .body :global(h1) { font-size: 1.27em; }
  .body :global(h1:first-child), .body :global(h2:first-child), .body :global(h3:first-child) { margin-top: 0; }
  .body :global(h4), .body :global(h5), .body :global(h6) { font-weight: 600; color: var(--ra-md-heading, var(--ra-fg)); margin: 1em 0 0.35em; font-size: 1em; }
  .body :global(ul), .body :global(ol) { margin: 0.35rem 0 0.5rem; padding-left: 1.25rem; }
  /* A host's CSS reset (Tailwind preflight) sets list-style: none; restore markers, nested lists vary them. */
  .body :global(ul) { list-style: disc outside; }
  .body :global(ul ul) { list-style-type: circle; }
  .body :global(ul ul ul) { list-style-type: square; }
  .body :global(ol) { list-style: decimal outside; }
  .body :global(ol ol) { list-style-type: lower-alpha; }
  .body :global(ol ol ol) { list-style-type: lower-roman; }
  .body :global(li::marker) { color: var(--ra-fg-subtle); }
  .body :global(li) { margin: 0.2em 0; line-height: var(--ra-lh-read, 1.6); color: var(--ra-md-text, var(--ra-fg)); }
  .body :global(blockquote) {
    margin: 0.5rem 0;
    padding: 0.35rem 0 0.35rem 0.75rem;
    border-left: 3px solid var(--ra-md-blockquote-border, var(--ra-border-strong));
    color: var(--ra-md-blockquote, var(--ra-fg-muted));
    font-size: 0.85em;
  }
  .body :global(code) {
    font-family: var(--ra-font-mono);
    font-size: 0.85em;
    padding: 0.1em 0.35em;
    border-radius: 4px;
    background: var(--ra-md-code-bg, var(--ra-accent-tint));
    color: var(--ra-md-code-fg, var(--ra-accent));
  }
  .body :global(pre) {
    margin: 0.5em 0 0.8em;
    padding: 10px 12px;
    border-radius: var(--ra-radius);
    background: var(--ra-md-pre-bg, var(--ra-surface-raised));
    border: 1px solid var(--ra-md-pre-border, var(--ra-border));
    overflow-x: auto;
    max-height: min(50vh, 24rem);
  }
  .body :global(pre code) { padding: 0; border: 0; background: transparent; color: var(--ra-md-pre-fg, var(--ra-fg)); font-size: max(11px, 0.8em); line-height: 1.45; }
  .body :global(a) { color: var(--ra-md-link, var(--ra-accent)); text-decoration: underline; text-underline-offset: 2px; }
  .body :global(a:hover) { color: var(--ra-md-link-hover, var(--ra-fg)); }
  .body :global(hr) { margin: 0.75rem 0; border: 0; border-top: 1px solid var(--ra-md-hr, var(--ra-border)); }
  /* A wide table scrolls inside the block instead of pushing the page wider. */
  .body :global(table) { display: block; width: max-content; max-width: 100%; overflow-x: auto; border-collapse: collapse; font-size: max(11px, 0.87em); margin: 0.3em 0 0.8em; }
  .body :global(th), .body :global(td) { padding: 6px 18px 6px 0; text-align: left; }
  .body :global(td) { border-bottom: 1px solid var(--ra-md-table-border, var(--ra-border)); color: var(--ra-md-text, var(--ra-fg)); font-variant-numeric: tabular-nums; }
  .body :global(th) { border-bottom: 1px solid var(--ra-border-strong); color: var(--ra-md-th-text, var(--ra-fg-muted)); font-weight: 600; }

  /* Code block language label (set by decorateRendered); the copy button sits at the opposite corner. */
  .body :global(pre[data-lang]) { padding-top: 26px; }
  .body :global(pre[data-lang]::before) { content: attr(data-lang); position: absolute; top: 5px; left: 12px; font: 500 var(--ra-text-2xs, 11px) var(--ra-font-mono); color: var(--ra-fg-subtle); }
  /* Callouts: `> [!NOTE]` and its kin. The title is text, never colour alone. */
  .body :global(blockquote.callout) { padding: 0.55rem 0.8rem; border-left-width: 3px; border-radius: var(--ra-radius); background: var(--ra-surface-raised); color: var(--ra-md-text, var(--ra-fg)); font-size: 1em; }
  .body :global(blockquote.callout::before) { content: attr(data-callout); display: block; margin-bottom: 0.2em; font: 600 var(--ra-text-xs) var(--ra-font); }
  .body :global(blockquote.callout-note), .body :global(blockquote.callout-tip) { border-left-color: var(--ra-md-callout-info, var(--ra-focus)); }
  .body :global(blockquote.callout-note::before), .body :global(blockquote.callout-tip::before) { color: var(--ra-md-callout-info, var(--ra-focus)); }
  .body :global(blockquote.callout-important) { border-left-color: var(--ra-accent); }
  .body :global(blockquote.callout-important::before) { color: var(--ra-accent); }
  .body :global(blockquote.callout-warning) { border-left-color: var(--ra-warn); }
  .body :global(blockquote.callout-warning::before) { color: var(--ra-warn); }
  .body :global(blockquote.callout-caution) { border-left-color: var(--ra-bad); }
  .body :global(blockquote.callout-caution::before) { color: var(--ra-bad); }
  /* Task lists: the disabled checkbox GFM emits, aligned with its text. */
  .body :global(li:has(> input[type="checkbox"])) { list-style: none; margin-left: -1.1rem; }
  .body :global(input[type="checkbox"]) { margin: 0 0.5em 0 0; vertical-align: -1px; accent-color: var(--ra-accent-fill); }
  .body :global(h1[id]), .body :global(h2[id]), .body :global(h3[id]) { scroll-margin-top: 12px; }

  .body :global(.ra-md-math) { text-align: center; overflow-x: auto; padding: 0.5rem 0.25rem; margin: 0 -0.25rem; }
  /* KaTeX's own CSS fixes black text; inherit so the theme colour applies. */
  .body :global(.ra-md-math .katex) { color: var(--ra-md-katex, var(--ra-fg)); font-size: 1.05em; }
  .body :global(.ra-md-math .katex *) { color: inherit; }
  .body :global(.ra-md-math .katex svg) { fill: currentColor; stroke: currentColor; }
  .body :global(.ra-md-math-error) { font-family: var(--ra-font-mono); font-size: var(--ra-text-xs); color: var(--ra-bad); white-space: pre-wrap; overflow-wrap: anywhere; border: 1px solid var(--ra-border); border-radius: var(--ra-radius); padding: 8px; margin: 0.5rem 0; }
</style>
