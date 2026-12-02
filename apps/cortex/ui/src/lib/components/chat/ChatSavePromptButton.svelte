<script lang="ts">
  /**
   * "Save as prompt" in the chat composer: opens the prompt editor drawer pre-filled with the
   * composer's text and the "Include chat configuration" choice (`PromptSnapshotOffer`), then saves
   * through the prompt store. The chat's active loop or goal is read when the drawer opens, so
   * it can be offered as how the prompt runs. Variables in the text stay as `{{name}}`.
   */
  import { get } from "svelte/store";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import PromptEditorDrawer from "$lib/components/prompt-editor/PromptEditorDrawer.svelte";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { chatGoalStore } from "$lib/stores/chat-goal.js";
  import { promptStore, type PromptSaveInput } from "$lib/stores/prompt-store.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { composerNotice } from "$lib/stores/chat-composer-notice.js";
  import { captureRunAs, type CapturedRunAs } from "$lib/prompt-snapshot.js";

  interface Props {
    /** The composer's current text. */
    text: string;
  }
  const { text }: Props = $props();

  let offer = $state<{ cfg: Record<string, unknown>; captured: CapturedRunAs; body: string } | null>(null);

  async function open() {
    const st = get(chatStore);
    const row = st.sessions.find((s) => s.sessionId === st.activeSessionId);
    if (!row) return void toast.info("Open a chat first");
    let captured: CapturedRunAs = {};
    try {
      const [goal, schedules] = await Promise.all([chatGoalStore.loadGoal(row.sessionId), chatGoalStore.loadSchedules(row.sessionId)]);
      captured = captureRunAs(goal, schedules);
    } catch {
      // No loop or goal offered when they cannot be read; the config still saves.
    }
    offer = { cfg: row.agentConfig, captured, body: text.trim() };
  }

  async function save(input: PromptSaveInput): Promise<boolean> {
    const ok = await promptStore.save(input);
    if (ok) composerNotice.show({ message: input.snapshot ? "Prompt saved, with this chat's configuration." : "Prompt saved." });
    return ok;
  }
</script>

<IconButton icon="plus" label="Save as prompt" tip={text.trim() === "" ? "Type a message to save it as a prompt" : "Save this message and the chat's configuration as a prompt"} disabled={text.trim() === ""} onclick={() => void open()} />

{#if offer}
  <PromptEditorDrawer
    prompt={null}
    initialType="task"
    initialBody={offer.body}
    snapshotOffer={{ cfg: offer.cfg, captured: offer.captured }}
    onSave={save}
    onclose={() => (offer = null)}
  />
{/if}
