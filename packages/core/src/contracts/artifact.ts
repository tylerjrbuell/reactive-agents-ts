import { Schema } from "effect";
import { ArtifactRefSchema } from "../types/content.js";

/**
 * Supported artifact modalities for the modality-neutral core contract
 * (09-UNIFIED-PROGRAM.md §2, Plan 9 principle 8).
 *
 * Text is one modality among several; structured JSON, diffs, code, markdown,
 * and external binary references are first-class without coercing everything
 * to chat text.
 */
export const ArtifactModalitySchema = Schema.Literal(
  "text",
  "json",
  "markdown",
  "binary-ref",
  "diff",
  "code",
);
/** Union of supported modality-neutral artifact kinds. */
export type ArtifactModality = typeof ArtifactModalitySchema.Type;

/** Optional provenance metadata linking an artifact to its producing step. */
export const ArtifactOriginSchema = Schema.Struct({
  /** Tool that produced this artifact, when tool-originated. */
  toolName: Schema.optional(Schema.String),
  /** Zero- or one-based kernel iteration at which it was produced, if known. */
  iteration: Schema.optional(Schema.Number),
  /** Workspace or output path, when file-backed. */
  path: Schema.optional(Schema.String),
  /** RunLedger sequence number of the producing entry, when recorded. */
  seq: Schema.optional(Schema.Number),
});
/** Provenance metadata for a {@link ModalityArtifact}. */
export type ArtifactOrigin = typeof ArtifactOriginSchema.Type;

const baseArtifactFields = {
  /** Stable identifier for this artifact within a run or assessment. */
  id: Schema.String,
  /** Optional human-readable label (e.g. deliverable name). */
  label: Schema.optional(Schema.String),
  /** MIME type describing the artifact representation. */
  mediaType: Schema.String,
  /** Encoded or payload size in bytes, when known. */
  bytes: Schema.optional(Schema.Number),
  /** Full hex SHA-256 digest of the artifact payload, when computed. */
  sha256: Schema.optional(Schema.String),
  /** ISO-8601 creation timestamp supplied by the producer, when known. */
  createdAt: Schema.optional(Schema.String),
  /** Provenance metadata linking the artifact to its producing tool/step. */
  origin: Schema.optional(ArtifactOriginSchema),
};

/** Plain-text artifact. */
export const TextArtifactSchema = Schema.Struct({
  ...baseArtifactFields,
  kind: Schema.Literal("text"),
  /** UTF-8 plain-text payload. */
  content: Schema.String,
});
/** Plain-text artifact type. */
export type TextArtifact = typeof TextArtifactSchema.Type;

/** Markdown document artifact. */
export const MarkdownArtifactSchema = Schema.Struct({
  ...baseArtifactFields,
  kind: Schema.Literal("markdown"),
  /** Markdown document body. */
  content: Schema.String,
});
/** Markdown document artifact type. */
export type MarkdownArtifact = typeof MarkdownArtifactSchema.Type;

/** Structured JSON artifact (never coerced to a serialized string). */
export const JsonArtifactSchema = Schema.Struct({
  ...baseArtifactFields,
  kind: Schema.Literal("json"),
  /** Arbitrary structured JSON payload. */
  value: Schema.Unknown,
});
/** Structured JSON artifact type. */
export type JsonArtifact = typeof JsonArtifactSchema.Type;

/** Source/workspace diff artifact. */
export const DiffArtifactSchema = Schema.Struct({
  ...baseArtifactFields,
  kind: Schema.Literal("diff"),
  /** Patch body (e.g. unified or git diff). */
  patch: Schema.String,
  /** Diff format hint, when known. */
  format: Schema.optional(Schema.Literal("unified", "git")),
  /** Relative paths touched by the diff, when known. */
  filesChanged: Schema.optional(Schema.Array(Schema.String)),
});
/** Source/workspace diff artifact type. */
export type DiffArtifact = typeof DiffArtifactSchema.Type;

/** Source-code artifact. */
export const CodeArtifactSchema = Schema.Struct({
  ...baseArtifactFields,
  kind: Schema.Literal("code"),
  /** Source code body. */
  source: Schema.String,
  /** Language identifier (e.g. `"typescript"`, `"python"`, `"rust"`). */
  language: Schema.String,
  /** Target or source file path, when applicable. */
  path: Schema.optional(Schema.String),
});
/** Source-code artifact type. */
export type CodeArtifact = typeof CodeArtifactSchema.Type;

/**
 * External binary reference artifact. Carries an {@link ArtifactRefSchema}
 * pointer rather than inline bytes to keep traces, ledgers, and assessments
 * bounded and modality-neutral.
 */
export const BinaryRefArtifactSchema = Schema.Struct({
  ...baseArtifactFields,
  kind: Schema.Literal("binary-ref"),
  /** Reference to the stored binary object (URI, MIME type, optional digest). */
  ref: ArtifactRefSchema,
});
/** External binary reference artifact type. */
export type BinaryRefArtifact = typeof BinaryRefArtifactSchema.Type;

/**
 * Canonical modality-neutral artifact contract. Supports text, markdown,
 * structured JSON, diffs, source code, and external binary references.
 */
export const ModalityArtifactSchema = Schema.Union(
  TextArtifactSchema,
  MarkdownArtifactSchema,
  JsonArtifactSchema,
  DiffArtifactSchema,
  CodeArtifactSchema,
  BinaryRefArtifactSchema,
);
/** Canonical modality-neutral artifact type. */
export type ModalityArtifact = typeof ModalityArtifactSchema.Type;
