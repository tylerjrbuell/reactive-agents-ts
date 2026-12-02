/**
 * `@reactive-agents/react/markdown`: the optional markdown subpath. It is separate from
 * `/components` because it needs a parser and a sanitiser (`marked` and `dompurify`, both optional
 * peer dependencies); apps that render no markdown never install or bundle them. Needs a DOM at
 * render time (the server and the first paint show the raw text).
 */
export { Markdown, type MarkdownProps } from "./Markdown.js";
export {
  decorateRendered,
  installMarkdownHooks,
  renderMarkdown,
  sanitizeMarkdownHtml,
  type MarkdownParse,
  type MarkdownSanitizer,
  type MathRenderer,
  type RenderMarkdownOptions,
} from "./render.js";
