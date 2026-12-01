/**
 * Test-only helper: server-render a Svelte component under `bun test` and return its HTML, so the
 * components get real rendering tests without a DOM. Registers a Bun loader once that compiles
 * `.svelte` files with the Svelte compiler (`generate: "server"`); component modules must be
 * imported AFTER `registerSvelteLoader()` (use dynamic `import()`).
 */
import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import { createRawSnippet, type Component, type Snippet } from "svelte";

let registered = false;

/** Teach Bun to import `.svelte` files (server build, CSS injected). Idempotent. */
export function registerSvelteLoader(): void {
  if (registered) return;
  registered = true;
  plugin({
    name: "svelte-ssr-test-loader",
    setup(build) {
      build.onLoad({ filter: /\.svelte$/ }, ({ path }) => {
        const source = readFileSync(path, "utf8");
        // `lang="ts"` scripts: Svelte 5 strips erasable TypeScript natively.
        const out = compile(source, { filename: path, generate: "server", css: "injected" });
        return { contents: out.js.code, loader: "js" };
      });
    },
  });
}

/** Server-render `component` with `props`; returns the body HTML. */
export function renderToHtml<P extends object>(component: Component<P>, props: NoInfer<P>): string {
  return render(component, { props }).body;
}

/** A snippet without arguments that renders `html` (one element). */
export function htmlSnippet(html: string): Snippet {
  return createRawSnippet(() => ({ render: () => html }));
}

/** A one-argument snippet that renders `html(arg)` (one element). */
export function htmlSnippetOf<T>(html: (arg: T) => string): Snippet<[T]> {
  return createRawSnippet((arg: () => T) => ({ render: () => html(arg()) }));
}
