import { describe, expect, test } from "bun:test";
import type {
  AgentEvent,
  AgentEventTag,
  BackgroundProcessCompletedEvent,
  BackgroundProcessStartedEvent,
} from "../src/index.js";

describe("BackgroundProcess core lifecycle events", () => {
  test("BackgroundProcessStarted fits AgentEvent union", () => {
    const tag: AgentEventTag = "BackgroundProcessStarted";
    const ev: BackgroundProcessStartedEvent = {
      _tag: "BackgroundProcessStarted",
      processId: "proc-1",
      taskId: "task-1",
      command: "echo hi",
      cwd: "/tmp",
      label: "greeting",
      isDaemon: false,
      timestamp: 1_700_000_000_000,
    };
    const asUnion: AgentEvent = ev;
    expect(asUnion._tag).toBe(tag);
  });

  test("BackgroundProcessCompleted fits AgentEvent union", () => {
    const tag: AgentEventTag = "BackgroundProcessCompleted";
    const ev: BackgroundProcessCompletedEvent = {
      _tag: "BackgroundProcessCompleted",
      processId: "proc-1",
      taskId: "task-1",
      command: "echo hi",
      status: "completed",
      exitCode: 0,
      tail: "hi",
      durationMs: 42,
      timestamp: 1_700_000_000_042,
    };
    const asUnion: AgentEvent = ev;
    expect(asUnion._tag).toBe(tag);
  });
});
