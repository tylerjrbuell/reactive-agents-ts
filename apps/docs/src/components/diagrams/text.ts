/**
 * The text form of a diagram: the same facts as the drawing, as a list.
 *
 * One source, three readers: the collapsed "Text version" under the figure
 * (also the long description for screen readers), the page's markdown twin
 * and the docs MCP (both through src/agent-docs/page-markdown.ts). A coding
 * agent cannot read an SVG, so a diagram without this would be a hole in its
 * copy of the page.
 */
import { esc } from "./svg";

/** A list item; `children` nests one level deeper. Inline code uses backticks. */
export type TextItem = string | { readonly text: string; readonly children: readonly TextItem[] };

export interface TextForm {
  /** One sentence before the list. */
  readonly intro: string;
  /** Numbered list (a sequence) instead of bullets. */
  readonly ordered?: boolean;
  readonly items: readonly TextItem[];
  /** Sentences after the list. */
  readonly outro?: readonly string[];
}

const itemText = (item: TextItem): string => (typeof item === "string" ? item : item.text);
const itemChildren = (item: TextItem): readonly TextItem[] => (typeof item === "string" ? [] : item.children);

function markdownList(items: readonly TextItem[], ordered: boolean, depth: number): string[] {
  const pad = "   ".repeat(depth);
  return items.flatMap((item, i) => [
    `${pad}${ordered ? `${i + 1}.` : "-"} ${itemText(item)}`,
    ...markdownList(itemChildren(item), false, depth + 1),
  ]);
}

/** Markdown for the twins: intro, list, outro. */
export function textFormToMarkdown(form: TextForm): string {
  return [form.intro, "", ...markdownList(form.items, form.ordered === true, 0), ...(form.outro ?? []).flatMap((p) => ["", p])].join("\n");
}

const inlineHtml = (s: string): string => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

function htmlList(items: readonly TextItem[], ordered: boolean): string {
  if (items.length === 0) return "";
  const tag = ordered ? "ol" : "ul";
  return `<${tag}>${items.map((item) => `<li>${inlineHtml(itemText(item))}${htmlList(itemChildren(item), false)}</li>`).join("")}</${tag}>`;
}

/** HTML for the "Text version" disclosure on the page. */
export function textFormToHtml(form: TextForm): string {
  return (
    `<p>${inlineHtml(form.intro)}</p>${htmlList(form.items, form.ordered === true)}` +
    (form.outro ?? []).map((p) => `<p>${inlineHtml(p)}</p>`).join("")
  );
}
