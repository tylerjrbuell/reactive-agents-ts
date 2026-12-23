import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function parseZIndexLayers(css: string): Record<string, number> {
  const layers: Record<string, number> = {};
  const re = /--(cortex-z-[a-z-]+)\s*:\s*(\d+)\s*;/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    layers[match[1]!] = Number(match[2]!);
  }
  return layers;
}

describe("app.css z-index layer scale (F5)", () => {
  it("stacks open modal dialogs and confirms above approval toasts while keeping tooltips/selects above modals", () => {
    const css = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
    const layers = parseZIndexLayers(css);

    expect(layers["cortex-z-sticky"]).toBeDefined();
    expect(layers["cortex-z-nav"]).toBeDefined();
    expect(layers["cortex-z-drawer"]).toBeDefined();
    expect(layers["cortex-z-toast"]).toBeDefined();
    expect(layers["cortex-z-modal"]).toBeDefined();
    expect(layers["cortex-z-confirm"]).toBeDefined();
    expect(layers["cortex-z-tooltip"]).toBeDefined();

    expect(layers["cortex-z-sticky"]!).toBeLessThan(layers["cortex-z-nav"]!);
    expect(layers["cortex-z-nav"]!).toBeLessThan(layers["cortex-z-drawer"]!);
    expect(layers["cortex-z-drawer"]!).toBeLessThan(layers["cortex-z-toast"]!);
    expect(layers["cortex-z-toast"]!).toBeLessThan(layers["cortex-z-modal"]!);
    expect(layers["cortex-z-modal"]!).toBeLessThan(layers["cortex-z-confirm"]!);
    expect(layers["cortex-z-confirm"]!).toBeLessThan(layers["cortex-z-tooltip"]!);
  });
});
