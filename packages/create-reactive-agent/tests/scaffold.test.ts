import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { scaffold } from "../src/lib/scaffold.js";
import { renderTemplate, listTemplates, getTemplate } from "../src/templates/index.js";
import {
  detectProviderFromEnv,
  providerDefaultModel,
  providerEnvVar,
  providerImport,
  providerRuntimeName,
  KEY_PLACEHOLDER,
  OLLAMA_MODEL_SIZE,
} from "../src/lib/provider-config.js";
import { KEYLESS_HINT } from "../src/templates/shared.js";
import type { Provider, TemplateName, ScaffoldOptions } from "../src/types.js";

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "cra-test-"));
});

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function baseOpts(over: Partial<ScaffoldOptions> = {}): ScaffoldOptions {
  return {
    dir: path.join(tmpRoot, "proj"),
    projectName: "proj",
    template: "minimal",
    provider: "anthropic",
    packageManager: "bun",
    ...over,
  };
}

describe("provider-config", () => {
  test("env var map", () => {
    expect(providerEnvVar("anthropic")).toBe("ANTHROPIC_API_KEY");
    expect(providerEnvVar("openai")).toBe("OPENAI_API_KEY");
    expect(providerEnvVar("google")).toBe("GOOGLE_API_KEY");
    expect(providerEnvVar("ollama")).toBeNull();
  });

  test("default model per provider", () => {
    for (const p of ["anthropic", "openai", "google", "ollama"] as const) {
      const m = providerDefaultModel(p);
      expect(m.length).toBeGreaterThan(0);
    }
  });

  // Audit P1-1: a keyless stranger was defaulted to anthropic and hit a key
  // error. Same rule as `rax init`: the env key picks, else ollama.
  test("default provider: env key picks it, no key falls back to ollama", () => {
    expect(detectProviderFromEnv({})).toBe("ollama");
    expect(detectProviderFromEnv({ ANTHROPIC_API_KEY: "k" })).toBe("anthropic");
    expect(detectProviderFromEnv({ OPENAI_API_KEY: "k" })).toBe("openai");
    expect(detectProviderFromEnv({ GEMINI_API_KEY: "k" })).toBe("google");
    expect(detectProviderFromEnv({ GROQ_API_KEY: "k" })).toBe("groq");
    expect(detectProviderFromEnv({ XAI_API_KEY: "k" })).toBe("xai");
    expect(detectProviderFromEnv({ ANTHROPIC_API_KEY: "" })).toBe("ollama");
  });

  test("xai default is grok-4.7 (grok-4 is off xAI's price list: every run would report cost unknown)", () => {
    expect(providerDefaultModel("xai")).toBe("grok-4.7");
  });

  test("provider import name is identity", () => {
    for (const p of ["anthropic", "openai", "google", "ollama"] as const) {
      expect(providerImport(p)).toBe(p);
    }
  });

  test("runtime provider name maps google → gemini, identity otherwise", () => {
    expect(providerRuntimeName("google")).toBe("gemini");
    for (const p of ["anthropic", "openai", "ollama", "groq", "xai"] as const) {
      expect(providerRuntimeName(p)).toBe(p);
    }
  });
});

describe("templates registry", () => {
  test("lists all templates", () => {
    const list = listTemplates();
    expect(list.length).toBe(7);
    const names = list.map((t) => t.name).sort();
    expect(names).toEqual([
      "cloudflare-worker",
      "minimal",
      "streaming",
      "with-approval-gates",
      "with-memory",
      "with-structured-output",
      "with-tools",
    ]);
  });

  test("each template has a non-empty description", () => {
    for (const t of listTemplates()) {
      expect(t.description.length).toBeGreaterThan(10);
    }
  });

  test("getTemplate returns the same object as listTemplates", () => {
    expect(getTemplate("minimal").name).toBe("minimal");
    expect(getTemplate("with-tools").name).toBe("with-tools");
    expect(getTemplate("streaming").name).toBe("streaming");
  });
});

