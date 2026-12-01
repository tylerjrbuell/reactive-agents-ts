// Run: bun run repo test apps/cortex/server/tests/speech-gpu-fallback.test.ts
//
// A GPU container that cannot start (stale CDI spec, driver/library mismatch) must not end as a raw
// runc error: device auto retries once on the CPU image and says why; cuda stops with a plain
// sentence; cpu is unchanged; an explicit Retry tries the GPU image again.
import { beforeEach, describe, expect, it } from "bun:test";
import { classifyDockerStartFailure, fallbackFor } from "../services/voice/speech-failure.js";
import {
  createSpeechSupervisor,
  SPEECH_CONTAINER,
  SPEECH_IMAGES,
  type DockerResult,
  type DockerRunner,
  type SpeechSupervisor,
} from "../services/voice/speech-supervisor.js";
import type { LocalSpeechDevice, VoiceSettings } from "../services/voice/voice-settings.js";

/** The owner's real error (2026-12-01). */
const OWNER_ERROR =
  "docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: error running prestart hook #0: exit status 1, stdout: , stderr: Auto-detected mode as 'legacy' nvidia-container-cli: mount error: failed to fulfil mount request: open /usr/lib64/libEGL_nvidia.so.595.112.07: no such file or directory: unknown. Failed to start containers: cortex-speaches";

const STT = "Systran/faster-whisper-small";
const TTS = "speaches-ai/Kokoro-82M-v1.0-ONNX";
const settings = (device: LocalSpeechDevice): VoiceSettings => ({
  stt: { engine: "server", baseUrl: "http://localhost:8000/v1", model: STT },
  tts: { engine: "server", baseUrl: "http://localhost:8000/v1", model: TTS, voice: "af_heart" },
  localSpeech: { keepRunning: true, port: 8000, device },
});

describe("classifyDockerStartFailure", () => {
  it("the owner's runc error is gpu-mount", () => expect(classifyDockerStartFailure(OWNER_ERROR)).toBe("gpu-mount"));
  it.each([
    ["could not select device driver \"\" with capabilities: [[gpu]]", "gpu-runtime"],
    ["docker: Error response from daemon: unknown or invalid runtime name: nvidia", "gpu-runtime"],
    ["nvidia-container-cli: initialization error: nvml error: driver/library version mismatch", "gpu-mount"],
    ["unresolvable CDI devices nvidia.com/gpu=all", "gpu-mount"],
    ["Error response from daemon: pull access denied for ghcr.io/speaches-ai/speaches, repository does not exist", "image-pull"],
    ["Bind for 127.0.0.1:8000 failed: port is already allocated", "port-busy"],
    ["something else broke", "other"],
    ["", "other"],
  ] as const)("%s -> %s", (text, expected) => expect(classifyDockerStartFailure(text)).toBe(expected));
});

/** A fake docker where the GPU image dies with `gpuError` (leaving a Created container, like runc does) and the CPU image starts. */
class World {
  up = false;
  gpuError: string | null = OWNER_ERROR;
  container: { running: boolean; image: string } | null = null;
  calls: string[][] = [];
  clock = 0;
  installed = new Set<string>();
  readonly docker: DockerRunner = {
    run: async (args): Promise<DockerResult> => {
      this.calls.push([...args]);
      switch (args[0]) {
        case "info":
          return { code: 0, stdout: '{"nvidia":{},"runc":{}}', stderr: "" };
        case "inspect":
          return this.container === null
            ? { code: 1, stdout: "", stderr: `Error: No such object: ${SPEECH_CONTAINER}` }
            : { code: 0, stdout: `${this.container.running}|unless-stopped|${this.container.image}|8000/tcp=127.0.0.1:8000,;\n`, stderr: "" };
        case "run": {
          const image = args[args.length - 1] ?? "";
          if (this.container !== null) return { code: 125, stdout: "", stderr: "Conflict. The container name is already in use." };
          if (args.includes("--gpus") && this.gpuError !== null) {
            this.container = { running: false, image };
            return { code: 125, stdout: "", stderr: this.gpuError };
          }
          this.container = { running: true, image };
          this.up = true;
          return { code: 0, stdout: "abc", stderr: "" };
        }
        case "rm":
          this.container = null;
          this.up = false;
          return { code: 0, stdout: SPEECH_CONTAINER, stderr: "" };
        case "start":
          return { code: 0, stdout: "", stderr: "" };
        case "update":
          return { code: 0, stdout: "", stderr: "" };
        default:
          return { code: 2, stdout: "", stderr: "unsupported" };
      }
    },
  };
  readonly fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!this.up) throw new TypeError("refused");
    if (url.pathname === "/health") return new Response("OK");
    if (url.pathname === "/v1/models" && (init?.method ?? "GET") === "GET") return Response.json({ data: [...this.installed].map((id) => ({ id })) });
    if (url.pathname.startsWith("/v1/models/") && init?.method === "POST") {
      this.installed.add(decodeURIComponent(url.pathname.slice("/v1/models/".length)));
      return new Response(null, { status: 201 });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  verbs = (): string[] => this.calls.map((c) => c[0] ?? "");
  runImages = (): string[] => this.calls.filter((c) => c[0] === "run").map((c) => c[c.length - 1] ?? "");
}

