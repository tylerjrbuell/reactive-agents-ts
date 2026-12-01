/** The portal keeps focus on the element that held it inside the moved node (the overlay focuses before it moves). */
import { afterEach, describe, expect, test } from "bun:test";
import { portal } from "./portal.js";

type Globals = { document?: unknown; HTMLElement?: unknown };
const g = globalThis as unknown as Globals;

afterEach(() => {
  delete g.document;
  delete g.HTMLElement;
});

class FakeEl {
  focused = 0;
  focus(): void {
    this.focused += 1;
  }
}

describe("portal", () => {
  test("refocuses the element that held focus inside the node after the move", () => {
    g.HTMLElement = FakeEl;
    const inner = new FakeEl();
    const doc = { activeElement: inner as FakeEl | null };
    g.document = doc;
    const node = Object.assign(new FakeEl(), { contains: (e: unknown) => e === inner, parentNode: null, remove: () => {} });
    // moving the node blurs what was focused in it
    const target = Object.assign(new FakeEl(), { appendChild: () => { doc.activeElement = null; } });
    portal(node as unknown as HTMLElement, target as unknown as HTMLElement);
    expect(inner.focused).toBe(1);
  });

  test("does not steal focus when focus was outside the node", () => {
    g.HTMLElement = FakeEl;
    const outside = new FakeEl();
    g.document = { activeElement: outside };
    const node = Object.assign(new FakeEl(), { contains: () => false, parentNode: null, remove: () => {} });
    const target = Object.assign(new FakeEl(), { appendChild: () => {} });
    portal(node as unknown as HTMLElement, target as unknown as HTMLElement);
    expect(outside.focused).toBe(0);
  });
});
