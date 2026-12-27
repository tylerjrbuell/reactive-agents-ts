<script lang="ts">
  /**
   * Lab > Tools > Servers: the master list, the add flows (Quick line, Form, Import JSON) and the
   * selected server's detail pane. Holds only the page state and the wiring: view rules are in
   * `lib/mcp-servers-view.ts`, every call in `lib/tools-page-data.ts`.
   */
  import { untrack } from "svelte";
  import { toast } from "$lib/stores/toast-store.js";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Panel from "$lib/components/kit/Panel.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import McpQuickAdd from "$lib/components/tools/McpQuickAdd.svelte";
  import ServerAddMenu from "$lib/components/tools/ServerAddMenu.svelte";
  import ServerDetail from "$lib/components/tools/ServerDetail.svelte";
  import ServerForm from "$lib/components/tools/ServerForm.svelte";
  import ServerImport from "$lib/components/tools/ServerImport.svelte";
  import ServerList from "$lib/components/tools/ServerList.svelte";
  import ToolsShell from "$lib/components/tools/ToolsShell.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import { runProbeQueue } from "$lib/mcp-probe-runner.js";
  import { autoSelectId, PROBE_CONCURRENCY, PROBE_TIMEOUT_MS, probeQueue, type AddMode, type TestReply } from "$lib/mcp-servers-view.js";
  import {
    deleteServer,
    fetchServerTools,
    importServersJson,
    refreshServerTools,
    saveServer,
    saveServerSecrets,
    setServerEnabled,
    testServer,
    fetchMcpLogins,
    fetchServerAuth,
    startServerSignIn,
    cancelServerSignIn,
    signOutServer,
    type ApiCtx,
  } from "$lib/tools-page-data.js";
  import { draftFromLogin, signInFailureText, signInPending, SIGN_IN_POLL_MS, type McpLoginsReply, type McpServerAuth, type McpUnusedLogin } from "$lib/mcp-oauth-view.js";
  import { EMPTY_MCP_DRAFT, buildMcpPayload, mcpDraftFromRow, mcpDraftJsonError, type McpDraft, type McpListRow, type McpToolDetail, type secretsPayload } from "$lib/tool-workshop.js";

  interface Props {
    ctx: ApiCtx;
    servers: readonly McpListRow[];
    loading: boolean;
    /** Reload the server list and the catalog after a change. */
    onChanged: () => void | Promise<void>;
  }
  const { ctx, servers, loading, onChanged }: Props = $props();

  let selectedId = $state<string | null>(null);
  let search = $state("");
  let addMode = $state<AddMode | null>(null);
  /** The server the Form edits; null = the Form adds a new one. */
  let editing = $state<McpListRow | null>(null);
  let draft = $state<McpDraft>({ ...EMPTY_MCP_DRAFT });
  let importJson = $state("");
  let busy = $state<"save" | "import" | "test" | "refresh" | "pane" | null>(null);
  let tools = $state<readonly McpToolDetail[] | null>(null);
  let toolsError = $state<string | null>(null);
  let testResult = $state<TestReply | null>(null);
  let credentialsVersion = $state(0);

  /** The picked server, or the first one while nothing is picked, so the pane is never empty when servers exist. */
  const selectedKey = $derived(autoSelectId(servers, selectedId));
  const selected = $derived(servers.find((s) => s.serverId === selectedKey) ?? null);

  async function loadTools(serverId: string) {
    tools = null;
    toolsError = null;
    const r = await fetchServerTools(ctx, serverId);
    if (selectedKey !== serverId) return;
    if (r.ok) tools = r.value;
    else toolsError = r.error;
  }

  function select(serverId: string) {
    selectedId = serverId;
    addMode = null;
    testResult = null;
  }

  // Load the tool list of whichever server is shown (the first one on arrival).
  $effect(() => {
    const id = selectedKey;
    if (id !== null) untrack(() => void loadTools(id));
  });

  // Background status checks: enabled servers never checked or checked over 10 minutes ago, 2 at a
  // time, each capped at 15 s, one per server, stopped when the tab goes away. A server tried once
  // this visit is not retried until Recheck all, so a failing save cannot loop.
  let checking = $state<ReadonlySet<string>>(new Set());
  let clock = $state(Date.now());
  const attempted = new Set<string>();
  const leaving = new AbortController();

  function startChecks(force: boolean) {
    if (loading || leaving.signal.aborted) return;
    const now = Date.now();
    clock = now;
    const ids = probeQueue(servers, now, force ? checking : new Set([...checking, ...attempted]), force);
    if (ids.length === 0) return;
    for (const id of ids) attempted.add(id);
    checking = new Set([...checking, ...ids]);
    void runProbeQueue({
      ids,
      limit: PROBE_CONCURRENCY,
      signal: leaving.signal,
      onStart: () => undefined,
      onSettle: (id) => {
        const next = new Set(checking);
        next.delete(id);
        checking = next;
      },
      check: async (id, signal) => {
        await testServer(ctx, id, { timeoutMs: PROBE_TIMEOUT_MS, signal });
        if (!signal.aborted) await onChanged();
      },
    });
  }

  $effect(() => {
    void servers;
    void loading;
    untrack(() => startChecks(false));
  });
  $effect(() => () => leaving.abort());

  function startAdd(mode: AddMode) {
    addMode = mode;
    editing = null;
    draft = { ...EMPTY_MCP_DRAFT };
    importJson = "";
  }

  function startEdit(row: McpListRow) {
    addMode = "form";
    editing = row;
    draft = mcpDraftFromRow(row);
  }

  function closeAdd() {
    addMode = null;
    editing = null;
  }

  /** List a new server's tools in the background; its detail updates when the answer lands. */
  async function discover(serverId: string, name: string) {
    const r = await refreshServerTools(ctx, serverId);
    if (!r.ok) toast.warning(`${name} saved, tools not listed`, r.error);
    await onChanged();
    if (selectedKey === serverId) void loadTools(serverId);
  }

  async function saveForm() {
    if (!draft.name.trim()) return void toast.warning("Give the server a name");
    const jsonError = mcpDraftJsonError(draft);
    if (jsonError) return void toast.error("Invalid JSON", jsonError);
    busy = "save";
    const r = await saveServer(ctx, buildMcpPayload(draft), editing?.serverId);
    busy = null;
    if (!r.ok) return void toast.error("Save failed", r.error);
    toast.success(editing ? "Server updated" : "Server added");
    const name = draft.name.trim();
    const wasNew = editing === null;
    // A new server is listed by `discover` below; keep the background check off it.
    if (wasNew && r.value) attempted.add(r.value);
    closeAdd();
    await onChanged();
    if (wasNew && r.value) {
      select(r.value);
      void discover(r.value, name);
    } else if (selectedKey) void loadTools(selectedKey);
  }

  async function runImport() {
    busy = "import";
    const r = await importServersJson(ctx, importJson);
    busy = null;
    if (!r.ok) return void toast.error("Import failed", r.error);
    toast.success("Servers imported", `${r.value.length} server${r.value.length === 1 ? "" : "s"}. Listing their tools.`);
    for (const s of r.value) attempted.add(s.serverId);
    closeAdd();
    await onChanged();
    const first = r.value[0];
    if (first) select(first.serverId);
    for (const s of r.value) void discover(s.serverId, s.name);
  }

  async function test(row: McpListRow) {
    busy = "test";
    testResult = null;
    const r = await testServer(ctx, row.serverId);
    busy = null;
    testResult = r.ok ? r.value : { ok: false, error: r.error };
    await onChanged();
  }

  async function refresh(row: McpListRow) {
    busy = "refresh";
    const r = await refreshServerTools(ctx, row.serverId);
    busy = null;
    if (r.ok) toast.success("Tools refreshed", `${r.value} tool${r.value === 1 ? "" : "s"}`);
    else toast.error("Refresh failed", r.error);
    await onChanged();
    void loadTools(row.serverId);
  }

  async function toggleEnabled(row: McpListRow, enabled: boolean) {
    const r = await setServerEnabled(ctx, row.serverId, enabled);
    if (!r.ok) toast.error("Could not change the server", r.error);
    else toast.success(enabled ? `${row.name} enabled` : `${row.name} disabled`, enabled ? undefined : "Agents will not start it.");
    await onChanged();
  }

  async function remove(row: McpListRow) {
    const ok = await confirmAction({
      title: "Remove this server?",
      message: `"${row.name}" and its tool list are removed. Agents that use it lose those tools.`,
      confirmLabel: "Remove",
    });
    if (!ok) return;
    const r = await deleteServer(ctx, row.serverId);
    if (!r.ok) return void toast.error("Remove failed", r.error);
    toast.success("Server removed");
    if (selectedId === row.serverId) selectedId = null;
    await onChanged();
  }

  async function saveOptions(row: McpListRow, optionsDraft: McpDraft) {
    busy = "pane";
    const r = await saveServer(ctx, buildMcpPayload(optionsDraft), row.serverId);
    busy = null;
    if (r.ok) toast.success("Options saved");
    else toast.error("Save failed", r.error);
    await onChanged();
  }

  async function toggleTrustAnnotations(row: McpListRow, trust: boolean) {
    busy = "pane";
    const r = await saveServer(
      ctx,
      buildMcpPayload({
        ...mcpDraftFromRow(row),
        trustAnnotations: trust,
        trustMode: trust ? "trust-hints" : "ask",
      }),
      row.serverId,
    );
    busy = null;
    if (r.ok) {
      toast.success(
        trust ? `Trusting ${row.name}'s read-only hints` : `Stopped trusting ${row.name}'s read-only hints`,
        trust
          ? "Read-only annotated tools run without approval in Auto posture."
          : "Unannotated and hinted tools require approval in Auto posture.",
      );
    } else toast.error("Could not update annotation trust", r.error);
    await onChanged();
  }

  // OAuth sign-in (framework flow, loopback redirect): state per server and the unused rax logins.
  let oauth = $state<McpLoginsReply>({ servers: {}, unused: [] });
  let authBusy = $state(false);

  async function loadAuth() {
    const r = await fetchMcpLogins(ctx);
    if (r.ok) oauth = r.value;
  }

  $effect(() => {
    void servers;
    untrack(() => void loadAuth());
  });

  function setAuth(serverId: string, auth: McpServerAuth) {
    oauth = { ...oauth, servers: { ...oauth.servers, [serverId]: auth } };
  }

  /** After a sign-in lands: list the tools with the new login. */
  function signedIn(row: McpListRow) {
    toast.success(`Signed in to ${row.name}`, "Listing its tools.");
    void loadAuth();
    void discover(row.serverId, row.name);
  }

  // While the selected server's sign-in waits for the browser, poll its state until it settles.
  $effect(() => {
    const row = selected;
    if (row === null || !signInPending(oauth.servers[row.serverId])) return;
    const timer = setInterval(async () => {
      const r = await fetchServerAuth(ctx, row.serverId);
      if (!r.ok || r.value === null) return;
      const auth = r.value;
      setAuth(row.serverId, auth);
      if (signInPending(auth)) return;
      if (auth.state === "signed-in") signedIn(row);
      else if (auth.signIn?.phase === "failed") toast.error("Sign-in failed", signInFailureText(auth.signIn.error));
    }, SIGN_IN_POLL_MS);
    return () => clearInterval(timer);
  });

  async function signIn(row: McpListRow) {
    authBusy = true;
    const r = await startServerSignIn(ctx, row.serverId);
    authBusy = false;
    if (!r.ok) return void toast.error("Sign-in failed", r.error);
    if (r.value.status === "signed-in") return signedIn(row);
    // The link also stays on the page, so a blocked pop-up is not a dead end.
    window.open(r.value.authorizationUrl, "_blank", "noopener,noreferrer");
    const s = await fetchServerAuth(ctx, row.serverId);
    if (s.ok && s.value) setAuth(row.serverId, s.value);
  }

  async function cancelSignIn(row: McpListRow) {
    authBusy = true;
    const r = await cancelServerSignIn(ctx, row.serverId);
    authBusy = false;
    if (!r.ok) toast.error("Could not cancel", r.error);
    await loadAuth();
  }

  async function signOut(row: McpListRow) {
    authBusy = true;
    const r = await signOutServer(ctx, row.serverId);
    authBusy = false;
    if (!r.ok) return void toast.error("Sign-out failed", r.error);
    toast.success(`Signed out of ${row.name}`, r.value.revocation === "revoked" ? "The server revoked the login." : "The login was removed from this computer.");
    await loadAuth();
  }

  /** "Signed in with rax" > Add: the form prefilled with the login's name, URL and transport. */
  function addFromLogin(login: McpUnusedLogin) {
    addMode = "form";
    editing = null;
    draft = draftFromLogin(login);
  }

  async function saveCredentials(row: McpListRow, payload: NonNullable<ReturnType<typeof secretsPayload>>) {
    busy = "pane";
    const r = await saveServerSecrets(ctx, row.serverId, payload);
    busy = null;
    if (r.ok) {
      credentialsVersion += 1;
      toast.success("Credentials saved", "Values stay write-only.");
    } else toast.error("Save failed", r.error);
    await onChanged();
  }
