/**
 * Server-render pins for Item 285:
 * - `coding` Quick pick chip renders a compact single-line label (<= 30 chars) without vertical overflow.
 * - Chat Session Settings Tools tab renders truthful Active Tool Posture summary, shell status,
 *   and disclosure summary for `auto` and `read-only` (no misleading `1 tool picked` or shell-off copy).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderComponent } from "../../kit/test-render.js";
import { defaultConfig } from "$lib/types/agent-config.js";
import { shellPresetPicks } from "$lib/builder-tool-picks.js";

const file = join(import.meta.dir, "ToolsSection.svelte");
const cssSrc = readFileSync(join(import.meta.dir, "../agent-config.css"), "utf8");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const text = (html: string): string => markup(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const CODING_PRESET = [
  "git", "ls", "cat", "grep", "find", "echo", "printf", "mkdir", "cp", "mv",
  "touch", "wc", "head", "tail", "sort", "uniq", "cut", "tr", "tee", "diff",
  "sed", "awk", "jq", "pwd", "date", "which", "basename", "dirname", "test",
  "true", "false", "seq", "gzip", "gunzip", "zip", "unzip", "gh",
];

const shellPresets = { coding: CODING_PRESET, git: ["git", "gh"] };
const tools = shellPresetPicks(shellPresets);

const props = (config: ReturnType<typeof defaultConfig>) => ({
  config,
  open: true,
  onToggle: () => {},
  toolsToggle: { enabled: true, auto: true, onChange: () => {} },
  tools,
  shellPresets,
  mcpCatalog: [],
  loadMcpCatalog: () => {},
});

describe("ToolsSection posture truthfulness & coding chip overflow guard", () => {
  test("coding Quick pick chip renders compact label and .acp-toolchip uses min-height/height:auto", async () => {
    const html = markup(await renderComponent(file, props({ ...defaultConfig(), toolPosture: "auto" })));
    const plain = text(html);
    expect(plain).toContain("coding (files + shell)");
    expect(plain).not.toContain("git · ls · cat · grep");
    expect(cssSrc).toMatch(/\.acp-toolchip\s*\{[^}]*min-height:\s*26px;[^}]*height:\s*auto;/s);
  });

  test("Auto posture renders unified policy strip, calm Active (Classified) shell, and truthful disclosure bar", async () => {
    const html = markup(await renderComponent(file, props({ ...defaultConfig(), toolPosture: "auto" })));
    const plain = text(html);
    expect(html).toContain('data-testid="tools-section-policy-strip"');
    expect(html).toContain('data-testid="tools-section-posture"');
    expect(html).toContain('data-testid="shell-status-pill"');
    expect(html).toContain('data-testid="disclosure-bar"');
    expect(plain).toContain("7 active · 2 lazy");
    expect(plain).toContain("Active (Classified)");
    expect(plain).toContain("Disclosure: discover (Auto posture)");
    expect(plain).not.toContain("Custom full host shell override");
    expect(plain).not.toContain("1 tool picked");
  });

  test("Read-only posture renders truthful Read-only (Scoped) shell status and fail-closed mutations copy", async () => {
    const html = markup(await renderComponent(file, props({ ...defaultConfig(), toolPosture: "read-only" })));
    const plain = text(html);
    expect(html).toContain('data-testid="tools-section-policy-strip"');
    expect(html).toContain('data-testid="shell-status-pill"');
    expect(plain).toContain("Read-only (Scoped)");
    expect(plain).toContain("denied fail-closed");
    expect(plain).toContain("Disclosure: discover (Read-only posture)");
    expect(plain).not.toContain("1 tool picked");
  });

  test("Explicit posture shows normal explicit active count and shell-off state without posture-managed note", async () => {
    const html = markup(await renderComponent(file, props({ ...defaultConfig(), toolPosture: "explicit" })));
    const plain = text(html);
    expect(html).toContain('data-testid="tools-section-policy-strip"');
    expect(plain).toContain("1 active");
    expect(plain).toContain("Shell execution is disabled");
    expect(plain).not.toContain("Managed by Auto posture");
  });
});
