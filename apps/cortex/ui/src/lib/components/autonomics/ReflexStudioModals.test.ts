import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DIR = resolve(import.meta.dir);

describe("Item 218 — 2-Column Studio Modals (Autonomic WHO + Reflex WHEN/WHAT)", () => {
  const autonomicModal = readFileSync(resolve(DIR, "CreateAutonomicModal.svelte"), "utf8");
  const reflexModal = readFileSync(resolve(DIR, "TriggerBuilder.svelte"), "utf8");
  const panel = readFileSync(resolve(DIR, "TriggersPanel.svelte"), "utf8");

  it("CreateAutonomicModal is a 2-column ~760px modal focused strictly on Identity & SOUL vs Capabilities & Guardrails", () => {
    expect(autonomicModal).toContain("width={760}");
    expect(autonomicModal).toContain("minmax(0, 58%) minmax(0, 42%)");
    expect(autonomicModal).toContain("AUTONOMIC_ARCHETYPES");
    expect(autonomicModal).toContain("Role & instructions (SOUL)");
    expect(autonomicModal).toContain("PostureControl");
    expect(autonomicModal).toContain("EffectivePolicyStrip");
    expect(autonomicModal).toContain("Budget guardrail");
    expect(autonomicModal).toContain("Pinned Core + Zettelkasten");
    // Decoupled from schedule/trigger/default-run-prompt clutter
    expect(autonomicModal).not.toContain("Default run prompt");
    expect(autonomicModal).not.toContain("SCHEDULE_PRESETS");
    expect(autonomicModal).not.toContain("TRIGGER_MODE_OPTIONS");
  });

  it("TriggerBuilder is a 2-column ~900px Reflex Studio modal with Live Reflex Arc Strip, Stimulus modes, and 0-tok Test stimulus", () => {
    expect(reflexModal).toContain("width={900}");
    expect(reflexModal).toContain('kind="modal"');
    expect(reflexModal).toContain("minmax(0, 58%) minmax(0, 42%)");
    expect(reflexModal).toContain("What should this reflex do?");
    expect(reflexModal).toContain("reflex-arc-strip");
    expect(reflexModal).toContain("REFLEX_STIMULUS_MODES");
    expect(reflexModal).toContain("Edit in chat");
    expect(reflexModal).toContain("Runs in");
    expect(reflexModal).toContain("Deliver results to");
    expect(reflexModal).toContain("Zero-Token Gate");
    expect(reflexModal).toContain("Test stimulus (0 tok)");
  });

  it("TriggersPanel surfaces Reflex ontology, glass-box telemetry, and Edit in chat", () => {
    expect(panel).toContain("Reflexes");
    expect(panel).toContain("formatNextRunAt");
    expect(panel).toContain("formatLastVerdict");
    expect(panel).toContain("suppressed · 0 tok");
    expect(panel).toContain("Edit in chat");
  });

  it("CreateAutonomicModal inherits Settings default provider & model instead of hardcoding anthropic", () => {
    expect(autonomicModal).toContain("getDefaultProvider");
    expect(autonomicModal).toContain("getDefaultModel");
    expect(autonomicModal).not.toContain('let initialProvider = "anthropic"');
  });

  it("enforces Cortex design-system invariants (zero native <select>, zero native title=)", () => {
    for (const src of [autonomicModal, reflexModal, panel]) {
      expect(src).not.toMatch(/<select[\s>]/);
      expect(src).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);
    }
  });
});
