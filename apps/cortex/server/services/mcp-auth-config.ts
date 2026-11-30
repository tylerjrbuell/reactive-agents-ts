/**
 * Validation of the `auth` field of a saved MCP server body (`parseConfigBody`). The framework's
 * `MCPServerConfig.auth` has four shapes; three are plain JSON and can be saved: `client_credentials`,
 * `private_key_jwt`, `authorization_code` (static client id / secret, metadata URL, redirect port).
 * `false` means "never reuse a stored login". The fourth, `provider`, holds a live object and
 * cannot be stored, so it is refused here. Unknown keys are dropped, a wrong type or a missing
 * required field refuses the whole config instead of saving something the connect would reject later.
 */
import type { MCPServerConfig } from "@reactive-agents/runtime";

type McpAuth = NonNullable<MCPServerConfig["auth"]>;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const posInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

/** The optional fields common to the grants: present and valid, or absent. Null = present but invalid. */
const optionalStrings = (raw: Record<string, unknown>, keys: readonly string[]): Record<string, string> | null => {
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (raw[key] === undefined) continue;
    const v = str(raw[key]);
    if (v === undefined) return null;
    out[key] = v;
  }
  return out;
};

/**
 * The storable auth config for a raw body value: `false`, an OAuth object, or `undefined` when the
 * field is absent. `null` when the value is not a valid auth config.
 */
export function parseMcpAuthBody(raw: unknown): McpAuth | false | undefined | null {
  if (raw === undefined) return undefined;
  if (raw === false) return false;
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case "client_credentials": {
      const clientId = str(raw.clientId);
      const clientSecret = str(raw.clientSecret);
      const rest = optionalStrings(raw, ["scope", "expectedIssuer"]);
      return clientId !== undefined && clientSecret !== undefined && rest !== null ? { type: "client_credentials", clientId, clientSecret, ...rest } : null;
    }
    case "private_key_jwt": {
      const clientId = str(raw.clientId);
      const privateKey = str(raw.privateKey);
      const algorithm = str(raw.algorithm);
      const rest = optionalStrings(raw, ["scope", "expectedIssuer"]);
      return clientId !== undefined && privateKey !== undefined && algorithm !== undefined && rest !== null
        ? { type: "private_key_jwt", clientId, privateKey, algorithm, ...rest }
        : null;
    }
    case "authorization_code": {
      const strings = optionalStrings(raw, ["clientId", "clientSecret", "clientMetadataUrl", "scope"]);
      if (strings === null) return null;
      if (raw.interactive !== undefined && typeof raw.interactive !== "boolean") return null;
      const redirectPort = raw.redirectPort === undefined ? undefined : posInt(raw.redirectPort);
      if (raw.redirectPort !== undefined && (redirectPort === undefined || redirectPort > 65535)) return null;
      const timeoutMs = raw.timeoutMs === undefined ? undefined : posInt(raw.timeoutMs);
      if (raw.timeoutMs !== undefined && timeoutMs === undefined) return null;
      return {
        type: "authorization_code",
        ...strings,
        ...(raw.interactive !== undefined ? { interactive: raw.interactive } : {}),
        ...(redirectPort !== undefined ? { redirectPort } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    default:
      return null;
  }
}
