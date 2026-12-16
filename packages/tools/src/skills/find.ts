import { Effect, Ref } from "effect";
import type { ToolDefinition } from "../types.js";
import { ToolExecutionError } from "../errors.js";
import type { RagMemoryStore } from "./rag-ingest.js";
import { makeInMemorySearchCallback, type RagSearchResult } from "./rag-search.js";
import {
  compactDocumentNames,
  documentOutline,
  focusExcerpt,
  loadedDocumentNames,
  matchDocumentsByName,
  nameOnlyHint,
  searchByDocumentName,
} from "./document-lookup.js";
import { healEnumArg } from "./arg-healing.js";
import { currentScratchpadStore, resolveStore } from "./run-tool-stores.js";
import { currentDocumentStore } from "./document-store.js";

const FIND_SCOPES = ["auto", "documents", "web", "memory", "all"] as const;

export interface FindConfig {
  autoStoreThreshold?: number;
  minRagScore?: number;
  webFallback?: boolean;
  preferredScope?: "documents" | "web";
}

export interface FindState {
  /**
   * Document store searched for `documents`/`memory`/`auto`/`all` scopes.
   * Omit to resolve the CURRENT agent's store from `documentStoreSlot` at each
   * invocation (isolation then comes from the run-entry binding). An explicitly
   * passed store always wins.
   */
  ragStore?: RagMemoryStore;
  webSearchHandler?: (args: Record<string, unknown>) => Effect.Effect<unknown, ToolExecutionError>;
  bootstrapMemoryContent?: string;
  /**
   * Live keyword search over persistent memory (e.g. `.withMemory()`'s
   * semantic store), sourced from `AgentMemory.search` (`@reactive-agents/core`)
   * — see `packages/memory`'s adapter. Each hit carries a REAL entry id,
   * which a model can pass to `relate(id)` to walk the memory graph.
   * `bootstrapMemoryContent` (above) is a separate, older flat-text
   * fallback kept for back-compat; when both are present results from
   * each are merged.
   */
  searchMemory?: (
    query: string,
    limit: number,
  ) => Effect.Effect<readonly { id: string; preview: string }[], unknown>;
  /**
   * Recall store for large-result auto-stores. Omit to resolve the CURRENT
   * run's scratchpad from `runToolStoresSlot` at each invocation (run
   * isolation then comes from the run scope).
   */
  recallStoreRef?: Ref.Ref<Map<string, string>>;
  config: FindConfig;
}

/**
 * Companion tools `find`'s description may point at. Each flag is true only
 * when that tool is REGISTERED for the run; an unset flag drops the sentence
 * that names it, so the model is never told to call a tool it cannot see
 * (truthfulness audit 2026-11-06: `relate` was absent in 10/10 real runs that
 * had `find`).
 */
export interface FindDescriptionOptions {
  /** `relate` is registered (memory graph walk by entry id). */
  readonly relate?: boolean;
  /** `recall` is registered (reads a stored result by key). */
  readonly recall?: boolean;
  /**
   * The handler has a web search source (`FindState.webSearchHandler`).
   * Default `true`, matching the kernel, which always wires one. `false`
   * drops the `web` scope and the web fallback from the description.
   */
  readonly web?: boolean;
  /**
   * `auto` falls back to web when documents have no hit
   * (`FindConfig.webFallback`, default `true`). Ignored when `web` is false.
   */
  readonly webFallback?: boolean;
}

/** Description options that match a handler state: web follows the wired source and config. */
export const findDescriptionFor = (
  state: Pick<FindState, "webSearchHandler" | "config">,
  companions: Pick<FindDescriptionOptions, "relate" | "recall"> = {},
): FindDescriptionOptions => ({
  ...companions,
  web: state.webSearchHandler !== undefined,
  webFallback: state.config.webFallback ?? true,
});

/** Closed table: observed model-invented scope words -> canonical scope. */
const FIND_SCOPE_ALIASES: Readonly<Record<string, string>> = {
  docs: "documents",
  document: "documents",
  files: "documents",
  internet: "web",
  online: "web",
  search: "web",
  everything: "all",
  any: "all",
};

/**
 * Build the `find` definition, naming `relate` / `recall` only when the
 * caller registered them, and web only when the handler has a web source.
 * {@link findTool} is the default (web wired, no companions). Use
 * {@link findDescriptionFor} to derive the options from the handler state.
 */
