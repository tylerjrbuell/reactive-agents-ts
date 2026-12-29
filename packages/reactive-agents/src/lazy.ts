/**
 * Cold-start-friendly entry for `reactive-agents`.
 *
 * Importing this module loads none of the heavy packages (reasoning, tools,
 * llm-provider, memory). The full facade is loaded on the first call to
 * {@link loadReactiveAgents}, so CLIs and servers pay the import cost when they
 * build an agent, not at process start. The main `reactive-agents` entry is
 * unchanged and still loads eagerly.
 *
 * Keep this file free of static value imports: a static import of `./index.js`
 * would defeat its purpose (pinned by `tests/lazy-entry.test.ts`).
 */

/** The full `reactive-agents` module namespace. */
export type ReactiveAgentsModule = typeof import("./index.js");

let loading: Promise<ReactiveAgentsModule> | undefined;

/**
 * Load the full `reactive-agents` facade on demand.
 *
 * The import is memoised, so every call returns the same promise. A failed load
 * is not cached; the next call retries.
 *
 * @example
 * const { ReactiveAgents } = await loadReactiveAgents();
 * const agent = await ReactiveAgents.create().withProvider("test").build();
 */
export function loadReactiveAgents(): Promise<ReactiveAgentsModule> {
  if (loading === undefined) {
    loading = import("./index.js").catch((cause: unknown) => {
      loading = undefined;
      throw cause;
    });
  }
  return loading;
}
