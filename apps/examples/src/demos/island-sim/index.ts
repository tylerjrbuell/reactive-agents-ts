/**
 * Demo: Island survival simulation
 *
 * A multi-file demo: a deterministic engine runs castaways on an island and serves a live dashboard
 * in the browser. Agents are optional add-ons: one generates the island with `.withOutputSchema()`,
 * one narrates each day, and survivor decisions can go through a structured-output or judgment agent.
 *
 * What it shows:
 * - Agents as parts of a larger program: the engine owns the rules, a model only fills typed slots
 * - `.withOutputSchema()` for a typed world blueprint, with a deterministic fallback when it fails
 * - Every model call degrades to scripted behavior, so the simulation never stalls
 *
 * Needs: nothing. With no model it uses a seeded fallback island and scripted survivors. A local
 * Ollama (or `--provider` and an API key) adds the generated island and the narrator.
 *
 * Usage:
 *   bun run apps/examples/src/demos/island-sim/index.ts        # then open http://localhost:3007
 *   bun run apps/examples/src/demos/island-sim/index.ts --provider ollama --model cogito:14b --port 3007
 *
 * This file is the entry point; the folders beside it (engine, world, decision, narrator, ui) are
 * its modules. See README.md in this folder for the game rules and controls.
 */
import { ReactiveAgents } from "reactive-agents";
import type { WorldState } from "./world/schema.js";
import type { WorldGenerator } from "./world/generator.js";
import { makeLlmWorldGenerator } from "./world/generator.js";
import type { DecisionMaker } from "./decision/types.js";
import { makeScriptedDecisionMaker } from "./decision/types.js";
import { runTick } from "./engine/tick.js";
import { type Rng, makeRng } from "./engine/rng.js";
import type { SimEvent } from "./engine/events.js";
import { renderPage } from "./ui/page.js";
import { makeFallbackWorld } from "./world/fallback.js";
import { WorldBlueprintSchema } from "./world/blueprint.js";
import { NarrationLogSchema, makeTemplateNarrator, makeLlmNarrator, type Narrator } from "./narrator/narrator.js";
import { makeLlmDecisionMaker } from "./decision/llm.js";
import { makeCampJudgmentDecisionMaker } from "./decision/judgment.js";
import { ActionRequestSchema } from "./world/schema.js";

type SequencedEvent = { sequence: number; event: SimEvent };
const MAX_RETAINED_EVENTS = 300;

/** Remove hidden island facts before exposing simulation state to the viewer. */
export function viewerSafeState(world: WorldState) {
  const gameplay = world.gameplay;
  return {
    island: world.island,
    terrain: world.terrain,
    weather: world.weather,
    clock: world.clock,
    resources: world.resources,
    structures: world.structures,
    agents: world.agents,
    gameplay: gameplay ? {
      campCache: gameplay.campCache,
      objectives: gameplay.objectives,
      alliances: gameplay.alliances.map((alliance) => ({
        id: alliance.id,
        name: alliance.name,
        members: alliance.members,
        formedAtTick: alliance.formedAtTick,
        stashUnits: alliance.stash.reduce((total, item) => total + item.qty, 0),
      })),
      exiles: gameplay.exiles,
      nextTwistTick: gameplay.nextTwistTick,
      twistCount: gameplay.twistCount,
      rescueAtTick: gameplay.rescueAtTick,
      discovered: gameplay.discovered ?? [],
      poisonedSpring: gameplay.poisonedSpring,
      nextCouncilTick: gameplay.nextCouncilTick,
      lastVote: gameplay.lastVote,
      idolClues: gameplay.idolClues ?? [],
      idols: (gameplay.idols ?? []).map((idol) => ({
        id: idol.id,
        kind: idol.kind,
        scope: idol.scope,
        holderId: idol.holderId,
        expiresAtTick: idol.expiresAtTick,
        played: idol.played,
      })),
    } : undefined,
  };
}

/** A finished run's presentation data: who made it, who was lost, and the headline summary. */
export type FinaleView = {
  rescued: boolean;
  title: string;
  kicker: string;
  summary: string;
  roll: string[];
};