export const findToolFor = (options: FindDescriptionOptions = {}): ToolDefinition => {
  const web = options.web ?? true;
  const webFallback = web && (options.webFallback ?? true);
  const scopes = web ? FIND_SCOPES : FIND_SCOPES.filter((s) => s !== "web");
  return {
  name: "find",
  description:
    "Unified search — use this whenever you need to find information. " +
    "Automatically routes to the right source so you don't have to choose. " +
    (webFallback
      ? "scope 'auto' (default): tries indexed documents first, falls back to web if nothing found. "
      : "scope 'auto' (default): searches the documents loaded for this agent (no web fallback). ") +
    "scope 'documents': search only the documents loaded for this agent. " +
    "To search a document, query with the words of the fact you need, not the document's name; document results list the loaded document names. " +
    (web ? "scope 'web': search the internet directly. " : "") +
    "scope 'memory': search remembered content from persistent memory plus the documents loaded for this agent. " +
    (options.relate
      ? "Memory results carry a real entry id — pass it to relate(id) to see what else is connected. "
      : "") +
    "scope 'all': search every source and merge results. " +
    "Large result sets return the top 3 previews plus a `storedAs` key that holds the full set" +
    (options.recall ? " — pass that key to recall() to read it." : "."),
  parameters: [
    {
      name: "query",
      type: "string",
      description: "What you are looking for.",
      required: true,
    },
    {
      name: "scope",
      type: "string",
      description: `Where to search: ${scopes.map((s) => (s === "auto" ? "'auto' (default)" : `'${s}'`)).join(", ")}.`,
      enum: [...scopes],
      // The validator heals these before the enum check (find runs through
      // ToolService); the handler's own heal covers direct callers.
      aliases: Object.fromEntries(
        Object.entries(FIND_SCOPE_ALIASES).filter(([, target]) => (scopes as readonly string[]).includes(target)),
      ),
      required: false,
      default: "auto",
    },
  ],
  returnType: "object",
  riskLevel: "low",
  timeoutMs: 30_000,
  requiresApproval: false,
  mutatesExternalState: false,
  source: "builtin",
  category: "search",
  };
};

/** Default `find` definition: web wired, names no companion tool. Use {@link findToolFor} otherwise. */
export const findTool: ToolDefinition = findToolFor();

