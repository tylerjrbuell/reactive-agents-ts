// 1. Types
export type { SpanMap, TracerConventionOptions } from "./tracer.js";
export type {
  OpenInferenceExporterConfig,
  ExporterHandle,
} from "./otlp.js";
export type { LangfuseExporterConfig } from "./langfuse.js";
export type { GenAiOperationName } from "./gen-ai-semconv.js";

// 2. Schemas
export { TracerConventionOptionsSchema } from "./tracer.js";

// 3. Semantic convention constants & projection helpers
export {
  GEN_AI_SEMCONV_VERSION,
  GEN_AI_SEMCONV_SCHEMA_URL,
  GEN_AI_ATTRS,
  GEN_AI_OPERATIONS,
  normalizeGenAiProviderName,
} from "./gen-ai-semconv.js";

// 4. Tracer layers & pure dispatch
export {
  OpenInferenceTracerLayer,
  createOpenInferenceTracerLayer,
  createSpanMap,
  handleTracerEvent,
} from "./tracer.js";

// 5. Exporters
export {
  setupOpenInferenceExporter,
  autoConfigureExporter,
} from "./otlp.js";
export {
  setupLangfuseExporter,
  buildLangfuseConfig,
} from "./langfuse.js";
