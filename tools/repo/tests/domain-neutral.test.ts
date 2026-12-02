import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { builtins, type BuiltinCtx } from "../src/lib/builtins.ts"
import { scanSource, segments, termsIn } from "../src/lib/domain-neutral.ts"
import type { CheckEntry } from "../src/lib/manifest.ts"

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const TERMS = { terms: ["notion", "umami", "telegram", "linear", "slack"], toolShapedOnly: ["linear", "slack"] }

function manifest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    include: ["packages/*/src/**/*.ts"],
    exclude: ["**/*.test.ts"],
    ...TERMS,
    protected: ["packages/reasoning/src/**", "packages/tools/src/**"],
    exemptions: [],
    grandfathered: [],
    ...extra,
  }
}

function fixture(files: Record<string, string>, m: Record<string, unknown> = manifest()): string {
  const root = mkdtempSync(join(tmpdir(), "repo-domain-neutral-"))
  dirs.push(root)
  const all = { "tools/repo/domain-neutral.json": JSON.stringify(m), ...files }
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(join(root, p, ".."), { recursive: true })
    writeFileSync(join(root, p), c)
  }
  return root
}

const entry = { id: "check-domain-neutral-tools", script: "builtin:domain-neutral-tools", scope: [], stages: [], owner: "x", reviewBy: "2099-01-01" } as unknown as CheckEntry
const ctx: BuiltinCtx = { today: "2026-12-01", commandNames: [] }
const run = (root: string) => builtins["domain-neutral-tools"]?.(root, entry, ctx)

const PLANTED = `export const heal = (tool: { name: string }) => {\n  if (tool.name.startsWith("notion")) return "repair"\n  return "none"\n}\n`

describe("termsIn", () => {
  test("strict terms match a whole segment of identifiers and tool names", () => {
    expect(segments("mcp__notionSearch")).toEqual(["mcp", "notion", "search"])
    expect(termsIn("notion", TERMS)).toEqual(["notion"])
    expect(termsIn("notion-create-pages", TERMS)).toEqual(["notion"])
    expect(termsIn("isNotionTool", TERMS)).toEqual(["notion"])
    expect(termsIn("umami/list_websites", TERMS)).toEqual(["umami"])
    expect(termsIn("notional", TERMS)).toEqual([])
  })
  test("tool-shaped-only terms ignore the English word", () => {
    expect(termsIn("linear", TERMS)).toEqual([])
    expect(termsIn("Create a Linear issue.", TERMS)).toEqual([])
    expect(termsIn("O\\(n\\)|linear|O(n)", TERMS)).toEqual([])
    expect(termsIn("linear_issue_create", TERMS)).toEqual(["linear"])
    expect(termsIn("call 'mcp__slack__post' now", TERMS)).toEqual(["slack"])
    expect(termsIn("slackWebhook", TERMS)).toEqual(["slack"])
  })
})

describe("scanSource", () => {
  test("reads code tokens, never comments or JSDoc", () => {
    const src = `/** Motivated by a notion-create-pages trace. */\n// umami/list_websites dropped args\nconst x = 1 /* telegram */\n`
    expect(scanSource("a.ts", src, TERMS)).toEqual([])
  })
  test("finds string, template, regex and identifier hits with line numbers", () => {
    const src = `const a = "ok"\nconst b = \`x \${a} telegram-send\`\nconst c = /notion|other/\nconst umamiClient = 1\n`
    const hits = scanSource("a.ts", src, TERMS).map((h) => `${h.line}:${h.term}`)
    expect(hits).toEqual(["2:telegram", "3:notion", "4:umami"])
  })
})

describe("domain-neutral-tools builtin", () => {
  test("green on neutral code; comments may cite a server", () => {
    const r = run(fixture({ "packages/tools/src/heal.ts": `// seen in a Notion trace\nexport const heal = (n: string) => n.trim()\n` }))
    expect(r?.ok).toBe(true)
  })

  test("red on a planted server-name branch in healing code", () => {
    const r = run(fixture({ "packages/tools/src/healing/heal.ts": PLANTED }))
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain(`packages/tools/src/healing/heal.ts:2: names "notion"`)
    expect(r?.next).toContain("tool catalog")
  })

  test("test files are not scanned", () => {
    expect(run(fixture({ "packages/tools/src/heal.test.ts": PLANTED }))?.ok).toBe(true)
  })

  test("an exemption allows its terms on its paths only", () => {
    const m = manifest({
      exemptions: [{ id: "channels", paths: ["packages/channels/src/**"], terms: ["telegram"], reason: "adapter" }],
    })
    const ok = fixture({ "packages/channels/src/tg.ts": `export const id = "telegram"\n` }, m)
    expect(run(ok)?.ok).toBe(true)
    const other = fixture({ "packages/channels/src/tg.ts": `export const id = "telegram"\n`, "packages/core/src/x.ts": `export const id = "telegram"\n` }, m)
    expect(run(other)?.output).toContain(`packages/core/src/x.ts:1: names "telegram"`)
  })

  test("an exemption covering a protected path is refused", () => {
    const m = manifest({ exemptions: [{ id: "bad", paths: ["packages/tools/src/**"], terms: ["*"], reason: "no" }] })
    const r = run(fixture({ "packages/tools/src/healing/heal.ts": PLANTED }, m))
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain("covers protected packages/tools/src/healing/heal.ts")
  })

  test("grandfathered couplings pass; a stale entry fails so the list only shrinks", () => {
    const m = manifest({ grandfathered: [{ path: "packages/tools/src/healing/heal.ts", term: "notion", reason: "known" }] })
    expect(run(fixture({ "packages/tools/src/healing/heal.ts": PLANTED }, m))?.ok).toBe(true)
    const r = run(fixture({ "packages/tools/src/healing/heal.ts": "export const x = 1\n" }, m))
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain("stale grandfathered entry")
  })

  test("a manifest naming an unknown term fails with the field", () => {
    const m = manifest({ grandfathered: [{ path: "packages/a/src/x.ts", term: "myspace", reason: "?" }] })
    const r = run(fixture({ "packages/a/src/x.ts": "export const x = 1\n" }, m))
    expect(r?.ok).toBe(false)
    expect(r?.output).toContain(`unknown term "myspace"`)
  })
})
