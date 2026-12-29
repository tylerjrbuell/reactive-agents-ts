import { Layer } from "effect";
import { EventBusLive } from "./services/event-bus.js";
import { AgentServiceLive } from "./services/agent-service.js";
import { TaskServiceLive } from "./services/task-service.js";
import { ContextWindowManagerLive } from "./services/context-window-manager.js";

/**
 * Complete core services layer.
 * Provides: AgentService, TaskService, ContextWindowManager (backed by EventBusLive).
 *
 * Usage:
 *   myProgram.pipe(Effect.provide(CoreServicesLive))
 *
 * @deprecated Prefer `EventBusLive` directly; `AgentService`, `TaskService`, and
 * `ContextWindowManager` are deprecated and `CoreServicesLive` is scheduled for removal in Wave E (#288).
 */
export const CoreServicesLive = Layer.mergeAll(
  AgentServiceLive,
  TaskServiceLive,
  ContextWindowManagerLive,
).pipe(Layer.provide(EventBusLive));
