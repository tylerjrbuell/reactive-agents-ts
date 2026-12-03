# Cortex docs screenshots

Generates the Cortex images for the docs and the README from a hermetic demo Cortex.
No keys, no network, no real data: the agents run on the scripted `test` provider, and everything
lives in a temp directory. `~/.reactive-agents` and your real `.cortex/` are never read or written.

## Run

```bash
bun run --cwd apps/cortex build:ui                         # the shots show ui/build: rebuild first after UI changes
bun run --cwd apps/cortex screenshots:docs                 # every stable shot
bun run --cwd apps/cortex screenshots:docs --only tools-lab,channels-hub
bun run --cwd apps/cortex screenshots:docs --include-pending   # also shots whose UI is still moving
bun run --cwd apps/cortex screenshots:docs --out /tmp/a   # write somewhere else
bun run --cwd apps/cortex screenshots:docs --out /tmp/b --compare /tmp/a   # determinism check
```

`--out` and `--compare` take absolute paths: `bun run --cwd` starts the script in `apps/cortex`, so a relative path
resolves there (a relative `--compare apps/docs/...` finds no files and reports every image as changed).

Output: `apps/docs/public/screens/cortex/<id>.webp` and `manifest.json` (file, status, caption, alt text,
route, size, sha256, `capturedOn`, `uiCommit`, note; Cortex version from `VERSION`, the run's local date). A run only rewrites
the shots it captured; other manifest entries keep their last values, their own `capturedOn` and `uiCommit` included, so a
stale image shows by its date and commit. A shot removed from `shots.ts` leaves the manifest; delete its image by hand.

## What it does

1. Wipes the demo dir (`/tmp/cortex-docs-demo`, `DEMO_DIR`). Every process is spawned with `HOME` set to it:
   Bun reads `HOME` for `os.homedir()` once, at start, so setting it later does nothing. `demo-server.ts` and
   `seed.ts` refuse to run unless `homedir()` is the demo dir (fail closed). Provider key env vars are removed.
2. Shots are grouped by dataset, each wiped and seeded on its own: `empty` (no data: the Beacon first-run view and
   Settings), `demo`, `board` (the `demo` seed in a separate run, so the plan Execute shot's runs cannot change what Beacon
   lists) and `chat` (`seed-chat.ts`: two chats, one finished turn with a tool call and one empty, kept apart so the
   other chat shots' sidebar does not change).
3. For `demo` and `board`: `seed.ts` writes chat states BEFORE the server starts (a pending approval is restored from the durable
   store when the server boots), then `demo-server.ts` starts Cortex on port 4399 (`DEMO_PORT`), then `seed-http.ts` adds
   what needs the API: two MCP servers that connect (`fake-mcp.ts` over stdio), one that fails and one HTTP server that wants
   an OAuth sign-in (`fake-oauth-mcp.ts`, a loopback stub on port 4402, `DEMO_OAUTH_PORT`, started by `demo-server.ts`, that
   answers every MCP request with 401, so Refresh records "Sign-in required" and no sign-in can start), a webhook channel that
   runs plus Telegram and Signal channels saved switched off.
4. `run.ts` drives the built UI with Playwright at 1440x900 @2x, dark theme, UTC, a frozen browser clock, then writes
   WebP downscaled to 1440 wide (sharp, quality 82, budget 200 KB).
5. The `studio` dataset (Evals, budgets, Rerun and Fork, variables, toolsets, the Lab builder's Tools, Shell and workspace
   and Judgment sections): `seed-studio.ts` starts three desk runs through the runner service before the server starts
   (scripted turns are not on any HTTP route; durable runs on, so every iteration can be forked) and writes four made-up
   priced rows into the spend archive (the scripted provider is free and never counts toward a budget). After the server
   starts, `seed-studio-http.ts` adds the MCP servers (`seed-mcp.ts`, shared with `seed-http.ts`), five global variables
   (one secret, a placeholder string), three toolsets, four budgets, a saved agent, one eval set with three cases pinned
   from the runs and run twice (one case's iteration limit is tightened between the two, so its second result is a real
   Failed and the case reads Regressed), and one rerun. It has no pending approval, so no approval toast sits over a page.
6. When every shot succeeded the demo dir is removed. A failed shot does not stop the run: the others are written, the
   failed ones are listed at the end (exit code 1) and their evidence (`failed-<id>.png` and `.txt`) stays in the demo dir.

Before anything starts, `run.ts` refuses a built UI that is older than a file under `ui/src` or `ui/static` (it would be
captured and stamped as current); `--allow-stale-build` overrides. Each captured shot is stamped with `uiCommit`, the newest
commit that changed the UI source (`freshness.ts`). `apps/cortex/tests/docs-screenshots.test.ts` checks that the folder,
the manifest and `shots.ts` agree, and reports when a commit changed the UI after a shot's `uiCommit`; with
`CORTEX_SHOTS_STRICT=1` that report is a failure (use it in the release check).

Readability crops: a shot with `crop: { x, y, width, height, shows }` (CSS px at 1x, about 960x600) also writes
`<id>--crop.webp`, cut from the 2x capture and shown at the crop's own width, so text stays legible when a page shows it at
480 to 820 px wide (the home and README galleries). The manifest gets a `<id>--crop` entry with the shot's alt and caption plus
`shows`, `variantOf` and the crop box. Full shots stay. Each file is held to 200 KB.

Seeded chat states (`seed.ts`): a plan-mode chat (run for real by the Execute shot), a durable run the person stopped
(a real Stop through the chat control), a run that spent its step budget (real, the framework's own stop), and a
durable turn paused on a `file-write` approval.

The manifest is written to a temp file and renamed, so an interrupted run never leaves a half file.

Shots that replace the old hand-taken docs images: `beacon-board`, `beacon-field`, `chat-session`, `chat-composer`,
`chat-config-popover` (Config opens the composer's slash-command list, the same one typing `/` opens) and `settings-voice`
(default settings, no keys).

## Prerequisites

- A built UI (`build:ui`).
- `playwright-core` (a devDependency of `apps/cortex`, pinned to 1.61.1; `bun install` provides it, no browser is
  downloaded) and a Chromium from `~/.cache/ms-playwright` (`bunx playwright-core install chromium` if missing). The bun
  cache copy is only a fallback when the package is not installed. Nothing is downloaded by the script.
- `sharp` (already in the repo's `node_modules`).

## Determinism rules

- Fixed viewport, scale, scheme, locale, timezone; caret hidden; toasts hidden (they carry run ids and cover content). The
  toast stack is the framework's Toaster (`.ra-toaster`); a shot about a toast keeps it with `showToasts` (`beacon-board`
  shows the sticky "Approval needed" toast).
- The demo server runs with `TZ=UTC`, so Lab > Variables prints `{{timezone}} = UTC`, never the machine's zone.
- Not byte-identical between runs: `budgets` and `costs-budget-banner` (reset time and pace follow the time of day, and
  budgets created in the same millisecond can change order), `evals-set` and `evals-case-results` (real result times), and
  `lab-variables` on another day (`{{date}}`). `--compare` reports them; that is expected.
- Reduced motion on and animations disabled, except a shot with `motion: "full"`: its capture freezes every CSS animation
  at a fixed time (`freezeAnimations`, the Beacon uses 2.0 s). JS-driven motion would not be frozen: `--compare` catches it.
- Browser clock frozen after the seed, so relative times read "just now".
- The chat list order is pinned at the end of `seed.ts` (`last_used_at`, one second apart): the seed's own turns finish in a
  racy order, which reordered the sidebar between runs. The chat speed readout (`data-testid="turn-speed"`) and the run view's
  Speed tile exist only when timing resolved, so both are hidden.
- Text that varies between runs (random ids, pids, secret tails, measured ms, event numbers) is replaced with fixed
  text by `MASKS` in `shots.ts`; a readout that exists only some of the time is hidden with a shot's `hideText`.
  If `--compare` reports a changed image, find the region (`magick compare ... -threshold`), add a rule, run again.
- Never add a shot that needs a real key, a real network call or a personal path.

## Add a shot

Add an entry to `SHOTS` in `shots.ts`: `id`, `route`, `caption`, `alt`, optional `width`/`height`/`scheme`/`dataset`/
`motion`/`note`, and `capture({ page, base, sessionId, runId })` that navigates and waits for the state (wait on text,
never on timeouts alone). Seed anything new in `seed.ts` (chat state) or `seed-http.ts` (API). Mark it `status: "pending"`
until its UI is final; pending shots are skipped unless named with `--only` or `--include-pending`. Then run `--only <id>`
twice with `--compare`.

## Captions must stay true

- State only what the shot shows. "On by default" is used only where the code says so: durable runs
  (`server/services/durable-default.ts`, `ui/src/lib/durable-runs.ts`; the framework default stays off) and learned and community
  calibration being OFF by default (`packages/runtime/src/builder/withers/calibration.ts`).
- The plan, stop, budget and approval shots use the scripted provider: step results are scripted, so captions describe the
  UI, not model quality.

## Refresh at release

Rebuild the UI, run `screenshots:docs`, read every image back (no keys, tokens, usernames or personal paths), run it twice with
`--compare`, commit the images and `manifest.json` together.

## Known limits

- `chat-plan-executed` runs the plan with Plan-execute-reflect: with the scripted provider, Auto ran as a plain Execute turn
  and Blueprint returned no per-step results. The plan card does not stay in the thread after the run in this flow; the shot
  shows the reply and the to-do list ticked off.
- `model-calibration` shows `ollama/qwen3:14b`, a model with a shipped calibration. `seed.ts` writes 8 synthetic run observations
  (`appendObservation`) and one `calibration.db` row (`CalibrationStore.save`) into the demo home, never the real
  `~/.reactive-agents`, so three settings read "Learned" and the page shows "applied only when learned calibration is on".
  The values are made up to show the label; they say nothing about the model.
- No shot of a run's Judgments tab: the scripted provider asks no typed judgment, so the ledger is empty. `lab-judgment`
  shows the builder section instead.
- Run ids are masked to one fixed value, so `run-lineage` and `runs-compare` show the same id for the origin and the rerun.
- The run-cause diagnosis on a step-budget stop reads "At fault: Harness: answer turn tool call" and "Also: tool call dropped" (the call the cap cut off). That is the
  framework's own answer, not a script artifact, but check the wording before using the image beside a claim.
- Dark theme only.
