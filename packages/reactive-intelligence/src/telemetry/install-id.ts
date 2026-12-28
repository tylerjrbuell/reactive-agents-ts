import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveReactiveAgentsHome } from "@reactive-agents/core";

/**
 * Get or create a stable anonymous install ID.
 * Stored at `<resolveReactiveAgentsHome()>/install-id`.
 * Not tied to user identity — just a random UUID for grouping runs.
 */
export function getOrCreateInstallId(): string {
  const installDir = resolveReactiveAgentsHome();
  const installIdFile = join(installDir, "install-id");

  try {
    if (existsSync(installIdFile)) {
      const id = readFileSync(installIdFile, "utf-8").trim();
      if (id.length > 0) return id;
    }
  } catch {
    /* fall through to create */
  }

  const id = randomUUID();
  try {
    if (!existsSync(installDir)) {
      mkdirSync(installDir, { recursive: true });
    }
    writeFileSync(installIdFile, id, "utf-8");
  } catch {
    /* best effort — return in-memory ID if fs fails */
  }
  return id;
}
