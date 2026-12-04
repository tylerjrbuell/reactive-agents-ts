/** Server-render of the run task card: the input, the long-input toggle and the empty state. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "RunTask.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

describe("RunTask", () => {
  test("shows the task text with a Copy control", async () => {
    const html = markup(await renderComponent(file, { task: "Summarize the repo", settled: true }));
    expect(html).toContain("Task");
    expect(html).toContain("Summarize the repo");
    expect(html).toContain("Copy");
    expect(html).not.toContain("Show more");
  });
  test("long input is collapsed behind Show more", async () => {
    const html = markup(await renderComponent(file, { task: "word ".repeat(100), settled: true }));
    expect(html).toContain("Show more");
    expect(html).toContain("clamp");
  });
  test("header shows the size meta", async () => {
    const html = markup(await renderComponent(file, { task: "x".repeat(1_500), settled: true }));
    expect(html).toContain("1.5 KB");
  });
  test("a 50 KB single-line task is clamped and still rendered whole for Copy", async () => {
    const task = "a".repeat(50_000);
    const html = markup(await renderComponent(file, { task, settled: true }));
    expect(html).toMatch(/class="text[^"]*\bclamp\b/);
    expect(html).toContain("Show more");
    expect(html).toContain("50 KB");
    expect(html).toContain(task);
  });
  test("says so when the run recorded no task", async () => {
    const html = markup(await renderComponent(file, { task: undefined, settled: true }));
    expect(html).toContain("No task input was recorded for this run.");
  });
  test("renders nothing before events load", async () => {
    const html = markup(await renderComponent(file, { task: undefined, settled: false }));
    expect(html).not.toContain("Task");
  });
});
