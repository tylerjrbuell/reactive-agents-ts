<script lang="ts">
  /**
   * The chat composer: the framework's `Composer` (textarea, send / queue / stop button, queued
   * strip, key rules, file drop and paste, highlight layer) with Cortex's content in its slots:
   * the quick bar on top, the attachment chips and `@` menu, the plan-mode note, the mode
   * toggle, the prompt library, voice and the Pause button. The panel keeps the text, the queue
   * and the menu state (ChatPanel); the slash menu itself renders there too (ChatSlashMenu).
   */
  import type { Snippet } from "svelte";
  import { tick } from "svelte";
  import { Composer, ComposerNotice } from "@reactive-agents/svelte/components";
  import { composerNotice } from "$lib/stores/chat-composer-notice.js";
  import PromptPickerButton from "$lib/components/PromptPickerButton.svelte";
  import ChatSavePromptButton from "$lib/components/chat/ChatSavePromptButton.svelte";
  import { usePromptInChat } from "$lib/chat-prompt-tools.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import type { composerAction } from "@reactive-agents/ui-core";
  import { highlightPieces, insertAtCaret, parseInlineCommands } from "$lib/chat-inline-commands.js";
  import { draftSkills } from "$lib/chat-composer-input.js";
  import ChatModeToggle from "$lib/components/chat/ChatModeToggle.svelte";
  import ChatControlNote from "$lib/components/chat/ChatControlNote.svelte";
  import ChatPauseButton from "$lib/components/chat/ChatPauseButton.svelte";
  import { interruptPhase } from "$lib/stores/chat-interrupt.js";
  import { settings } from "$lib/stores/settings.js";
  import { ICON_PATHS } from "$lib/icons.js";
  import { CHAT_MENU_ID } from "$lib/chat-menu.js";
  import { isModeShortcut, modeHint, nextMode, type ChatMode } from "$lib/chat-mode.js";
  import type { ComposerContextBadge } from "$lib/chat-live-steer.js";
  import { tooltip } from "$lib/actions/tooltip.js";

  interface Props {
    /** Composer text. */
    message?: string;
    /** Caret offset in `message`, kept in sync on input, click and key moves. */
    caret?: number;
    /** Skill names the session's agent can load: their `/name` tokens are highlighted. */
    skills?: readonly string[];
    /** The textarea, for focus management by the panel. */
    inputEl?: HTMLTextAreaElement | null;
    sending: boolean;
    /** The quick bar, rendered at the top of the panel. */
    quickBar?: Snippet;
    /** Attachment chips and the `@` file menu (ChatAttachmentBar, ChatMentionMenu), above the text. */
    attachBar?: Snippet;
    /** Extra controls in the footer, before the prompt library (the paperclip). */
    footerTools?: Snippet;
    /** Files dropped on the composer or pasted into it. */
    onFiles?: (files: File[]) => void | Promise<void>;
    /** The session's mode: plan = reasoning only, no tools, until Execute. */
    mode: ChatMode;
    onModeChange: (mode: ChatMode) => void;
    queued: string | null;
    sendAction: ReturnType<typeof composerAction>;
    /** The slash menu is open (the panel renders it) and owns Arrow, Tab, Enter and Escape. */
    menuOpen: boolean;
    menuIndex: number;
    enterSends: boolean;
    onSubmit: () => void;
    onStop: () => void;
    onMenuMove: (delta: 1 | -1) => void;
    onMenuPick: (via: "tab" | "enter") => void;
    onMenuClose: () => void;
    onSendQueuedNow: () => void;
    onClearQueued: () => void;
    /** Optional calm inline context banner for live subagent steering, subagent continuation, or active background work. */
    steerContext?: ComposerContextBadge | null;
    /** Show the direct live-steer button beside the composer actions. */
    showSteerButton?: boolean;
    /** True while a live-steer request is in flight. */
    steeringNow?: boolean;
    /** Label for the live-steer button ("Steer" or "Steer subagent"). */
    steerLabel?: string;
    /** Optional contextual placeholder override when idle. */
    placeholderOverride?: string;
    /** Optional contextual placeholder override while running. */
    placeholderRunningOverride?: string;
    /** Click handler for the direct live-steer button. */
    onSteer?: () => void;
  }
  let {
    message = $bindable(""), caret = $bindable(0), skills = [], inputEl = $bindable(null), sending, quickBar, attachBar, footerTools, onFiles, mode, onModeChange, queued, sendAction,
    menuOpen, menuIndex, enterSends, onSubmit, onStop, onMenuMove, onMenuPick, onMenuClose, onSendQueuedNow, onClearQueued,
    steerContext = null, showSteerButton = false, steeringNow = false, steerLabel = "Steer", placeholderOverride, placeholderRunningOverride, onSteer,
  }: Props = $props();

  // Shift+Tab flips the mode from the text box; everything else is the framework's key rules.
  function modeShortcut(e: KeyboardEvent): boolean {
    if (!isModeShortcut(e, message)) return false;
    onModeChange(nextMode(mode));
    return true;
  }

  /** A Stop / Pause the server has not confirmed yet: the send button reads "Stopping…" and is inert. */
  const interrupting = $derived(sendAction === "stop" && $interruptPhase !== "idle");
  const interruptLabel = $derived($interruptPhase === "pausing" ? "Pausing reply" : "Stopping reply");

  // Recognized skill tokens get a tinted background behind the text (the framework's highlight layer).
  const pieces = $derived(highlightPieces(parseInlineCommands(message, skills)));
  const hasMarks = $derived(pieces.some((p) => p.mark));
  const usedSkills = $derived(hasMarks ? draftSkills(message, skills) : []);

  /** A prompt from the library goes in at the caret (or over the selection); the draft stays. */
  async function insertPrompt(body: string) {
    const start = inputEl?.selectionStart ?? message.length;
    const end = inputEl?.selectionEnd ?? start;
    const r = insertAtCaret(message, start, end, body, { sep: body.includes("\n") ? "\n" : " " });
    message = r.text;
    caret = r.caret;
    await tick();
    inputEl?.focus();
    inputEl?.setSelectionRange(r.caret, r.caret);
  }