describe("renderTemplate", () => {
  test("emits shared + template files", () => {
    const files = renderTemplate(baseOpts());
    const paths = files.map((f) => f.path);
    expect(paths).toContain("package.json");
    expect(paths).toContain("tsconfig.json");
    expect(paths).toContain(".env.example");
    expect(paths).toContain(".gitignore");
    expect(paths).toContain("README.md");
    expect(paths).toContain("src/index.ts");
  });

  test("package.json embeds project name + reactive-agents dep", () => {
    const files = renderTemplate(baseOpts({ projectName: "demo-app" }));
    const pkg = files.find((f) => f.path === "package.json")!;
    const parsed = JSON.parse(pkg.content) as Record<string, unknown>;
    expect(parsed.name).toBe("demo-app");
    // The pin must track THIS package's own package.json version (the lockstep
    // release stamps it) - templates use >=0.14 APIs (withOutputSchema /
    // withDurableRuns / withApprovalPolicy), so a stale literal scaffolds
    // projects that cannot compile. See tests/scaffold-version.test.ts.
    const ownVersion = (JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string }).version;
    expect((parsed.dependencies as Record<string, string>)["reactive-agents"]).toBe(`^${ownVersion}`);
    expect((parsed.engines as Record<string, string>).node).toBe(">=22.5");
  });

  test(".env.example contains env var for cloud providers", () => {
    for (const p of ["anthropic", "openai", "google"] as const) {
      const files = renderTemplate(baseOpts({ provider: p }));
      const env = files.find((f) => f.path === ".env.example")!;
      expect(env.content).toContain(providerEnvVar(p)!);
    }
  });

  test(".env.example for ollama does NOT require a key", () => {
    const files = renderTemplate(baseOpts({ provider: "ollama" }));
    const env = files.find((f) => f.path === ".env.example")!;
    expect(env.content).toContain("Ollama");
    expect(env.content).not.toContain("API_KEY");
  });

  test("npm packageManager uses tsx in start script", () => {
    const files = renderTemplate(baseOpts({ packageManager: "npm" }));
    const pkg = JSON.parse(files.find((f) => f.path === "package.json")!.content) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts.start).toContain("tsx");
    expect(pkg.devDependencies.tsx).toBeDefined();
  });

  test("bun packageManager uses bun in start script", () => {
    const files = renderTemplate(baseOpts({ packageManager: "bun" }));
    const pkg = JSON.parse(files.find((f) => f.path === "package.json")!.content) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts.start).toContain("bun run");
    expect(pkg.devDependencies["bun-types"]).toBeDefined();
  });
});

