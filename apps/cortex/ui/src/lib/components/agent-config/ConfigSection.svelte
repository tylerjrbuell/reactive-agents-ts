<script lang="ts">
  /**
   * One agent-config section: the package's `ConfigSection` with Cortex's icons and the Lab's
   * flat mode. Collapsible (a head button with the icon, title and a short summary, then the
   * body while open) by default; flat inside the Lab builder (`flat` context set by
   * AgentConfigPanel's `navSection`), where the section nav picks what shows: a plain panel with a
   * heading, always open. Element ids stay `acp-section-*`, `acp-head-*`, `acp-panel-*` (the panel
   * scrolls to them).
   */
  import { getContext, type Snippet } from "svelte";
  import { ConfigSection as Section } from "@reactive-agents/svelte/components";
  import { ICON_PATHS, type IconName } from "$lib/icons.js";
  import { ACP_FLAT_CONTEXT, type AcpFlatContext } from "./flat-context.js";

  interface Props {
    /** Section id: drives the `acp-section-*` / `acp-head-*` / `acp-panel-*` ids. */
    id: string;
    open: boolean;
    onToggle: () => void;
    icon: IconName;
    title: string;
    /** A short summary beside the title (current value, count, on/off). */
    head?: Snippet;
    /** The section body (rendered while open). */
    children: Snippet;
  }
  const { id, open, onToggle, icon, title, head, children }: Props = $props();
  const flatCtx = getContext<AcpFlatContext | undefined>(ACP_FLAT_CONTEXT);
</script>

<Section
  {id}
  {open}
  {onToggle}
  {icon}
  {title}
  {head}
  {children}
  idPrefix="acp"
  class="acp-section"
  icons={ICON_PATHS}
  flat={flatCtx !== undefined}
  hideTitle={flatCtx?.single === true}
/>
