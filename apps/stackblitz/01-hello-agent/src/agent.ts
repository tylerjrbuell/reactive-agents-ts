/**
 * Hello Agent -- watch a Reactive Agent think, live.
 *
 * One question in, one answer out - but nothing is hidden: tokens
 * stream as they're generated, every reasoning iteration announces
 * itself, and the run finishes with an evidence receipt grading HOW
 * the answer was produced.
 *
 * No key? It runs keyless on the framework's built-in `test` provider
 * (scripted answers, clearly labelled). For a real model, open .env,
 * paste a key (GOOGLE_API_KEY recommended - free tier at ai.google.dev)
 * and restart the terminal. The demo auto-detects which provider you
 * configured; see .env.example for all options.
 *
 * Note: all async work lives inside main() (no top-level await) so the
 * entry also loads under StackBlitz WebContainer module evaluation.
 */

import { ReactiveAgents } from "reactive-agents";
import {
  createFinisher,
  hasKeyFor,
  printKeylessNotice,
  printSetupGuide,
  resolveProvider,
} from "./env-setup.ts";

// With no key in .env, the demo falls back to the keyless `test` provider.
const provider = resolveProvider("test");
const model = process.env.MODEL?.trim() || undefined;
const keyless = provider === "test";
const MAX_ITERATIONS = 3;

const question =
  process.env.QUESTION ??
  "You are on-call for a payments API. List three plausible causes of a sudden 500 spike right after a deploy, ranked by how fast you would check each.";

/** The keyless run's answer: scripted, and it says so. */
const SCRIPTED_ANSWER =
  "(Scripted answer from the keyless test provider.)\n" +
  "1. A config or secret the new build reads is missing or wrong: check the deploy diff and env first.\n" +
  "2. A database migration that the new code expects did not run: check migration status.\n" +
  "3. A dependency or upstream API changed behaviour: check error logs for the failing call.";

async function main(): Promise<void> {
  if (!hasKeyFor(provider)) {
    printSetupGuide();
    return;
  }
  if (keyless) printKeylessNotice();

  let builder = ReactiveAgents.create()
    .withName("hello-agent")
    .withProvider(provider);

  if (model) builder = builder.withModel(model);
  if (keyless) builder = builder.withTestScenario([{ text: SCRIPTED_ANSWER }]);

  const agent = await builder
    .withObservability({ verbosity: "minimal" }) // quiet framework logs - the demo's own stream prints carry the story
    .withReasoning()
    .withMaxIterations(MAX_ITERATIONS)
    .build();

  const finisher = createFinisher();

  console.log(
    `\nProvider: ${provider}${keyless ? " (keyless, scripted answers)" : model ? ` (${model})` : " (provider default)"}`
  );
  console.log(`Question: ${question}\n`);
  console.log("--- streaming (tokens + iterations appear live) ---");

  let output = "";
  let completed = false;
  let failure = "";
  let receiptLine = "";
  // IterationProgress arrives AFTER an iteration ends, so the header for
  // the next iteration prints when its first token arrives.
  let finishedIterations = 0;
  let headerShown = false;

  for await (const event of agent.runStream(question)) {
    switch (event._tag) {
      case "IterationProgress":
        finishedIterations = event.iteration;
        headerShown = false;
        break;
      case "TextDelta":
        if (!headerShown) {
          console.log(`\n[iteration ${finishedIterations + 1}/${MAX_ITERATIONS}]`);
          headerShown = true;
        }
        process.stdout.write(event.text);
        break;
      case "StreamCompleted": {
        console.log();
        output = event.output;
        completed = true;
        const verdict = event.receipt?.verdict ?? "ungraded";
        const confidence = event.receipt
          ? ` ${(event.receipt.confidence * 100).toFixed(0)}%`
          : "";
        receiptLine = `verdict: ${verdict}${confidence}`;
        console.log("\n--- Evidence receipt ---");
        console.log(`  ${receiptLine} (grades the evidence trail, not the answer's truth)`);
        console.log(`  duration: ${event.metadata.duration}ms`);
        console.log(`  steps:    ${event.metadata.stepsCount}`);
        console.log(`  tokens:   ${event.metadata.tokensUsed}${keyless ? " (test provider: no model ran)" : ""}`);
        console.log(`  cost:     $${event.metadata.cost.toFixed(6)}`);
        break;
      }
      case "StreamError":
        failure = event.cause;
        break;
    }
  }

  await agent.dispose();

  finisher.add({
    label: `hello run (${provider})`,
    ok: completed && output.length > 0,
    detail: failure || undefined,
  });
  finisher.report();

  console.log(
    keyless
      ? "\nThat was keyless mode. Paste a key into .env and restart the terminal to run a real model."
      : "\nDone. Edit src/agent.ts or set QUESTION in .env to make it yours."
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
