/**
 * Pure client API and view helpers for Cortex one-time Workspace Trust (Item 355).
 * Backed by `/api/trust/workspaces*` (`trust.workspace.*` CortexOps).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { TrustGrantWire } from "./trust-rules.js";

/** Canonical TrustTarget identifying a workspace trust grant. */
export const WORKSPACE_TRUST_TARGET = "tool:workspace-trust" as const;

/** Safety notice displayed when a selected workspace resolves to `$HOME`. */
export const HOME_FOLDER_TRUST_NOTICE =
  "This is your home folder, so Yes lasts for this session only." as const;

/** A project-local stdio MCP server declared in `<workspace>/.rax/mcp.json`. */
export interface ProjectMcpServerWire {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

/** Wire response from `GET /api/trust/workspaces/check`. */
export interface WorkspaceTrustCheckWire {
  readonly canonicalPath: string;
  readonly isHomeDirectory: boolean;
  readonly trusted: boolean;
  readonly persistence: "persistent" | "session-only" | "untrusted";
  readonly notice?: string;
  readonly grant?: TrustGrantWire;
  readonly hasProjectMcp: boolean;
  readonly projectMcpServers: readonly ProjectMcpServerWire[];
  /** One-line sanitized reason `.rax/mcp.json` could not be parsed; absent when valid or missing. */
  readonly projectMcpParseError?: string;
}

/** Copy `text` via a Clipboard-like writer; resolves false when unavailable or rejected. */
export async function copyTextToClipboard(
  text: string,
  clipboard: { writeText(text: string): Promise<void> } | undefined,
): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** True when a serialized TrustGrant is a workspace trust grant. */
export function isWorkspaceTrustGrantWire(grant: Pick<TrustGrantWire, "target">): boolean {
  return grant.target === WORKSPACE_TRUST_TARGET;
}

/** Split grants into dedicated trusted workspace grants and general scoped trust rules. */
export function partitionWorkspaceTrustGrants(grants: readonly TrustGrantWire[]): {
  readonly workspaces: readonly TrustGrantWire[];
  readonly rules: readonly TrustGrantWire[];
} {
  const workspaces: TrustGrantWire[] = [];
  const rules: TrustGrantWire[] = [];
  for (const g of grants) {
    if (isWorkspaceTrustGrantWire(g)) workspaces.push(g);
    else rules.push(g);
  }
  return { workspaces, rules };
}

/** Human-readable persistence badge label for a workspace trust grant. */
export function workspaceTrustPersistenceLabel(
  grant: Pick<TrustGrantWire, "scope" | "ephemeral">,
): string {
  return grant.ephemeral === true || grant.scope === "session" ? "Session only" : "Trusted";
}

/** Drop a revoked grant from the in-memory list so Settings updates before the refetch lands. */
export function withoutGrant(
  grants: readonly TrustGrantWire[],
  id: string,
): readonly TrustGrantWire[] {
  return grants.filter((g) => g.id !== id);
}

/** Check whether a workspace root is trusted and inspect any `.rax/mcp.json` servers. */
export async function checkWorkspaceTrustApi(
  path: string,
  sessionId?: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; status: WorkspaceTrustCheckWire } | { ok: false; error: string }> {
  try {
    const qs = new URLSearchParams({ path });
    if (sessionId) qs.set("sessionId", sessionId);
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/trust/workspaces/check?${qs.toString()}`);
    const body = (await res.json()) as Partial<WorkspaceTrustCheckWire> & { error?: string };
    if (!res.ok || typeof body.canonicalPath !== "string") {
      return { ok: false, error: body.error ?? `Workspace trust check failed (${res.status})` };
    }
    return {
      ok: true,
      status: {
        canonicalPath: body.canonicalPath,
        isHomeDirectory: body.isHomeDirectory === true,
        trusted: body.trusted === true,
        persistence: body.persistence ?? "untrusted",
        ...(body.notice !== undefined ? { notice: body.notice } : {}),
        ...(body.grant !== undefined ? { grant: body.grant } : {}),
        hasProjectMcp: body.hasProjectMcp === true,
        projectMcpServers: Array.isArray(body.projectMcpServers) ? body.projectMcpServers : [],
        ...(typeof body.projectMcpParseError === "string" ? { projectMcpParseError: body.projectMcpParseError } : {}),
      },
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Grant trust for a workspace root (`$HOME` is automatically scoped session-only by the server). */
export async function grantWorkspaceTrustApi(
  path: string,
  opts: { readonly sessionId?: string; readonly sessionOnly?: boolean; readonly reason?: string } = {},
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; grant: TrustGrantWire; status: WorkspaceTrustCheckWire } | { ok: false; error: string }> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/trust/workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.sessionOnly !== undefined ? { sessionOnly: opts.sessionOnly } : {}),
        ...(opts.reason ? { reason: opts.reason } : {}),
      }),
    });
    const body = (await res.json()) as {
      grant?: TrustGrantWire;
      status?: WorkspaceTrustCheckWire;
      error?: string;
    };
    if (!res.ok || !body.grant || !body.status) {
      return { ok: false, error: body.error ?? `Failed to trust workspace (${res.status})` };
    }
    return { ok: true, grant: body.grant, status: body.status };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Revoke workspace trust by grant ID or workspace path. */
export async function revokeWorkspaceTrustApi(
  pathOrId: string,
  reason?: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; revoked: boolean } | { ok: false; error: string }> {
  try {
    const qs = new URLSearchParams({ pathOrId });
    if (reason) qs.set("reason", reason);
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/trust/workspaces?${qs.toString()}`, {
      method: "DELETE",
    });
    const body = (await res.json()) as { revoked?: boolean; error?: string };
    if (!res.ok) {
      return { ok: false, error: body.error ?? `Failed to revoke workspace trust (${res.status})` };
    }
    return { ok: true, revoked: body.revoked === true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
