<script lang="ts">
  /**
   * The chat composer's slash menu (commands, or the choices of /model, /tools, …): the
   * framework's `SlashMenu` with Cortex's icon set and its own "keep open" areas. Keyboard
   * navigation stays in ChatPanel (it owns the textarea). Elements marked `data-slash-menu-keep`
   * or `data-config-keep` (the composer, the quick bar, the Config popover) do not count as
   * outside.
   */
  import { SlashMenu } from "@reactive-agents/svelte/components";
  import { CHAT_MENU_ID, type MenuItem } from "$lib/chat-menu.js";
  import { ICON_PATHS } from "$lib/icons.js";

  interface Props {
    items: MenuItem[];
    selected: number;
    onHover: (index: number) => void;
    onDismiss: () => void;
    /** Set inside a command's panel: a Back row to the command list, naming the panel and its slash alias. */
    header?: { readonly title: string; readonly alias: string; readonly onBack: () => void };
  }
  const { items, selected, onHover, onDismiss, header }: Props = $props();
</script>

<SlashMenu
  {items}
  {selected}
  {onHover}
  {onDismiss}
  {header}
  id={CHAT_MENU_ID}
  icons={ICON_PATHS}
  keepSelector="[data-slash-menu-keep], [data-config-keep], [data-ra-menu-keep]"
  class="chat-menu-in"
  data-testid="chat-slash-menu"
  data-config-keep
/>
