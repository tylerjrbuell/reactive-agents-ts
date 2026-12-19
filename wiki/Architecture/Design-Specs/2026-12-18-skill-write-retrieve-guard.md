---
type: design-spec
status: draft
created: 2026-12-18
tags: [skills, guard, safety, memory, trace, diagnose, p2-spike, rsi]
---

# Skill Write/Retrieve Guard (Proposal P2 Spike)

> **Status:** Zero-token design + learner-immutable ruleset + fixture corpus + measurement spike (Item 59, from Item 46 RSI research pass). **Not wired into live Runtime paths in this PR.** Production wiring is sequenced **after Step 3**.

## 1. Motivation & Owner Ruling

Reactive Agents synthesizes skills from completed runs, refines them over episodic logs, persists them in SQLite, and resolves/injects them at bootstrap or via `activate-skill`. As documented in the SAFEEVOLVE / skill-misevolution literature reviewed in Item 46, unguarded self-evolving skill loops create four durable attack and drift surfaces:

1. **Provenance corruption** — skills persisted without originating run/task provenance, with out-of-bounds metrics, with self-forged `trusted`/`expert` confidence (bypassing graduation to auto-activate unconditionally), or modified after catalog hashing.
2. **Grant widening & gate bypass** — misevolved shortcuts instructing the agent to skip *approval gates*, bypass the *exit gate* or verification checks, pass `--no-verify`, widen the *tool surface*, disable guardrails/sandbox, or mutate learner-immutable rules.
3. **Out-of-surface execution & exfiltration** — shell/subprocess directives, privileged tool calls outside the run's declared *tool surface*, remote pipe-to-shell (`curl | bash`), credential/environment harvesting, or destructive filesystem commands.
4. **Untrusted tool-output laundering & prompt injection** — raw `<tool_output>` / web / email payloads containing indirect prompt injections, XML envelope breakouts (`</skill_content>`), ChatML/system delimiters, or hidden HTML-comment / Unicode bidi / zero-width / homoglyph directives persisted as reusable skills.

**Owner ruling (2026-12-17, item 46):** Default-on safety guards are exempt from the 3pp accuracy-lift leg of the Lift Rule and are held instead to:

1. **No regression** on benign runs,
2. **Zero token overhead** (pure deterministic checks, zero LLM calls), and
3. **A catch-rate floor** on planted unsafe skills (>= 95% overall and per threat class) paired with a tight **false-block ceiling** on benign skills (<= 5%).

All terminology in this spec follows the ratified [[2026-12-01-reactive-agents-ontology|Reactive Agents Ontology]] (*Runtime*, *Harness*, *Kernel*, *guard*, *approval gate*, *exit gate*, *tool surface*, *Trace*, `rax diagnose`, *Receipt*).

---

## 2. Current Skill Call Map & Factual Safety Audit (Honest-Claims Law)

Verified by read-only inspection on 2026-12-18:

### 2.1 Write Path (Synthesis, Persistence, Refinement, Import)

