import type { ToolDefinition } from "../types.js";
import { questionItemJsonSchema } from "./user-input-questions.js";

// ─── Tool Definition ───────────────────────────────────────────────────────
//
// Agentic-UI meta-tool: lets the model pause a durable run and ask the human
// for structured input (a form, a choice, or a confirmation). The kernel
// intercepts this tool (like `final-answer`) rather than executing it as a
// normal side-effecting tool — the run suspends durably and resumes when the
// human's response arrives. Gated by `KernelMetaToolsSchema.userInteraction`
// and the builder's `.withUserInteraction()` (wiring lands in a later task).

export const REQUEST_USER_INPUT_TOOL_NAME = "request_user_input";

export const requestUserInputTool: ToolDefinition = {
  name: REQUEST_USER_INPUT_TOOL_NAME,
  description:
    "Ask the user for input or a decision. The run waits until the user responds; their response arrives as this tool's result.",
  parameters: [
    {
      name: "questions",
      type: "array",
      description: "Typed questions (preferred).",
      required: false,
      items: questionItemJsonSchema(),
    },
    {
      name: "prompt",
      type: "string",
      description: "Prompt text (without questions).",
      required: false,
    },
    {
      name: "kind",
      type: "string",
      description: "Legacy kind.",
      required: false,
      enum: ["form", "choice", "confirmation"],
    },
    {
      name: "schema",
      type: "object",
      description: "Legacy payload for kind.",
      required: false,
    },
  ],
  returnType: "object",
  riskLevel: "low",
  timeoutMs: 2_000,
  requiresApproval: false,
  mutatesExternalState: false,
  source: "function",
};
