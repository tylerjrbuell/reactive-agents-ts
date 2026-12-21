<script lang="ts">
  /**
   * The app's toast stack: the framework's `Toaster` (`@reactive-agents/svelte/components`) fed by
   * the Cortex toast store. Bottom-right on most pages (Beacon lifted so the stack does not hide its
   * prompt bar); top-right on chat, whose bottom edge holds the composer and Send, set a gap below the
   * chat header's measured bottom edge so the header's controls stay uncovered (`toastPlacementFor`).
   * Feedback about the composer itself uses the composer notice, not a toast.
   */
  import { Toaster } from "@reactive-agents/svelte/components";
  import { page } from "$app/stores";
  import { toast } from "$lib/stores/toast-store.js";
  import { toastPlacementFor } from "$lib/toast-offset.js";

  let headerBottom = $state<number | null>(null);
  const placement = $derived(toastPlacementFor($page.url.pathname, headerBottom));

  // On chat & Autonomic Home Chat, follow the header's bottom edge (`.convo-h` on Chat,
  // `.ws-header` on Autonomic Home Chat): it appears after the route mounts and grows taller
  // when it wraps on a narrow screen, so re-measure on resize and on the header's own size changes.
  const HEADER_SELECTOR = ".convo-h, .ws-header";
  const onTopChat = $derived(toastPlacementFor($page.url.pathname).vertical === "top");
  $effect(() => {
    const _routeKey = `${$page.url.pathname}${$page.url.search}`;
    void _routeKey;
    if (!onTopChat) { headerBottom = null; return; }
    let ro: ResizeObserver | undefined;
    let frame = 0;
    const measure = (el: Element) => { headerBottom = el.getBoundingClientRect().bottom; };
    const attach = () => {
      const el = document.querySelector(HEADER_SELECTOR);
      if (!el) { frame = requestAnimationFrame(attach); return; }
      measure(el);
      ro = new ResizeObserver(() => measure(el));
      ro.observe(el);
    };
    attach();
    const onResize = () => { const el = document.querySelector(HEADER_SELECTOR); if (el) measure(el); };
    window.addEventListener("resize", onResize);
    return () => { cancelAnimationFrame(frame); ro?.disconnect(); window.removeEventListener("resize", onResize); };
  });
</script>

<Toaster toaster={toast} vertical={placement.vertical} top={placement.top} bottom={placement.bottom} />
