import { Effect } from "effect";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emitErrorSwallowed } from "@reactive-agents/core";
import type {
  DailyLogEntry,
  MemoryId,
  ProceduralEntry,
  SemanticEntry,
} from "../types.js";
import { DatabaseError, MemoryError } from "../errors.js";
import {
  MEMORY_DIR_MODE,
  MEMORY_FILE_MODE,
  safeAgentPathSegment,
} from "../path-safety.js";
import { containsSelfCapabilityClaim } from "../self-capability-claim.js";
import { containsToolGateRefusal } from "../tool-gate-error.js";
import type { SemanticMemoryService } from "../services/semantic-memory.js";
import type { ProceduralMemoryService } from "../services/procedural-memory.js";
import type { EpisodicMemoryService } from "../services/episodic-memory.js";

/** Canonical filename for the opt-in run-boundary Markdown sync projection. */
export const SYNC_FILE_NAME = "memory-sync.md";

/** Current frontmatter schema version emitted by {@link formatSyncMarkdown}. */
const SYNC_SCHEMA_VERSION = 1;

/** Meta comment prefix placed immediately under each entry heading. */
const META_PREFIX = "<!-- meta ";
const META_SUFFIX = " -->";

/** Semantic entry reconstructed from `memory-sync.md`. */
export interface ParsedSyncSemanticEntry {
  readonly id: MemoryId;
  readonly content: string;
  readonly summary: string;
  readonly importance: number;
  readonly verified: boolean;
  readonly pinned?: boolean;
  readonly tags: readonly string[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly taskId?: string;
  readonly runId?: string;
}

/** Result of parsing a `memory-sync.md` document. Never throws. */
export interface ParseSyncMarkdownResult {
  readonly ok: boolean;
  readonly agentId?: string;
  readonly semantic: readonly ParsedSyncSemanticEntry[];
  readonly warnings: readonly string[];
}

/** Input passed to {@link formatSyncMarkdown}. */
export interface FormatSyncMarkdownInput {
  readonly agentId: string;
  readonly semantic: readonly SemanticEntry[];
  readonly procedural: readonly ProceduralEntry[];
  readonly episodic: readonly DailyLogEntry[];
}

/** Result returned by {@link syncMarkdownOnBootstrap}. */
export interface SyncBootstrapResult {
  readonly ingested: number;
  readonly skipped: number;
  readonly warnings: readonly string[];
}

/** Result returned by {@link syncMarkdownOnFlush}. */
export interface SyncFlushResult {
  readonly filePath: string;
  readonly written: boolean;
}

interface SemanticMetaPayload {
  id: string;
  importance: number;
  verified: boolean;
  pinned?: boolean;
  tags: string[];
  createdAt?: string;
  updatedAt: string;
  taskId?: string;
  runId?: string;
}

/**
 * Resolve `<basePath>/<safeAgentPathSegment(agentId)>/memory-sync.md`.
 */
export const resolveSyncFilePath = (agentId: string, basePath: string): string =>
  path.join(basePath, safeAgentPathSegment(agentId), SYNC_FILE_NAME);

/**
 * Atomically write UTF-8 `content` to `filePath` using a sibling temp file
 * and rename (`MEMORY_DIR_MODE` for created dirs, `MEMORY_FILE_MODE` for the
 * file). Skips writing completely when the existing file is byte-identical.
 *
 * @returns `true` if the file was written, `false` if skipped as unchanged.
 */
export const writeAtomicIfChanged = async (
  filePath: string,
  content: string,
): Promise<boolean> => {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: MEMORY_DIR_MODE });

  try {
    const existing = await fs.readFile(filePath, "utf8");
    if (existing === content) {
      return false;
    }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, content, {
      encoding: "utf8",
      mode: MEMORY_FILE_MODE,
    });
    await fs.rename(tmpPath, filePath);
    return true;
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch {
      /* temp file may not exist yet */
    }
    throw err;
  }
};

