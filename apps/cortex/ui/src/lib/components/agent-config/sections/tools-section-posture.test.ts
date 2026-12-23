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

  test("Auto posture renders truthful lean coding core banner, classified shell status, and disclosure note", async () => {
    const html = markup(await renderComponent(file, props({ ...defaultConfig(), toolPosture: "auto" })));
    const plain = text(html);
    expect(html).toContain('data-testid="tools-posture-banner"');
    expect(html).toContain('data-testid="posture-shell-status"');
    expect(html).toContain('data-testid="quick-picks-posture-note"');
    expect(plain).toContain("Auto · lean core");
    expect(plain).toContain("Lean coding core active: classified host shell");
    expect(plain).toContain("Classified host shell is already active under Auto posture");
    expect(plain).toContain("managed by Auto posture — lean coding core");
    expect(plain).not.toContain("1 tool picked");
  });

  test("Read-only posture renders truthful scoped shell status and zero mutations", async () => {
    const html = markup(await renderComponent(file, props({ ...defaultConfig(), toolPosture: "read-only" })));
    const plain = text(html);
    expect(html).toContain('data-testid="tools-posture-banner"');
    expect(html).toContain('data-testid="posture-shell-status"');
    expect(plain).toContain("Read-only · scoped shell");
    expect(plain).toContain("Read-only scoped shell (ls, git log, rg, jq)");
    expect(plain).toContain("Zero mutations");
    expect(plain).toContain("managed by Read-only posture");
    expect(plain).not.toContain("1 tool picked");
  });

  test("Explicit posture shows normal explicit pick count and omits posture-managed shell override note", async () => {
    const html = markup(await renderComponent(file, props({ ...defaultConfig(), toolPosture: "explicit" })));
    const plain = text(html);
    expect(html).toContain('data-testid="tools-posture-banner"');
    expect(html).not.toContain('data-testid="posture-shell-status"');
    expect(html).not.toContain('data-testid="quick-picks-posture-note"');
    expect(plain).toContain("1 selected");
    expect(plain).toContain("(1 tool picked)");
  });
});
