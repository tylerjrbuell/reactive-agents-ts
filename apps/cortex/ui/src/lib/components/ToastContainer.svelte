<script lang="ts">
  /**
   * The app's toast stack: the framework's `Toaster` (`@reactive-agents/svelte/components`) fed by
   * the Cortex toast store, lifted above any bottom bar that registered with `toastKeepClear`
   * (Beacon's prompt bar), so it never covers Run.
   */
  import { Toaster } from "@reactive-agents/svelte/components";
  import { toast } from "$lib/stores/toast-store.js";
  import { toastBottom } from "$lib/toast-clearance.js";
</script>

<Toaster toaster={toast} bottom={$toastBottom} />