const normalizeNewlines = (value: string): string =>
  value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const singleLine = (value: string): string =>
  normalizeNewlines(value).replace(/\n+/g, " ").trim();

const formatSemanticBlock = (entry: SemanticEntry): string => {
  const meta: SemanticMetaPayload = {
    id: entry.id,
    importance: entry.importance,
    verified: entry.verified,
    ...(entry.pinned !== undefined ? { pinned: entry.pinned } : {}),
    tags: [...entry.tags],
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
    ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
  };
  const lines = [
    `### [sem] ${entry.id}`,
    `${META_PREFIX}${JSON.stringify(meta)}${META_SUFFIX}`,
    `**Summary:** ${singleLine(entry.summary)}`,
    normalizeNewlines(entry.content).trim(),
  ];
  return lines.join("\n");
};

const formatProceduralBlock = (entry: ProceduralEntry): string => {
  const meta = {
    name: entry.name,
    successRate: entry.successRate,
    useCount: entry.useCount,
    updatedAt: entry.updatedAt.toISOString(),
  };
  return [
    `### [proc] ${entry.id}`,
    `${META_PREFIX}${JSON.stringify(meta)}${META_SUFFIX}`,
    normalizeNewlines(entry.description).trim(),
    `Pattern: \`${singleLine(entry.pattern)}\``,
  ].join("\n");
};

const formatEpisodicLine = (entry: DailyLogEntry): string =>
  `- [${entry.date}] (${entry.eventType}) ${singleLine(entry.content)}`;

/**
 * Produce a deterministic Markdown projection of SQLite memory state.
 * Contains NO wall-clock timestamps so repeated flushes over unchanged SQLite
 * rows yield byte-identical output.
 */
export const formatSyncMarkdown = (input: FormatSyncMarkdownInput): string => {
  const semanticSorted = [...input.semantic].sort((a, b) => {
    if (b.importance !== a.importance) return b.importance - a.importance;
    const updatedDiff = b.updatedAt.getTime() - a.updatedAt.getTime();
    if (updatedDiff !== 0) return updatedDiff;
    return a.id.localeCompare(b.id);
  });

  const proceduralSorted = [...input.procedural].sort((a, b) => {
    if (b.successRate !== a.successRate) return b.successRate - a.successRate;
    const nameDiff = a.name.localeCompare(b.name);
    if (nameDiff !== 0) return nameDiff;
    return a.id.localeCompare(b.id);
  });

  const episodicSorted = [...input.episodic].sort((a, b) => {
    const createdDiff = b.createdAt.getTime() - a.createdAt.getTime();
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });

  const sections: string[] = [
    "---",
    `schemaVersion: ${SYNC_SCHEMA_VERSION}`,
    `agentId: ${input.agentId}`,
    "source: sqlite",
    "---",
    "",
    "## Semantic",
    "",
  ];

  if (semanticSorted.length === 0) {
    sections.push("_No semantic entries._", "");
  } else {
    for (const entry of semanticSorted) {
      sections.push(formatSemanticBlock(entry), "");
    }
  }

  sections.push("## Procedural", "");
  if (proceduralSorted.length === 0) {
    sections.push("_No active workflows._", "");
  } else {
    for (const entry of proceduralSorted) {
      sections.push(formatProceduralBlock(entry), "");
    }
  }

  sections.push("## Episodic", "");
  if (episodicSorted.length === 0) {
    sections.push("_No recent episodes._", "");
  } else {
    for (const entry of episodicSorted) {
      sections.push(formatEpisodicLine(entry));
    }
    sections.push("");
  }

  return `${sections.join("\n").trimEnd()}\n`;
};