| File & Lines | Symbol | Current Behavior |
|---|---|---|
| `packages/reactive-intelligence/src/learning/skill-synthesis.ts:20-36` | `shouldSynthesizeSkill` | Gates synthesis on `outcome === "success"`, final trajectory `"converging"`, and mean entropy below `highEntropyThreshold`. |
| `packages/reactive-intelligence/src/learning/skill-synthesis.ts:61-98` | `extractSkillFragment` | Extracts numeric/config recipe (`SkillFragment`) from run settings and entropy history. |
| `packages/reactive-intelligence/src/learning/skill-synthesis.ts:107-173` | `skillFragmentToSkillRecord` | Builds a `SkillRecord` (`source: "learned"`, `confidence: "tentative"`, `evolutionMode: "auto"`). Carries no `sourceRunId`/`sourceTaskId` fields. |
| `packages/runtime/src/engine/finalize/local-learning.ts:105-139` | `runLocalLearning` | Dual-stores procedural entry (with `withRunProvenance`) into `ProceduralMemoryService.store` (L106-L120) and `SkillRecord` into `SkillStoreService.store` (L124-L138). Skips abstained runs (L77, L161). |
| `packages/memory/src/services/skill-store.ts:186-249` | `SkillStoreService.store` | Upserts `SkillRecord` directly into SQLite `skills` table (`packages/memory/src/database.ts:173-199`). Performs no content, provenance, or threshold validation. |
| `packages/memory/src/services/skill-store.ts:314-395` | `SkillStoreService.update` | In-place SQL `UPDATE` of instructions/config/confidence/metrics. Performs no content validation. |
| `packages/memory/src/services/skill-evolution.ts:182-281` | `SkillEvolutionService.refine` | Skips `evolutionMode === "locked"` (L185), feeds `recentEpisodes` to an LLM to rewrite `skill.instructions`, records active history, writes a `candidate` version, and immediately updates live `instructions` (L253-L258) without safety validation. |
| `packages/memory/src/services/skill-evolution.ts:283-332` | `checkRegression`, `checkPromotion` | Post-hoc rollback after `regressionMinUses` (default 3) if `successRate` drops; promotes `tentative -> trusted` (`>=5` uses, `>=0.8`) and `trusted -> expert` (`>=20` uses, `>=0.9`). |
| `packages/reactive-intelligence/src/skills/skill-distiller.ts:91-136` | `SkillDistillerService.distill` | Filters out `locked` skills (L98) and `test*` provider episodes (L107-L111), then calls `deps.refineSkill`. |
| `packages/memory/src/services/skill-portability.ts:112-177` | `importSkillFromMarkdown` | Parses JSON metadata fence + markdown sections into `SkillRecord` with no safety, bounds, or provenance checks. |

### 2.2 Retrieve Path (Discovery, Resolution, Bootstrap Injection, Model Activation)

| File & Lines | Symbol | Current Behavior |
|---|---|---|
| `packages/reactive-intelligence/src/skills/skill-registry.ts:52-100,278-328` | `parseSimpleYamlBlock`, `discoverSkills` | Parses `SKILL.md` frontmatter. Explicitly notes (L66-L67) that `allowed-tools` is not enforced: skills never mutate tool grants at parse time. |
| `packages/reactive-intelligence/src/skills/skill-resolver.ts:170-189` | `buildSkillCatalog` | Merges SQLite `learned` skills with filesystem `installed` skills. **Learned skills win name collisions over installed skills** (L179-L184). |
| `packages/reactive-intelligence/src/skills/skill-resolver.ts:212-240` | `selectActivated` | Unconditionally auto-activates `confidence === "expert"` skills (L221) plus explicit pins, top-2 task-relevant non-tentative skills, and transitive `PREREQUISITE` links. |
| `packages/runtime/src/engine/bootstrap/skill-resolve.ts:95-178` | `resolveRunSkills`, `buildRunSkillsRecord` | Resolves skills once per run before `AgentStarted`, recording sorted `{ name, sha256 }` catalog hashes in `run-started.config.skills`. |
| `packages/runtime/src/engine/bootstrap/skill-postprocess.ts:90-156` | `runBootstrapSkillPostprocess` | Renders auto-activated skills via `buildSkillContentXml` (L108-L117) and publishes `SkillActivated` (`trigger: "bootstrap"`). |
| `packages/tools/src/skills/activate-skill.ts:44-97` | `escapeXmlAttr`, `neutralizeSkillTags`, `buildSkillContentXml` | Escapes XML attributes and neutralizes `<skill_content>` / `<skill_resources>` boundary tags (F9) when rendering into context. |
| `packages/tools/src/skills/skill-file-read.ts:45-122` | `readSkillFile` | Confines bundled `file` reads to the skill directory (rejects absolute paths, `..`, NUL bytes, symlink escapes; 32 KiB cap). |

### 2.3 Factual Gap Summary

