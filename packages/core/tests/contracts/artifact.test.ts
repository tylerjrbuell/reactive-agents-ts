import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import {
  ArtifactModalitySchema,
  ModalityArtifactSchema,
  type ModalityArtifact,
} from "../../src/contracts/artifact.js";

const decodeArtifact = Schema.decodeUnknownSync(ModalityArtifactSchema);
const decodeModality = Schema.decodeUnknownSync(ArtifactModalitySchema);

describe("ModalityArtifactSchema", () => {
  it("accepts all supported artifact modalities", () => {
    const modalities = ["text", "json", "markdown", "binary-ref", "diff", "code"] as const;
    for (const m of modalities) {
      expect(decodeModality(m)).toBe(m);
    }
  });

  it("validates a text artifact with origin metadata", () => {
    const input: ModalityArtifact = {
      id: "art-text-1",
      kind: "text",
      mediaType: "text/plain",
      content: "plain summary output",
      bytes: 20,
      origin: { toolName: "final-answer", iteration: 3 },
    };
    expect(decodeArtifact(input)).toEqual(input);
  });

  it("validates a markdown artifact", () => {
    const input: ModalityArtifact = {
      id: "art-md-1",
      kind: "markdown",
      mediaType: "text/markdown",
      label: "assessment-report",
      content: "# Report\n\nAll checks passed.",
    };
    expect(decodeArtifact(input)).toEqual(input);
  });

  it("validates a json artifact without requiring string content", () => {
    const input: ModalityArtifact = {
      id: "art-json-1",
      kind: "json",
      mediaType: "application/json",
      value: { passed: 12, failed: 0, tags: ["c5", "contracts"] },
    };
    expect(decodeArtifact(input)).toEqual(input);
  });

  it("validates a diff artifact with changed files list", () => {
    const input: ModalityArtifact = {
      id: "art-diff-1",
      kind: "diff",
      mediaType: "text/x-diff",
      format: "unified",
      patch: "--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n",
      filesChanged: ["packages/core/src/index.ts"],
    };
    expect(decodeArtifact(input)).toEqual(input);
  });

  it("validates a code artifact with language and path", () => {
    const input: ModalityArtifact = {
      id: "art-code-1",
      kind: "code",
      mediaType: "text/typescript",
      language: "typescript",
      path: "packages/core/src/contracts/artifact.ts",
      source: "export const ok = true;\n",
    };
    expect(decodeArtifact(input)).toEqual(input);
  });

  it("validates a binary-ref artifact using ArtifactRefSchema (no inline bytes)", () => {
    const input: ModalityArtifact = {
      id: "art-bin-1",
      kind: "binary-ref",
      mediaType: "image/png",
      ref: {
        uri: "file:///tmp/screenshot.png",
        media_type: "image/png",
        name: "screenshot.png",
        bytes: 4096,
        sha256: "deadbeef",
      },
    };
    expect(decodeArtifact(input)).toEqual(input);
  });

  it("rejects unknown artifact kinds", () => {
    expect(() =>
      decodeArtifact({
        id: "art-bad-1",
        kind: "audio-inline-raw",
        mediaType: "audio/wav",
        content: "nope",
      }),
    ).toThrow();
  });

  it("rejects binary-ref artifacts missing ref.uri", () => {
    expect(() =>
      decodeArtifact({
        id: "art-bad-2",
        kind: "binary-ref",
        mediaType: "image/png",
        ref: { media_type: "image/png" },
      }),
    ).toThrow();
  });

  it("rejects code artifacts missing language", () => {
    expect(() =>
      decodeArtifact({
        id: "art-bad-3",
        kind: "code",
        mediaType: "text/typescript",
        source: "export const x = 1;",
      }),
    ).toThrow();
  });
});
