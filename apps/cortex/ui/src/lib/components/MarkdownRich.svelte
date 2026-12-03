<script lang="ts">
  /**
   * Cortex's markdown view: the package `Markdown` (sanitised, callouts, code labels, heading ids,
   * copy buttons) plus the two Cortex-owned pieces, KaTeX for `$$` display math and toasts for the
   * copy results. The prose tokens are `--ra-md-*`, aliased to `--cortex-md-*` in app.css.
   * Fenced code blocks are syntax-highlighted after each render (`$lib/code-highlight.ts`: Shiki,
   * loaded on the first block that needs it; token colours switch with the theme in app.css).
   */
  import { Markdown } from "@reactive-agents/svelte/markdown";
  import { highlightCodeBlocks } from "$lib/code-highlight.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { ICON_PATHS } from "$lib/icons.js";
  import "katex/dist/katex.min.css";

  interface Props {
    markdown: string;
    class?: string;
    /** Show floating copy control (copies raw markdown). Default true. */
    showCopy?: boolean;
  }
  const { markdown, class: className = "", showCopy = true }: Props = $props();

  /** KaTeX does not execute scripts (`trust: false`); loaded on the first equation. */
  async function math(tex: string): Promise<string> {
    const katex = (await import("katex")).default;
    return katex.renderToString(tex, { displayMode: true, throwOnError: false, strict: "ignore", trust: false });
  }

  function onCopy({ kind, ok }: { kind: "code" | "source"; ok: boolean }): void {
    if (!ok) toast.error("Copy failed");
    else toast.success("Copied", kind === "code" ? "Code block copied to clipboard" : "Markdown copied to clipboard");
  }
</script>

<Markdown {markdown} class={className} {showCopy} {math} {onCopy} icons={ICON_PATHS} onrendered={(root) => highlightCodeBlocks(root, markdown)} />
