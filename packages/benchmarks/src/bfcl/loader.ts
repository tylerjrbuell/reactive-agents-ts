// File: src/bfcl/loader.ts
//
// Loads the pinned, vendored BFCL v4 JSONL subset and verifies SHA-256
// checksums against `vendor/data-checksums.txt` before returning tasks.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schema } from "effect";
import {
  BFCL_CATEGORIES,
  BfclError,
  BfclRawAnswerSchema,
  BfclRawTaskSchema,
  type BfclCategory,
  type BfclRawAnswer,
  type BfclRawTask,
  type BfclTask,
} from "./types.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** Default directory holding the vendored BFCL v4 subset and checksums. */
export const DEFAULT_VENDOR_DIR = resolve(MODULE_DIR, "vendor");

/** Checksum manifest filename inside {@link DEFAULT_VENDOR_DIR}. */
export const CHECKSUMS_FILENAME = "data-checksums.txt";

/** Parsed checksum entry from `data-checksums.txt`. */
export interface ChecksumEntry {
  readonly sha256: string;
  readonly relativePath: string;
}

/** Result of verifying vendored BFCL v4 checksums. */
export interface ChecksumVerification {
  readonly verified: readonly string[];
  readonly mismatches: readonly string[];
  readonly missing: readonly string[];
}

const decodeRawTask = Schema.decodeUnknownEither(BfclRawTaskSchema);
const decodeRawAnswer = Schema.decodeUnknownEither(BfclRawAnswerSchema);

const CATEGORY_FILES: Readonly<Record<BfclCategory, { readonly tasks: string; readonly answers?: string }>> = {
  simple_python: {
    tasks: "BFCL_v4_simple_python.json",
    answers: "possible_answer/BFCL_v4_simple_python.json",
  },
  multiple: {
    tasks: "BFCL_v4_multiple.json",
    answers: "possible_answer/BFCL_v4_multiple.json",
  },
  irrelevance: {
    tasks: "BFCL_v4_irrelevance.json",
  },
};

/** Compute lowercase hex SHA-256 of UTF-8 file contents. */
export const sha256Hex = (content: string | Uint8Array): string =>
  createHash("sha256").update(content).digest("hex");

/** Parse `sha256  path` lines from `data-checksums.txt`, ignoring comments and blanks. */
export const parseChecksums = (manifestText: string): readonly ChecksumEntry[] =>
  manifestText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .flatMap((line): ChecksumEntry[] => {
      const match = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
      if (match === null || match[1] === undefined || match[2] === undefined) return [];
      return [{ sha256: match[1], relativePath: match[2].trim() }];
    });

/**
 * Verify SHA-256 checksums of all files listed in `data-checksums.txt`.
 * Fails with {@link BfclError} if the manifest is missing, empty, or any file fails verification.
 */
export const verifyVendorChecksums = (
  vendorDir: string = DEFAULT_VENDOR_DIR,
): Effect.Effect<ChecksumVerification, BfclError> =>
  Effect.gen(function* () {
    const manifestPath = resolve(vendorDir, CHECKSUMS_FILENAME);
    if (!existsSync(manifestPath)) {
      return yield* Effect.fail(new BfclError({ message: `missing checksum manifest: ${manifestPath}` }));
    }
    const manifestText = yield* Effect.try({
      try: () => readFileSync(manifestPath, "utf8"),
      catch: (e) => new BfclError({ message: `could not read ${manifestPath}: ${String(e)}` }),
    });
    const entries = parseChecksums(manifestText);
    if (entries.length === 0) {
      return yield* Effect.fail(new BfclError({ message: `checksum manifest ${manifestPath} has no entries` }));
    }

    const verified: string[] = [];
    const mismatches: string[] = [];
    const missing: string[] = [];

    for (const entry of entries) {
      const filePath = resolve(vendorDir, entry.relativePath);
      if (!existsSync(filePath)) {
        missing.push(entry.relativePath);
        continue;
      }
      const bytes = yield* Effect.try({
        try: () => readFileSync(filePath),
        catch: (e) => new BfclError({ message: `could not read ${filePath}: ${String(e)}` }),
      });
      const actual = sha256Hex(bytes);
      if (actual === entry.sha256) {
        verified.push(entry.relativePath);
      } else {
        mismatches.push(`${entry.relativePath}: expected ${entry.sha256}, got ${actual}`);
      }
    }

    if (missing.length > 0 || mismatches.length > 0) {
      const details = [
        ...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []),
        ...(mismatches.length > 0 ? [`mismatches: ${mismatches.join("; ")}`] : []),
      ];
      return yield* Effect.fail(new BfclError({ message: `BFCL checksum verification failed (${details.join(" | ")})` }));
    }

    return { verified, mismatches, missing };
  });

