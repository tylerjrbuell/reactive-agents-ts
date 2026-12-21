import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const uiRoot = resolve(import.meta.dir, "..", "..");

function readUi(relPath: string): string {
  return readFileSync(resolve(uiRoot, relPath), "utf8");
}

describe("Fleet Team Slice B-2 UI structure & design-system invariants", () => {
  it("BotTeamTab exposes Role toggle, 3 Teamwork Patterns, Peer Roster, and monotonic narrowing", () => {
    const src = readUi("components/autonomics/BotTeamTab.svelte");
    const peerSrc = readUi("components/autonomics/FleetPeerContractCard.svelte");
    expect(src).toContain("Orchestrator");
    expect(src).toContain("Specialist");
    expect(src).toContain("TEAMWORK_PATTERNS");
    expect(src).toContain("isPostureNarrowerOrEqual");
    expect(src).toContain("updateBotTeamApi");
    expect(src).toContain("Select.svelte");
    expect(src).not.toMatch(/<select[\s>]/);
    expect(src).not.toMatch(/\btitle\s*=/);
    expect(peerSrc).toContain("isPostureNarrowerOrEqual");
    expect(peerSrc).toContain("Select.svelte");
    expect(peerSrc).not.toMatch(/<select[\s>]/);
    expect(peerSrc).not.toMatch(/\btitle\s*=/);
  });

  it("FleetDelegationCard renders collapsible batch, budget meter, receipt badge, and Inspector trigger", () => {
    const src = readUi("components/autonomics/FleetDelegationCard.svelte");
    expect(src).toContain("formatBudgetMeter");
    expect(src).toContain("onInspectLeg");
    expect(src).toContain("receiptVerified");
    expect(src).not.toMatch(/<select[\s>]/i);
    expect(src).not.toMatch(/\btitle\s*=/);
  });

  it("InspectorDelegationTree is mounted inside unified ChatTraceDrawer with root & child leg switching", () => {
    const treeSrc = readUi("components/chat/InspectorDelegationTree.svelte");
    const drawerSrc = readUi("components/ChatTraceDrawer.svelte");
    expect(treeSrc).toContain("inspectedDelegation");
    expect(treeSrc).toContain("fetchRunDelegations");
    expect(treeSrc).toContain("selectNode");
    expect(treeSrc).not.toMatch(/<select[\s>]/i);
    expect(treeSrc).not.toMatch(/\btitle\s*=/);
    expect(drawerSrc).toContain("InspectorDelegationTree");
  });
});
