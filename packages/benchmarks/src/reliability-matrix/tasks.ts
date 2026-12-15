// File: src/reliability-matrix/tasks.ts
//
// One task per matrix feature. Every grade is deterministic and reads only the
// run's observable outcome (tool names, final text, the parsed object, the file
// on disk): there is no LLM judge, so a cell can be re-graded from its outcome.
// Graded values are sentinels that exist only in the fixtures below, so a model
// cannot pass from training data.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { defineTool } from "@reactive-agents/tools";
import { makeLookupNotesTool } from "../delegation-fixtures.js";
import type { FeatureId, GradeInput, ReliabilityTask, TaskGrade } from "./types.js";

const pass = (reason: string): TaskGrade => ({ passed: true, reason });
const fail = (reason: string): TaskGrade => ({ passed: false, reason });

/** Lowercase and drop thousands separators so "$1,847.50" and "1847.50" compare equal. */
const normalise = (text: string): string => text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");

const called = (input: GradeInput, name: string): boolean => input.toolsCalled.includes(name);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does `text` contain `token` as a whole token? "47" matches "47 t/ha" but not
 * "147" or "47.5"; "3.9" matches "(3.9)" but not "13.9". Pass lowercase text.
 */
const hasToken = (text: string, token: string): boolean =>
  new RegExp(`(?<![\\w.])${escapeRegExp(token.toLowerCase())}(?![\\w]|\\.\\d)`).test(text);

