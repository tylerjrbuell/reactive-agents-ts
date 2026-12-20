import { afterEach, describe, expect, it } from "bun:test";
import {
  CORTEX_RESOURCE_CHANGED_TYPE,
  emitResourceChanged,
  installResourceEventEmitter,
  packToResource,
  type CortexResourceName,
} from "../services/resource-events.js";

describe("resource-events (cortex.resource.changed)", () => {
  afterEach(() => {
    installResourceEventEmitter(null);
  });

  it("emits typed resource change events to the installed emitter", () => {
    const events: Array<{ resource: CortexResourceName; action?: string; id?: string }> = [];
    installResourceEventEmitter((resource, action, id) => {
      events.push({
        resource,
        ...(action !== undefined ? { action } : {}),
        ...(id !== undefined ? { id } : {}),
      });
    });

    emitResourceChanged("settings", "preference", "theme");
    emitResourceChanged("autonomics", "create", "auto-1");
    emitResourceChanged("mcp", "enable", "github");
    emitResourceChanged("runs", "delete", "run-1");
    emitResourceChanged("inbox", "answer", "gate-1");
    emitResourceChanged("lab", "update", "agent-1");
    emitResourceChanged("skills", "delete", "3");
    emitResourceChanged("evals", "run", "ec_1");

    expect(CORTEX_RESOURCE_CHANGED_TYPE).toBe("cortex.resource.changed");
    expect(events).toEqual([
      { resource: "settings", action: "preference", id: "theme" },
      { resource: "autonomics", action: "create", id: "auto-1" },
      { resource: "mcp", action: "enable", id: "github" },
      { resource: "runs", action: "delete", id: "run-1" },
      { resource: "inbox", action: "answer", id: "gate-1" },
      { resource: "lab", action: "update", id: "agent-1" },
      { resource: "skills", action: "delete", id: "3" },
      { resource: "evals", action: "run", id: "ec_1" },
    ]);
  });

  it("no-ops safely when no emitter is installed and swallows emitter failures", () => {
    expect(() => emitResourceChanged("settings", "reset")).not.toThrow();

    installResourceEventEmitter(() => {
      throw new Error("socket closed");
    });
    expect(() => emitResourceChanged("runs", "stop", "r-1")).not.toThrow();
  });

  it("maps desk skill packs to resource names", () => {
    expect(packToResource("cortex-runs")).toBe("runs");
    expect(packToResource("cortex-inbox")).toBe("inbox");
    expect(packToResource("cortex-mcp")).toBe("mcp");
    expect(packToResource("cortex-settings")).toBe("settings");
    expect(packToResource("cortex-lab")).toBe("lab");
  });
});
