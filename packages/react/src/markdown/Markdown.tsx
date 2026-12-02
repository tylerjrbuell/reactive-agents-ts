import * as React from "react";
import { DEFAULT_MARKDOWN_LABELS, decorateRendered, iconMarkup, outlineOf, type IconRegistry, type MarkdownLabels } from "@reactive-agents/ui-core";
import { RaIcon, useIconRegistry } from "../components/icons.js";
import { useTooltip } from "../components/Tooltip.js";
import { renderMarkdown, type MathRenderer } from "./render.js";

/** Props of {@link Markdown}. */
export interface MarkdownProps {
  readonly markdown: string;
  readonly className?: string;
  /** Show a button that copies the whole markdown source. Default false. */
  readonly showCopy?: boolean;
  /** Put a copy button on each code block. Default true. */
  readonly codeCopy?: boolean;
  /** Give headings the ids `outlineOf` computes, so an outline can scroll to them. Default true. */
  readonly headingIds?: boolean;
  /** Renders `$$...$$` display math (trusted output). Without it `$$` stays literal. */
  readonly math?: MathRenderer;
  /** Replace the whole markdown-to-safe-HTML step (it must sanitise). Default: `renderMarkdown` with `math`. */
  readonly render?: (markdown: string) => Promise<string>;
  /** Called after each render with the container, for host-specific touches (attributes and text only). */
  readonly onRendered?: (root: HTMLElement) => void;
  /** Result of a copy: a code block or the whole source. */
  readonly onCopy?: (result: { kind: "code" | "source"; ok: boolean }) => void;
  /** Icon registry for the copy icon (id `copy`). */
  readonly icons?: IconRegistry | undefined;
  readonly labels?: Partial<MarkdownLabels>;
}

/**
 * Renders untrusted markdown as sanitised HTML (browser only; the server and the first paint show
 * the raw text, so the height does not jump). Import it from the optional subpath
 * `@reactive-agents/react/markdown`, with `marked` and `dompurify` installed.
 *
 * SECURITY: sanitising is on and cannot be turned off here. See `renderMarkdown` for the policy.
 * Pass `render` only to swap the whole pipeline for your own sanitised one.
 *
 * Beyond the base markdown it adds callouts (`> [!NOTE]`), a language label on code blocks, heading
 * ids that match `outlineOf`, a copy button on each code block and an optional one for the whole
 * source. Display math (`$$...$$`) renders when you pass `math`. Copy results come back through
 * `onCopy` so the host decides how to tell the user (a toast, a live region).
 *
 * Hooks: `data-ra-markdown`, `data-ra-markdown-body` (the rendered HTML), `data-ra-code-copy`,
 * `data-ra-markdown-copy`. Colours: `--ra-md-*` (all optional; they default to the `--ra-*` base).
 */
export function Markdown({ markdown, className = "", showCopy = false, codeCopy = true, headingIds = true, math, render, onRendered, onCopy, icons, labels }: MarkdownProps): React.ReactElement {
  const L = { ...DEFAULT_MARKDOWN_LABELS, ...labels };
  const inherited = useIconRegistry();
  const [html, setHtml] = React.useState("");
  const [renderError, setRenderError] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const copyTip = useTooltip<HTMLButtonElement>(L.copySourceTip);

  // The latest render options, without re-running the render on every parent render.
  const options = React.useRef({ math, render, onRendered, onCopy });
  options.current = { math, render, onRendered, onCopy };

  React.useEffect(() => {
    if (!markdown.trim()) {
      setHtml("");
      setRenderError(false);
      return;
    }
    let cancelled = false;
    setRenderError(false);
    void (async () => {
      try {
        const { math: m, render: r } = options.current;
        const safe = await (r ? r(markdown) : renderMarkdown(markdown, m ? { math: m } : {}));
        if (!cancelled) setHtml(safe);
      } catch {
        if (!cancelled) {
          setRenderError(true);
          setHtml("");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [markdown]);

  const writeClipboard = async (text: string, kind: "code" | "source"): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      options.current.onCopy?.({ kind, ok: true });
    } catch {
      options.current.onCopy?.({ kind, ok: false });
    }
  };
  const writeClipboardRef = React.useRef(writeClipboard);
  writeClipboardRef.current = writeClipboard;

  // Decorate and add per-block copy buttons after each render (idempotent: React keeps the DOM while `html` is unchanged).
  React.useEffect(() => {
    const root = rootRef.current;
    if (!root || !html) return;
    decorateRendered(root, headingIds ? outlineOf(markdown, { minEntries: 0 }) : []);
    if (codeCopy) {
      const copyIcon = iconMarkup("copy", icons, inherited);
      for (const pre of Array.from(root.querySelectorAll("pre"))) {
        const code = pre.querySelector("code");
        if (!code || pre.querySelector("[data-ra-code-copy]")) continue;
        const wrap = document.createElement("div");
        wrap.className = "ra-md-copy-wrap";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ra-md-copy";
        button.setAttribute("data-ra-code-copy", "");
        button.setAttribute("aria-label", L.copyCodeLabel);
        if (copyIcon !== undefined) {
          const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          icon.setAttribute("viewBox", "0 0 24 24");
          icon.setAttribute("width", "14");
          icon.setAttribute("height", "14");
          icon.setAttribute("aria-hidden", "true");
          icon.setAttribute("class", "ra-md-copy-icon");
          // Registry markup is static developer-supplied SVG (see ui-core icons), never model text.
          icon.innerHTML = copyIcon;
          button.appendChild(icon);
        }
        const label = document.createElement("span");
        label.textContent = L.copy;
        button.appendChild(label);
        button.addEventListener("click", (e) => {
          e.preventDefault();
          void writeClipboardRef.current(code.innerText, "code");
        });
        wrap.appendChild(button);
        pre.style.position = "relative";
        pre.insertBefore(wrap, code);
      }
    }
    options.current.onRendered?.(root);
  }, [html, markdown, headingIds, codeCopy, icons, inherited, L.copy, L.copyCodeLabel]);

  return (
    <div className={`ra-md ${className}`.trim()} data-ra-markdown="">
      {showCopy && markdown.trim() ? (
        <div className="ra-md-source">
          <button type="button" ref={copyTip} className="ra-md-copy" data-ra-markdown-copy="" aria-label={L.copySourceLabel} onClick={() => void writeClipboard(markdown, "source")}>
            <RaIcon name="copy" icons={icons} />
            {L.copy}
          </button>
        </div>
      ) : null}

      {html ? (
        <div ref={rootRef} className={`ra-md-body${showCopy ? " padded" : ""}`} data-ra-markdown-body="" dangerouslySetInnerHTML={{ __html: html }} />
      ) : renderError ? (
        <pre className="ra-md-raw err">{markdown}</pre>
      ) : markdown.trim() ? (
        // Server render and first paint: the raw text in place (no flash, no height jump).
        <p className="ra-md-raw">{markdown}</p>
      ) : null}
    </div>
  );
}
