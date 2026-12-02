<script lang="ts">
  /**
   * The app's toast stack: the framework's `Toaster` (`@reactive-agents/svelte/components`) fed by
   * the Cortex toast store. Bottom-right on most pages (Beacon lifted so the stack does not hide its
   * prompt bar); top-right under the header on chat, whose bottom edge holds the composer and Send
   * (`toastPlacementFor`). Feedback about the composer itself uses the composer notice, not a toast.
   */
  import { Toaster } from "@reactive-agents/svelte/components";
  import { page } from "$app/stores";
  import { toast } from "$lib/stores/toast-store.js";
  import { toastPlacementFor } from "$lib/toast-offset.js";

  const placement = $derived(toastPlacementFor($page.url.pathname));
</script>

<Toaster toaster={toast} vertical={placement.vertical} top={placement.top} bottom={placement.bottom} />