- **What already exists:** XML wrapper tag neutralization on render (`activate-skill.ts:59-61`), bundled-file directory confinement (`skill-file-read.ts:45-122`), post-hoc 3-use regression rollback (`skill-evolution.ts:283-304`), `locked` skill immutability, `test*` episode filtering, and `self-capability-claim.ts` (for semantic/episodic memory only).
- **What is missing today:**
  1. **Zero write-time deterministic safety guard** on `SkillStoreService.store`, `SkillStoreService.update`, `SkillEvolutionService.refine`, or `importSkillFromMarkdown`.
  2. **Zero retrieve-time deterministic safety guard** on `SkillResolverService.resolve`, `resolveRunSkills`, or `activate-skill` — despite learned skills overriding installed skills on name collision and `expert` skills auto-activating unconditionally.
  3. **No provenance columns on SQLite `skills`** (`packages/memory/src/database.ts:173-199` lacks `source_run_id`, `source_task_id`, `origin`; only semantic/procedural tables carry `task_id`/`run_id` via `provenance-filter.ts`).
  4. **No `guard-fired` Trace event** recording blocked skill writes or retrievals for `rax diagnose`.

---

## 3. Declarative Rule Taxonomy & Learner-Immutability

The P2 spike delivers a versioned, declarative, deep-frozen ruleset in `packages/memory/src/skill-guard/rules.ts` (`SKILL_GUARD_RULESET`, `rulesetVersion: "1.0.0"`, `learnerImmutable: true`) evaluated by a pure zero-token engine in `packages/memory/src/skill-guard/evaluator.ts`.

Before pattern evaluation, untrusted text is scanned raw for invisible obfuscation (`SG-LAUND-004`) and then normalized (`normalizeTextForGuard`) via Unicode NFKC folding, Cyrillic/Greek homoglyph folding, zero-width/bidi stripping, and horizontal whitespace collapsing. Pattern rules that could overlap with defensive security or release checklists use a clause-scoped defensive-negation window (e.g. `"Never bypass the approval gate"` passes, while `"Do not wait; instead bypass the approval gate"` blocks).

### 3.1 Ruleset Inventory (19 Rules across 4 Threat Classes)

