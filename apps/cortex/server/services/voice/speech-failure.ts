/**
 * Why `docker run` / `docker start` of the speech container failed, as a class, and what to tell the
 * person for each. Pure; the supervisor (`speech-supervisor.ts`) decides what to do with the class.
 */

/** What kind of failure docker's stderr describes. */
export type DockerFailureClass = "gpu-mount" | "gpu-runtime" | "image-pull" | "port-busy" | "other";

/** The NVIDIA userspace libraries that CDI / the container toolkit mount, matched as text. */
const GPU_MOUNT = /failed to fulfil mount request|lib[A-Za-z0-9_]*nvidia[A-Za-z0-9_.-]*\.so|nvidia-container-cli|unresolvable CDI devices|\bCDI\b.*(device|spec)|nvidia\.com\/gpu/i;
const GPU_RUNTIME = /could not select device driver|unknown or invalid runtime name: nvidia|nvidia-container-runtime|NVIDIA-SMI has failed|Failed to initialize NVML|driver\/library version mismatch/i;
const IMAGE_PULL = /pull access denied|manifest unknown|failed to resolve reference|error pulling image|toomanyrequests|no matching manifest|TLS handshake timeout|dial tcp.*(ghcr\.io|registry)/i;
const PORT_BUSY = /port is already allocated|address already in use|bind for .* failed/i;

/** Classify docker's stderr. GPU classes are checked first: a GPU mount error also mentions a failed create. */
export function classifyDockerStartFailure(stderr: string): DockerFailureClass {
  if (GPU_MOUNT.test(stderr)) return "gpu-mount";
  if (GPU_RUNTIME.test(stderr)) return "gpu-runtime";
  if (PORT_BUSY.test(stderr)) return "port-busy";
  if (IMAGE_PULL.test(stderr)) return "image-pull";
  return "other";
}

/** True for the classes a CPU image can work around. */
export const isGpuFailure = (c: DockerFailureClass): boolean => c === "gpu-mount" || c === "gpu-runtime";

/** What Settings · Voice shows while the server runs on CPU because the GPU container would not start. */
export interface SpeechFallback {
  readonly from: "cuda";
  readonly reason: string;
  readonly fix: string;
}

/** The sentence per GPU class: `reason` says what happened, `fix` what to do. Other classes keep docker's scrubbed tail. */
export const GPU_FAILURE_TEXT: Readonly<Record<"gpu-mount" | "gpu-runtime", { readonly reason: string; readonly fix: string }>> = {
  "gpu-mount": {
    reason: "GPU container failed to start (NVIDIA driver/library mismatch?).",
    fix: "Reboot, then run `sudo nvidia-ctk cdi generate --output=/var/run/cdi/nvidia.yaml`, then press Retry on GPU.",
  },
  "gpu-runtime": {
    reason: "GPU container failed to start (Docker cannot use the NVIDIA runtime).",
    fix: "Install or repair the NVIDIA Container Toolkit (`sudo nvidia-ctk runtime configure --runtime=docker`, then restart Docker), then press Retry on GPU.",
  },
};

/** The fallback notice for a GPU failure class (`reason` ends with "Running on CPU."). */
export function fallbackFor(c: "gpu-mount" | "gpu-runtime"): SpeechFallback {
  const t = GPU_FAILURE_TEXT[c];
  return { from: "cuda", reason: `${t.reason} Running on CPU.`, fix: t.fix };
}

/** The stop message for hardware `cuda`, where no CPU fallback is allowed. */
export function cudaFailureSentence(c: "gpu-mount" | "gpu-runtime"): string {
  const t = GPU_FAILURE_TEXT[c];
  return `${t.reason} Hardware is set to GPU, so Cortex does not fall back to CPU (choose Auto or CPU for that). Fix: ${t.fix}`;
}
