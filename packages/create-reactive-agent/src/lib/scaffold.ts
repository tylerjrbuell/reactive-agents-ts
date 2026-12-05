import { mkdir, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import * as path from "node:path";
import type { ScaffoldOptions, ScaffoldResult } from "../types.js";
import { renderTemplate } from "../templates/index.js";
import { OLLAMA_MODEL_SIZE, providerDefaultModel, providerEnvVar } from "./provider-config.js";

export async function scaffold(opts: ScaffoldOptions): Promise<ScaffoldResult> {
  const targetDir = path.resolve(opts.dir);

  if (existsSync(targetDir)) {
    const entries = await readdir(targetDir);
    if (entries.length > 0) {
      throw new Error(
        `Target directory is not empty: ${targetDir}. Choose another name, or empty the directory.`,
      );
    }
  } else {
    await mkdir(targetDir, { recursive: true });
  }

  const files = renderTemplate(opts);
  const written: string[] = [];

  for (const f of files) {
    const full = path.join(targetDir, f.path);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, f.content, "utf8");
    written.push(f.path);
  }

  return {
    dir: targetDir,
    files: written,
    nextSteps: buildNextSteps(opts),
  };
}

function buildNextSteps(opts: ScaffoldOptions): readonly string[] {
  const steps: string[] = [];
  steps.push(`cd ${opts.projectName}`);
  steps.push(`${opts.packageManager} install`);

  // Cloudflare Workers use .dev.vars (already stubbed) + wrangler, not .env/start.
  if (opts.template === "cloudflare-worker") {
    steps.push("# Add your OPENAI_API_KEY to .dev.vars");
    const devCmd = opts.packageManager === "npm" ? "npm run dev" : `${opts.packageManager} dev`;
    steps.push(devCmd);
    return steps;
  }

  const envVar = providerEnvVar(opts.provider);
  if (envVar) {
    // Not `echo "KEY=your-key-here" > .env`: pasted verbatim, that writes the
    // placeholder as the key. Copy the stub, then set the real value.
    steps.push(`cp .env.example .env   # then set ${envVar} in .env`);
  } else if (opts.provider === "ollama") {
    // Without the pull the first run fails with "model not found".
    steps.push(
      `ollama pull ${providerDefaultModel("ollama")}   # ${OLLAMA_MODEL_SIZE} download, once; Ollama must be running: https://ollama.com`,
    );
  }

  const runCmd = opts.packageManager === "npm" ? "npm run start" : `${opts.packageManager} start`;
  steps.push(runCmd);
  return steps;
}