let w: World;
const make = (device: LocalSpeechDevice): SpeechSupervisor => {
  let value = settings(device);
  return createSpeechSupervisor({
    settings: { get: () => value, set: (s) => ((value = s), true) },
    docker: w.docker,
    fetch: w.fetch,
    now: () => w.clock,
    sleep: async (ms) => void (w.clock += ms),
    healthWaitMs: 3000,
    backoffBaseMs: 10_000,
  });
};
beforeEach(() => {
  w = new World();
});

describe("gpu start failure", () => {
  it("auto: removes the failed GPU container, starts the CPU image, reports the fallback", async () => {
    const sup = make("auto");
    const st = await sup.ensure("startup");
    expect(st.phase).toBe("ready");
    expect(w.runImages()).toEqual([SPEECH_IMAGES.cuda, SPEECH_IMAGES.cpu]);
    const rm = w.verbs().indexOf("rm");
    expect(rm).toBeGreaterThan(w.verbs().indexOf("run"));
    expect(rm).toBeLessThan(w.verbs().lastIndexOf("run"));
    expect(w.container?.image).toBe(SPEECH_IMAGES.cpu);
    expect(st.fallback).toEqual(fallbackFor("gpu-mount"));
    expect(st.fallback?.reason).toBe("GPU container failed to start (NVIDIA driver/library mismatch?). Running on CPU.");
    expect(st.fallback?.fix).toContain("sudo nvidia-ctk cdi generate --output=/var/run/cdi/nvidia.yaml");
    expect(st.lastError).toBeNull();
    expect(JSON.stringify(st)).not.toContain("libEGL_nvidia");
  });

  it("auto: one fallback attempt only (no retry loop when the CPU image fails too)", async () => {
    const orig = w.docker.run;
    let cpuRuns = 0;
    const docker: DockerRunner = {
      run: async (args, t) => {
        if (args[0] === "run" && !args.includes("--gpus")) {
          cpuRuns += 1;
          w.calls.push([...args]);
          return { code: 125, stdout: "", stderr: "pull access denied" };
        }
        return orig(args, t);
      },
    };
    let value = settings("auto");
    const sup = createSpeechSupervisor({ settings: { get: () => value, set: (s) => ((value = s), true) }, docker, fetch: w.fetch, now: () => w.clock, sleep: async () => undefined });
    const st = await sup.ensure("startup");
    expect(st.phase).toBe("failed");
    expect(cpuRuns).toBe(1);
    expect(st.fallback).toBeNull();
  });

  it("cuda: stops with the actionable sentence, no CPU start, failed container removed", async () => {
    const sup = make("cuda");
    const st = await sup.ensure("startup");
    expect(st.phase).toBe("failed");
    expect(w.runImages()).toEqual([SPEECH_IMAGES.cuda]);
    expect(st.lastError).toContain("nvidia-ctk cdi generate");
    expect(st.lastError).not.toContain("libEGL_nvidia");
    expect(st.fallback).toBeNull();
    expect(w.container).toBeNull();
  });

  it("cpu: unchanged (no info call, no fallback)", async () => {
    const sup = make("cpu");
    const st = await sup.ensure("startup");
    expect(st.phase).toBe("ready");
    expect(w.runImages()).toEqual([SPEECH_IMAGES.cpu]);
    expect(w.verbs()).not.toContain("info");
    expect(st.fallback).toBeNull();
  });

  it("a non-GPU failure on auto is not retried on CPU", async () => {
    w.gpuError = "docker: Error response from daemon: Bind for 127.0.0.1:8000 failed: port is already allocated";
    const st = await make("auto").ensure("startup");
    expect(st.phase).toBe("failed");
    expect(w.runImages()).toEqual([SPEECH_IMAGES.cuda]);
    expect(st.lastError).toContain("port is already allocated");
  });

  it("an explicit Retry re-attempts the GPU image, and clears the fallback when it works", async () => {
    const sup = make("auto");
    expect((await sup.ensure("startup")).fallback).not.toBeNull();
    // Still broken: Retry tries the GPU once more, falls back again.
    const again = await sup.retry();
    expect(w.runImages()).toEqual([SPEECH_IMAGES.cuda, SPEECH_IMAGES.cpu, SPEECH_IMAGES.cuda, SPEECH_IMAGES.cpu]);
    expect(again.fallback).not.toBeNull();
    // Fixed (reboot + cdi generate): Retry lands on the GPU image.
    w.gpuError = null;
    const fixed = await sup.retry();
    expect(w.container?.image).toBe(SPEECH_IMAGES.cuda);
    expect(fixed.phase).toBe("ready");
    expect(fixed.fallback).toBeNull();
  });

  it("never touches a container whose image is not allowlisted", async () => {
    w.container = { running: false, image: "evil/image:latest" };
    const st = await make("auto").ensure("startup");
    expect(st.phase).toBe("failed");
    expect(w.verbs().filter((v) => v === "rm" || v === "run" || v === "start")).toEqual([]);
    expect(w.container).toEqual({ running: false, image: "evil/image:latest" });
  });
});