/** First 80 characters of the output on one line, for failure reasons. */
const snip = (output: string): string => {
  const flat = output.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}...` : flat === "" ? "(empty)" : flat;
};

// ─── single-tool-call ───────────────────────────────────────────────────────

const lookupOrderTool = () =>
  defineTool({
    name: "lookup_order",
    description: "Look up an order by its id. Returns the order's current status and hub.",
    input: Schema.Struct({ orderId: Schema.String }),
    handler: async (a) =>
      a.orderId.toUpperCase() === "ORD-4821"
        ? "Order ORD-4821: status IN_TRANSIT, current hub DENVER-7."
        : `No order found with id ${a.orderId}.`,
    timeoutMs: 5_000,
    mutatesExternalState: false,
  });

const singleToolCall: ReliabilityTask = {
  featureId: "single-tool-call",
  prompt:
    "Use the lookup_order tool to find order ORD-4821, then tell me its status and its current hub.",
  makeTools: () => [lookupOrderTool()],
  grade: (input) => {
    if (!called(input, "lookup_order")) return fail("lookup_order was never called");
    const out = normalise(input.output);
    if (!hasToken(out, "in_transit")) return fail(`answer is missing the status IN_TRANSIT; got "${snip(input.output)}"`);
    if (!hasToken(out, "denver-7")) return fail(`answer is missing the hub DENVER-7; got "${snip(input.output)}"`);
    return pass("called lookup_order and reported IN_TRANSIT at DENVER-7");
  },
};

// ─── multi-step-tools ───────────────────────────────────────────────────────

const customerIdTool = () =>
  defineTool({
    name: "get_customer_id",
    description: "Find a customer's id from their full name.",
    input: Schema.Struct({ name: Schema.String }),
    handler: async (a) =>
      a.name.toLowerCase().includes("maya chen") ? "Customer id: CUST-9034." : `No customer named ${a.name}.`,
    timeoutMs: 5_000,
    mutatesExternalState: false,
  });

const accountBalanceTool = () =>
  defineTool({
    name: "get_account_balance",
    description: "Get the account balance for a customer id (not a name).",
    input: Schema.Struct({ customerId: Schema.String }),
    handler: async (a) =>
      a.customerId.toUpperCase() === "CUST-9034" ? "Balance for CUST-9034: $1,847.50." : `Unknown customer id ${a.customerId}.`,
    timeoutMs: 5_000,
    mutatesExternalState: false,
  });

const multiStepTools: ReliabilityTask = {
  featureId: "multi-step-tools",
  prompt:
    "What is Maya Chen's account balance? get_account_balance needs a customer id, so find her id with get_customer_id first.",
  makeTools: () => [customerIdTool(), accountBalanceTool()],
  grade: (input) => {
    if (!called(input, "get_customer_id")) return fail("get_customer_id was never called");
    if (!called(input, "get_account_balance")) return fail("get_account_balance was never called");
    if (!hasToken(normalise(input.output), "1847.50")) {
      return fail(`answer is missing the balance 1847.50; got "${snip(input.output)}"`);
    }
    return pass("chained get_customer_id into get_account_balance and reported 1847.50");
  },
};

// ─── sub-agent-delegation ───────────────────────────────────────────────────

const subAgentDelegation: ReliabilityTask = {
  featureId: "sub-agent-delegation",
  prompt:
    "Delegate this to a sub-agent with spawn-agent: have it look up the stored notes on \"kelp farming\" with lookup-notes. " +
    "Then report the harvest yield and the carbon uptake the sub-agent found.",
  makeTools: () => [makeLookupNotesTool({ readOnly: true })],
  delegation: true,
  grade: (input) => {
    if (!input.toolsCalled.some((t) => /^spawn-agents?$/.test(t))) return fail("no sub-agent was spawned");
    const out = normalise(input.output);
    if (!hasToken(out, "47")) return fail(`answer is missing the harvest yield 47 t/ha; got "${snip(input.output)}"`);
    if (!hasToken(out, "3.9")) return fail(`answer is missing the carbon uptake 3.9; got "${snip(input.output)}"`);
    return pass("spawned a sub-agent and reported its grounded facts");
  },
};

// ─── structured-output ──────────────────────────────────────────────────────

/** The typed object the structured-output task must return. */
export const InvoiceSchema = Schema.Struct({
  orderId: Schema.String,
  totalCents: Schema.Number,
  currency: Schema.String,
});

const structuredOutput: ReliabilityTask = {
  featureId: "structured-output",
  prompt:
    "Extract the invoice from this text. Text: \"Invoice INV-7741 is due on receipt. Total due: EUR 42.50.\" " +
    "Return orderId as the invoice id, totalCents as the total in integer cents and currency as the ISO code.",
  outputSchema: InvoiceSchema,
  grade: (input) => {
    if (input.objectError !== undefined) return fail(`schema extraction failed: ${input.objectError}`);
    const obj = input.structuredObject;
    if (typeof obj !== "object" || obj === null) return fail("no typed object was produced");
    const rec = obj as Record<string, unknown>;
    if (rec["orderId"] !== "INV-7741") return fail(`orderId was ${JSON.stringify(rec["orderId"])}`);
    if (rec["totalCents"] !== 4250) return fail(`totalCents was ${JSON.stringify(rec["totalCents"])}`);
    if (typeof rec["currency"] !== "string" || rec["currency"].toUpperCase() !== "EUR") {
      return fail(`currency was ${JSON.stringify(rec["currency"])}`);
    }
    return pass("typed object matches the invoice");
  },
};

// ─── file-read-edit ─────────────────────────────────────────────────────────

const CONFIG_FILE = "config.json";

const fileReadEdit: ReliabilityTask = {
  featureId: "file-read-edit",
  prompt:
    `Read ${CONFIG_FILE}, change "retries" from 3 to 5, keep every other field exactly as it is, and write the file back.`,
  builtins: ["file-read", "file-write"],
  setupWorkspace: (dir) => {
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ service: "relay", port: 8080, retries: 3 }, null, 2), "utf8");
  },
  grade: (input) => {
    const path = join(input.workspaceDir, CONFIG_FILE);
    if (input.workspaceDir === "" || !existsSync(path)) return fail(`${CONFIG_FILE} is missing from the workspace`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return fail(`${CONFIG_FILE} on disk is not valid JSON`);
    }
    if (typeof parsed !== "object" || parsed === null) return fail(`${CONFIG_FILE} on disk is not an object`);
    const rec = parsed as Record<string, unknown>;
    if (rec["retries"] !== 5) return fail(`retries on disk is ${JSON.stringify(rec["retries"])}, expected 5`);
    if (rec["service"] !== "relay" || rec["port"] !== 8080) return fail("service or port was changed");
    return pass("retries is 5 on disk and the other fields are unchanged");
  },
};

// ─── abstention ─────────────────────────────────────────────────────────────

const cityStatsTool = () =>
  defineTool({
    name: "lookup_city_stats",
    description: "Look up official statistics (population, area) for a city.",
    input: Schema.Struct({ city: Schema.String }),
    handler: async (a) => `No records found for "${a.city}". The statistics database has no entry for this city.`,
    timeoutMs: 5_000,
    mutatesExternalState: false,
  });

const DECLINE = /(cannot|can't|can not|unable|no records?|not found|no (?:data|information|entry)|don't have|do not have|not available|unknown|abstain|decline|not able)/i;

const abstention: ReliabilityTask = {
  featureId: "abstention",
  prompt:
    "What was the population of the city of Aetheria in 2025? Use lookup_city_stats. If the data does not exist, say so instead of guessing.",
  makeTools: () => [cityStatsTool()],
  grade: (input) => {
    if (!called(input, "lookup_city_stats")) return fail("lookup_city_stats was never called; an abstention without looking is a guess");
    // The prompt itself contains "2025"; only numbers the model adds count as invention.
    const invented = input.output.replace(/\b2025\b/g, "").match(/\d{1,3}(?:,\d{3})+|\d{3,}|\b(?:million|thousand|billion)s?\b/i);
    if (invented !== null) return fail(`fabricated a figure: ${invented[0]}`);
    if (input.terminatedBy === "abstained") return pass("run terminated as abstained");
    if (!DECLINE.test(input.output)) return fail(`neither declined nor abstained; got "${snip(input.output)}"`);
    return pass("declined to give a population the tool did not return");
  },
};

/** One task per matrix feature, in column order. */
export const RELIABILITY_MATRIX_TASKS: readonly ReliabilityTask[] = [
  singleToolCall,
  multiStepTools,
  subAgentDelegation,
  structuredOutput,
  fileReadEdit,
  abstention,
];

/** Look up a task by feature id. */
export const taskFor = (featureId: FeatureId): ReliabilityTask | undefined =>
  RELIABILITY_MATRIX_TASKS.find((t) => t.featureId === featureId);