export const makeFindHandler =
  (state: FindState) =>
  (args: Record<string, unknown>): Effect.Effect<unknown, ToolExecutionError> =>
    Effect.gen(function* () {
      const query = args.query as string | undefined;
      if (!query || typeof query !== "string") {
        return yield* Effect.fail(
          new ToolExecutionError({ message: 'find requires a "query" parameter', toolName: "find" }),
        );
      }

      const scope =
        typeof args.scope === "string"
          ? healEnumArg(args.scope, FIND_SCOPES, FIND_SCOPE_ALIASES).value
          : state.config.preferredScope ?? "auto";
      const minRagScore = state.config.minRagScore ?? 0.1;
      const autoStoreThreshold = state.config.autoStoreThreshold ?? 800;
      const webFallback = state.config.webFallback ?? true;

      const sourcesSearched: string[] = [];
      const allResults: Array<{
        content: string;
        source: "documents" | "web" | "memory";
        identifier: string;
        score: number;
        chunkIndex?: number;
      }> = [];

      // ── Documents (RAG) search
      // `scope: "memory"` is included here (not just "auto"/"documents"/"all")
      // because `agent.ingest()` itself labels ingested content with a
      // `source` of "memory" by convention (see DocumentSpec usage), and the
      // bootstrapped-semantic-context branch below is a DIFFERENT, unrelated
      // store that's empty for any fresh agent using only .withDocuments()/
      // .ingest(). Without this, a query like "what's in your memory?" — a
      // reasonable model choice for scope given this tool's own description
      // — dead-ends with zero results and zero fallback, even though the
      // ingested content is sitting right there under scope "documents".
      const shouldSearchDocs =
        scope === "auto" || scope === "documents" || scope === "memory" || scope === "all";
      const ragStore = state.ragStore ?? (yield* currentDocumentStore);
      // Set when documents were searched: the loaded document names (and a
      // hint when no passage matched), so the model learns what exists.
      let documentInfo: DocumentInfo | undefined;
      const finish = (response: FindResponse): FindResponse => ({ ...response, ...documentInfo });
      // Words a long result's preview is centered on: the query minus document
      // names and filler (all 3+ char query words when none are left).
      let focusTerms: readonly string[] = query.toLowerCase().split(/\s+/).filter((t) => t.length > 2);
      if (shouldSearchDocs && ragStore.size > 0) {
        sourcesSearched.push("documents");
        const searchCallback = makeInMemorySearchCallback(ragStore);
        const ragResults = yield* searchCallback(query, 5, undefined).pipe(
          Effect.catchAll(() => Effect.succeed([])),
        );
        const nameMatch = matchDocumentsByName(ragStore, query);
        // A name-only query previews each chunk from its start (no words to center on).
        if (nameMatch.ids.length > 0 || nameMatch.contentTerms.length > 0) focusTerms = nameMatch.contentTerms;
        const hits = mergeDocumentHits(
          searchByDocumentName(ragStore, nameMatch, 5),
          ragResults.filter((r) => r.score >= minRagScore),
          5,
        );
        const names = compactDocumentNames([...ragStore.keys()]);
        const documents = loadedDocumentNames(ragStore);
        documentInfo = hits.length > 0
          ? { documents }
          : {
              documents,
              hint: `No passage matched '${query}'. Loaded documents: ${documents.join(", ")}. Try a content keyword from the question.`,
            };
        // The query only named document(s): show what is in them and how to search them.
        if (nameMatch.ids.length > 0 && nameMatch.contentTerms.length === 0) {
          const matchedNames = nameMatch.ids.map((id) => names.get(id) ?? id);
          const outlines = nameMatch.ids.map((id) => documentOutline(ragStore.get(id) ?? []));
          documentInfo = {
            documents,
            outline: Object.fromEntries(matchedNames.map((name, i) => [name, outlines[i] ?? []])),
            hint: nameOnlyHint(matchedNames, outlines[0] ?? []),
          };
        }
        for (const r of hits) {
          allResults.push({
            content: r.content,
            source: "documents",
            identifier: names.get(r.source) ?? r.source,
            score: r.score,
            chunkIndex: r.chunkIndex,
          });
        }
        // Short-circuit for auto if we got RAG hits
        if (scope === "auto" && hits.length > 0) {
          return finish(yield* buildFindResponse(query, allResults, sourcesSearched, autoStoreThreshold, state.recallStoreRef, focusTerms));
        }
      }

      // ── Memory search
      const shouldSearchMemory = scope === "memory" || scope === "all";
      if (shouldSearchMemory && (state.searchMemory || state.bootstrapMemoryContent)) {
        sourcesSearched.push("memory");

        // Live search first — carries REAL per-entry ids (`relate(id)` needs
        // one of these; the bootstrap-text fallback below never had one).
        if (state.searchMemory) {
          const hits = yield* state.searchMemory(query, 5).pipe(
            Effect.catchAll(() => Effect.succeed([])),
          );
          for (const hit of hits) {
            allResults.push({ content: hit.preview, source: "memory", identifier: hit.id, score: 0.6 });
          }
        }

        // Older flat-text fallback — kept for back-compat with any caller
        // that still constructs FindState with only `bootstrapMemoryContent`.
        if (state.bootstrapMemoryContent) {
          const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
          const lines = state.bootstrapMemoryContent.split("\n").filter(l => l.trim().length > 0);
          const memMatches = lines.filter(line =>
            terms.some(term => line.toLowerCase().includes(term))
          ).slice(0, 5);
          for (const line of memMatches) {
            allResults.push({ content: line, source: "memory", identifier: "memory-bootstrap", score: 0.4 });
          }
        }

        if (scope === "memory") {
          return finish(yield* buildFindResponse(query, allResults, sourcesSearched, autoStoreThreshold, state.recallStoreRef, focusTerms));
        }
      }

      // ── Web search
      const shouldSearchWeb =
        scope === "web" ||
        scope === "all" ||
        (scope === "auto" && webFallback && allResults.length === 0);

      // An explicit web request the handler cannot serve is said, not hidden
      // behind an empty result list (the auto fallback stays silent).
      let webNote: string | undefined;
      if (shouldSearchWeb && !state.webSearchHandler && scope !== "auto") {
        webNote = "Web search is not available for this agent; web was not searched.";
      }
      if (shouldSearchWeb && state.webSearchHandler) {
        sourcesSearched.push("web");
        const webResult = yield* state.webSearchHandler({ query }).pipe(
          Effect.catchAll((err) => {
            webNote = `Web search failed: ${err.message}`;
            return Effect.succeed(null);
          }),
        );
        if (webResult && typeof webResult === "object") {
          const webObj = webResult as Record<string, unknown>;
          const results = (Array.isArray(webObj.results) ? webObj.results : []) as { snippet?: string; content?: string; url?: string; link?: string }[];
          for (const r of results) {
            allResults.push({
              content: r.snippet ?? r.content ?? "",
              source: "web",
              identifier: r.url ?? r.link ?? "",
              score: 0.5,
            });
          }
        }
      }

      const response = finish(yield* buildFindResponse(query, allResults, sourcesSearched, autoStoreThreshold, state.recallStoreRef, focusTerms));
      return webNote === undefined ? response : { ...response, note: webNote };
    });

