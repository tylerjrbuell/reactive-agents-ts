<script lang="ts">
  /**
   * One OpenAI-compatible speech endpoint in Settings · Voice (listening or reading):
   * preset, URL, model, (reading) voice, the API key, and a Test button. The key is
   * sent once to the server's encrypted key store and never shown again; this block
   * only ever receives its mask. Rules and calls: `lib/voice/*`.
   */
  import { toast } from "$lib/stores/toast-store.js";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import { voice } from "$lib/stores/voice.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import SpeechModelField from "$lib/components/settings/SpeechModelField.svelte";
  import { modelInstallHelp, presetFor, leavesThisMachine, STT_PRESETS, TTS_PRESETS, type SttPreset, type TtsPreset } from "$lib/voice/voice-presets.js";
  import { diagnosisLine, htmlAudio, runAudioDiagnostic } from "$lib/voice/audio-diagnostic.js";
  import { VOICE_TEST_TEXT } from "$lib/voice/voice-text.js";
  import { CUSTOM_VOICE,endpointKeyLine, reconcileVoice, voiceSelectOptions, voiceWarning } from "$lib/voice/voice-status.js";
  import { STT_KEY_ID, TTS_KEY_ID, type ServerVoiceOption } from "$lib/voice/voice-api.js";

  interface Props {
    direction: "stt" | "tts";
  }
  const { direction }: Props = $props();

  const v = voice();
  const settings = v.settings;
  const cfg = $derived($settings[direction]);
  const keyStatus = $derived($settings.keys[direction]);
  const keyId = $derived(direction === "stt" ? STT_KEY_ID : TTS_KEY_ID);
  const envName = $derived(direction === "stt" ? "CORTEX_VOICE_STT_API_KEY" : "CORTEX_VOICE_TTS_API_KEY");
  const presets = $derived<readonly (SttPreset | TtsPreset)[]>(direction === "stt" ? STT_PRESETS : TTS_PRESETS);

  let url = $state("");
  let model = $state("");
  let voiceName = $state("");
  let keyDraft = $state("");
  let editingKey = $state(false);
  let busy = $state(false);
  let result = $state<{ tone: "ok" | "bad"; text: string; help?: { hint: string; curl: string } } | null>(null);
  let voices = $state<readonly ServerVoiceOption[]>([]);
  let voicesListed = $state(false);
  let pendingDownload = $state(false);

  // Drafts follow the saved settings (after a save, a preset-free reload, or an engine switch).
  $effect(() => {
    url = cfg.baseUrl;
    model = cfg.model;
    voiceName = "voice" in cfg ? cfg.voice : "";
  });

  const dirty = $derived(url.trim().replace(/\/+$/, "") !== cfg.baseUrl || model.trim() !== cfg.model || ("voice" in cfg && voiceName.trim() !== cfg.voice));
  const preset = $derived(presetFor(presets, url, model));
  const listedIds = $derived(voicesListed ? voices.map((o) => o.id) : []);
  let customVoice = $state(false);
  const voiceOptions = $derived(voiceSelectOptions(voices, voiceName));
  const voiceProblem =$derived(direction === "tts" ? voiceWarning(voiceName, listedIds) : null);
  const cloud = $derived(url.trim() !== "" && leavesThisMachine(url));

  function applyPreset(id: string) {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    url = p.baseUrl;
    model = p.model;
    if ("voice" in p) voiceName = p.voice;
    result = null;
    // A different model has different voices: forget the old list until it is listed again.
    voices = [];
    voicesListed = false;
  }

  async function saveEndpoint() {
    busy = true;
    const patch = direction === "stt" ? { stt: { baseUrl: url, model } } : { tts: { baseUrl: url, model, voice: voiceName } };
    const r = await v.save(patch);
    busy = false;
    if (!r.ok) {
      toast.error("Voice endpoint not saved", r.error);
      return;
    }
    result = null;
    toast.success("Voice endpoint saved");
    // A model the local server lacks: the supervisor brings the server up and downloads it.
    if (pendingDownload) {
      const d = await v.api.localStart();
      if (d.ok) toast.success("Downloading the model", "Progress shows under Local speech server.");
      else toast.error("Model not downloaded", d.error);
    }
    if (direction === "tts") void loadVoices(true);
  }

  async function saveKey() {
    if (!keyDraft.trim()) return;
    busy = true;
    const r = await v.api.saveKey(keyId, keyDraft.trim());
    busy = false;
    keyDraft = "";
    if (!r.ok) {
      toast.error("Key not saved", r.error);
      return;
    }
    editingKey = false;
    await v.load();
    toast.success("Key saved", "It stays on the Cortex server, encrypted.");
  }

  async function removeKey() {
    const ok = await confirmAction({
      title: "Remove the saved key?",
      message: "The voice endpoint stops authenticating until you save a new key.",
      confirmLabel: "Remove key",
    });
    if (!ok) return;
    busy = true;
    const r = await v.api.removeKey(keyId);
    busy = false;
    if (!r.ok) {
      toast.error("Key not removed", r.error);
      return;
    }
    await v.load();
  }

  /** Lists the voices of the SAVED endpoint and model. `quiet` (automatic) never toasts on failure. */
  async function loadVoices(quiet = false) {
    const r = await v.api.voices();
    if (r.ok) {
      voices = r.value.voices;
      voicesListed = r.value.listed;
      // The OpenAI-name fallback is not a real list: only a listed answer may reset the voice.
      if (r.value.listed && "voice" in cfg) {
        const next = reconcileVoice(voiceName, r.value.voices.map((o) => o.id), preset && "voice" in preset ? preset.voice : undefined);
        if (next !== voiceName) {
          voiceName = next;
          if (next !== cfg.voice) void v.save({ tts: { baseUrl: url, model, voice: next } });
        }
      }
    } else if (!quiet) toast.error("Voices unavailable", r.error);
  }

  // Once per mount: an endpoint that is already saved and answers fills the Voice options.
  let autoListed = false;
  $effect(() => {
    if (direction === "tts" && cfg.baseUrl !== "" && !autoListed) {
      autoListed = true;
      void loadVoices(true);
    }
  });

  /** Plays a 0.3 s tone through the reading path and says whether something outside Cortex interfered. */
  async function diagnose() {
    busy = true;
    result = null;
    const d = await runAudioDiagnostic({
      createAudio: htmlAudio,
      createObjectURL: (b) => URL.createObjectURL(b),
      revokeObjectURL: (u) => URL.revokeObjectURL(u),
    });
    busy = false;
    result = diagnosisLine(d);
  }

  async function test() {
    busy = true;
    result = null;
    const r = await v.api.test(direction);
    busy = false;
    const failure = r.ok ? (r.value.ok ? "" : `${r.value.message} ${r.value.detail ?? ""}`) : r.error;
    // A local server that has not downloaded the model answers "not installed locally": say how to fix it.
    const help = modelInstallHelp(failure, cfg.baseUrl, cfg.model, preset?.model === cfg.model ? preset.hint : undefined);
    if (!r.ok) {
      result = { tone: "bad", text: r.error, ...(help ? { help } : {}) };
      return;
    }
    result = {
      tone: r.value.ok ? "ok" : "bad",
      text: r.value.detail ? `${r.value.message} (${r.value.detail})` : r.value.message,
      ...(help ? { help } : {}),
    };
    // Hearing it is the real test of a voice.
    if (r.value.ok && direction === "tts") v.toggleRead("voice-test", VOICE_TEST_TEXT);
  }
