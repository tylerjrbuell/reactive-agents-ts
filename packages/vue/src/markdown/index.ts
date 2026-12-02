/**
 * `@reactive-agents/vue/markdown`: the optional markdown subpath. It is separate from
 * `/components` because it needs a parser and a sanitiser (`marked` and `dompurify`, both
 * optional peer dependencies); apps that render no markdown never install or bundle them. Needs a
 * DOM at render time.
 */
export { Markdown, type MarkdownCopyResult, type MarkdownLabels } from "./Markdown.js";
export {
  installMarkdownHooks,
  renderMarkdown,
  sanitizeMarkdownHtml,
  type MarkdownParse,
  type MathRenderer,
  type RenderMarkdownOptions,
} from "./render.js";
export { decorateRendered } from "./decorate.js";
