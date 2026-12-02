import { defineComponent, h, nextTick, onMounted, ref, shallowRef, watch, type PropType, type VNode } from "vue";
import { outlineOf } from "@reactive-agents/ui-core";
import { iconMarkup, useIconRegistry, type IconRegistry } from "../components/icons.js";
import { RaIcon } from "../components/primitives.js";
import { withTooltip } from "../components/Tooltip.js";
import { decorateRendered } from "./decorate.js";
import { renderMarkdown, type MathRenderer } from "./render.js";

/** Every visible string of {@link Markdown}, so a host can translate it. */
export interface MarkdownLabels {
  copy: string;
  copyCodeLabel: string;
  copySourceLabel: string;
  copySourceTip: string;
}

const DEFAULT_LABELS: MarkdownLabels = {
  copy: "Copy",
  copyCodeLabel: "Copy code block",
  copySourceLabel: "Copy markdown source",
  copySourceTip: "Copy as Markdown",
};

/** The result of a copy: a code block or the whole source. */
export interface MarkdownCopyResult {
  readonly kind: "code" | "source";
  readonly ok: boolean;
}

/**
 * Renders untrusted markdown as sanitised HTML (browser only; the server and the first paint show
 * the raw text, so the height does not jump). Import it from the optional subpath
 * `@reactive-agents/vue/markdown`, with `marked` and `dompurify` installed.
 *
 * SECURITY: sanitising is on and cannot be turned off here. See `renderMarkdown` for the policy
 * (no scripts, images, frames, forms or `class`/`style`/`on*` attributes; links only http(s),
 * mailto and in-page; external links open with `rel="noopener noreferrer nofollow"`). Pass
 * `render` only to swap the whole pipeline for your own sanitised one.
 *
 * Beyond the base markdown it adds callouts (`> [!NOTE]`), a language label on code blocks, heading
 * ids that match `outlineOf`, a copy button on each code block and an optional one for the whole
 * source. Display math (`$$...$$`) renders when you pass `math`. Copy results come back through the
 * `copy` event so the host decides how to tell the user (a toast, a live region); `rendered`
 * fires after each render with the container, for host-specific touches (attributes and text only).
 *
 * Hooks: `data-ra-markdown`, `data-ra-markdown-body` (the rendered HTML), `data-ra-code-copy`,
 * `data-ra-markdown-copy`. Colours: `--ra-md-*` (all optional; they default to the `--ra-*` base).
 */
export const Markdown = defineComponent({
  name: "RaMarkdown",
  props: {
    markdown: { type: String, required: true },
    /** Show a button that copies the whole markdown source. Default false. */
    showCopy: { type: Boolean, default: false },
    /** Put a copy button on each code block. Default true. */
    codeCopy: { type: Boolean, default: true },
    /** Give headings the ids `outlineOf` computes, so an outline can scroll to them. Default true. */
    headingIds: { type: Boolean, default: true },
    /** Renders `$$...$$` display math (trusted output). Without it `$$` stays literal. */
    math: { type: Function as PropType<MathRenderer | undefined>, default: undefined },
    /** Replace the whole markdown-to-safe-HTML step (it must sanitise). Default: `renderMarkdown` with `math`. */
    render: { type: Function as PropType<((markdown: string) => Promise<string>) | undefined>, default: undefined },
    /** Icon registry for the copy icon (id `copy`). */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
    labels: { type: Object as PropType<Partial<MarkdownLabels> | undefined>, default: undefined },
  },
  emits: {
    rendered: (_root: HTMLElement) => true,
    copy: (_result: MarkdownCopyResult) => true,
  },
  setup(props, { emit }) {
    const inherited = useIconRegistry();
    const html = ref("");
    const renderError = ref(false);
    const root = shallowRef<HTMLElement | null>(null);

    const writeClipboard = async (text: string, kind: "code" | "source"): Promise<void> => {
      try {
        await navigator.clipboard.writeText(text);
        emit("copy", { kind, ok: true });
      } catch {
        emit("copy", { kind, ok: false });
      }
    };

    /** Decorate and add per-block copy buttons after each render (DOM only; no HTML is inserted). */
    const decorate = (): void => {
      const el = root.value;
      if (!el || !html.value) return;
      const L = { ...DEFAULT_LABELS, ...props.labels };
      decorateRendered(el, props.headingIds ? outlineOf(props.markdown, { minEntries: 0 }) : []);
      if (props.codeCopy) {
        const copyIcon = iconMarkup("copy", props.icons, inherited);
        for (const pre of Array.from(el.querySelectorAll("pre"))) {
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
            // Registry markup is static developer-supplied SVG (see icons.ts), never model text.
            icon.innerHTML = copyIcon;
            button.appendChild(icon);
          }
          const label = document.createElement("span");
          label.textContent = L.copy;
          button.appendChild(label);
          button.addEventListener("click", (e) => {
            e.preventDefault();
            void writeClipboard(code.innerText, "code");
          });
          wrap.appendChild(button);
          pre.style.position = "relative";
          pre.insertBefore(wrap, code);
        }
      }
      emit("rendered", el);
    };

    onMounted(() => {
      watch(
        () => props.markdown,
        (md, _prev, onCleanup) => {
          if (!md.trim()) {
            html.value = "";
            renderError.value = false;
            return;
          }
          let cancelled = false;
          onCleanup(() => {
            cancelled = true;
          });
          renderError.value = false;
          void (async () => {
            try {
              const safe = await (props.render ? props.render(md) : renderMarkdown(md, props.math ? { math: props.math } : {}));
              if (cancelled) return;
              html.value = safe;
              await nextTick();
              if (!cancelled) decorate();
            } catch {
              if (!cancelled) {
                renderError.value = true;
                html.value = "";
              }
            }
          })();
        },
        { immediate: true },
      );
    });

    return (): VNode => {
      const L = { ...DEFAULT_LABELS, ...props.labels };
      const has = props.markdown.trim() !== "";
      return h("div", { class: "ra-md", "data-ra-markdown": "" }, [
        props.showCopy && has
          ? h("div", { class: "ra-md-source" }, [
              withTooltip(
                h(
                  "button",
                  { type: "button", class: "ra-md-copy", "data-ra-markdown-copy": "", "aria-label": L.copySourceLabel, onClick: () => void writeClipboard(props.markdown, "source") },
                  [h(RaIcon, { name: "copy", icons: props.icons }), ` ${L.copy}`],
                ),
                L.copySourceTip,
              ),
            ])
          : null,
        html.value
          ? // Sanitised by renderMarkdown (or the host's own `render`): never raw model text.
            h("div", { ref: root, class: ["ra-md-body", props.showCopy && "ra-padded"], "data-ra-markdown-body": "", innerHTML: html.value })
          : renderError.value
            ? h("pre", { class: "ra-md-raw ra-md-raw-err" }, props.markdown)
            : has
              ? // Server render and first paint: the raw text in place (no flash, no height jump).
                h("p", { class: "ra-md-raw" }, props.markdown)
              : null,
      ]);
    };
  },
});
