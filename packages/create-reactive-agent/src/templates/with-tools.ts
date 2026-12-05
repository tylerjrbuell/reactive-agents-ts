import type { ScaffoldOptions, Template, TemplateFile } from "../types.js";
import { providerDefaultModel, providerRuntimeName } from "../lib/provider-config.js";
import { renderCostHelper, renderEnvGuard, renderFailHelper } from "./shared.js";

export const withToolsTemplate: Template = {
  name: "with-tools",
  description: "Agent with built-in tools (web-search, http-get, file I/O, code-execute).",
  render: (opts: ScaffoldOptions): readonly TemplateFile[] => {
    return [{ path: "src/index.ts", content: renderIndex(opts) }];
  },
};

function renderIndex(opts: ScaffoldOptions): string {
  const model = providerDefaultModel(opts.provider);

  return `import { ReactiveAgents } from "reactive-agents";

${renderEnvGuard(opts)}

// withTools({ builtins: true }) opts in to the built-in tool layer:
// web-search, http-get, file-read/file-write, code-execute, and more.
// The agent picks tools by name — e.g. it can run the arithmetic below
// through code-execute.
const agent = await ReactiveAgents.create()
  .withName("tool-using-assistant")
  .withProvider("${providerRuntimeName(opts.provider)}")
  .withModel("${model}")
  .withTools({ builtins: true })
  .withReasoning({ defaultStrategy: "reactive" })
  .withMaxIterations(6)
  .build()
  .catch(fail);

const task = process.argv.slice(2).join(" ") ||
  "Compute (123 * 456) + (789 / 3) and explain the result.";

console.log(\`> \${task}\\n\`);

const result = await agent.run(task).catch(fail);

console.log(result.output);

// The billed total for the run (every LLM call, any background debrief included).
const cost = (await result.totalCost?.()) ?? { usd: result.metadata.cost, complete: result.metadata.costComplete !== false };
console.log(\`\\nSteps: \${result.metadata.stepsCount} | Strategy: \${result.metadata.strategyUsed ?? "default"} | Cost: \${formatCost(cost)}\`);

${renderCostHelper(opts)}

${renderFailHelper()}
`;
}