const parseIsoDate = (raw: unknown): Date | undefined => {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

const parseFrontmatter = (
  normalized: string,
):
  | { ok: true; agentId: string; body: string }
  | { ok: false; warning: string } => {
  if (!normalized.startsWith("---\n")) {
    return { ok: false, warning: "Missing opening frontmatter delimiter" };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const eofEndIdx =
    endIdx === -1 && normalized.endsWith("\n---")
      ? normalized.length - 4
      : endIdx;
  if (eofEndIdx === -1) {
    return { ok: false, warning: "Missing closing frontmatter delimiter" };
  }
  const fmText = normalized.slice(4, eofEndIdx);
  const body =
    endIdx === -1 ? "" : normalized.slice(endIdx + "\n---\n".length);

  let schemaVersion: number | undefined;
  let agentId: string | undefined;

  for (const line of fmText.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();
    if (key === "schemaVersion") {
      const n = Number(val);
      if (Number.isInteger(n)) schemaVersion = n;
    } else if (key === "agentId" && val.length > 0) {
      agentId = val;
    }
  }

  if (schemaVersion !== SYNC_SCHEMA_VERSION) {
    return {
      ok: false,
      warning: `Unsupported or missing schemaVersion: ${String(schemaVersion)}`,
    };
  }
  if (!agentId) {
    return { ok: false, warning: "Missing agentId in frontmatter" };
  }
  return { ok: true, agentId, body };
};

const extractSemanticSection = (body: string): string => {
  const lines = body.split("\n");
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (start === -1) {
      if (line.trim() === "## Semantic") {
        start = i + 1;
      }
    } else if (/^##\s+/.test(line)) {
      end = i;
      break;
    }
  }
  if (start === -1) return "";
  return lines.slice(start, end).join("\n");
};

const parseSemanticBlock = (
  headingId: string,
  bodyLines: readonly string[],
):
  | { ok: true; entry: ParsedSyncSemanticEntry }
  | { ok: false; warning: string } => {
  if (bodyLines.length === 0) {
    return {
      ok: false,
      warning: `Semantic entry '${headingId}' is missing metadata and content`,
    };
  }

  const metaLine = bodyLines[0]!.trim();
  if (!metaLine.startsWith(META_PREFIX) || !metaLine.endsWith(META_SUFFIX)) {
    return {
      ok: false,
      warning: `Semantic entry '${headingId}' is missing meta comment`,
    };
  }

  let parsedMeta: unknown;
  try {
    parsedMeta = JSON.parse(
      metaLine.slice(META_PREFIX.length, -META_SUFFIX.length),
    );
  } catch {
    return {
      ok: false,
      warning: `Semantic entry '${headingId}' has invalid meta JSON`,
    };
  }

  if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
    return {
      ok: false,
      warning: `Semantic entry '${headingId}' meta payload is not an object`,
    };
  }

  const meta = parsedMeta as Record<string, unknown>;
  const id = typeof meta.id === "string" && meta.id.trim().length > 0 ? meta.id.trim() : headingId;
  const updatedAt = parseIsoDate(meta.updatedAt);
  if (!updatedAt) {
    return {
      ok: false,
      warning: `Semantic entry '${id}' has missing or invalid updatedAt timestamp`,
    };
  }
  const createdAt = parseIsoDate(meta.createdAt) ?? updatedAt;

  const rawImportance = meta.importance;
  if (typeof rawImportance !== "number" || !Number.isFinite(rawImportance)) {
    return {
      ok: false,
      warning: `Semantic entry '${id}' has invalid importance score`,
    };
  }
  const importance = Math.max(0, Math.min(1, rawImportance));
  const verified = typeof meta.verified === "boolean" ? meta.verified : false;
  const pinned = typeof meta.pinned === "boolean" ? meta.pinned : undefined;
  const tags = Array.isArray(meta.tags)
    ? meta.tags.filter((t): t is string => typeof t === "string")
    : [];
  const taskId = typeof meta.taskId === "string" ? meta.taskId : undefined;
  const runId = typeof meta.runId === "string" ? meta.runId : undefined;

  let summary: string | undefined;
  let contentStart = 1;
  if (bodyLines.length > 1 && bodyLines[1]!.startsWith("**Summary:** ")) {
    summary = bodyLines[1]!.slice("**Summary:** ".length).trim();
    contentStart = 2;
  }

  const content = bodyLines.slice(contentStart).join("\n").trim();
  if (content.length === 0) {
    return {
      ok: false,
      warning: `Semantic entry '${id}' has empty content`,
    };
  }

  return {
    ok: true,
    entry: {
      id: id as MemoryId,
      content,
      summary: summary && summary.length > 0 ? summary : singleLine(content).slice(0, 120),
      importance,
      verified,
      ...(pinned !== undefined ? { pinned } : {}),
      tags,
      createdAt,
      updatedAt,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(runId !== undefined ? { runId } : {}),
    },
  };
};

