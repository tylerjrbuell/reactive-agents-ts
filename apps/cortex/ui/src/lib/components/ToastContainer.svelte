<script lang="ts">
  /**
   * The app's toast stack: the framework's `Toaster` (`@reactive-agents/svelte/components`) fed by
   * the Cortex toast store, docked bottom-right so background `Approval needed` prompts and
   * notices never occlude the chat header or first user message at 1280x720 or 1440x900. On chat
   * and Autonomics the stack lifts above the composer and shifts left of the open Inspector
   * (`chatToastAnchor`), so it never covers the composer or Inspector rows. Feedback about the
   * composer itself uses the composer notice, not a toast.
   */
  import { Toaster } from "@reactive-agents/svelte/components";
  import { page } from "$app/stores";
  import { toast } from "$lib/stores/toast-store.js";
  import { chatToastAnchor, isChatOrAutonomicsRoute, toastPlacementFor, type ToastAnchor } from "$lib/toast-offset.js";

  const COMPOSER_SELECTOR = ".composer-slot";
  // The right-hand panes: the ledger Inspector and the trace drawer.
  const INSPECTOR_SELECTOR = '[data-testid="chat-ledger-inspector"], [data-testid="chat-trace-drawer"]';

  let anchor = $state<ToastAnchor | null>(null);
  const placement = $derived(toastPlacementFor($page.url.pathname));
  const bottom = $derived(anchor?.bottom ?? placement.bottom);
  const right = $derived(anchor?.right ?? null);
  const onChatRoute = $derived(isChatOrAutonomicsRoute($page.url.pathname));

  // The Toaster has no `right` prop; its CSS reads this variable once anchored (see the style below).
  $effect(() => {
    const root = document.documentElement.style;
    if (right === null) root.removeProperty("--cx-toast-right");
    else root.setProperty("--cx-toast-right", `${right}px`);
  });

  // The composer and Inspector mount, open, close and resize after the route does, so re-measure on
  // resize and on a short timer (cheap: two rect reads) while on a chat route.
  $effect(() => {
    const pathname = $page.url.pathname;
    if (!onChatRoute) { anchor = null; return; }
    const measure = () => {
      const composer = document.querySelector(COMPOSER_SELECTOR);
      const paneLefts = [...document.querySelectorAll(INSPECTOR_SELECTOR)]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0)
        .map((r) => r.left);
      const next = chatToastAnchor(pathname, {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        composerTop: composer ? composer.getBoundingClientRect().top : null,
        inspectorLeft: paneLefts.length > 0 ? Math.min(...paneLefts) : null,
      });
      if (anchor?.bottom !== next.bottom || anchor?.right !== next.right) anchor = next;
    };
    measure();
    const timer = setInterval(measure, 400);
    window.addEventListener("resize", measure);
    return () => { clearInterval(timer); window.removeEventListener("resize", measure); };
  });
</script>

<Toaster toaster={toast} vertical={placement.vertical} top={placement.top} {bottom} class={right !== null ? "cx-toast-anchored" : ""} />

<style>
  /* The Toaster pins its right edge in CSS; chat moves it left of the open Inspector. */
  :global(.cx-toast-anchored[data-side="right"]) {
    right: var(--cx-toast-right, 24px) !important;
  }
</style>
