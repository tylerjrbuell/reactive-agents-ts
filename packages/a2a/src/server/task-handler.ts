/**
 * Task handler — maps A2A message/send to internal task execution.
 * Uses a callback pattern: callers provide a TaskExecutor function.
 *
 * The task store is injected via a small `TaskStore` interface rather than a
 * raw `Ref` so the http server and the `A2AServer` service can share the same
 * backing store instead of maintaining two independent in-memory maps (see
 * `createA2AHttpServer`, which passes the `A2AServer` service itself here).
 */
import { Cause, Effect, Exit, Fiber, FiberMap } from "effect";
import type { A2ATask, SendMessageParams } from "../types.js";
import { A2AError, type TaskNotFoundError } from "../errors.js";

export type TaskExecutor = (input: string, taskId: string) => Effect.Effect<string, A2AError>;

export interface TaskStore {
  readonly getTask: (id: string) => Effect.Effect<A2ATask, TaskNotFoundError>;
  readonly setTask: (task: A2ATask) => Effect.Effect<void>;
}

const generateId = () => crypto.randomUUID();
const now = () => new Date().toISOString();

/**
 * Build the `message/send` handler over a task store.
 *
 * @param store - Where tasks are written (`submitted`, `working`, then the final state).
 * @param executor - Runs the task's text input; absent means `message/send` fails with `INTERNAL_ERROR`.
 * @param executors - Optional map that holds each running executor fiber, keyed by task id.
 *   With it, every executor (blocking or not) runs in the map, so removing a task id from the
 *   map (as `tasks/cancel` does) interrupts that executor, and closing the map's scope
 *   interrupts them all. A finished executor leaves the map by itself. Without it, a
 *   non-blocking executor runs detached (`Effect.forkDaemon`) and nothing can stop it.
 */
export const createTaskHandler = (
  store: TaskStore,
  executor?: TaskExecutor,
  executors?: FiberMap.FiberMap<string>,
) => ({
  handleMessageSend: (params: SendMessageParams): Effect.Effect<A2ATask, A2AError> =>
    Effect.gen(function* () {
      const taskId = generateId();
      const contextId = generateId();
      const timestamp = now();

      // Extract text from message parts
      const inputText = params.message.parts
        .filter((p): p is { kind: "text"; text: string } => p.kind === "text")
        .map((p) => p.text)
        .join("\n");

      const submittedTask: A2ATask = {
        id: taskId,
        contextId,
        status: { state: "submitted", timestamp },
        history: [params.message],
        createdAt: timestamp,
        updatedAt: timestamp,
        kind: "task",
      };

      yield* store.setTask(submittedTask);

      // No executor configured: fail loudly instead of silently accepting
      // the task and leaving it stuck in `submitted` forever with no error
      // (final-review I2). `createA2AHttpServer`'s `executor` parameter
      // stays optional — a card-only/discovery server is a legitimate
      // configuration — but any real `message/send` against one is a caller
      // mistake that should surface immediately, not hang.
      if (!executor) {
        return yield* Effect.fail(
          new A2AError({
            code: "INTERNAL_ERROR",
            message: "No executor configured for this A2A server; message/send cannot run tasks.",
          }),
        );
      }

      const workingTask: A2ATask = {
        ...submittedTask,
        status: { state: "working", timestamp: now() },
        updatedAt: now(),
      };
      yield* store.setTask(workingTask);

      // Runs the executor to completion/failure and persists the result,
      // unless the task was canceled while the executor was still running
      // (in which case the cancellation must win — never resurrect a
      // canceled task by overwriting it with a late completion/failure).
      const runToCompletion: Effect.Effect<A2ATask, A2AError> = executor(inputText, taskId).pipe(
        Effect.map(
          (output): A2ATask => ({
            ...workingTask,
            status: { state: "completed", timestamp: now() },
            artifacts: [
              {
                artifactId: generateId(),
                name: "response",
                parts: [{ kind: "text" as const, text: output }],
              },
            ],
            updatedAt: now(),
          }),
        ),
        Effect.catchAll((error) =>
          Effect.succeed({
            ...workingTask,
            status: { state: "failed" as const, message: error.message, timestamp: now() },
            updatedAt: now(),
          } satisfies A2ATask),
        ),
        Effect.flatMap((finalTask) =>
          store.getTask(finalTask.id).pipe(
            Effect.catchAll(() => Effect.succeed(finalTask)),
            Effect.flatMap((current) =>
              current.status.state === "canceled"
                ? Effect.succeed(current)
                : store.setTask(finalTask).pipe(Effect.as(finalTask)),
            ),
          ),
        ),
      );

      // Spec default is non-blocking: start the executor and return the
      // `working` task immediately. `configuration.blocking: true` opts
      // into waiting for the final task.
      const blocking = params.configuration?.blocking ?? false;
      if (!executors) {
        if (blocking) {
          return yield* runToCompletion;
        }
        yield* Effect.forkDaemon(runToCompletion);
        return workingTask;
      }

      // Held by task id so `tasks/cancel` (FiberMap.remove) and server stop
      // (closing the map's scope) can interrupt the executor. The fiber is
      // not a child of this request, so it outlives a non-blocking reply.
      const fiber = yield* FiberMap.run(executors, taskId)(runToCompletion);
      if (!blocking) {
        return workingTask;
      }

      // Await, not join: an interrupt from `tasks/cancel` must reach the
      // blocking caller as the stored task, not as an interrupted request.
      // If this caller is itself interrupted, the executor goes with it.
      const exit = yield* Fiber.await(fiber).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(fiber)),
      );
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (Cause.isInterruptedOnly(exit.cause)) {
        // `canceled` after tasks/cancel; still `working` if the server stopped.
        return yield* store.getTask(taskId).pipe(
          Effect.mapError(
            (e) => new A2AError({ code: "TASK_NOT_FOUND", message: e.taskId }),
          ),
        );
      }
      return yield* Effect.failCause(exit.cause);
    }),
});