</script>

<div class="composer-slot">
<Composer
  bind:value={message}
  bind:caret
  bind:inputEl
  {sending}
  {queued}
  {sendAction}
  {menuOpen}
  {menuIndex}
  {enterSends}
  menuId={CHAT_MENU_ID}
  highlights={hasMarks ? pieces : undefined}
  commandHint={false}
  rows={2}
  labels={{
    placeholder: placeholderOverride ?? "Ask anything, @ or /",
    placeholderRunning: placeholderRunningOverride ?? "Queue a follow-up…",
  }}
  {onFiles}
  onShortcut={modeShortcut}
  {onSubmit}
  {onStop}
  {onMenuMove}
  {onMenuPick}
  {onMenuClose}
  {onSendQueuedNow}
  {onClearQueued}
  busy={interrupting}
  busyText={interrupting && $interruptPhase === "stopping" ? "Stopping…" : undefined}
  sendLabel={interrupting ? interruptLabel : undefined}
  tooltipEnabled={() => settings.get().tooltipsEnabled !== false}
  icons={ICON_PATHS}
  boxClass={mode === "plan" ? "cx-composer plan" : "cx-composer"}
  data-mode={mode}
  data-slash-menu-keep
  describedBy={usedSkills.length > 0 ? "composer-skills-note" : undefined}
  leading={leadingRow}
  attachments={attachBar}
  {banner}
  {belowField}
  {footerStart}
  {hint}
  {actions}
/>
</div>

