/**
 * Consumer pin: Cortex's toasts and tooltips are the blocks of `@reactive-agents/svelte/components`
 * (read from the package's built `dist`), and its toast store is the framework's queue. The
 * blocks' own cases live in `packages/svelte/tests/primitives.test.ts` and
 * `packages/ui-core/tests/toast-queue.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { render } from "svelte/server";
import { toast } from "../stores/toast-store.js";
import { registerSvelteLoader } from "./kit/test-render.js";

registerSvelteLoader();
const { Toaster, Tooltip, tooltip } = await import("@reactive-agents/svelte/components");

describe("Cortex consumes the toast queue and Toaster", () => {
  test("a prompt toast from the Cortex store renders its buttons and replaces by key", () => {
    // Only three toasts show at once and other tests share this store: start from an empty stack.
    for (const t of toast.get()) toast.remove(t.id);
    toast.prompt({ title: "Approve shell?", buttons: [{ label: "Approve", variant: "primary", onClick: () => {} }], key: "approval-1" });
    toast.prompt({ title: "Approve shell (again)?", buttons: [{ label: "Deny", variant: "danger", onClick: () => {} }], key: "approval-1" });
    const html = render(Toaster, { props: { toaster: toast, bottom: 40 } }).body;
    expect(html).toContain("Approve shell (again)?");
    expect(html).not.toContain("Approve shell?");
    expect(html).toContain("Deny");
    expect(html).toContain("bottom: 40px");
    toast.removeByKey("approval-1");
    expect(toast.get().some((t) => t.key === "approval-1")).toBe(false);
  });
});

describe("Cortex consumes the tooltip", () => {
  test("the action and the wrapper come from the package", () => {
    expect(typeof tooltip).toBe("function");
    expect(typeof Tooltip).toBe("function");
  });
});