/**
 * Defensively parse a `memory-sync.md` string. Never throws; malformed
 * frontmatter yields `ok: false`, while individual corrupt semantic blocks
 * are skipped with warnings (repair-not-refuse).
 */
export const parseSyncMarkdown = (raw: string): ParseSyncMarkdownResult => {
  const normalized = normalizeNewlines(raw);
  if (normalized.trim().length === 0) {
    return { ok: true, semantic: [], warnings: [] };
  }

  const fm = parseFrontmatter(normalized);
  if (!fm.ok) {
    return { ok: false, semantic: [], warnings: [fm.warning] };
  }

  const section = extractSemanticSection(fm.body);
  if (section.trim().length === 0) {
    return { ok: true, agentId: fm.agentId, semantic: [], warnings: [] };
  }

  const warnings: string[] = [];
  const semantic: ParsedSyncSemanticEntry[] = [];
  const lines = section.split("\n");

  let currentId: string | null = null;
  let currentLines: string[] = [];

  const flushBlock = () => {
    if (currentId === null) return;
    const result = parseSemanticBlock(currentId, currentLines);
    if (result.ok) {
      semantic.push(result.entry);
    } else {
      warnings.push(result.warning);
    }
    currentId = null;
    currentLines = [];
  };

  for (const line of lines) {
    const headingMatch = /^### \[sem\] (.+)$/.exec(line);
    if (headingMatch) {
      flushBlock();
      currentId = headingMatch[1]!.trim();
      currentLines = [];
    } else if (currentId !== null) {
      currentLines.push(line);
    }
  }
  flushBlock();

  return {
    ok: true,
    agentId: fm.agentId,
    semantic,
    warnings,
  };
};

/**
 * Reconcile human-edited `memory-sync.md` semantic entries into SQLite during
 * `MemoryService.bootstrap()`.
 *
 * - Missing or empty file is a safe no-op.
 * - Corrupt frontmatter logs via `emitErrorSwallowed` and never crashes bootstrap.
 * - SQLite always wins on conflict (`existing.updatedAt >= parsed.updatedAt` skips).
 * - Self-capability claims and tool-gate refusals are filtered out.
 */
