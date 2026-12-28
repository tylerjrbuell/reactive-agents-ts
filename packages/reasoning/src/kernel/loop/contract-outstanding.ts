/**
 * Explicit-contract outstanding items: declared required tools and explicit
 * delivery conditions not yet satisfied by the run's ledger/disk evidence.
 */
import type { KernelInput, KernelState } from "../state/kernel-state.js";
import { verifyDelivery } from "../capabilities/verify/delivery-authority.js";
import { describeUnmet } from "../capabilities/verify/post-conditions.js";
import { deliveryConditions } from "../contract/declared-deliverables.js";
import { blocksTerminal, type RequirementBasis } from "../contract/requirement-basis.js";
import { missingRequiredToolsForInput } from "./runner-helpers/state-queries.js";
import { isExcusedUpstreamRequiredTool } from "./upstream-tool-fallback.js";

/** One outstanding contract item and what entitles it to block. */
export interface BasedItem {
  readonly text: string;
  readonly basis: RequirementBasis;
}

/** The contract's outstanding work, split into what blocks and what only advises. */
export interface ContractOutstanding {
  readonly blocking: readonly BasedItem[];
  readonly advisory: readonly string[];
}

const itemOf = (sentence: string): string =>
  sentence.replace(/^You still must:\s*/, "").replace(/\.$/, "");

/** Classify the contract's explicit outstanding items for `output`. */
export function classifyContractOutstanding(
  state: KernelState,
  input: KernelInput,
  output: string,
): ContractOutstanding {
  const blocking: BasedItem[] = [];
  const advisory: string[] = [];
  const add = (text: string, basis: RequirementBasis): void => {
    if (text.length === 0) return;
    if (!blocksTerminal(basis)) {
      if (!advisory.includes(text)) advisory.push(text);
    } else if (!blocking.some((b) => b.text === text)) {
      blocking.push({ text, basis });
    }
  };
  for (const tool of missingRequiredToolsForInput(state, input)) {
    add(`call the \`${tool}\` tool`, "declared");
  }
  const conditions = deliveryConditions(state.meta) ?? [];
  if (conditions.length > 0) {
    const { unmet } = verifyDelivery(conditions, { steps: state.steps, output, ledger: state.ledger });
    for (const c of unmet) {
      if (
        c.kind === "ToolCalled" &&
        isExcusedUpstreamRequiredTool(c.tool, {
          steps: state.steps,
          ledger: state.ledger,
          evidence: state.evidence,
          runContract: state.meta.runContract,
          taskContract: input.taskContract,
        })
      ) {
        continue;
      }
      if (c.kind === "SideEffectLanded") continue;
      const basis: RequirementBasis = c.kind === "ToolCalled" ? "declared" : "evidence";
      add(itemOf(describeUnmet([c])), basis);
    }
  }
  return { blocking, advisory };
}

/** The basis of each entry of a gate outstanding list, in order. */
export function basisOfOutstanding(
  outstanding: readonly string[],
  classified: ContractOutstanding,
  evidenceLines: readonly string[],
): readonly RequirementBasis[] {
  return outstanding.map((item) => {
    const hit = classified.blocking.find((b) => b.text === item);
    if (hit !== undefined) return hit.basis;
    return evidenceLines.includes(item) ? "evidence" : "heuristic";
  });
}
