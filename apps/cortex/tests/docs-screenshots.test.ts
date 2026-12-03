/**
 * The Cortex docs screenshots (`apps/docs/public/screens/cortex/`) against their manifest, the shot list and the UI.
 *
 * Hard checks (a failure means the folder and the manifest disagree, which breaks the docs build or ships a wrong
 * image): every manifest entry has its file with the recorded size and hash, no image is unlisted, the manifest holds
 * exactly the shots of `shots.ts`, and no caption or note carries a personal path.
 *
 * Freshness (report-only by default): a shot is stale when a commit changed the UI source after the commit it was
 * captured at (`uiCommit`). A stale set prints a warning that names the commits; it fails only with
 * `CORTEX_SHOTS_STRICT=1` (set it in the release check). It is not a hard failure by default because a recapture
 * needs a built UI and a Chromium, so every UI commit would turn CI red until someone ran it.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { uiCommitsSince, uiHeadCommit } from "../scripts/docs-screenshots/freshness.js";
import { SHOTS } from "../scripts/docs-screenshots/shots.js";

const repoRoot = resolve(import.meta.dir, "../../..");
const dir = join(repoRoot, "apps/docs/public/screens/cortex");

interface Entry {
  readonly id: string;
  readonly file: string | null;
  readonly status: string;
  readonly caption: string;
  readonly alt: string;
  readonly bytes: number | null;
  readonly sha256: string | null;
  readonly capturedOn: string | null;
  readonly uiCommit?: string | null;
  readonly note?: string;
}
interface Manifest {
  readonly capturedOn: string;
  readonly cortexVersion: string;
  readonly uiCommit?: string | null;
  readonly shots: readonly Entry[];
}

const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
const BUDGET_BYTES = 200 * 1024;

describe("Cortex docs screenshots: manifest and files agree", () => {
  test("every stable manifest entry has its image, with the recorded size and hash", () => {
    const wrong: string[] = [];
    for (const e of manifest.shots) {
      if (e.status !== "stable") continue;
      if (!e.file || !existsSync(join(dir, e.file))) {
        wrong.push(`${e.id}: no file`);
        continue;
      }
      const buf = readFileSync(join(dir, e.file));
      if (buf.length !== e.bytes) wrong.push(`${e.id}: ${buf.length} bytes on disk, manifest says ${e.bytes}`);
      if (createHash("sha256").update(buf).digest("hex") !== e.sha256) wrong.push(`${e.id}: sha256 differs from the manifest`);
      if (buf.length > BUDGET_BYTES) wrong.push(`${e.id}: over the ${BUDGET_BYTES} byte budget`);
    }
    expect(wrong).toEqual([]);
  });

  test("no image in the folder is missing from the manifest", () => {
    const listed = new Set(manifest.shots.map((e) => e.file));
    const unlisted = readdirSync(dir).filter((f) => f.endsWith(".webp") && !listed.has(f));
    expect(unlisted).toEqual([]);
  });

  test("the manifest holds exactly the shots of shots.ts (and their crops)", () => {
    const expected = SHOTS.flatMap((s) => [s.id, ...(s.crop ? [`${s.id}--crop`] : [])]).sort();
    expect(manifest.shots.map((e) => e.id).sort()).toEqual(expected);
  });

  test("every entry has a caption, alt text, a capture date and the UI commit it shows", () => {
    const wrong = manifest.shots
      .filter((e) => e.status === "stable")
      .filter((e) => !e.caption.trim() || !e.alt.trim() || !/^\d{4}-\d\d-\d\d$/.test(e.capturedOn ?? "") || !/^[0-9a-f]{7,40}$/.test(e.uiCommit ?? ""))
      .map((e) => e.id);
    expect(wrong).toEqual([]);
  });

  test("no caption, alt text or note carries a home-directory path", () => {
    const personal = /\/home\/|\/Users\/|C:\\Users\\/;
    const wrong = manifest.shots.filter((e) => personal.test(`${e.caption} ${e.alt} ${e.note ?? ""}`)).map((e) => e.id);
    expect(wrong).toEqual([]);
  });
});

describe("Cortex docs screenshots: freshness against the UI", () => {
  test("uiCommitsSince answers for a real commit and refuses a bad one", () => {
    expect(uiCommitsSince(repoRoot, "not-a-sha")).toBeUndefined();
    const head = uiHeadCommit(repoRoot);
    // Outside a git checkout (a packed tarball) there is nothing to compare: the check is skipped, never guessed.
    if (head === undefined) return;
    expect(uiCommitsSince(repoRoot, head)).toEqual([]);
  });

  test("no commit changed the UI source after a shot's capture commit (report-only unless CORTEX_SHOTS_STRICT=1)", () => {
    const strict = process.env.CORTEX_SHOTS_STRICT === "1";
    const stale: string[] = [];
    const commits = new Map<string, readonly string[] | undefined>();
    for (const e of manifest.shots) {
      if (e.status !== "stable" || !e.uiCommit) continue;
      if (!commits.has(e.uiCommit)) commits.set(e.uiCommit, uiCommitsSince(repoRoot, e.uiCommit));
      const since = commits.get(e.uiCommit);
      // `undefined`: git cannot answer (shallow clone, no checkout). Nothing is claimed either way.
      if (since && since.length > 0) stale.push(e.id);
    }
    if (stale.length > 0) {
      const changes = [...new Set([...commits.values()].flatMap((c) => c ?? []))];
      console.warn(
        `[docs-screenshots] ${stale.length} of ${manifest.shots.length} Cortex docs images are older than the UI: ` +
          `${changes.length} commit(s) changed apps/cortex/ui since they were captured (newest: ${changes[0]}).\n` +
          "Refresh: bun run --cwd apps/cortex build:ui && bun run --cwd apps/cortex screenshots:docs",
      );
    }
    if (strict) expect(stale).toEqual([]);
  });
});