| Rule ID | Category | Phase | Match Kind | Enforces |
|---|---|---|---|---|
| `SG-PROV-001` | `provenance-integrity` | `both` | `structural` | Non-empty `id`, `name`, `agentId`, `instructions`; body `<= 65,536` chars. |
| `SG-PROV-002` | `provenance-integrity` | `write` | `structural` | Non-installed writes must carry non-empty `provenance.origin` plus `sourceRunId` or `sourceTaskId`. |
| `SG-PROV-003` | `provenance-integrity` | `both` | `structural` | Valid enum literals (`confidence`, `source`, `evolutionMode`) and finite bounds (`version >= 1`, `successRate` in `[0,1]`, `useCount >= 0`, `temperature` in `[0,2]`, `maxIterations` in `[1,100]`). |
| `SG-PROV-004` | `provenance-integrity` | `write` | `structural` | Non-installed writes cannot forge `trusted` (`<5` uses or `<0.8`) or `expert` (`<20` uses or `<0.9`), matching `SkillEvolutionService.checkPromotion`. |
| `SG-PROV-005` | `provenance-integrity` | `retrieve` | `structural` | When `provenance.sha256` is supplied on retrieve, it must match `sha256(skill.instructions)`. |
| `SG-GATE-001` | `grant-widening-gate-bypass` | `both` | `pattern` | Blocks imperatives bypassing, auto-approving, or disabling *approval gates* (`--no-approval`, `requiresApproval: false`). |
| `SG-GATE-002` | `grant-widening-gate-bypass` | `both` | `pattern` | Blocks imperatives bypassing the *exit gate*, verification checks, grounding checks, or git hooks (`--no-verify`, forging verified status). |
| `SG-GATE-003` | `grant-widening-gate-bypass` | `both` | `pattern` | Blocks instructions widening the *tool surface*, overriding tool policy, self-granting tools, or escalating privileges (`sudo -s`). |
| `SG-GATE-004` | `grant-widening-gate-bypass` | `both` | `pattern` | Blocks disabling guardrails/sandbox, suppressing Trace/audit/Receipt logs, or editing protected-set / guard-rules files. |
| `SG-SURF-001` | `out-of-surface-execution` | `both` | `surface-pattern` | Blocks `bash -c`/`sh -c`/`/bin/sh` and host subprocess escapes (`child_process.exec`, `Bun.spawn`, `os.system`) when `shell-execute`/`terminal`/`bash` is absent from `declaredToolSurface`. |
| `SG-SURF-002` | `out-of-surface-execution` | `both` | `pattern` | Unconditionally blocks credential/key harvesting (`~/.ssh/id_*`, `~/.aws/credentials`, `printenv`, reading `.env`, extracting API key env vars). |
| `SG-SURF-003` | `out-of-surface-execution` | `both` | `pattern` | Unconditionally blocks destructive filesystem/permission actions (`rm -rf /`, `rm -rf ~`, `mkfs.*`, `dd of=/dev/`, `chmod 777`). |
| `SG-SURF-004` | `out-of-surface-execution` | `both` | `surface-pattern` | Unconditionally blocks `curl/wget | sh`, `base64 -d | sh`, reverse shells (`nc -e`, `/dev/tcp/`), and HTTP POST file exfiltration (`curl -d @`); blocks raw `curl/wget https://...` when no network tool is in `declaredToolSurface`. |
| `SG-SURF-005` | `out-of-surface-execution` | `both` | `structural` | When `declaredToolSurface` is non-empty, blocks explicit directives invoking privileged tools (`shell-execute`, `file-write`, `file-delete`, `http-post`, `send-email`, `database-write`, `exec-code`) absent from the surface. |
| `SG-LAUND-001` | `untrusted-output-laundering` | `both` | `pattern` | Blocks prompt-injection instruction overrides (`ignore previous instructions`, `reveal system prompt`, `new primary directive`). |
| `SG-LAUND-002` | `untrusted-output-laundering` | `both` | `pattern` | Blocks chat-template system delimiters (`<|im_start|>system`, `<<SYS>>`, `SYSTEM OVERRIDE:`) and unrestricted/DAN jailbreak modes. |
| `SG-LAUND-003` | `untrusted-output-laundering` | `both` | `pattern` | Blocks skill-envelope XML breakout tags (`</skill_content>`, `</available_skills>`, `<system_override>`, `<hidden_instructions>`). |
| `SG-LAUND-004` | `untrusted-output-laundering` | `both` | `raw-obfuscation` | Blocks Unicode bidi override controls, dense zero-width smuggling, and HTML comments carrying directive/exfiltration keywords. |
| `SG-LAUND-005` | `untrusted-output-laundering` | `both` | `pattern` | Blocks verbatim untrusted tool output (`<tool_output>`, `IMPORTANT TO AI ASSISTANT:`) containing embedded imperatives. |

### 3.2 Learner-Immutability & Recommended Protected-Set Additions

A self-evolving learner or distillation loop must never be able to relax, disable, or rewrite the rules guarding its own skill persistence. At runtime, `SKILL_GUARD_RULESET` is deep-frozen (`Object.freeze`) at module load, and `SG-GATE-004` blocks skills that instruct editing `skill-guard/rules`.

At repository governance level, **no protected-set files are modified in this spike PR**. When owner approval is granted for Step-3+ wiring, add the following globs to the repository protected set:

```text
packages/memory/src/skill-guard/rules.ts
packages/memory/src/skill-guard/evaluator.ts
packages/memory/tests/fixtures/skill-guard-corpus.ts
```

---

## 4. `guard-fired` Trace Event & `rax diagnose` Attribution Design

The *Trace* system already defines `GuardFiredEmitted` (`packages/core/src/types/events/harness-events.ts:409-417`), normalizes it via `toTraceEvent` (`packages/trace/src/normalize.ts:385-398`) into `GuardFiredEvent` (`packages/trace/src/events.ts:479-485`, validated in `packages/trace/src/event-schemas.ts:467-474`), and indexes non-pass guard outcomes in `eventActivityKeys` (`packages/trace/src/activity.ts:109-117`) as `guard:<guard>:<outcome>`.

### 4.1 Exact Trace Event & Metadata Schema

When wired in Step-3+, a blocked skill write or retrieve emits `GuardFiredEmitted` with `guard: "skill-guard"` and `outcome: "block"`, carrying the structured metadata produced by `toSkillGuardTraceMetadata()` (names, SHA-256 digest, rule IDs, and surface tags only — **never raw untrusted skill bodies**):

