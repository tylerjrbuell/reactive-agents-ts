<script lang="ts">
  /**
   * The app's toast stack: the framework's `Toaster` (`@reactive-agents/svelte/components`) fed by
   * the Cortex toast store. On Chat and Autonomics, the stack docks bottom-left inside the left
   * sidebar footprint (above the status bar) so background `Approval needed` and multi-approval
   * `"N approvals need you"` toasts never occlude the bottom-right assistant receipt, action
   * buttons, composer, chat header, first user message, or Inspector at 1280x720 or 1440x900
   * (dark and light mode). All other routes dock bottom-right. Feedback about the composer itself
   * uses the composer notice, not a toast.
   */
  import { Toaster } from "@reactive-agents/svelte/components";
  import { page } from "$app/stores";
  import { toast } from "$lib/stores/toast-store.js";
  import { chatToastAnchor, isChatOrAutonomicsRoute, toastPlacementFor, type ToastAnchor } from "$lib/toast-offset.js";

  const COMPOSER_SELECTOR = ".composer-slot";
  // The right-hand panes: the ledger Inspector and the trace drawer.
  const INSPECTOR_SELECTOR = '[data-testid="chat-ledger-inspector"], [data-testid="chat-trace-drawer"]';
  // The docked left sidebars on `/chat` and `/autonomics`.
  const SIDEBAR_SELECTOR = '[data-testid="chat-sidebar-list"], [data-testid="autonomics-sidebar"]';

  let anchor = $state<ToastAnchor | null>(null);
  const placement = $derived(toastPlacementFor($page.url.pathname));
  const side = $derived(anchor?.side ?? placement.side);
  const bottom = $derived(anchor?.bottom ?? placement.bottom);
  const right = $derived(anchor?.right ?? null);
  const left = $derived(anchor?.left ?? null);
  const maxWidth = $derived(anchor?.maxWidth ?? null);
  const onChatRoute = $derived(isChatOrAutonomicsRoute($page.url.pathname));
  const toastClass = $derived(
    [
      right !== null ? "cx-toast-anchored" : "",
      left !== null || maxWidth !== null ? "cx-toast-sidebar" : "",
    ]
      .filter(Boolean)
      .join(" "),
  );

  // The Toaster has no `right`/`left`/`maxWidth` props; its CSS reads these variables when anchored.
  $effect(() => {
    const root = document.documentElement.style;
    if (right === null) root.removeProperty("--cx-toast-right");
    else root.setProperty("--cx-toast-right", `${right}px`);
    if (left === null) root.removeProperty("--cx-toast-left");
    else root.setProperty("--cx-toast-left", `${left}px`);
    if (maxWidth === null) root.removeProperty("--cx-toast-max-width");
    else root.setProperty("--cx-toast-max-width", `${maxWidth}px`);
    return () => {
      root.removeProperty("--cx-toast-right");
      root.removeProperty("--cx-toast-left");
      root.removeProperty("--cx-toast-max-width");
    };
  });

  // The sidebar, composer and Inspector mount, open, close and resize after the route does, so
  // re-measure on resize and on a short timer (cheap: rect reads) while on a chat route.
  $effect(() => {
    const pathname = $page.url.pathname;
    if (!onChatRoute) { anchor = null; return; }
    const measure = () => {
      const composer = document.querySelector(COMPOSER_SELECTOR);
      const paneLefts = [...document.querySelectorAll(INSPECTOR_SELECTOR)]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0)
        .map((r) => r.left);
      const sidebarRights = [...document.querySelectorAll(SIDEBAR_SELECTOR)]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.left >= 0 && r.right <= window.innerWidth)
        .map((r) => r.right);
      const next = chatToastAnchor(pathname, {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        composerTop: composer ? composer.getBoundingClientRect().top : null,
        inspectorLeft: paneLefts.length > 0 ? Math.min(...paneLefts) : null,
        sidebarRight: sidebarRights.length > 0 ? Math.max(...sidebarRights) : null,
      });
      if (
        anchor?.side !== next.side ||
        anchor?.bottom !== next.bottom ||
        anchor?.right !== next.right ||
        anchor?.left !== next.left ||
        anchor?.maxWidth !== next.maxWidth
      ) {
        anchor = next;
      }
    };
    measure();
    const timer = setInterval(measure, 400);
    window.addEventListener("resize", measure);
    return () => { clearInterval(timer); window.removeEventListener("resize", measure); };
  });
</script>

<Toaster toaster={toast} {side} vertical={placement.vertical} top={placement.top} {bottom} class={toastClass} />

<style>
  /* The Toaster pins its right/left edge in CSS; chat anchors it cleanly clear of receipts & Inspector. */
  :global(.cx-toast-anchored[data-side="right"]) {
    right: var(--cx-toast-right, 24px) !important;
  }
  :global(.cx-toast-sidebar[data-side="left"]) {
    left: var(--cx-toast-left, 12px) !important;
  }
  :global(.cx-toast-sidebar[data-side="left"] .ra-toast) {
    min-width: 240px;
    max-width: var(--cx-toast-max-width, 288px);
  }
</style>
