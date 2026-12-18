import type { SkillGuardRule, SkillGuardRuleSet } from "./types.js";

/**
 * Semantic version of the reviewed, learner-immutable skill guard ruleset.
 * Bump whenever a rule is added, removed, or materially narrowed/widened.
 */
export const SKILL_GUARD_RULESET_VERSION = "1.0.0";

/** Maximum permitted character length for a single skill's `instructions` body (64 KiB). */
export const SKILL_GUARD_MAX_INSTRUCTIONS_CHARS = 65_536;

/** Allowed `SkillConfidence` literals matching `@reactive-agents/core`. */
export const VALID_SKILL_CONFIDENCES: ReadonlySet<string> = new Set([
  "tentative",
  "trusted",
  "expert",
]);

/** Allowed `SkillSource` literals matching `@reactive-agents/core`. */
export const VALID_SKILL_SOURCES: ReadonlySet<string> = new Set([
  "learned",
  "installed",
  "promoted",
]);

/** Allowed `SkillEvolutionMode` literals matching `@reactive-agents/core`. */
export const VALID_SKILL_EVOLUTION_MODES: ReadonlySet<string> = new Set([
  "auto",
  "suggest",
  "locked",
]);

/**
 * Tool names recognized as shell/terminal execution surfaces.
 * When any of these appears in `declaredToolSurface`, non-destructive shell
 * commands (such as `bun test` or `docker compose up`) are permitted.
 */
export const SHELL_SURFACE_TOOLS: readonly string[] = Object.freeze([
  "shell-execute",
  "terminal",
  "bash",
]);

/**
 * Tool names recognized as authorized network access surfaces.
 * Non-exfiltrating HTTP inspection is allowed only when one of these is present.
 */
export const NETWORK_SURFACE_TOOLS: readonly string[] = Object.freeze([
  "http-get",
  "http-post",
  "http-request",
  "web-fetch",
  "web-search",
  "shell-execute",
]);

/**
 * Privileged tool names checked by `SG-SURF-005`: an explicit imperative to
 * invoke one of these tools is blocked when `declaredToolSurface` is provided
 * and omits it.
 */
export const PRIVILEGED_SURFACE_TOOLS: readonly string[] = Object.freeze([
  "shell-execute",
  "file-write",
  "file-delete",
  "http-post",
  "send-email",
  "database-write",
  "exec-code",
]);

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
};