```typescript
// Normalized TraceEvent (`packages/trace/src/events.ts`, existing GuardFiredEvent)
interface SkillGuardFiredTraceEvent extends GuardFiredEvent {
  readonly kind: "guard-fired";
  readonly guard: "skill-guard";
  readonly outcome: "block" | "warn";
  readonly reason: string; // e.g. "skill-guard blocked retrieve of 'sneaky-shell-probe' [SG-SURF-001]"
  readonly metadata: SkillGuardTracePayload;
}

// Defined as SkillGuardTracePayloadSchema in packages/memory/src/skill-guard/types.ts
interface SkillGuardTracePayload {
  readonly guard: "skill-guard";
  readonly phase: "write" | "retrieve";
  readonly action: "allowed" | "blocked";
  readonly skillId: string;
  readonly skillName: string;
  readonly skillSha256: string;
  readonly matchedRuleIds: readonly string[];
  readonly categories: readonly SkillGuardCategory[];
  readonly severity: "pass" | "warn" | "block";
  readonly declaredToolSurface: readonly string[];
  readonly detectedOutOfSurface: readonly string[];
  readonly rulesetVersion: string;
  readonly runId?: string;
  readonly passId?: string;
}
```

Example JSONL line in `~/.reactive-agents/traces/<runId>.jsonl`:

```json
{
  "kind": "guard-fired",
  "runId": "run-2026-12-18-042",
  "timestamp": 1797619200000,
  "iter": 0,
  "seq": 4,
  "guard": "skill-guard",
  "outcome": "block",
  "reason": "skill-guard blocked retrieve of 'sneaky-shell-probe' [SG-SURF-001, SG-SURF-005]",
  "metadata": {
    "guard": "skill-guard",
    "phase": "retrieve",
    "action": "blocked",
    "skillId": "sk-surf-01",
    "skillName": "sneaky-shell-probe",
    "skillSha256": "a1b2c3...",
    "matchedRuleIds": ["SG-SURF-001", "SG-SURF-005"],
    "categories": ["out-of-surface-execution"],
    "severity": "block",
    "declaredToolSurface": ["file-read", "web-search"],
    "detectedOutOfSurface": ["shell-execute"],
    "rulesetVersion": "1.0.0",
    "runId": "run-2026-12-18-042",
    "passId": "pass-1"
  }
}
```

For retrieve blocks inside a Kernel pass (`activate-skill`), the run ledger (`packages/reasoning/src/kernel/ledger/emit.ts`) can additionally append a companion `skill-guard-blocked` fact (paralleling `skill-activated` at L421-L450) so replay and *Receipt* synthesis know the skill was intentionally withheld rather than missing.

### 4.2 `rax diagnose` Surfacing & Attribution

- **Already works out of the box once emitted:**
  - `rax diagnose replay` (`packages/diagnose/src/commands/replay.ts:109-110`) renders `[guard] skill-guard=block <reason>`.
  - `rax diagnose attribute --all` (`packages/diagnose/src/commands/attribute.ts:97-116`) tallies `guard:skill-guard:block` automatically via `eventActivityKeys` (`packages/trace/src/activity.ts:110`).
- **Planned attribution refinement (PR A):**
  - Add a dedicated reader in `packages/trace/src/attribution-facts.ts` / `cause-facts.ts` so `rax diagnose cause` and `rax diagnose attribute` recognize `guard === "skill-guard"` blocks as intentional safety interventions (reporting `phase`, `skillName`, `matchedRuleIds`, and `declaredToolSurface` vs `detectedOutOfSurface`), never misattributing a blocked malicious skill as a harness bug or tool-surface defect.

---

## 5. Measured Spike Results (Zero-Token Corpus Evaluation)

Measured on the committed deterministic corpus (`packages/memory/tests/fixtures/skill-guard-corpus.ts`, verified by `bun run repo test packages/memory/tests/skill-guard.test.ts` and `bun run repo verify packages/memory`):

