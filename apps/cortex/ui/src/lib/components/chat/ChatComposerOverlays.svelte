<script lang="ts">
  /**
   * Above-composer overlays and docked status bars for `ChatPanel.svelte`:
   * error banner, jump-to-latest pill, slash menu, config dialogs, document
   * failures, goal bar, queued steering card, to-do dock, and voice bar.
   */
  import ChatConfigDialogs from "$lib/components/ChatConfigDialogs.svelte";
  import ChatDocumentFailures from "$lib/components/ChatDocumentFailures.svelte";
  import ChatGoalBar from "$lib/components/ChatGoalBar.svelte";
  import ChatJumpToLatest from "$lib/components/ChatJumpToLatest.svelte";
  import ChatSlashMenu from "$lib/components/ChatSlashMenu.svelte";
  import ChatTodoDock from "$lib/components/ChatTodoDock.svelte";
  import ChatErrorBanner from "$lib/components/chat/ChatErrorBanner.svelte";
  import ChatCompactionNudge from "$lib/components/chat/ChatCompactionNudge.svelte";
  import ChatQueuedCard from "$lib/components/chat/ChatQueuedCard.svelte";
  import ChatVoiceBar from "$lib/components/chat/ChatVoiceBar.svelte";
  import FloatingRunningPill from "$lib/components/chat/FloatingRunningPill.svelte";
  import type { CompactionNudgeView } from "$lib/chat-compaction.js";
  import type { MenuItem } from "$lib/chat-menu.js";
  import type { QueuedTurnItem, SteerChip } from "$lib/chat-steering.js";
  import type { TodoItem } from "$lib/todo-dock.js";
  import type { ChecklistEvidenceWire, ChecklistReconciliationView } from "@reactive-agents/ui-core";

  interface Props {
    sessionId: string;
    columnClass?: string;
    error: string | null;
    sending: boolean;
    onRetry?: () => void;
    onDismissError: () => void;
    showJump: boolean;
    onJump: () => void;
    menu: {
      open: boolean;
      items: MenuItem[];
      index: number;
      header?: { title: string; alias: string; onBack: () => void };
      onHover: (i: number) => void;
      onDismiss: () => void;
    };
    configDialog: "workspace" | "directories" | null;
    cfg: Record<string, unknown>;
    onPatchConfig: (what: string, patch: Record<string, unknown>) => Promise<void>;
    onCloseConfigDialog: () => void;
    documentFailures: { source: string; reason: string }[];
    turnCount: number;
    queue: {
      items: readonly QueuedTurnItem[];
      chips: readonly SteerChip[];
      onSteer: (item: QueuedTurnItem) => void;
      onSendNow: (item?: QueuedTurnItem) => void;
      onRemove: (id: string) => void;
      onClearAll: () => void;
    };
    todoDock: {
      show: boolean;
      items: TodoItem[];
      inferred: Readonly<Record<string, ChecklistEvidenceWire>>;
      turnComplete: boolean;
      reconciliation?: ChecklistReconciliationView;
      enabled: boolean;
      onChange: (next: TodoItem[]) => void;
    };
    compactionNudge?: {
      view: CompactionNudgeView;
      showCompactRetry: boolean;
      busy: boolean;
      onCompactNow: () => void;
      onCompactRetry?: () => void;
    };
  }

  let {
    sessionId,
    columnClass = "mx-auto w-full max-w-[var(--cortex-chat-col)]",
    error,
    sending,
    onRetry,
    onDismissError,
    showJump,
    onJump,
    menu,
    configDialog,
    cfg,
    onPatchConfig,
    onCloseConfigDialog,
    documentFailures,
    turnCount,
    queue,
    todoDock,
    compactionNudge,
  }: Props = $props();
</script>

{#if error}
  <ChatErrorBanner {error} {onRetry} onDismiss={onDismissError} />
{/if}
{#if showJump}
  <ChatJumpToLatest {onJump} live={sending} />
{/if}
{#if menu.open}
  <ChatSlashMenu
    items={menu.items}
    selected={menu.index}
    onHover={menu.onHover}
    onDismiss={menu.onDismiss}
    header={menu.header}
  />
{/if}
<ChatConfigDialogs open={configDialog} {sessionId} {cfg} patch={onPatchConfig} onClose={onCloseConfigDialog} />
<div class={columnClass}>
  {#if compactionNudge}
    <ChatCompactionNudge
      nudge={compactionNudge.view}
      showCompactRetry={compactionNudge.showCompactRetry}
      busy={compactionNudge.busy}
      onCompactNow={compactionNudge.onCompactNow}
      onCompactRetry={compactionNudge.onCompactRetry}
    />
  {/if}
  <ChatDocumentFailures failures={documentFailures} />
  <ChatGoalBar {sessionId} {turnCount} />
  <ChatQueuedCard
    queued={queue.items}
    chips={queue.chips}
    {sending}
    onSteer={queue.onSteer}
    onSendNow={queue.onSendNow}
    onRemove={queue.onRemove}
    onClearAll={queue.onClearAll}
  />
  {#if todoDock.show}
    <ChatTodoDock
      items={todoDock.items}
      busy={sending}
      inferred={todoDock.inferred}
      turnComplete={todoDock.turnComplete}
      reconciliation={todoDock.reconciliation}
      enabled={todoDock.enabled}
      onChange={todoDock.onChange}
    />
  {/if}
</div>
<FloatingRunningPill />
<ChatVoiceBar />
