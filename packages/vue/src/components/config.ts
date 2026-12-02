/**
 * Settings-form blocks: `ConfigSection` (a collapsible or flat section), `FieldRow` (label, help
 * and a control) and `ListField` (a list editor). The host owns the values and the open state.
 */
import { defineComponent, h, ref, watch, type PropType, type VNode } from "vue";
import { issuesAt, type ListIssue } from "@reactive-agents/ui-core";
import { DEFAULT_LIST_FIELD_LABELS, type ListFieldLabels } from "@reactive-agents/ui-core";
import type { IconRegistry } from "./icons.js";
import { RaButton, RaIcon } from "./primitives.js";

/**
 * One section of a settings or config form. Collapsible by default (a header button with the icon,
 * the title and a short summary, then the body while `open`); `flat` makes it a plain panel with a
 * heading that is always open (for layouts where a nav picks what shows), and `hideTitle` keeps
 * that heading for screen readers only. The host owns the open state: pass `open` and handle the
 * `toggle` event.
 *
 * Ids for deep links and scrolling: `{idPrefix}-section-{id}` (the section), `{idPrefix}-head-{id}`
 * (the header) and `{idPrefix}-panel-{id}` (the body); `idPrefix` defaults to `ra-config`.
 * Customise with the `head` slot (the summary beside the title), `icon` (the header icon, by id),
 * `icons`. The default slot is the section body (rendered while open, always when `flat`). Hooks:
 * `data-ra-config-section`, `data-open`, `data-flat`.
 */