const readJsonlLines = (filePath: string): Effect.Effect<readonly unknown[], BfclError> =>
  Effect.gen(function* () {
    if (!existsSync(filePath)) {
      return yield* Effect.fail(new BfclError({ message: `missing BFCL data file: ${filePath}` }));
    }
    const text = yield* Effect.try({
      try: () => readFileSync(filePath, "utf8"),
      catch: (e) => new BfclError({ message: `could not read ${filePath}: ${String(e)}` }),
    });
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    const parsed: unknown[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const row = yield* Effect.try({
        try: () => JSON.parse(line) as unknown,
        catch: (e) => new BfclError({ message: `invalid JSON at ${filePath}:${i + 1}: ${String(e)}` }),
      });
      parsed.push(row);
    }
    return parsed;
  });

/** Extract the user prompt string from a BFCL v4 multi-turn question matrix. */
const extractPrompt = (raw: BfclRawTask): string =>
  raw.question
    .flat()
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join("\n\n")
    .trim();

/** Options for {@link loadBfclTasks}. */
export interface LoadBfclOptions {
  /** Override vendor directory (defaults to `src/bfcl/vendor`). */
  readonly vendorDir?: string;
  /** Restrict to specific categories (defaults to all 3). */
  readonly categories?: readonly BfclCategory[];
  /** Optional cap per category (applied after loading in file order). */
  readonly limitPerCategory?: number;
  /** Whether to verify SHA-256 checksums before loading (defaults to `true`). */
  readonly verifyChecksums?: boolean;
}

/**
 * Load and validate the vendored BFCL v4 subset.
 * Fails with {@link BfclError} on checksum failure, malformed JSONL, or missing ground truth.
 */
export const loadBfclTasks = (options: LoadBfclOptions = {}): Effect.Effect<readonly BfclTask[], BfclError> =>
  Effect.gen(function* () {
    const vendorDir = options.vendorDir ?? DEFAULT_VENDOR_DIR;
    const categories = options.categories ?? BFCL_CATEGORIES;
    const shouldVerify = options.verifyChecksums ?? true;

    if (shouldVerify) {
      yield* verifyVendorChecksums(vendorDir);
    }

    const hydrated: BfclTask[] = [];
    for (const category of categories) {
      const spec = CATEGORY_FILES[category];
      const taskRows = yield* readJsonlLines(resolve(vendorDir, spec.tasks));

      const answersById = new Map<string, BfclRawAnswer>();
      if (spec.answers !== undefined) {
        const answerRows = yield* readJsonlLines(resolve(vendorDir, spec.answers));
        for (const row of answerRows) {
          const decoded = decodeRawAnswer(row);
          if (decoded._tag === "Left") {
            return yield* Effect.fail(new BfclError({ message: `invalid BFCL answer in ${spec.answers}: ${decoded.left.message}` }));
          }
          answersById.set(decoded.right.id, decoded.right);
        }
      }

      const categoryTasks: BfclTask[] = [];
      for (const row of taskRows) {
        const decoded = decodeRawTask(row);
        if (decoded._tag === "Left") {
          return yield* Effect.fail(new BfclError({ message: `invalid BFCL task in ${spec.tasks}: ${decoded.left.message}` }));
        }
        const raw = decoded.right;
        const prompt = extractPrompt(raw);
        if (prompt === "") {
          return yield* Effect.fail(new BfclError({ message: `BFCL task ${raw.id} has empty user prompt` }));
        }

        if (category === "irrelevance") {
          categoryTasks.push({
            id: raw.id,
            category,
            prompt,
            functions: raw.function,
            groundTruth: [],
          });
        } else {
          const answer = answersById.get(raw.id);
          if (answer === undefined) {
            return yield* Effect.fail(new BfclError({ message: `missing ground_truth answer for BFCL task ${raw.id}` }));
          }
          categoryTasks.push({
            id: raw.id,
            category,
            prompt,
            functions: raw.function,
            groundTruth: answer.ground_truth,
          });
        }
      }

      const sliced = options.limitPerCategory !== undefined
        ? categoryTasks.slice(0, options.limitPerCategory)
        : categoryTasks;
      hydrated.push(...sliced);
    }

    return hydrated;
  });