{#snippet leadingRow()}
  <!-- Composer feedback (Draft replaced, Prompt saved, config applied): the card's first row, in flow, so it is exactly the card's width and can never cover the To-do dock, the chips or Send. -->
  <div class="composer-notice"><ComposerNotice notice={composerNotice} icons={ICON_PATHS} /></div>
  {#if quickBar}{@render quickBar()}{/if}
{/snippet}

{#snippet banner()}
  {#if mode === "plan"}
    <p data-testid="plan-mode-note" class="planning" role="status">
      <Icon name="checklist" size="sm" />{modeHint("plan")}
    </p>
  {/if}
  {#if steerContext}
    <p
      data-testid="composer-steer-context"
      data-kind={steerContext.kind}
      class="steer-context"
      class:live={steerContext.kind === "worker-running" || steerContext.kind === "background-active"}
      role="status"
    >
      <Icon name={steerContext.kind === "worker-continue" ? "steps" : "bolt"} size="sm" />
      <span class="steer-context-label">{steerContext.label}</span>
      <span class="steer-context-detail">{steerContext.detail}</span>
    </p>
  {/if}
{/snippet}

{#snippet belowField()}
  {#if usedSkills.length > 0}
    <p id="composer-skills-note" class="sr-only" aria-live="polite">Skills used with this message: {usedSkills.join(", ")}</p>
  {/if}
  <ChatControlNote />
{/snippet}

{#snippet footerStart()}
  <ChatModeToggle {mode} onChange={onModeChange} />
{/snippet}

{#snippet hint()}{/snippet}

{#snippet actions()}
  {#if footerTools}{@render footerTools()}{/if}
  <ChatSavePromptButton text={message} />
  <PromptPickerButton
    types={["task", "snippet"]}
    defaultSaveType="task"
    fillVariables
    commandRequests
    onSelect={(body, prompt) => void usePromptInChat(body, prompt, insertPrompt)}
  />
  {#if showSteerButton && onSteer}
    <button
      type="button"
      class="live-steer-btn"
      disabled={steeringNow}
      onclick={onSteer}
      use:tooltip={"Redirect running work immediately"}
      data-testid="composer-live-steer-btn"
    >
      <Icon name="bolt" size="sm" />
      <span>{steeringNow ? "Steering…" : steerLabel}</span>
    </button>
  {/if}
  {#if sendAction === "stop"}<ChatPauseButton />{/if}
{/snippet}

<style>
  .composer-slot { position: relative; flex-shrink: 0; width: 100%; }
  /* The notice is the card's first row (empty while there is no notice, so it takes no space). */
  .composer-notice:not(:empty) { padding: 8px 8px 0; }
  .composer-notice :global([data-ra-composer-notice]) { box-shadow: none; }
  /* Whisper-quiet Orca-caliber composer: soft neutral surface and edge, brightening gently on focus. */
  :global(.ra-composer-wrap .cx-composer) {
    border: 1px solid var(--cortex-line);
    border-radius: 14px;
    background: var(--cortex-surface-1);
    box-shadow: none;
  }
  :global(.ra-composer-wrap .cx-composer:focus-within),
  :global(.ra-composer-wrap .cx-composer.dropping) {
    border-color: var(--cortex-line-strong);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--cortex-line-strong) 45%, transparent);
  }
  :global(.ra-composer-wrap .cx-composer textarea),
  :global(.ra-composer-wrap .cx-composer .mirror) {
    min-height: 44px;
    padding: 10px 14px 6px;
    font-size: var(--cortex-t-sm);
    line-height: 1.5;
  }
  :global(.ra-composer-wrap .cx-composer .foot) {
    padding: 2px 8px 8px;
    gap: 4px 6px;
  }
  :global(.ra-composer-wrap .cx-composer .hint) {
    flex: 1 1 0;
  }
  :global(.ra-composer-wrap .cx-composer .send) {
    min-width: 28px;
    height: 28px;
    padding: 0 8px;
    border-radius: var(--cortex-r-ctl);
  }
  /* Plan mode: a calm subtle edge and wash, no motion (the live glow is reserved for running). */
  :global(.ra-composer-wrap .cx-composer.plan) { border-color: color-mix(in srgb, var(--cortex-accent) 55%, var(--cortex-line)); background: color-mix(in srgb, var(--cortex-accent-tint) 30%, var(--cortex-surface-1)); }
  .planning { display: flex; align-items: center; gap: 6px; margin: 6px 14px 0; font-size: var(--cortex-t-xs); color: var(--cortex-accent); }
  .steer-context {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 6px 14px 0;
    padding: 3px 8px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-xs);
    line-height: 1.4;
    color: var(--cortex-text-2);
    min-width: 0;
  }
  .steer-context.live {
    border-color: color-mix(in srgb, var(--cortex-accent) 32%, var(--cortex-line));
    color: var(--cortex-text);
  }
  .steer-context-label { font-weight: 500; white-space: nowrap; }
  .steer-context-detail {
    color: var(--cortex-text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .live-steer-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 28px;
    padding: 0 9px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid color-mix(in srgb, var(--cortex-accent) 42%, var(--cortex-line));
    background: color-mix(in srgb, var(--cortex-accent-tint) 55%, var(--cortex-surface-1));
    color: var(--cortex-accent);
    font-family: var(--cortex-font-sans);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
  }
  .live-steer-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--cortex-accent-tint) 85%, var(--cortex-surface-1));
    border-color: var(--cortex-accent);
  }
  .live-steer-btn:disabled { opacity: 0.6; cursor: default; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
</style>