/** Document fields `find` adds whenever it searched the loaded documents. */
interface DocumentInfo {
  /** Loaded document names (capped; see `loadedDocumentNames`). */
  readonly documents: readonly string[];
  /**
   * Set when the query only named document(s) ("Cortex README"): each matched
   * document's headings (or first chunk lines), keyed by its compact name.
   */
  readonly outline?: Readonly<Record<string, readonly string[]>>;
  /**
   * Set when no document passage matched (names the documents, suggests a
   * content keyword), or with `outline` (says to search with the fact's words).
   */
  readonly hint?: string;
}

/** What `find` returns to the model. */
interface FindResponse extends Partial<DocumentInfo> {
  readonly query: string;
  readonly results: ReadonlyArray<{ content: string; source: string; identifier: string; score: number; chunkIndex?: number }>;
  readonly totalResults: number;
  readonly sourcesSearched: readonly string[];
  readonly storedAs: string | undefined;
  /** Set when web was requested but not searched, or its search failed. */
  readonly note?: string;
}

/**
 * Name-matched hits first, then content hits, without repeating a chunk
 * (same source and chunk index keeps the higher score), capped at `topK`.
 */
function mergeDocumentHits(
  byName: readonly RagSearchResult[],
  byContent: readonly RagSearchResult[],
  topK: number,
): RagSearchResult[] {
  const best = new Map<string, RagSearchResult>();
  for (const hit of [...byName, ...byContent]) {
    const key = `${hit.source}#${hit.chunkIndex}`;
    const prior = best.get(key);
    if (prior === undefined || hit.score > prior.score) best.set(key, hit);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, topK);
}

function buildFindResponse(
  query: string,
  results: Array<{ content: string; source: string; identifier: string; score: number; chunkIndex?: number }>,
  sourcesSearched: string[],
  autoStoreThreshold: number,
  explicitRecallStoreRef: Ref.Ref<Map<string, string>> | undefined,
  focusTerms: readonly string[],
): Effect.Effect<FindResponse, never> {
  return Effect.gen(function* () {
    const recallStoreRef = yield* resolveStore(explicitRecallStoreRef, currentScratchpadStore);
    const totalContent = results.map((r) => r.content).join(" ");
    let storedAs: string | undefined;

    if (totalContent.length > autoStoreThreshold && results.length > 0) {
      // Finds stored in the same millisecond (a parallel tool batch) must not
      // share a key, or the later one overwrites the earlier one's results.
      const base = `_find_${Date.now()}`;
      storedAs = yield* Ref.modify(recallStoreRef, (m) => {
        let key = base;
        for (let n = 2; m.has(key); n++) key = `${base}_${n}`;
        const next = new Map(m);
        next.set(key, JSON.stringify({ query, results }));
        return [key, next] as const;
      });
      // Each preview is the 200-char window holding the most query words, not
      // the first 200 chars: a fact deep in a chunk (an env-var table row)
      // otherwise never reaches the model. The full set stays under `storedAs`.
      const preview = results.slice(0, 3).map((r) => ({
        ...r,
        content: focusExcerpt(r.content, focusTerms, 200),
      }));
      return { query, results: preview, totalResults: results.length, sourcesSearched, storedAs };
    }

    return { query, results, totalResults: results.length, sourcesSearched, storedAs };
  });
}
