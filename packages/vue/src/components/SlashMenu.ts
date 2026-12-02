import { defineComponent, h, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, watch, type PropType, type VNode } from "vue";
import { menuFooterHint, menuOptionId, menuRowIcon, startsGroup, type SlashMenuItem } from "@reactive-agents/ui-core";
import type { IconRegistry } from "./icons.js";
import { RaIcon } from "./primitives.js";

/** The Back row of a command's panel: names the panel and its slash alias. */
export interface SlashMenuHeader {
  readonly title: string;
  readonly alias: string;
  readonly onBack: () => void;
}

/**
 * The menu above a composer: slash commands, or the choices of one command. A listbox of rows
 * (`SlashMenuItem` from ui-core) with keyboard state owned by the host: it renders `selected`,
 * reports hover through the `hover` event, runs the clicked row, and emits `dismiss` on a pointer
 * press outside it. The composer's textarea keeps focus and drives the highlight with
 * `aria-activedescendant` (row ids are `menuOptionId(id, index)`), so rows are never focusable.
 * Multi rows show a check box and keep the menu open when clicked.
 *
 * Customize: `--ra-*` variables (`--ra-surface`, `--ra-shadow-pop`, `--ra-radius-panel`,
 * `--ra-z-menu`, `--ra-composer-width`); the `icons` registry (rows carry string icon ids);
 * `header` (a Back row naming the panel), `footer` (text, or `false` to hide the key hints), the
 * `row` slot (replaces a row's content; receives `item`, `index`, `selected`) and the `empty` slot
 * (shown when there are no rows). Extra attributes pass to the list. Hooks: `data-ra-slash-menu`,
 * `data-ra-menu-row`, `data-selected`, `data-active`, `data-disabled`.
 */
export const SlashMenu = defineComponent({
  name: "RaSlashMenu",
  props: {
    items: { type: Array as PropType<readonly SlashMenuItem[]>, required: true },
    /** The highlighted row. */
    selected: { type: Number, required: true },
    /** Set inside a command's panel: a Back row, naming the panel and its slash alias. */
    header: { type: Object as PropType<SlashMenuHeader | undefined>, default: undefined },
    /** Base for the listbox and row ids. */
    id: { type: String, default: "ra-slash-menu" },
    /** Accessible name of the list. */
    label: { type: String, default: "Slash commands" },
    /** Accessible name of the Back button. */
    backLabel: { type: String, default: "Back to all commands" },
    /** Accessible name of a row's badge icon. */
    badgeLabel: { type: String, default: "Badge" },
    /** Hint text under the rows; `false` hides it. Default: the key hints for the menu kind. */
    footer: { type: [String, Boolean] as PropType<string | false | undefined>, default: undefined },
    /** A press on an element matching this selector (or inside the list) is not "outside". */
    keepSelector: { type: String, default: "[data-ra-menu-keep]" },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  emits: {
    hover: (_index: number) => true,
    dismiss: () => true,
  },
  setup(props, { emit, slots, attrs }) {
    const listEl = ref<HTMLUListElement | null>(null);
    /** More rows below the fold: a fade at the bottom edge says "scroll" (a thin scrollbar is easy to miss). */
    const moreBelow = ref(false);
    const measure = (): void => {
      const el = listEl.value;
      if (el) moreBelow.value = el.scrollHeight - el.scrollTop - el.clientHeight > 2;
    };
    watch(
      () => props.items.length,
      () => void nextTick(measure),
    );
    onMounted(() => {
      measure();
      const onPointer = (e: PointerEvent): void => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        if (listEl.value?.contains(t) || t.closest(props.keepSelector)) return;
        emit("dismiss");
      };
      document.addEventListener("pointerdown", onPointer, true);
      onBeforeUnmount(() => document.removeEventListener("pointerdown", onPointer, true));
    });
    // Keep the highlighted row in view as the keyboard moves it.
    onUpdated(() => {
      listEl.value?.querySelector<HTMLElement>(`[data-selected="true"]`)?.scrollIntoView?.({ block: "nearest" });
    });

    return (): VNode => {
      const items = props.items;
      const multi = items.some((i) => i.multi);
      const hint = props.footer === undefined ? menuFooterHint({ multi, inPanel: props.header !== undefined }) : props.footer;
      const rows: VNode[] = [];
      if (props.header) {
        const head = props.header;
        rows.push(
          h("li", { class: "ra-menu-head", role: "presentation", key: "head" }, [
            // tabindex -1 and no focus steal, like the rows: the composer keeps the keyboard (Esc does the same as Back).
            h(
              "button",
              {
                type: "button",
                tabindex: -1,
                class: "ra-menu-back",
                "aria-label": props.backLabel,
                onMousedown: (e: Event) => e.preventDefault(),
                onClick: head.onBack,
              },
              [h(RaIcon, { name: "back", icons: props.icons }), "Back"],
            ),
            h("span", { class: "ra-menu-gtitle" }, head.title),
            h("span", { class: "ra-menu-galias" }, head.alias),
          ]),
        );
      }
      if (items.length === 0 && slots.empty) rows.push(h("li", { class: "ra-menu-empty", role: "presentation", key: "empty" }, slots.empty()));
      items.forEach((item, i) => {
        if (startsGroup(items, i)) rows.push(h("li", { class: "ra-menu-grp", role: "presentation", key: `grp-${item.key}` }, item.group));
        const isSel = i === props.selected;
        const disabled = item.disabled !== undefined;
        rows.push(
          h(
            "li",
            {
              id: menuOptionId(props.id, i),
              role: "option",
              "aria-selected": (item.multi ? item.active === true : isSel) ? "true" : "false",
              "aria-disabled": disabled ? "true" : undefined,
              key: item.key,
            },
            [
              h(
                "button",
                {
                  type: "button",
                  tabindex: -1,
                  class: ["ra-menu-row", isSel && "ra-sel", item.active && "ra-active", disabled && "ra-off"],
                  "data-ra-menu-row": "",
                  "data-selected": isSel ? "true" : undefined,
                  "data-active": item.active ? "true" : undefined,
                  "data-disabled": disabled ? "true" : undefined,
                  "aria-disabled": disabled ? "true" : "false",
                  onMousedown: (e: Event) => e.preventDefault(),
                  onMouseenter: () => emit("hover", i),
                  onClick: () => void item.run(),
                },
                slots.row
                  ? slots.row({ item, index: i, selected: isSel })
                  : [
                      h("span", { class: "ra-menu-ico" }, [h(RaIcon, { name: menuRowIcon(item), icons: props.icons })]),
                      h("span", { class: "ra-menu-label" }, item.label),
                      item.badge
                        ? h("span", { class: "ra-menu-badge", role: "img", "aria-label": props.badgeLabel }, [h(RaIcon, { name: item.badge, icons: props.icons })])
                        : null,
                      item.hint ? h("span", { class: "ra-menu-hint" }, item.hint) : null,
                      item.detail ? h("span", { class: "ra-menu-detail" }, item.detail) : null,
                    ],
              ),
            ],
          ),
        );
      });
      if (hint !== false && items.length > 0) rows.push(h("li", { class: ["ra-menu-foot", moreBelow.value && "ra-fade"], "aria-hidden": "true", key: "foot" }, hint));
      return h(
        "ul",
        {
          ...attrs,
          ref: listEl,
          id: props.id,
          role: "listbox",
          "aria-label": props.label,
          "aria-multiselectable": multi ? "true" : undefined,
          class: ["ra-menu", attrs.class],
          "data-ra-slash-menu": "",
          onScroll: measure,
        },
        rows,
      );
    };
  },
});