function deathDay(agent: WorldState["agents"][number]): number {
  return Math.floor((agent.demise?.tick ?? 0) / 24) + 1;
}

/**
 * Compute the end-of-run view from world state. Returns undefined while the run is still going.
 * Lives server-side so the wording (and the dead-vs-living filter) is unit-testable.
 */
export function finaleView(world: WorldState): FinaleView | undefined {
  const rescued = world.gameplay?.rescueAtTick !== undefined;
  const dead = world.agents.filter((agent) => agent.status === "dead");
  const allLost = world.agents.length > 0 && dead.length === world.agents.length;
  if (!rescued && !allLost) return undefined;
  const survivors = world.agents.filter((agent) => agent.status !== "dead");
  const days = world.clock.day;
  const hours = world.clock.tick;
  const alliances = world.gameplay?.alliances.length ?? 0;
  const discovered = world.gameplay?.discovered?.length ?? 0;
  if (rescued) {
    return {
      rescued: true,
      title: "🛟 Rescued",
      kicker: "The castaways are going home",
      summary: `The boat reached the shore after ${hours} hours (${days} days). ${survivors.length} of ${world.agents.length} castaways made it home, with ${alliances} alliance${alliances === 1 ? "" : "s"} standing and ${discovered} secret${discovered === 1 ? "" : "s"} uncovered.`,
      roll: survivors.map((agent) => `✅ ${agent.name}`),
    };
  }
  const lastDay = dead.reduce((latest, agent) => Math.max(latest, deathDay(agent)), days);
  return {
    rescued: false,
    title: "💀 All lost",
    kicker: "The island kept them all",
    summary: `All ${world.agents.length} castaways were lost by Day ${lastDay}, after ${hours} hours. ${alliances} alliance${alliances === 1 ? "" : "s"} and ${discovered} secret${discovered === 1 ? "" : "s"} were not enough to save them.`,
    roll: dead.map((agent) => `💀 ${agent.name} · Day ${deathDay(agent)} · ${String(agent.demise?.cause ?? "unknown").replace(/_/g, " ")}`),
  };
}

/** Own simulation state, deterministic ticks, playback controls, and the recent event window. */
export class SimController {
  world: WorldState | null = null;
  running = false;
  speed = 1;
  selectedAgentId: string | null = null;
  private gameOver = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private rng: Rng;
  private eventSequence = 0;
  private retainedEvents: SequencedEvent[] = [];
  private lastNarrationDay = 1;

  constructor(
    private readonly worldGenerator: WorldGenerator,
    private readonly makeDecisionMaker: () => DecisionMaker,
    private readonly narrator: Narrator = makeTemplateNarrator(),
  ) {
    this.rng = makeRng(Date.now());
  }

  /** Generate and install a new island, clearing its prior event history. */
  async newSimulation(): Promise<void> {
    this.pause();
    const result = await this.worldGenerator.generate(Date.now());
    this.world = result.world;
    this.rng = makeRng(result.world.seed);
    this.retainedEvents = [];
    this.eventSequence = 0;
    this.speed = 1;
    this.gameOver = false;
    this.lastNarrationDay = result.world.clock.day;
    this.narrator.reset();
    this.selectedAgentId = null;
  }

  /** Advance exactly one in-world hour and retain all resulting narrative events. */
  async step(): Promise<void> {
    if (!this.world) return;
    const result = await runTick(this.world, this.makeDecisionMaker(), this.rng);
    this.world = result.world;
    this.retainedEvents.push(...result.events.map((event) => ({
      sequence: ++this.eventSequence,
      event,
    })));
    if (this.retainedEvents.length > MAX_RETAINED_EVENTS) {
      this.retainedEvents.splice(0, this.retainedEvents.length - MAX_RETAINED_EVENTS);
    }
    const rescued = result.events.some((event) => event.kind === "rescue-arrived");
    const lost = this.world.agents.length > 0 && this.world.agents.every((agent) => agent.status === "dead");
    if (lost && !this.retainedEvents.some((item) => item.event.kind === "all-lost")) {
      this.retainedEvents.push({
        sequence: ++this.eventSequence,
        event: {
          kind: "all-lost",
          tick: this.world.clock.tick,
          names: this.world.agents.map((agent) => `${agent.name} · Day ${Math.floor((agent.demise?.tick ?? 0) / 24) + 1} · ${String(agent.demise?.cause ?? "unknown").replace(/_/g, " ")}`),
        },
      });
    }
    if (rescued || lost) {
      this.gameOver = true;
      this.pause();
      this.writeEpilogue();
    }
    this.narrateClosedDay();
  }