describe("template-specific output", () => {
  const templates: TemplateName[] = [
    "minimal",
    "with-tools",
    "streaming",
    "with-structured-output",
    "with-approval-gates",
    "with-memory",
  ];
  const providers: Provider[] = ["anthropic", "openai", "google", "ollama"];

  for (const t of templates) {
    for (const p of providers) {
      test(`${t} × ${p} renders compilable index.ts`, () => {
        const files = renderTemplate(baseOpts({ template: t, provider: p }));
        const idx = files.find((f) => f.path === "src/index.ts")!;
        expect(idx.content).toContain('import { ReactiveAgents } from "reactive-agents"');
        // Generated code must use the framework's registered provider name
        // ("gemini"), even when the CLI input alias is "google".
        expect(idx.content).toContain(`.withProvider("${providerRuntimeName(p)}")`);
        expect(idx.content).toContain(`.withModel("${providerDefaultModel(p)}")`);
      });
    }
  }

  test("with-tools template calls .withTools({ builtins: true })", () => {
    const files = renderTemplate(baseOpts({ template: "with-tools" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain(".withTools({ builtins: true })");
  });

  test("streaming template uses runStream() with the real _tag event API", () => {
    const files = renderTemplate(baseOpts({ template: "streaming" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain("agent.runStream(");
    // Real AgentStreamEvent union is discriminated by `_tag` (see
    // packages/runtime/src/stream-types.ts) — the old "text-delta"/"event.type"
    // shape never existed.
    expect(idx.content).toContain("event._tag");
    expect(idx.content).toContain('"TextDelta"');
    expect(idx.content).toContain("event.text");
    expect(idx.content).toContain('"StreamCompleted"');
    expect(idx.content).toContain('"StreamError"');
    expect(idx.content).not.toContain("text-delta");
    expect(idx.content).not.toContain("event.type");
  });

  test("google provider emits gemini in code but keeps GOOGLE_API_KEY env", () => {
    const files = renderTemplate(baseOpts({ provider: "google" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain('.withProvider("gemini")');
    expect(idx.content).not.toContain('.withProvider("google")');
    expect(idx.content).toContain("GOOGLE_API_KEY");
    const env = files.find((f) => f.path === ".env.example")!;
    expect(env.content).toContain("GOOGLE_API_KEY");
  });

  test("cost prints never show a partial total as exact", () => {
    for (const t of ["minimal", "with-tools", "streaming"] as const) {
      const idx = renderTemplate(baseOpts({ template: t })).find((f) => f.path === "src/index.ts")!;
      expect(idx.content).not.toContain("metadata.cost.toFixed");
      expect(idx.content).toContain("costComplete !== false");
      expect(idx.content).toContain("function formatCost(");
      expect(idx.content).toContain("(some prices unknown)");
    }
    for (const t of ["minimal", "with-tools"] as const) {
      const idx = renderTemplate(baseOpts({ template: t })).find((f) => f.path === "src/index.ts")!;
      expect(idx.content).toContain("await result.totalCost?.()");
    }
    const worker = renderTemplate(baseOpts({ template: "cloudflare-worker" })).find((f) => f.path === "src/index.ts")!;
    expect(worker.content).toContain("costComplete: result.metadata.costComplete !== false");
  });

  // Audit P1-11: an Ollama run printed "Cost: $0.000000".
  test("ollama cost prints $0 (local); cloud providers keep the exact figure", () => {
    for (const t of ["minimal", "with-tools", "streaming"] as const) {
      const local = renderTemplate(baseOpts({ template: t, provider: "ollama" })).find((f) => f.path === "src/index.ts")!;
      expect(local.content).toContain('if (cost.usd === 0) return "$0 (local)";');
      expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(local.content)).not.toThrow();
      const cloud = renderTemplate(baseOpts({ template: t, provider: "anthropic" })).find((f) => f.path === "src/index.ts")!;
      expect(cloud.content).not.toContain("(local)");
    }
  });

  test("minimal template does NOT call withTools or runStream", () => {
    const files = renderTemplate(baseOpts({ template: "minimal" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).not.toContain(".withTools()");
    expect(idx.content).not.toContain("runStream");
  });

  test("with-structured-output template declares a schema and reads result.object", () => {
    const files = renderTemplate(baseOpts({ template: "with-structured-output" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain(".withOutputSchema(");
    expect(idx.content).toContain("result.object");
    // adds the effect dependency it needs
    const pkg = JSON.parse(files.find((f) => f.path === "package.json")!.content) as {
      dependencies: Record<string, string>;
    };
    // The pin must match what the facade requires, or a scaffolded app can
    // resolve an effect version the framework does not support.
    const facade = JSON.parse(
      readFileSync(new URL("../../reactive-agents/package.json", import.meta.url), "utf8"),
    ) as { peerDependencies: { effect: string } };
    expect(pkg.dependencies.effect).toBe(facade.peerDependencies.effect);
  });

  test("with-approval-gates template wires durable runs + approval policy + onApproval", () => {
    const files = renderTemplate(baseOpts({ template: "with-approval-gates" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain(".withDurableRuns()");
    expect(idx.content).toContain(".withApprovalPolicy(");
    expect(idx.content).toContain("onApproval");
  });

  test("with-approval-gates template prompts the human and fails closed (never auto-approves)", () => {
    const files = renderTemplate(baseOpts({ template: "with-approval-gates" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain('from "node:readline/promises"');
    expect(idx.content).toContain("process.stdin.isTTY");
    expect(idx.content).not.toMatch(/const approve = true/);
    // AgentResult.status is absent on a finished run: print outcome first.
    expect(idx.content).toContain("result.outcome ?? result.status");
    // The generated file must be syntactically valid TypeScript.
    expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(idx.content)).not.toThrow();
  });

  test("with-memory template calls .withMemory() with a stable agent id", () => {
    const files = renderTemplate(baseOpts({ template: "with-memory" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain(".withMemory()");
    expect(idx.content).toContain(".withAgentId(");
  });

  // cloudflare-worker is excluded from the provider matrix above because it pins
  // the provider to OpenAI regardless of the selected provider (edge runtime).
  describe("cloudflare-worker template", () => {
    test("index.ts is a Worker fetch handler on OpenAI, keyed from the env binding", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker" }));
      const idx = files.find((f) => f.path === "src/index.ts")!;
      expect(idx.content).toContain('import { ReactiveAgents } from "reactive-agents"');
      expect(idx.content).toContain("export default {");
      expect(idx.content).toContain("async fetch(request: Request, env: Env)");
      expect(idx.content).toContain('.withProvider("openai", { apiKey: env.OPENAI_API_KEY })');
      // Key comes from the env binding, not a process.env read, and there is no
      // run-once script shape (no process.exit guard).
      expect(idx.content).not.toContain("process.env.");
      expect(idx.content).not.toContain("process.exit");
    });

    test("pins OpenAI even when a different provider is requested", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker", provider: "anthropic" }));
      const idx = files.find((f) => f.path === "src/index.ts")!;
      expect(idx.content).toContain('.withProvider("openai"');
      expect(idx.content).not.toContain("anthropic");
      expect(idx.content).not.toContain("ANTHROPIC_API_KEY");
    });

    test("wrangler.toml sets project name + nodejs_compat", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker", projectName: "edge-app" }));
      const toml = files.find((f) => f.path === "wrangler.toml")!;
      expect(toml.content).toContain('name = "edge-app"');
      expect(toml.content).toContain('main = "src/index.ts"');
      expect(toml.content).toContain('compatibility_flags = ["nodejs_compat"]');
    });

    test("wrangler.toml escapes special characters in the project name", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker", projectName: 'my"app\\x' }));
      const toml = files.find((f) => f.path === "wrangler.toml")!;
      // Quote and backslash must be escaped, or the TOML is a syntax error.
      expect(toml.content).toContain('name = "my\\"app\\\\x"');
      expect(toml.content).not.toContain('name = "my"app');
    });

    test("ships a .dev.vars secret stub for OPENAI_API_KEY", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker" }));
      const devVars = files.find((f) => f.path === ".dev.vars")!;
      expect(devVars.content).toContain("OPENAI_API_KEY=");
    });

    test("package.json adds dev + deploy scripts and the wrangler devDependency", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker" }));
      const pkg = JSON.parse(files.find((f) => f.path === "package.json")!.content) as {
        scripts: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      expect(pkg.scripts.dev).toBe("wrangler dev");
      expect(pkg.scripts.deploy).toBe("wrangler deploy");
      expect(pkg.devDependencies.wrangler).toBeDefined();
    });

    // Audit P1-4..P1-7: `bun start` served Bun's default fetch export on
    // :3000, `npm run start` exited 0 silently, wrangler 3 warned it was
    // out of date, and an unused .env.example pointed at the wrong key file.
    for (const pm of ["bun", "npm"] as const) {
      test(`${pm}: start runs wrangler dev, wrangler is ^4, no .env.example`, () => {
        const files = renderTemplate(baseOpts({ template: "cloudflare-worker", packageManager: pm }));
        const pkg = JSON.parse(files.find((f) => f.path === "package.json")!.content) as {
          scripts: Record<string, string>;
          devDependencies: Record<string, string>;
        };
        expect(pkg.scripts.start).toBe("wrangler dev");
        expect(pkg.devDependencies.wrangler).toBe("^4.0.0");
        expect(files.map((f) => f.path)).not.toContain(".env.example");
        expect(files.map((f) => f.path)).toContain(".dev.vars");
      });
    }

    // Audit P1-3a: the placeholder key went to OpenAI and came back a 401.
    test("fetch treats the .dev.vars placeholder as a missing key", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker" }));
      const idx = files.find((f) => f.path === "src/index.ts")!;
      const devVars = files.find((f) => f.path === ".dev.vars")!;
      expect(devVars.content).toContain(`OPENAI_API_KEY=${KEY_PLACEHOLDER}`);
      expect(idx.content).toContain(`env.OPENAI_API_KEY === "${KEY_PLACEHOLDER}"`);
      expect(idx.content).toContain("Missing OPENAI_API_KEY: replace");
      // The guard returns before the agent is built.
      expect(idx.content.indexOf("Missing OPENAI_API_KEY")).toBeLessThan(idx.content.indexOf("ReactiveAgents.create()"));
    });

    test(".gitignore excludes .dev.vars", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker" }));
      const gitignore = files.find((f) => f.path === ".gitignore")!;
      expect(gitignore.content).toContain(".dev.vars");
    });

    test("README overrides the shared one with deploy steps", () => {
      const files = renderTemplate(baseOpts({ template: "cloudflare-worker" }));
      const readmes = files.filter((f) => f.path === "README.md");
      // dedupe keeps a single README (template overrides shared)
      expect(readmes.length).toBe(1);
      expect(readmes[0]!.content).toContain("## Deploy");
      expect(readmes[0]!.content).toContain("wrangler");
      expect(readmes[0]!.content).toContain("nodejs_compat");
    });
  });

  test("cloud-provider template includes env-var check", () => {
    const files = renderTemplate(baseOpts({ provider: "anthropic" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    expect(idx.content).toContain("ANTHROPIC_API_KEY");
    expect(idx.content).toContain("process.exit(1)");
    // Audit P1-1: the guard names the keyless ways forward.
    expect(idx.content).toContain(KEYLESS_HINT);
    expect(KEYLESS_HINT).toContain("--provider=ollama");
    expect(KEYLESS_HINT).toContain("npx rax demo");
  });

  test("ollama template skips env-var check", () => {
    const files = renderTemplate(baseOpts({ provider: "ollama" }));
    const idx = files.find((f) => f.path === "src/index.ts")!;
    // process.exit(1) alone is not the guard: the fail() helper uses it too.
    expect(idx.content).not.toContain("Missing ");
    expect(idx.content).not.toContain("_API_KEY");
  });
});

describe("scaffold (filesystem)", () => {
  test("creates target dir with all files", async () => {
    const result = await scaffold(baseOpts());
    expect(existsSync(result.dir)).toBe(true);
    const entries = await readdir(result.dir);
    expect(entries).toContain("package.json");
    expect(entries).toContain("src");
    const pkg = JSON.parse(
      await readFile(path.join(result.dir, "package.json"), "utf8"),
    ) as { name: string };
    expect(pkg.name).toBe("proj");
  });

  test("nextSteps mentions install + start", async () => {
    const result = await scaffold(baseOpts({ packageManager: "bun" }));
    const joined = result.nextSteps.join(" ");
    expect(joined).toContain("install");
    expect(joined).toContain("start");
    expect(joined).toContain("cd proj");
  });

  test("npm nextSteps uses 'npm run start'", async () => {
    const result = await scaffold(baseOpts({ packageManager: "npm" }));
    expect(result.nextSteps.join(" ")).toContain("npm run start");
  });

  test("ollama nextSteps does NOT mention an env var", async () => {
    const result = await scaffold(baseOpts({ provider: "ollama" }));
    const joined = result.nextSteps.join(" ");
    expect(joined).not.toContain("API_KEY");
  });

  test("ollama nextSteps and README name the model to pull (same as the docs quickstart)", async () => {
    expect(providerDefaultModel("ollama")).toBe("qwen3:4b");
    const result = await scaffold(baseOpts({ provider: "ollama" }));
    expect(result.nextSteps.join("\n")).toContain("ollama pull qwen3:4b");
    const readme = renderTemplate(baseOpts({ provider: "ollama" })).find((f) => f.path === "README.md")!;
    expect(readme.content).toContain("ollama pull qwen3:4b");
    // Audit P1-12: the pull is a multi-GB download; say so before it starts.
    expect(result.nextSteps.join("\n")).toContain(OLLAMA_MODEL_SIZE);
    expect(readme.content).toContain(OLLAMA_MODEL_SIZE);
  });

  test("cloudflare-worker nextSteps use .dev.vars + dev, not .env/start (start is wrangler dev too)", async () => {
    const result = await scaffold(baseOpts({ template: "cloudflare-worker", provider: "openai" }));
    const joined = result.nextSteps.join(" ");
    expect(joined).toContain(".dev.vars");
    expect(joined).toContain("dev");
    expect(joined).not.toContain("> .env");
    expect(joined).not.toContain("start");
  });

  test("refuses to scaffold into a non-empty directory", async () => {
    const opts = baseOpts();
    await scaffold(opts);
    await expect(scaffold(opts)).rejects.toThrow(/not empty/);
    // The error names a next step, not just the problem.
    await expect(scaffold(opts)).rejects.toThrow(/Choose another name, or empty the directory\./);
  });
});
