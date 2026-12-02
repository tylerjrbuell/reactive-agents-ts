/**
 * The three small blocks the others build on: `RaIcon`, `RaButton` and `RaStatus`. Plain
 * `defineComponent` render functions, so the package needs no SFC compiler.
 */
import { defineComponent, h, type PropType, type VNode } from "vue";
import type { StatusTone } from "@reactive-agents/ui-core";
import { iconMarkup, useIconRegistry, type IconRegistry } from "./icons.js";

/**
 * One icon by string id, drawn as inline SVG stroked with `currentColor`. The id resolves through
 * the `icons` prop, then the registry provided with `provideIconRegistry`, then the built-in set.
 * An unknown id renders nothing. Always `aria-hidden`: the control around it carries the name.
 */
export const RaIcon = defineComponent({
  name: "RaIcon",
  props: {
    /** The icon id. */
    name: { type: String, required: true },
    /** Pixel size (square). */
    size: { type: Number, default: 14 },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  setup(props) {
    const inherited = useIconRegistry();
    return (): VNode | null => {
      const markup = iconMarkup(props.name, props.icons, inherited);
      if (markup === undefined) return null;
      return h("svg", {
        class: "ra-icon",
        width: props.size,
        height: props.size,
        viewBox: "0 0 24 24",
        "aria-hidden": "true",
        focusable: "false",
        "data-ra-icon": props.name,
        // Registry markup is static developer-supplied SVG, never model text.
        innerHTML: markup,
      });
    };
  },
});

/**
 * The text button the other blocks build on. `primary` is the solid accent fill, `ghost` has no
 * edge, `danger` colours the label. `icon` is an icon id (see `RaIcon`); extra attributes and
 * listeners (`aria-*`, `data-*`, `onClick`, `disabled`) fall through to the `<button>`. The label
 * is the default slot.
 */
export const RaButton = defineComponent({
  name: "RaButton",
  props: {
    variant: { type: String as PropType<"default" | "primary" | "ghost" | "danger">, default: "default" },
    size: { type: String as PropType<"sm" | "md">, default: "sm" },
    /** Leading icon id. */
    icon: { type: String, default: undefined },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
    type: { type: String as PropType<"button" | "submit" | "reset">, default: "button" },
  },
  setup(props, { slots }) {
    return (): VNode =>
      h(
        "button",
        { type: props.type, class: "ra-btn", "data-ra-button": "", "data-variant": props.variant, "data-size": props.size },
        [props.icon ? h(RaIcon, { name: props.icon, icons: props.icons }) : null, slots.default?.()],
      );
  },
});

/**
 * A dot plus a label for a run or turn state (the shared ui-core `StatusTone` vocabulary). The
 * label always says the state, so colour is never the only cue. `running` pulses; the dot holds
 * still under reduced motion.
 */
export const RaStatus = defineComponent({
  name: "RaStatus",
  props: {
    tone: { type: String as PropType<StatusTone>, required: true },
    label: { type: String, required: true },
  },
  setup(props) {
    return (): VNode =>
      h("span", { class: "ra-status", "data-ra-status": "", "data-tone": props.tone }, [
        h("span", { class: "ra-status-dot", "aria-hidden": "true" }),
        h("span", props.label),
      ]);
  },
});