  /** Close the chronicle with a final entry for the ending day if one is not already written. */
  private writeEpilogue(): void {
    const world = this.world;
    if (!world) return;
    const day = world.clock.day;
    if (this.narrator.chronicle().at(-1)?.day === day) return;
    this.narrator.narrate({
      world,
      day,
      dayStartTick: Math.max(0, (day - 1) * 24),
      dayEndTick: world.clock.tick,
      events: this.retainedEvents,
    });
  }

  /** When a day closes, hand the day's events to the narrator and retain the recap. */
  private narrateClosedDay(): void {
    const world = this.world;
    if (!world || world.clock.day <= this.lastNarrationDay) return;
    this.lastNarrationDay = world.clock.day;
    const day = world.clock.day - 1;
    const dayStartTick = Math.max(0, (day - 1) * 24);
    const dayEndTick = (day - 1) * 24 + 23;
    void Promise.resolve(this.narrator.narrate({ world, day, dayStartTick, dayEndTick, events: this.retainedEvents }));
  }

  /** Resume autonomous island simulation. */
  play(): void {
    if (!this.world || this.running) return;
    this.running = true;
    this.scheduleTick();
  }

  /** Pause autonomous island simulation and clear its pending timer. */
  pause(): void {
    this.running = false;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
  }

  /** Set playback pace to a finite positive number of simulation ticks per second. */
  setSpeed(ticksPerSecond: number): void {
    if (!Number.isFinite(ticksPerSecond) || ticksPerSecond <= 0) return;
    this.speed = Math.min(ticksPerSecond, 20);
    if (this.running) this.scheduleTick();
  }

  /** Select a castaway for server-side clients. */
  selectAgent(id: string): void {
    this.selectedAgentId = id;
  }

  /** Return the current world, if initialized. */
  getWorld(): WorldState | null {
    return this.world;
  }

  /** Return whether automatic playback is active. */
  getRunning(): boolean {
    return this.running;
  }

  /** Return current playback speed. */
  getSpeed(): number {
    return this.speed;
  }

  /** Return the selected castaway identifier. */
  getSelectedAgentId(): string | null {
    return this.selectedAgentId;
  }

  /** Return whether the story has reached an ending (rescue or all lost). */
  isGameOver(): boolean {
    return this.gameOver;
  }

  /** Return the narrator's retained chronicle, newest last. */
  getChronicle() {
    return this.narrator.chronicle();
  }

  /** Read retained events newer than a client cursor. */
  getEventsAfter(sequence: number): { events: SequencedEvent[]; latestSequence: number } {
    return {
      events: this.retainedEvents.filter((item) => item.sequence > sequence),
      latestSequence: this.eventSequence,
    };
  }

  private scheduleTick(): void {
    if (!this.running) return;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => {
      void this.step()
        .catch(() => this.pause())
        .finally(() => this.scheduleTick());
    }, 1000 / this.speed);
  }
}

/** Create a controller from injectable world, decision, and narrator strategies. */
export function makeController(deps: {
  worldGenerator: WorldGenerator;
  makeDecisionMaker: () => DecisionMaker;
  narrator?: Narrator;
}): SimController {
  return new SimController(deps.worldGenerator, deps.makeDecisionMaker, deps.narrator ?? makeTemplateNarrator());
}