</script>

<ToolsShell listLabel="Servers">
  {#snippet bar()}
    {#if servers.length > 0}
      <label class="sr-only" for="sl-search">Search servers</label>
      <input id="sl-search" type="search" class="cx-control" bind:value={search} placeholder="Search servers" />
    {/if}
    <ServerAddMenu onPick={startAdd} />
  {/snippet}
  {#snippet meta()}
    {#if !loading && servers.length > 0}
      <span>{servers.length} server{servers.length === 1 ? "" : "s"}</span>
      <Button size="sm" variant="ghost" icon="retry" disabled={checking.size > 0} onclick={() => startChecks(true)}>Recheck all</Button>
    {/if}
  {/snippet}
  {#snippet list()}
    <ServerList {servers} {loading} selectedId={selected?.serverId ?? null} {search} {checking} now={clock} onSelect={select} auth={oauth.servers} logins={oauth.unused} onAddLogin={addFromLogin} />
  {/snippet}
  {#snippet detail()}
    {#if addMode}
      <Panel title={addMode === "quick" ? "Quick line" : addMode === "import" ? "Import JSON" : editing ? `Edit ${editing.name}` : "Add by form"}>
        {#snippet actions()}<IconButton icon="x" label="Close" onclick={closeAdd} />{/snippet}
        {#if addMode === "quick"}
          <p class="st-note">Paste a command or a URL. The server is saved and its tools listed.</p>
          <McpQuickAdd onAdded={async () => { closeAdd(); await onChanged(); }} />
        {:else if addMode === "import"}
          <ServerImport bind:json={importJson} importing={busy === "import"} onImport={runImport} onCancel={closeAdd} />
        {:else}
          <ServerForm bind:draft editing={editing !== null} saving={busy === "save"} onSave={saveForm} onCancel={closeAdd} />
        {/if}
      </Panel>
    {:else if selected}
      {#key selected.serverId}
        <ServerDetail
          row={selected}
          {tools}
          {toolsError}
          {testResult}
          testing={busy === "test"}
          refreshing={busy === "refresh"}
          saving={busy === "pane"}
          checking={checking.has(selected.serverId)}
          now={clock}
          {credentialsVersion}
          onTest={() => test(selected)}
          onRefresh={() => refresh(selected)}
          onToggleEnabled={(on) => toggleEnabled(selected, on)}
          onToggleTrustAnnotations={(trust) => toggleTrustAnnotations(selected, trust)}
          onEdit={() => startEdit(selected)}
          onRemove={() => remove(selected)}
          onSaveOptions={(d) => saveOptions(selected, d)}
          onSaveCredentials={(p) => saveCredentials(selected, p)}
          auth={oauth.servers[selected.serverId]}
          {authBusy}
          onSignIn={() => signIn(selected)}
          onCancelSignIn={() => cancelSignIn(selected)}
          onSignOut={() => signOut(selected)}
        />
      {/key}
    {:else if !loading}
      <EmptyState icon="server" title="No server to show" description="Add one and its tools, options and credentials show here, with Test and Refresh tools." />
    {/if}
  {/snippet}
</ToolsShell>

<style>
  .st-note { margin: 0 0 10px; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
</style>