export const syncMarkdownOnBootstrap = (options: {
  readonly agentId: string;
  readonly basePath: string;
  readonly semantic: SemanticMemoryService["Type"];
  readonly selfNames?: readonly string[];
}): Effect.Effect<SyncBootstrapResult, MemoryError | DatabaseError> =>
  Effect.gen(function* () {
    const filePath = resolveSyncFilePath(options.agentId, options.basePath);
    const raw = yield* Effect.tryPromise({
      try: async () => {
        try {
          return await fs.readFile(filePath, "utf8");
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (code === "ENOENT") return null;
          throw err;
        }
      },
      catch: (cause) =>
        new MemoryError({
          message: `Failed to read ${SYNC_FILE_NAME}: ${cause}`,
          cause,
        }),
    });

    if (raw === null || raw.trim().length === 0) {
      return { ingested: 0, skipped: 0, warnings: [] };
    }

    const parsed = parseSyncMarkdown(raw);
    if (!parsed.ok) {
      yield* emitErrorSwallowed({
        site: "memory/src/fs/markdown-sync.ts:bootstrap-parse",
        tag: "ParseError",
      });
      return { ingested: 0, skipped: 0, warnings: parsed.warnings };
    }

    if (parsed.warnings.length > 0) {
      yield* emitErrorSwallowed({
        site: "memory/src/fs/markdown-sync.ts:bootstrap-partial",
        tag: "ParseWarning",
      });
    }

    if (parsed.agentId !== undefined && parsed.agentId !== options.agentId) {
      yield* emitErrorSwallowed({
        site: "memory/src/fs/markdown-sync.ts:bootstrap-agent-mismatch",
        tag: "AgentIdMismatch",
      });
      return {
        ingested: 0,
        skipped: parsed.semantic.length,
        warnings: [
          ...parsed.warnings,
          `Agent ID mismatch in ${SYNC_FILE_NAME}: expected '${options.agentId}', found '${parsed.agentId}'`,
        ],
      };
    }

    let ingested = 0;
    let skipped = 0;

    for (const entry of parsed.semantic) {
      if (
        containsSelfCapabilityClaim(entry.content, options.selfNames, entry.tags) ||
        containsToolGateRefusal(entry.content)
      ) {
        skipped++;
        continue;
      }

      const existing = yield* options.semantic
        .get(entry.id)
        .pipe(Effect.catchTag("MemoryNotFoundError", () => Effect.succeed(null)));

      if (existing !== null) {
        if (existing.agentId !== options.agentId) {
          skipped++;
          continue;
        }
        if (existing.updatedAt.getTime() >= entry.updatedAt.getTime()) {
          skipped++;
          continue;
        }
      }

      yield* options.semantic.store({
        id: entry.id,
        agentId: options.agentId,
        content: entry.content,
        summary: entry.summary,
        importance: entry.importance,
        verified: entry.verified,
        ...(entry.pinned !== undefined ? { pinned: entry.pinned } : {}),
        tags: [...entry.tags],
        createdAt: existing?.createdAt ?? entry.createdAt,
        updatedAt: entry.updatedAt,
        accessCount: existing?.accessCount ?? 0,
        lastAccessedAt: existing?.lastAccessedAt ?? entry.updatedAt,
        ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
        ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
      });
      ingested++;
    }

    return { ingested, skipped, warnings: parsed.warnings };
  });

/**
 * Project SQLite memory state deterministically into `memory-sync.md` during
 * `MemoryService.flush()`, writing atomically and skipping unchanged files.
 */
export const syncMarkdownOnFlush = (options: {
  readonly agentId: string;
  readonly basePath: string;
  readonly semantic: SemanticMemoryService["Type"];
  readonly procedural: ProceduralMemoryService["Type"];
  readonly episodic: EpisodicMemoryService["Type"];
}): Effect.Effect<SyncFlushResult, MemoryError | DatabaseError> =>
  Effect.gen(function* () {
    const [semanticEntries, proceduralEntries, episodicEntries] =
      yield* Effect.all([
        options.semantic.listByAgent(options.agentId, 50),
        options.procedural.listActive(options.agentId),
        options.episodic.getRecent(options.agentId, 20),
      ]);

    const markdown = formatSyncMarkdown({
      agentId: options.agentId,
      semantic: semanticEntries,
      procedural: proceduralEntries,
      episodic: episodicEntries,
    });

    const filePath = resolveSyncFilePath(options.agentId, options.basePath);
    const written = yield* Effect.tryPromise({
      try: () => writeAtomicIfChanged(filePath, markdown),
      catch: (cause) =>
        new MemoryError({
          message: `Failed to write ${SYNC_FILE_NAME}: ${cause}`,
          cause,
        }),
    });

    return { filePath, written };
  });
