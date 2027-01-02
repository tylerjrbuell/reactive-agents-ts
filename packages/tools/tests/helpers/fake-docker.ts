// Fake Docker CLI for tests that drive a sandbox through a real handler.
// `Bun.spawn` is replaced for `docker` argv only: no daemon is probed, no image
// is pulled and no container is started. An unexpected docker subcommand fails
// the call.
import { spyOn } from "bun:test";

export interface FakeDocker {
  /** What the fake container prints and how it exits. */
  container: { stdout: string; stderr: string; exitCode: number };
  /** Whether `docker info` reports the daemon as available. */
  available: boolean;
  /** Whether `docker image inspect` finds the `rax-sandbox:*` images. */
  hardenedImages: boolean;
  /** Full argv of every docker call, in order. */
  readonly calls: string[][];
  /** Puts the real `Bun.spawn` back. */
  readonly restore: () => void;
}

export const installFakeDocker = (): FakeDocker => {
  const realSpawn = Bun.spawn.bind(Bun);
  const fake: FakeDocker = {
    container: { stdout: "", stderr: "", exitCode: 0 },
    available: true,
    hardenedImages: true,
    calls: [],
    restore: () => spy.mockRestore(),
  };
  const shell = (script: string, args: string[], options?: Parameters<typeof Bun.spawn>[1]) =>
    realSpawn(["/bin/sh", "-c", script, "sh", ...args], options);
  const fakeSpawn = (cmd: string[], options?: Parameters<typeof Bun.spawn>[1]) => {
    if (cmd[0] !== "docker") return realSpawn(cmd, options);
    const subcommand = cmd[1] ?? "";
    fake.calls.push([...cmd]);
    if (subcommand === "info" && !fake.available) return shell("exit 1", [], options);
    if (subcommand === "image" && !fake.hardenedImages) return shell("exit 1", [], options);
    if (subcommand === "start") {
      const { stdout, stderr, exitCode } = fake.container;
      return shell('printf %s "$1"; printf %s "$2" >&2; exit "$3"', [stdout, stderr, String(exitCode)], options);
    }
    // `ps` is the background reaper; an empty listing means nothing to remove.
    const known = ["info", "image", "create", "rm", "ps"].includes(subcommand);
    return shell(known ? "exit 0" : "exit 97", [], options);
  };
  const spy = spyOn(Bun, "spawn").mockImplementation(fakeSpawn as typeof Bun.spawn);
  return fake;
};
