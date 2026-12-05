import type { ScaffoldOptions, Template, TemplateFile } from "../types.js";
import { providerDefaultModel, providerRuntimeName } from "../lib/provider-config.js";
import { renderCostHelper, renderEnvGuard, renderFailHelper } from "./shared.js";

export const streamingTemplate: Template = {
  name: "streaming",
  description: "Token-by-token streaming via agent.runStream().",
  render: (opts: ScaffoldOptions): readonly TemplateFile[] => {
    return [{ path: "src/index.ts", content: renderIndex(opts) }];
  },
};

function renderIndex(opts: ScaffoldOptions): string {
  const model = providerDefaultModel(opts.provider);

  return `import { ReactiveAgents } from "reactive-agents";

${renderEnvGuard(opts)}

const agent = await ReactiveAgents.create()
  .withName("streaming-assistant")
  .withProvider("${providerRuntimeName(opts.provider)}")
  .withModel("${model}")
  .withMaxIterations(3)
  .build()
  .catch(fail);

const task = process.argv.slice(2).join(" ") || "Write a haiku about token streaming.";

console.log(\`> \${task}\\n\`);

// runStream() yields AgentStreamEvents as the agent thinks + acts. The union
// is discriminated by \`_tag\`: "TextDelta" carries assistant token chunks,
// "IterationProgress" marks each reasoning iteration, and "StreamCompleted" /
// "StreamError" always end the stream. (Build with .withStreaming({ density:
// "full" }) to also receive phase/tool/thought events.)
for await (const event of agent.runStream(task)) {
  switch (event._tag) {
    case "TextDelta":
      process.stdout.write(event.text);
      break;
    case "IterationProgress":
      // one reasoning iteration finished (event.iteration / event.maxIterations)
      break;
    case "StreamCompleted":
      // A failed run (e.g. a rejected API key) still completes the stream:
      // \`event.error\` carries the cause.
      if (event.error) {
        console.error(\`\\n[error] \${event.error}\`);
        process.exitCode = 1;
      } else {
        const cost = { usd: event.metadata.cost, complete: event.metadata.costComplete !== false };
        console.log(\`\\n\\n[done] steps=\${event.metadata.stepsCount} cost=\${formatCost(cost)}\`);
      }
      break;
    case "StreamError":
      console.error(\`\\n[error] \${event.cause}\`);
      process.exitCode = 1;
      break;
  }
}

${renderCostHelper(opts)}

${renderFailHelper()}
`;
}
