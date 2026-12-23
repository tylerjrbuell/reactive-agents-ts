/**
 * Configuration for tool result compression behavior.
 *
 * Controls how large tool outputs are truncated, previewed, and stored
 * to keep the agent context window manageable.
 *
 * @example
 * ```typescript
 * const agent = await ReactiveAgents.create()
 *   .withTools({
 *     resultCompression: {
 *       budget: 2000,
 *       previewItems: 8,
 *       autoStore: true,
 *       codeTransform: true,
 *     }
 *   })
 *   .build();
 * ```
 */
export interface ResultCompressionConfig {
  /** Chars before overflow triggers. Default: 800 */
  readonly budget?: number;
  /** Array items shown in preview. Default: 3 */
  readonly previewItems?: number;
  /** Auto-store overflow in scratchpad. Default: true */
  readonly autoStore?: boolean;
  /** Enable | transform: pipe syntax. Default: true */
  readonly codeTransform?: boolean;
}