</script>

<div class="vb">
  <div class="vb-grid">
    <label class="vb-l" for="vb-preset-{direction}">Preset</label>
    <Select
      id="vb-preset-{direction}"
      value={preset?.id ?? ""}
      options={[{ value: "", label: "Custom" }, ...presets.map((p) => ({ value: p.id, label: p.label }))]}
      onchange={applyPreset}
    />

    <label class="vb-l" for="vb-url-{direction}">Endpoint URL</label>
    <Input id="vb-url-{direction}" mono autocomplete="off" spellcheck={false} placeholder="http://localhost:8000/v1" bind:value={url} />

    <label class="vb-l" for="vb-model-{direction}">Model</label>
    <SpeechModelField {direction} bind:value={model} bind:pendingDownload />

    {#if direction === "tts"}
      <label class="vb-l" for="vb-voice">Voice</label>
      <div class="vb-row">
        {#if customVoice}
          <Input id="vb-voice" mono autocomplete="off" spellcheck={false} placeholder="voice id" bind:value={voiceName} />
        {:else}
          <Select
            id="vb-voice"
            value={voiceName}
            options={voiceOptions}
            searchable={true}
            placeholder="Pick a voice"
            onchange={(x) => (x === CUSTOM_VOICE ? (customVoice = true) : (voiceName = x))}
          />
        {/if}
        <Button size="sm" variant="ghost" disabled={cfg.baseUrl === ""} onclick={() => void loadVoices()}>List voices</Button>
      </div>
      {#if voiceProblem}<p class="vb-help vb-warn" role="alert" data-testid="voice-not-offered">{voiceProblem}</p>{/if}
    {/if}
  </div>

  {#if direction === "tts" && voicesListed}
    <p class="vb-help">{voices.length} voices for {cfg.model}. Search by name or language in the Voice field.</p>
  {/if}
  {#if pendingDownload}<p class="vb-help" data-testid="voice-model-download">Saving downloads this model to the local speech server (it starts the server if it is stopped).</p>{/if}
  {#if preset}<p class="vb-help">{preset.hint}</p>{/if}
  {#if cloud}<p class="vb-help vb-warn">{direction === "stt" ? "Your recordings are sent to this server." : "The text to be read is sent to this server."}</p>{/if}

  <div class="vb-row">
    <Button size="sm" variant="primary" disabled={!dirty || busy} onclick={saveEndpoint}>Save endpoint</Button>
    <Button size="sm" variant="ghost" disabled={busy || cfg.baseUrl === "" || dirty || voiceProblem !== null} onclick={test}>Test</Button>
    {#if direction === "tts"}<Button size="sm" variant="ghost" disabled={busy} onclick={diagnose}>Audio diagnostic</Button>{/if}
    {#if dirty}<span class="vb-help">Save before testing.</span>{/if}
  </div>
  {#if result}<p class="vb-result" class:vb-ok={result.tone === "ok"} class:vb-bad={result.tone === "bad"} role="status">{result.text}</p>
    {#if result.help}
      <p class="vb-help" data-testid="voice-install-help">{result.help.hint}</p>
      <div class="vb-row">
        <code class="vb-curl">{result.help.curl}</code>
        <Button size="sm" variant="ghost" onclick={() => void navigator.clipboard?.writeText(result?.help?.curl ?? "")}>Copy command</Button>
      </div>
    {/if}
  {/if}

  <div class="vb-key">
    <span class="vb-l">API key</span>
    <p class="vb-help">{endpointKeyLine(keyStatus, envName)} Local servers usually need none.</p>
    {#if editingKey}
      <form class="vb-row" onsubmit={(e) => { e.preventDefault(); void saveKey(); }}>
        <label class="vb-sr" for="vb-key-{direction}">API key for this endpoint</label>
        <Input id="vb-key-{direction}" type="password" mono autocomplete="off" spellcheck={false} placeholder="Paste the API key" bind:value={keyDraft} />
        <Button size="sm" variant="primary" type="submit" disabled={!keyDraft.trim() || busy}>Save key</Button>
        <Button size="sm" variant="ghost" onclick={() => { editingKey = false; keyDraft = ""; }}>Cancel</Button>
      </form>
    {:else}
      <div class="vb-row">
        <Button size="sm" onclick={() => (editingKey = true)}>{keyStatus?.stored ? "Replace key" : "Add key"}</Button>
        {#if keyStatus?.stored}<Button size="sm" variant="ghost" disabled={busy} onclick={removeKey}>Remove</Button>{/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .vb { display: grid; gap: 10px; padding: 4px 16px 14px; }
  .vb-grid { display: grid; grid-template-columns: 8rem minmax(0, 1fr); gap: 8px 12px; align-items: center; }
  .vb-l { font-size: var(--cortex-t-xs); font-weight: 500; color: var(--cortex-text-2); }
  .vb-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .vb-row :global(input) { flex: 1; min-width: 12rem; }
  .vb-help { margin: 0; font-size: var(--cortex-t-xs); line-height: var(--cortex-lh-ui); color: var(--cortex-text-2); }
  .vb-warn { color: var(--cortex-warn); }
  .vb-result { margin: 0; font-size: var(--cortex-t-xs); }
  .vb-curl { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); overflow-wrap: anywhere; color: var(--cortex-text); }
  .vb-ok { color: var(--cortex-ok); }
  .vb-bad { color: var(--cortex-bad); }
  .vb-key { display: grid; gap: 4px; }
  .vb-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @media (max-width: 720px) { .vb-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