/** Create the interactive HTTP server for the island simulation. */
export function createServer(controller: SimController, port: number = 0) {
  const server = Bun.serve({
    port,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/") {
        return new Response(renderPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (url.pathname === "/api/state" && request.method === "GET") {
        const world = controller.getWorld();
        if (!world) return Response.json({ error: "no world" }, { status: 400 });
        return Response.json({
          ...viewerSafeState(world),
          simulation: {
            running: controller.getRunning(),
            speed: controller.getSpeed(),
            gameOver: controller.isGameOver(),
            finale: controller.isGameOver() ? finaleView(world) : undefined,
          },
        });
      }
      if (url.pathname === "/api/events" && request.method === "GET") {
        const requested = Number(url.searchParams.get("after") ?? 0);
        const after = Number.isSafeInteger(requested) && requested >= 0 ? requested : 0;
        return Response.json(controller.getEventsAfter(after));
      }
      if (url.pathname === "/api/chronicle" && request.method === "GET") {
        return Response.json(controller.getChronicle());
      }
      if (request.method !== "POST") return new Response("Not found", { status: 404 });
      if (url.pathname === "/api/new-simulation") {
        await controller.newSimulation();
        return Response.json({ success: true });
      }
      if (url.pathname === "/api/play") {
        controller.play();
        return Response.json({ success: true });
      }
      if (url.pathname === "/api/pause") {
        controller.pause();
        return Response.json({ success: true });
      }
      if (url.pathname === "/api/step") {
        await controller.step();
        return Response.json({ success: true });
      }
      if (url.pathname === "/api/speed") {
        const body: unknown = await request.json();
        if (typeof body !== "object" || body === null || !("speed" in body) || typeof body.speed !== "number") {
          return Response.json({ error: "speed must be a number" }, { status: 400 });
        }
        controller.setSpeed(body.speed);
        return Response.json({ success: true, speed: controller.getSpeed() });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  return { server, stop: () => server.stop(true) };
}

/** Result contract consumed by the examples runner. */
export type ExampleResult = {
  passed: boolean;
  output: string;
  steps: number;
  tokens: number;
  durationMs: number;
};

/** Optional provider selection accepted by the examples runner. */
export type RunConfig = {
  provider?: string;
  model?: string;
};

/** CLI flags (and env fallbacks) for the standalone demo server. */
export type DemoArgs = {
  provider: DemoProvider;
  model: string;
  port: number;
  minds: MindsMode;
};

export const MINDS_MODES = ["scripted", "judgment", "llm"] as const;
export type MindsMode = (typeof MINDS_MODES)[number];

function asMinds(raw: string | undefined): MindsMode | undefined {
  return (MINDS_MODES as readonly string[]).includes(raw ?? "") ? (raw as MindsMode) : undefined;
}

const KNOWN_PROVIDERS = ["anthropic", "openai", "ollama", "gemini", "litellm", "groq", "xai", "test"] as const;
export type DemoProvider = typeof KNOWN_PROVIDERS[number];

function asProvider(raw: string | undefined): DemoProvider {
  return (KNOWN_PROVIDERS as readonly string[]).includes(raw ?? "") ? (raw as DemoProvider) : "ollama";
}

/**
 * Parse `rax examples demo island-sim [--provider p] [--model m] [--port n] [--minds mode]`
 * passthrough args. Explicit flags win, then `ISLAND_SIM_PROVIDER`,
 * `ISLAND_SIM_MODEL`, `PORT`, `ISLAND_SIM_JUDGMENT` / `ISLAND_SIM_LLM_DECISIONS`,
 * then built-in defaults.
 */
export function parseDemoArgs(argv: readonly string[] = []): DemoArgs {
  const take = (name: string): string | undefined => {
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index]!;
      if (arg === `--${name}`) return argv[index + 1];
      if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
    }
    return undefined;
  };
  const port = Number(take("port") ?? process.env.PORT);
  const minds = asMinds(take("minds"))
    ?? (process.env.ISLAND_SIM_JUDGMENT === "1" ? "judgment" : undefined)
    ?? (process.env.ISLAND_SIM_LLM_DECISIONS === "1" ? "llm" : undefined)
    ?? "scripted";
  return {
    provider: asProvider(take("provider") ?? process.env.ISLAND_SIM_PROVIDER),
    model: take("model") ?? process.env.ISLAND_SIM_MODEL ?? "cogito:14b",
    port: Number.isSafeInteger(port) && port > 0 ? port : 3007,
    minds,
  };
}

/** Run a deterministic 100-hour offline simulation for the examples runner. */
export async function run(config: RunConfig = {}): Promise<ExampleResult> {
  const startedAt = Date.now();
  try {
    const provider = asProvider(config.provider ?? process.env.ISLAND_SIM_PROVIDER);
    const model = config.model ?? process.env.ISLAND_SIM_MODEL ?? "cogito:14b";
    const live = provider !== "test";
    let worldGenerator: WorldGenerator = {
      generate: async (seed) => ({ world: makeFallbackWorld(seed), source: "fallback", attempts: 0 }),
    };
    let narrator: Narrator = makeTemplateNarrator();
    let worldSource = "fallback";
    if (live) {
      try {
        const agent = await ReactiveAgents.create()
          .withName("island-sim-blueprint")
          .withProvider(provider)
          .withModel(model)
          .withMaxIterations(1)
          .withOutputSchema(WorldBlueprintSchema)
          .build();
        worldGenerator = makeLlmWorldGenerator({
          run: async (prompt) => {
            const result = await agent.run(prompt);
            return {
              ...(result.object === undefined ? {} : { object: result.object }),
              ...(result.objectError === undefined ? {} : { objectError: result.objectError }),
            };
          },
        });
        worldSource = "blueprint";
      } catch {
        worldSource = "fallback";
      }
    }
    const controller = makeController({
      worldGenerator: {
        generate: async (seed) => {
          const result = await worldGenerator.generate(seed);
          worldSource = result.source;
          return result;
        },
      },
      makeDecisionMaker: () => makeScriptedDecisionMaker(),
      narrator,
    });
    await controller.newSimulation();
    for (let index = 0; index < 100; index += 1) await controller.step();
    const world = controller.getWorld();
    return {
      passed: world !== null && world.clock.tick === 100,
      output: world ? `Simulated 100 hours with ${world.agents.filter((agent) => agent.status !== "dead").length} survivors (${provider}/${model}, ${worldSource} island).` : "Simulation did not initialize.",
      steps: 100,
      tokens: 0,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      passed: false,
      output: error instanceof Error ? error.message : String(error),
      steps: 0,
      tokens: 0,
      durationMs: Date.now() - startedAt,
    };
  }
}

async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.info([
      "Island survival demo server.",
      "",
      "Usage: bun run island-sim/index.ts [--provider <name>] [--model <name>] [--port <n>] [--minds <mode>]",
      "   or: rax examples demo island-sim [--provider <name>] [--model <name>] [--port <n>] [--minds <mode>]",
      "",
      "  --provider <name>  LLM provider for the blueprint, narrator, and optional minds (default: ollama; ISLAND_SIM_PROVIDER)",
      "  --model <name>     Model for those agents (default: cogito:14b; ISLAND_SIM_MODEL)",
      "  --port <n>         HTTP port (default: 3007; PORT)",
      "  --minds <mode>     Survivor minds: scripted (default), judgment, llm",
      "                     judgment/llm are high latency/expense and need a live provider.",
      "                     Explicit --minds wins; otherwise ISLAND_SIM_JUDGMENT=1 opts into",
      "                     judgment minds and ISLAND_SIM_LLM_DECISIONS=1 into LLM minds.",
    ].join("\n"));
    return;
  }
  const { provider, model, port, minds } = parseDemoArgs(argv);
  let worldGenerator: WorldGenerator = {
    generate: async (seed) => ({ world: makeFallbackWorld(seed), source: "fallback", attempts: 0 }),
  };
  let narrator: Narrator = makeTemplateNarrator();
  let llmMakeDecisionMaker: (() => DecisionMaker) | null = null;
  try {
    const agent = await ReactiveAgents.create()
      .withName("island-sim-blueprint")
      .withProvider(provider)
      .withModel(model)
      .withMaxIterations(1)
      .withOutputSchema(WorldBlueprintSchema)
      .build();
    worldGenerator = makeLlmWorldGenerator({
      run: async (prompt) => {
        const result = await agent.run(prompt);
        return {
          ...(result.object === undefined ? {} : { object: result.object }),
          ...(result.objectError === undefined ? {} : { objectError: result.objectError }),
        };
      },
    });
    console.info(`Island blueprint generator configured: ${provider}/${model}`);

    try {
      const narratorAgent = await ReactiveAgents.create()
        .withName("island-story-narrator")
        .withProvider(provider)
        .withModel(model)
        .withMaxIterations(1)
        .withSystemPrompt("You are the resident narrator of a castaway survival chronicle. Write short, evocative reality-TV recaps.")
        .withOutputSchema(NarrationLogSchema)
        .build();
      narrator = makeLlmNarrator({
        run: async (prompt) => {
          const result = await narratorAgent.run(prompt);
          return {
            ...(result.object === undefined ? {} : { object: result.object }),
            ...(result.objectError === undefined ? {} : { objectError: result.objectError }),
          };
        },
      });
      console.info(`Narrator agent configured: ${provider}/${model}`);
    } catch (error) {
      console.info(`Narrator using the deterministic template: ${error instanceof Error ? error.message : String(error)}`);
    }

    let makeDecisionMakersLocal: () => DecisionMaker = () => makeScriptedDecisionMaker();
    let mindLabel = "scripted";

    llmMakeDecisionMaker = makeDecisionMakersLocal;
  } catch (error) {
    console.info(`Using deterministic island fallback: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Survivor minds wire independently: a worldgen or narrator failure must
  // never silently cancel the judgment path (or vice versa).
  let mindLabel = "scripted";
  if (minds === "judgment") {
    try {
      const backend = process.env.TYPESAFE_API_KEY ? "jev" as const : "ollama" as const;
      const survivorAgent = await ReactiveAgents.create()
        .withName("island-survivor-judge")
        .withProvider(provider)
        .withModel(model)
        .withMaxIterations(1)
        .withSystemPrompt("You are one castaway's instincts. Answer each judgment question with the most survival-savvy choice.")
        .withJudgment(backend === "jev" ? {} : { backend, baseUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434" })
        .build();
      const judgeAgent = {
        judge: async (input: { state: unknown; questions: Record<string, unknown> }) => {
          const answers = await survivorAgent.judge({
            state: input.state as never,
            questions: input.questions as never,
          });
          return answers as unknown as Record<string, { kind: "choice" | "score" | "noul"; value?: string; confidence?: number; calibrated?: boolean; probabilities?: Record<string, number> }>;
        },
      };
      const judging = makeCampJudgmentDecisionMaker(judgeAgent, () => makeScriptedDecisionMaker());
      llmMakeDecisionMaker = () => judging;
      mindLabel = `judgment(${backend})`;
      console.info(`Judgment survivor decisions enabled (high latency/expense): ${backend} backend camp-batched to 1 judge call per tick; falls back to scripted minds`);
    } catch (error) {
      mindLabel = "scripted";
      console.info(`Judgment survivor decisions unavailable; using scripted minds: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (minds === "llm") {
    try {
      const survivorAgent = await ReactiveAgents.create()
        .withName("island-survivor-mind")
        .withProvider(provider)
        .withModel(model)
        .withMaxIterations(1)
        .withSystemPrompt("You are one castaway's instincts. Respond with JSON only.")
        .withOutputSchema(ActionRequestSchema)
        .build();
      llmMakeDecisionMaker = () => makeLlmDecisionMaker({
        run: async (prompt: string) => {
          const result = await survivorAgent.run(prompt);
          return {
            ...(result.object === undefined ? {} : { object: result.object }),
            ...(result.objectError === undefined ? {} : { objectError: result.objectError }),
          };
        },
      }, () => makeScriptedDecisionMaker());
      mindLabel = `llm(${provider}/${model})`;
      console.info(`LLM survivor decisions enabled (high latency/expense): ${provider}/${model}`);
    } catch (error) {
      mindLabel = "scripted";
      console.info(`LLM survivor decisions unavailable; using scripted minds: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.info(`Survivor minds: ${mindLabel}`);

  const controller = makeController({
    worldGenerator,
    makeDecisionMaker: llmMakeDecisionMaker ?? (() => makeScriptedDecisionMaker()),
    narrator,
  });
  await controller.newSimulation();
  controller.play();
  const { server, stop } = createServer(controller, port);
  console.info(`Island survival demo listening on http://localhost:${server.port} (${provider}/${model})`);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (import.meta.main) await main();
