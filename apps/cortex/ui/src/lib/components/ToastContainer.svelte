<script lang="ts">
  /**
   * The app's toast stack: the framework's `Toaster` (`@reactive-agents/svelte/components`) fed by
   * the Cortex toast store. Bottom-right corner on every page; Beacon alone sits higher so the
   * stack does not hide its prompt bar (`toastBottomFor`).
   */
  import { Toaster } from "@reactive-agents/svelte/components";
  import { page } from "$app/stores";
  import { toast } from "$lib/stores/toast-store.js";
  import { toastBottomFor } from "$lib/toast-offset.js";
</script>

<Toaster toaster={toast} bottom={toastBottomFor($page.url.pathname)} />