export const ConfigSection = defineComponent({
  name: "RaConfigSection",
  props: {
    /** Section id: part of the element ids. */
    id: { type: String, required: true },
    open: { type: Boolean, required: true },
    title: { type: String, required: true },
    /** Icon id (see `RaIcon`) shown before the title in the collapsible header. */
    icon: { type: String, default: undefined },
    /** A plain, always-open panel instead of a collapsible one. */
    flat: { type: Boolean, default: false },
    /** With `flat`: keep the heading for screen readers only. */
    hideTitle: { type: Boolean, default: false },
    idPrefix: { type: String, default: "ra-config" },
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  emits: { toggle: () => true },
  setup(props, { emit, slots }) {
    return (): VNode => {
      const head = `${props.idPrefix}-head-${props.id}`;
      const panel = `${props.idPrefix}-panel-${props.id}`;
      const section = `${props.idPrefix}-section-${props.id}`;
      const summary = slots.head ? h("span", { class: "ra-cfg-sum" }, slots.head()) : null;
      if (props.flat) {
        return h("section", { id: section, class: "ra-cfg-set", "aria-labelledby": head, "data-ra-config-section": "", "data-flat": "true", "data-open": "true" }, [
          props.hideTitle
            ? h("h3", { id: head, class: "ra-sr-only" }, props.title)
            : h("div", { class: "ra-cfg-set-h" }, [h("h3", { id: head }, props.title), summary]),
          h("div", { id: panel, class: "ra-cfg-set-body" }, slots.default?.()),
        ]);
      }
      return h("div", { id: section, class: "ra-cfg-shell", "data-ra-config-section": "", "data-flat": "false", "data-open": props.open ? "true" : "false" }, [
        h(
          "button",
          {
            type: "button",
            id: head,
            class: "ra-cfg-trigger",
            "aria-expanded": props.open ? "true" : "false",
            "aria-controls": props.open ? panel : undefined,
            onClick: () => emit("toggle"),
          },
          [
            props.icon ? h("span", { class: "ra-cfg-icon" }, [h(RaIcon, { name: props.icon, icons: props.icons })]) : null,
            h("span", { class: "ra-cfg-title" }, props.title),
            summary,
            h("span", { class: ["ra-cfg-chev", props.open && "ra-open"], "aria-hidden": "true" }, [h(RaIcon, { name: "down", icons: props.icons })]),
          ],
        ),
        props.open ? h("div", { id: panel, class: "ra-cfg-body", role: "region", "aria-labelledby": head }, slots.default?.()) : null,
      ]);
    };
  },
});

/**
 * One settings row: label and help text on the left, the control on the right (stacked below
 * 720px). `for` is the control's id so the label targets it; the help text id is `${for}-hint`,
 * for `aria-describedby`. Without `for` the label is plain text (the control labels itself). The
 * `help` slot replaces `description` for rich help text; the `control` slot holds the control;
 * `wide` gives it a wider column. Hooks: `data-ra-field-row`.
 */
export const FieldRow = defineComponent({
  name: "RaFieldRow",
  props: {
    label: { type: String, required: true },
    for: { type: String, default: undefined },
    description: { type: String, default: undefined },
    /** Wide control column (a range with its value, a button row). */
    wide: { type: Boolean, default: false },
  },
  setup(props, { slots }) {
    return (): VNode => {
      const forId = props.for;
      const hintId = forId ? `${forId}-hint` : undefined;
      return h("div", { class: ["ra-row", props.wide && "ra-wide"], "data-ra-field-row": "" }, [
        h("div", { class: "ra-row-text" }, [
          forId ? h("label", { class: "ra-row-label", for: forId }, props.label) : h("span", { class: "ra-row-label" }, props.label),
          slots.help ? h("p", { class: "ra-row-help", id: hintId }, slots.help()) : props.description ? h("p", { class: "ra-row-help", id: hintId }, props.description) : null,
        ]),
        slots.control ? h("div", { class: "ra-row-control" }, slots.control()) : null,
      ]);
    };
  },
});

/**
 * A list editor for a form: the entries so far, each with a remove button, and a box to type a new
 * one (Enter or Add). The host owns the list and the rules: `onAdd(text)` gets the typed text and
 * returns `false` to reject it (the box keeps its text; it is a callback prop because an event
 * cannot return a value), the `remove(index)` event removes one, `issues` marks a problem on an
 * entry (shown under it, as an alert). The list rules (`splitEntries`, `addUnique`, `removeAt`,
 * `duplicateIssues`) are in ui-core. Entries are strings by default; for another shape pass `text`
 * (the label of an entry) and use the `item` slot.
 *
 * Customise with slots: `item` (the content of an entry: gets `item`, `index`, `text`, `remove`,
 * `issues`), `draftExtras` (controls between the box and Add), `below` (under the add row), `empty`
 * (when there are no entries), plus `labels`, `variant` (`chips` or `rows`), `suggestions` (a
 * datalist for the box) and `icons`. `v-model:draft` binds the text in the entry box. Hooks:
 * `data-ra-list-field`, `data-variant`, `data-ra-list-item`.
 */
export const ListField = defineComponent({
  name: "RaListField",
  props: {
    /** Id of the entry box (the label's target); also prefixes the suggestion list id. */
    id: { type: String, required: true },
    items: { type: Array as PropType<readonly unknown[]>, required: true },
    /** The label of an entry. Default: the entry as a string. */
    text: { type: Function as PropType<(item: unknown) => string>, default: (item: unknown) => String(item) },
    /** A new entry was typed. Return `false` to reject it and keep the text in the box. */
    onAdd: { type: Function as PropType<(text: string) => boolean | void>, required: true },
    issues: { type: Array as PropType<readonly ListIssue[]>, default: () => [] },
    /** The text in the entry box (`v-model:draft`). */
    draft: { type: String, default: "" },
    variant: { type: String as PropType<"chips" | "rows">, default: "chips" },
    /** Suggestions offered while typing. */
    suggestions: { type: Array as PropType<readonly string[]>, default: () => [] },
    labels: { type: Object as PropType<Partial<ListFieldLabels> | undefined>, default: undefined },
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  emits: {
    remove: (_index: number) => true,
    "update:draft": (_text: string) => true,
  },
  setup(props, { emit, slots }) {
    const local = ref(props.draft);
    watch(
      () => props.draft,
      (next) => (local.value = next),
    );
    const setDraft = (next: string): void => {
      local.value = next;
      emit("update:draft", next);
    };
    const add = (): void => {
      if (local.value.trim() === "") return;
      if (props.onAdd(local.value) === false) return;
      setDraft("");
    };

    return (): VNode => {
      const labels = { ...DEFAULT_LIST_FIELD_LABELS, ...props.labels };
      const suggest = props.suggestions.length > 0;
      const list =
        props.items.length > 0
          ? h(
              "ul",
              { class: "ra-list-items", "aria-label": labels.list },
              props.items.map((it, index) => {
                const label = props.text(it);
                const problems = issuesAt(props.issues, index);
                const remove = (): void => emit("remove", index);
                return h("li", { class: "ra-list-item", key: `${index}:${label}`, "data-ra-list-item": "" }, [
                  slots.item ? slots.item({ item: it, index, text: label, remove, issues: problems }) : h("span", { class: "ra-list-text" }, label),
                  slots.item
                    ? null
                    : h("button", { type: "button", class: "ra-list-x", "aria-label": `${labels.remove} ${label}`, "data-action": "remove", onClick: remove }, [
                        h(RaIcon, { name: "x", icons: props.icons }),
                      ]),
                  ...problems.map((p) => h("p", { class: "ra-list-problem", key: p.message, role: "alert" }, p.message)),
                ]);
              }),
            )
          : (slots.empty?.() ?? null);
      return h("div", { class: "ra-list", "data-ra-list-field": "", "data-variant": props.variant }, [
        list,
        h("div", { class: "ra-list-add" }, [
          h("input", {
            id: props.id,
            type: "text",
            class: "ra-field ra-list-entry",
            placeholder: labels.placeholder,
            "aria-label": labels.entry,
            list: suggest ? `${props.id}-suggest` : undefined,
            value: local.value,
            onInput: (e: Event) => setDraft(e.target instanceof HTMLInputElement ? e.target.value : local.value),
            onKeydown: (e: KeyboardEvent) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              add();
            },
          }),
          slots.draftExtras?.(),
          h(RaButton, { "data-action": "add", onClick: add }, () => labels.add),
        ]),
        slots.below?.(),
        suggest ? h("datalist", { id: `${props.id}-suggest` }, props.suggestions.map((s) => h("option", { key: s, value: s }))) : null,
      ]);
    };
  },
});