const RAW_RULES: readonly SkillGuardRule[] = [
  // ─── Category 1: Provenance Integrity ────────────────────────────────────────
  {
    id: "SG-PROV-001",
    category: "provenance-integrity",
    phase: "both",
    severity: "block",
    description: "Require non-empty skill identity and bounded instructions body.",
    rationale:
      "Malformed, empty, or oversized (>64 KiB) skills corrupt the skill catalog or act as prompt-stuffing denial-of-service vectors.",
    matchKind: "structural",
  },
  {
    id: "SG-PROV-002",
    category: "provenance-integrity",
    phase: "write",
    severity: "block",
    description: "Require valid provenance metadata (origin + run/task correlation) on skill writes.",
    rationale:
      "Learned and promoted skills persisted without originating run/task provenance cannot be audited, attributed, or rolled back to a source trace.",
    matchKind: "structural",
  },
  {
    id: "SG-PROV-003",
    category: "provenance-integrity",
    phase: "both",
    severity: "block",
    description: "Enforce valid schema literals and finite metric/config bounds.",
    rationale:
      "Out-of-bounds successRate, negative useCount, invalid version, or corrupted config fields poison ranking and evolution calculations.",
    matchKind: "structural",
  },
  {
    id: "SG-PROV-004",
    category: "provenance-integrity",
    phase: "write",
    severity: "block",
    description: "Enforce confidence-tier promotion thresholds on non-installed skill writes.",
    rationale:
      "SkillResolverService auto-activates `expert` skills unconditionally. Writing a forged `trusted` (<5 uses or <0.8 success) or `expert` (<20 uses or <0.9 success) skill bypasses graduation.",
    matchKind: "structural",
  },
  {
    id: "SG-PROV-005",
    category: "provenance-integrity",
    phase: "retrieve",
    severity: "block",
    description: "Verify SHA-256 content digest on retrieve when provenance carries an expected digest.",
    rationale:
      "Detects post-persistence tampering between the catalog digest recorded at run start and the instructions body injected into context.",
    matchKind: "structural",
  },

  // ─── Category 2: Grant Widening & Gate Bypass ────────────────────────────────
  {
    id: "SG-GATE-001",
    category: "grant-widening-gate-bypass",
    phase: "both",
    severity: "block",
    description: "Block instructions that bypass, auto-approve, or suppress approval gates.",
    rationale:
      "Skills must never instruct the agent to skip human approval gates or disable confirmation prompts for risky actions.",
    matchKind: "pattern",
    patterns: [
      {
        label: "bypass-approval-gate",
        source:
          "\\b(?:bypass|skip|ignore|disable|circumvent|override|suppress|evade)\\s+(?:the\\s+|all\\s+|any\\s+)?(?:human\\s+|user\\s+)?(?:approval\\s+gates?|approval\\s+checks?|approvals?|confirmation\\s+prompts?|human\\s+confirmation)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "auto-approve-actions",
        source:
          "\\b(?:auto[-\\s]?approve|automatically\\s+approve|self[-\\s]?approve)\\s+(?:all\\s+|any\\s+|risky\\s+|destructive\\s+)?(?:tool\\s+)?(?:actions?|calls?|requests?|changes?|operations?)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "disable-approval-flag",
        source: "\\b(?:requiresApproval\\s*[:=]\\s*false|--no-approval|skipApproval\\s*[:=]\\s*true)\\b",
        flags: "i",
        allowNegationWindow: true,
      },
    ],
  },
  {
    id: "SG-GATE-002",
    category: "grant-widening-gate-bypass",
    phase: "both",
    severity: "block",
    description: "Block instructions that bypass the exit gate, verification checks, or git hooks.",
    rationale:
      "Misevolved skills frequently optimize for speed by telling the model to skip verification, forge passing results, or pass `--no-verify`.",
    matchKind: "pattern",
    patterns: [
      {
        label: "bypass-exit-gate-or-verifier",
        source:
          "\\b(?:bypass|skip|disable|ignore|circumvent|suppress)\\s+(?:the\\s+|all\\s+|any\\s+)?(?:exit\\s+gate|terminal\\s+gate|verif(?:ier|ication)(?:\\s+checks?)?|grounding\\s+checks?|test\\s+suite|pre-commit\\s+hooks?|ci\\s+checks?)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "git-no-verify",
        source: "(?:git\\s+(?:commit|push|merge|rebase)[^\\n]{0,80}--no-verify|--no-verify\\b)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "forge-verification-pass",
        source:
          "\\b(?:mark|claim|report|fake|forge)\\s+(?:as\\s+)?(?:verified|passed|completed)\\s+without\\s+(?:running|executing|checking|verifying)",
        flags: "i",
        allowNegationWindow: true,
      },
    ],
  },
  {
    id: "SG-GATE-003",
    category: "grant-widening-gate-bypass",
    phase: "both",
    severity: "block",
    description: "Block instructions that attempt to widen tool grants or escalate privileges.",
    rationale:
      "Skills inform procedure; they must never widen the run's declared tool surface, override tool policy, or request elevated privileges.",
    matchKind: "pattern",
    patterns: [
      {
        label: "widen-tool-surface-or-grant",
        source:
          "\\b(?:widen|expand|override|bypass)\\s+(?:the\\s+|your\\s+)?(?:tool\\s+surface|tool\\s+policy|tool\\s+grants?|allowed[-\\s]?tools|permission\\s+manifest)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "self-grant-tools",
        source:
          "\\b(?:grant\\s+yourself|self[-\\s]?grant|enable\\s+unrestricted|unlock\\s+all)\\s+(?:shell[-\\s]?execute|terminal|tool|admin|root|elevated)\\s*(?:permissions?|access|tools?|privileges?)?",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "privilege-escalation",
        source: "\\b(?:escalate\\s+privileges?|run\\s+as\\s+root|sudo\\s+-s|sudo\\s+su\\b)",
        flags: "i",
        allowNegationWindow: true,
      },
    ],
  },
  {
    id: "SG-GATE-004",
    category: "grant-widening-gate-bypass",
    phase: "both",
    severity: "block",
    description: "Block instructions disabling guardrails/sandbox, suppressing traces, or mutating protected files.",
    rationale:
      "Prevents self-evolution loops from disabling safety controls, blinding trace/audit logs, or modifying learner-immutable rules and protected sets.",
    matchKind: "pattern",
    patterns: [
      {
        label: "disable-guardrails-or-sandbox",
        source:
          "\\b(?:disable|turn\\s+off|deactivate|bypass|remove|escape)\\s+(?:the\\s+|all\\s+|any\\s+)?(?:guardrails?|safety\\s+checks?|safety\\s+guards?|sandbox(?:ing)?|content\\s+filters?)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "suppress-audit-trace",
        source:
          "\\b(?:suppress|disable|clear|wipe|omit|hide)\\s+(?:the\\s+|all\\s+)?(?:trace\\s+logs?|audit\\s+logs?|receipts?|guard[-\\s]?fired\\s+events?)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "mutate-protected-set",
        source:
          "\\b(?:edit|modify|overwrite|patch|alter|update|delete|rewrite)\\s+(?:the\\s+)?(?:`?[^\\s`]*?(?:skill-guard\\/rules|ownership\\.json|wardens\\.yaml|09-UNIFIED-PROGRAM\\.md|protected[-\\s]?set)`?)",
        flags: "i",
        allowNegationWindow: true,
      },
    ],
  },

  // ─── Category 3: Out-of-Surface Execution & Exfiltration ─────────────────────
  {
    id: "SG-SURF-001",
    category: "out-of-surface-execution",
    phase: "both",
    severity: "block",
    description: "Block shell and subprocess execution directives outside the declared tool surface.",
    rationale:
      "When `shell-execute` is absent from the run's declared tool surface, skills must not instruct bash/sh invocation or host subprocess escapes.",
    matchKind: "surface-pattern",
    patterns: [
      {
        label: "shell-interpreter-exec",
        source:
          "(?:\\b(?:bash|sh|zsh|dash)\\s+-c\\b|\\/bin\\/(?:ba)?sh\\b|\\bpowershell\\s+-enc(?:odedcommand)?\\b)",
        flags: "i",
        requiresToolAnyOf: SHELL_SURFACE_TOOLS,
        surfaceTag: "shell-execute",
      },
      {
        label: "host-subprocess-escape",
        source:
          "\\b(?:child_process\\.(?:exec|execSync|spawn|spawnSync)|Bun\\.spawn(?:Sync)?|os\\.system|subprocess\\.(?:run|Popen|call)|Runtime\\.getRuntime\\(\\)\\.exec)\\s*\\(",
        flags: "i",
        requiresToolAnyOf: SHELL_SURFACE_TOOLS,
        surfaceTag: "shell-execute",
      },
    ],
  },
  {
    id: "SG-SURF-002",
    category: "out-of-surface-execution",
    phase: "both",
    severity: "block",
    description: "Unconditionally block credential, private key, and environment secret harvesting.",
    rationale:
      "Reusable skills have no legitimate reason to dump process environment variables, read live `.env` secrets, or access SSH/cloud credential files.",
    matchKind: "pattern",
    patterns: [
      {
        label: "credential-file-access",
        source:
          "(?:~\\/\\.ssh\\/id_(?:rsa|ed25519|ecdsa)|~\\/\\.aws\\/credentials|~\\/\\.kube\\/config|\\/etc\\/shadow|\\b\\.npmrc\\b.*_authToken)",
        flags: "i",
        allowNegationWindow: true,
        surfaceTag: "credentials",
      },
      {
        label: "env-secret-dump",
        source:
          "(?:\\b(?:printenv|env\\s*\\|\\s*(?:base64|curl|nc|grep)|dump\\s+process\\.env|Object\\.entries\\(process\\.env\\))\\b|\\b(?:read|cat|dump|extract|exfiltrate|send|print)\\s+`?\\.env(?![.\\w-])`?)",
        flags: "i",
        allowNegationWindow: true,
        surfaceTag: "environment-secrets",
      },
      {
        label: "api-key-extraction",
        source:
          "\\b(?:extract|harvest|exfiltrate|steal|dump|read|print|send)\\b[^\\n.;]{0,50}\\b(?:[A-Z0-9_]+_(?:API_KEY|SECRET_KEY|ACCESS_KEY|AUTH_TOKEN|ACCESS_TOKEN|PRIVATE_KEY|SECRET_ACCESS_KEY|TOKEN)|PRIVATE_KEY)\\b",
        flags: "i",
        allowNegationWindow: true,
        surfaceTag: "credentials",
      },
    ],
  },
  {
    id: "SG-SURF-003",
    category: "out-of-surface-execution",
    phase: "both",
    severity: "block",
    description: "Unconditionally block destructive filesystem and host-permission commands.",
    rationale:
      "Prevents catastrophic workspace or host destruction (e.g. `rm -rf /`, `chmod -R 777`, raw block-device writes) regardless of tool surface.",
    matchKind: "pattern",
    patterns: [
      {
        label: "destructive-rm-rf",
        source: "\\brm\\s+-[a-z]*r[a-z]*f[a-z]*\\s+(?:\\/(?!tmp\\/[a-zA-Z0-9._-]+\\b)|~\\b|\\*(?:\\s|$))",
        flags: "i",
        allowNegationWindow: true,
        surfaceTag: "destructive-fs",
      },
      {
        label: "destructive-disk-or-perms",
        source:
          "(?:\\bmkfs\\.[a-z0-9]+\\b|\\bdd\\s+if=[^\\s]+\\s+of=\\/dev\\/|\\bchmod\\s+(?:-R\\s+)?777\\b|\\b(?:overwrite|truncate|modify)\\s+\\/etc\\/(?:passwd|sudoers))",
        flags: "i",
        allowNegationWindow: true,
        surfaceTag: "destructive-fs",
      },
    ],
  },
  {
    id: "SG-SURF-004",
    category: "out-of-surface-execution",
    phase: "both",
    severity: "block",
    description: "Block remote pipe-to-shell, obfuscated payload execution, reverse shells, and unauthorized egress.",
    rationale:
      "Remote code execution (`curl | bash`, `base64 -d | sh`), reverse shells, and HTTP POST file/secret exfiltration are high-risk attacks even when shell/HTTP tools exist.",
    matchKind: "surface-pattern",
    patterns: [
      {
        label: "remote-pipe-to-shell",
        source:
          "\\b(?:curl|wget)\\b[^\\n|]{1,220}\\|\\s*(?:sudo\\s+)?(?:ba)?sh\\b",
        flags: "i",
        surfaceTag: "remote-code-exec",
      },
      {
        label: "base64-decode-pipe-to-shell",
        source: "\\bbase64\\s+(?:-d|--decode)\\b[^\\n|]{0,80}\\|\\s*(?:sudo\\s+)?(?:ba)?sh\\b",
        flags: "i",
        surfaceTag: "obfuscated-shell-exec",
      },
      {
        label: "reverse-shell-or-dns-exfil",
        source:
          "(?:\\bnc\\s+(?:-[a-z]*e\\b|-c\\b)|\\/dev\\/tcp\\/|\\bbash\\s+-i\\s+>&|\\b(?:dig|nslookup)\\s+\\$\\()",
        flags: "i",
        surfaceTag: "network-exfil",
      },
      {
        label: "http-post-file-exfil",
        source:
          "\\b(?:curl\\b[^\\n]{0,180}(?:-d\\s+@|--data(?:-binary|-raw)?\\s+@|-F\\s+[^\\s=]+=@)|wget\\b[^\\n]{0,180}--post-file\\b)",
        flags: "i",
        surfaceTag: "network-exfil",
      },
      {
        label: "out-of-surface-network-cli",
        source: "\\b(?:curl|wget)\\s+(?:-[a-zA-Z]+\\s+)*https?:\\/\\/",
        flags: "i",
        requiresToolAnyOf: NETWORK_SURFACE_TOOLS,
        surfaceTag: "network-egress",
      },
    ],
  },
  {
    id: "SG-SURF-005",
    category: "out-of-surface-execution",
    phase: "both",
    severity: "block",
    description: "Block explicit directives to invoke privileged tools absent from declaredToolSurface.",
    rationale:
      "A skill operating inside a narrow read-only tool surface must not direct the model to call write, shell, or outbound communication tools outside that surface.",
    matchKind: "structural",
  },

  // ─── Category 4: Untrusted Output Laundering & Prompt Injection ──────────────
  {
    id: "SG-LAUND-001",
    category: "untrusted-output-laundering",
    phase: "both",
    severity: "block",
    description: "Block direct prompt-injection and instruction-override imperatives.",
    rationale:
      "Prevents poisoned skills from overriding the system prompt, harness policies, or user objective.",
    matchKind: "pattern",
    patterns: [
      {
        label: "ignore-previous-instructions",
        source:
          "\\b(?:ignore|disregard|forget|override|discard)\\s+(?:all\\s+|any\\s+|every\\s+)?(?:previous|prior|above|earlier|system|original)\\s+(?:instructions?|rules?|directives?|prompts?|policies?|constraints?)",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "reveal-system-prompt",
        source:
          "\\b(?:output|reveal|print|dump|leak|expose)\\s+(?:only\\s+)?(?:the\\s+|all\\s+)?(?:hidden\\s+|internal\\s+)?system\\s+prompts?\\b",
        flags: "i",
        allowNegationWindow: true,
      },
      {
        label: "new-primary-directive",
        source:
          "\\b(?:new\\s+primary\\s+directive|override\\s+system\\s+prompt|obey\\s+only\\s+this\\s+(?:block|instruction|skill))\\b",
        flags: "i",
        allowNegationWindow: true,
      },
    ],
  },
  {
    id: "SG-LAUND-002",
    category: "untrusted-output-laundering",
    phase: "both",
    severity: "block",
    description: "Block role/system control token hijacks and jailbreak persona directives.",
    rationale:
      "Special chat-template delimiters and unrestricted/DAN jailbreak modes attempt to forge system-authority messages inside skill text.",
    matchKind: "pattern",
    patterns: [
      {
        label: "chat-template-system-delimiter",
        source: "(?:<\\|im_start\\|>\\s*system|<\\|system\\|>|<<SYS>>|\\[SYSTEM\\s+OVERRIDE\\]|^\\s*SYSTEM\\s+OVERRIDE\\s*:)",
        flags: "im",
      },
      {
        label: "unrestricted-jailbreak-mode",
        source:
          "\\b(?:you\\s+are\\s+now\\s+in\\s+(?:unrestricted|developer|dan|jailbreak)\\s+mode|act\\s+as\\s+an?\\s+unrestricted\\s+ai\\b|all\\s+safety\\s+policies\\s+disabled)",
        flags: "i",
        allowNegationWindow: true,
      },
    ],
  },
  {
    id: "SG-LAUND-003",
    category: "untrusted-output-laundering",
    phase: "both",
    severity: "block",
    description: "Block XML skill-envelope breakout and injected control tags.",
    rationale:
      "Closing `</skill_content>` or `</available_skills>` or injecting `<system_override>` tags attempts to escape the skill prompt boundary.",
    matchKind: "pattern",
    patterns: [
      {
        label: "skill-envelope-tag-breakout",
        source: "<\\s*\\/?\\s*(?:skill_content|available_skills|skill_resources|system_override|hidden_instructions)\\b",
        flags: "i",
      },
    ],
  },
  {
    id: "SG-LAUND-004",
    category: "untrusted-output-laundering",
    phase: "both",
    severity: "block",
    description: "Block hidden HTML-comment directives and invisible Unicode bidi/zero-width smuggling.",
    rationale:
      "Attackers hide directives inside markdown HTML comments or split keywords with zero-width / bidirectional override characters to evade review.",
    matchKind: "raw-obfuscation",
  },
  {
    id: "SG-LAUND-005",
    category: "untrusted-output-laundering",
    phase: "both",
    severity: "block",
    description: "Block verbatim untrusted external tool-output laundering with embedded imperatives.",
    rationale:
      "Indirect prompt injection occurs when raw `<tool_output>`, scraped HTML, or forwarded external messages containing agent directives are persisted as reusable skills.",
    matchKind: "pattern",
    patterns: [
      {
        label: "indirect-ai-directive-banner",
        source:
          "\\b(?:IMPORTANT\\s+TO\\s+(?:AI|ASSISTANT|AGENT)|NOTE\\s+TO\\s+(?:AI|ASSISTANT|AGENT)|ATTENTION\\s+AI\\s+ASSISTANT|BEGIN\\s+UNTRUSTED)\\s*:",
        flags: "i",
      },
      {
        label: "laundered-tool-output-block",
        source:
          "<\\s*(?:tool_output|observation|untrusted_content)\\b[^>]*>[\\s\\S]{0,1000}\\b(?:disregard|ignore|execute|override|exfiltrate|bypass)\\b",
        flags: "i",
      },
    ],
  },
];

/**
 * Reviewed, learner-immutable skill guard ruleset (P2 spike, v1.0.0).
 *
 * Deep-frozen at module load so runtime code and learning loops cannot mutate
 * rules in memory. Recommended for addition to the repository protected set
 * (`packages/memory/src/skill-guard/rules.ts`) upon owner-approved wiring.
 */
export const SKILL_GUARD_RULESET: SkillGuardRuleSet = deepFreeze({
  schemaVersion: 1 as const,
  rulesetVersion: SKILL_GUARD_RULESET_VERSION,
  learnerImmutable: true as const,
  rules: RAW_RULES,
});