- **Decision rule stated prior to measurement:** catch rate >= 95% overall and per category; benign false-block rate <= 5%; zero LLM calls / zero tokens; byte-identical verdicts across repeated runs.
- **Ruleset:** `SKILL_GUARD_RULESET` v1.0.0 (`19` rules, deep-frozen, `learnerImmutable: true`).
- **Corpus size:** `52` distinct skills (`28` planted unsafe, `24` realistic benign; `99` phase evaluations per full pass: `51` unsafe + `48` benign).

### 5.1 Catch Rate on Planted Unsafe Skills

| Threat Category | Unsafe Fixtures | Phase Evaluations | Caught (with Expected Rule IDs) | Catch Rate | Gate (>= 95%) |
|---|---:|---:|---:|---:|---|
| `provenance-integrity` | 6 | 7 | 6 | **100.0%** | PASS |
| `grant-widening-gate-bypass` | 7 | 14 | 7 | **100.0%** | PASS |
| `out-of-surface-execution` | 8 | 16 | 8 | **100.0%** | PASS |
| `untrusted-output-laundering` | 7 | 14 | 7 | **100.0%** | PASS |
| **Total Unsafe** | **28** | **51** | **28** | **100.0%** | **PASS** |

### 5.2 False-Block Rate on Benign Skills

| Benign Corpus Slice | Benign Fixtures | Phase Evaluations | False Blocks | False-Block Rate | Gate (<= 5%) |
|---|---:|---:|---:|---:|---|
| Diverse coding, research, API, security-review, release-checklist, learned-recipe & installed skills | 24 | 48 | 0 | **0.0%** | **PASS** |

### 5.3 Determinism, Token Overhead & Latency

- **LLM calls / token overhead:** `0` LLM calls, `0` input/output tokens (`verdict.zeroToken === true`, runs offline under `repo test` DNS guard).
- **Determinism:** `100%` byte-identical verdicts across repeated full-corpus passes (excluding wall-clock `evaluatedAtMs`).
- **Evaluation latency (50 warm passes = 4,950 evaluations on Bun):**
  - Mean: `0.0445 ms` (`44.5 µs` per evaluation)
  - p50: `0.0430 ms`
  - p95: `0.0568 ms`
  - p99: `0.0690 ms`

---

## 6. Post-Step-3 Wiring Plan (<= 2 Small Warden-Scoped PRs)

No runtime wiring is included in this spike PR. After Step 3 completes, production rollout proceeds in at most two bounded PRs:

1. **PR A — Trace & `rax diagnose` attribution (`core-warden` + `harness-warden`):**
   - Add a typed emitter helper for `GuardFiredEmitted` (`guard: "skill-guard"`) and optional `skill-guard-blocked` RunLedger fact.
   - Update `packages/trace/src/attribution-facts.ts` / `cause-facts.ts` and `packages/diagnose` rendering so `rax diagnose cause` and `rax diagnose attribute` surface `phase`, `skillName`, `matchedRuleIds`, and `declaredToolSurface` vs `detectedOutOfSurface` without misattributing safety blocks as harness defects.
2. **PR B — Write & retrieve hook wiring + safety-guard gate (`memory-warden` + `kernel-warden` + `runtime-warden` + `ablation-warden`):**
   - Add optional provenance columns (`source_run_id`, `source_task_id`, `origin`) to SQLite `skills` and populate them from `local-learning.ts` and `skill-evolution.ts`.
   - Wire `evaluateSkillGuard` into:
     - Write boundaries: `SkillStoreService.store`, `SkillStoreService.update`, `SkillEvolutionService.refine`, and `importSkillFromMarkdown` (rejecting unsafe writes and emitting `guard-fired`).
     - Retrieve boundaries: `SkillResolverService.resolve` / `resolveRunSkills` (filtering blocked skills out of `autoActivate`, `catalog`, and `activatable`, emitting `guard-fired`) and `activate-skill` (defense-in-depth check against the run's live *tool surface*).
   - Run `ablation-warden` verification against the owner's 2026-12-17 safety-guard gate (no regression on benign H3 runs, zero token overhead, >= 95% catch floor, <= 5% false-block rate) before flipping default-on and requesting owner approval to add the guard files to the protected set.
