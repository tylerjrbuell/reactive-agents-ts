import { defineComponent, h, withDirectives, type PropType, type VNode } from "vue";
import { vTooltip, type TooltipActionParam } from "./tooltip-directive.js";

/** Put the shared tooltip on a vnode (the render-function form of `v-tooltip`). */
export function withTooltip(node: VNode, param: TooltipActionParam): VNode {
  return withDirectives(node, [[vTooltip, param]]);
}

/**
 * Wraps content in an inline span that carries the tooltip (`v-tooltip`). Prefer the directive
 * directly on a control; use this wrapper when the target is a component that takes no tooltip
 * prop. Hover (after a short delay), keyboard focus, Escape and scroll behave as the directive
 * does; while open the bubble describes the wrapped control (`aria-describedby`). The bubble is
 * one shared element on `<body>` styled by `.ra-tip` in `styles.css`.
 */
export const Tooltip = defineComponent({
  name: "RaTooltip",
  props: {
    /** Tooltip body; empty string hides the bubble. */
    text: { type: String, required: true },
    /** Preferred side; flips when there is not enough room. */
    placement: { type: String as PropType<"top" | "bottom">, default: "top" },
    /** The host's on/off switch (a user setting): a boolean, or a function read when it would open. Default on. */
    enabled: { type: [Boolean, Function] as PropType<boolean | (() => boolean)>, default: true },
    /** When true, never open. */
    disabled: { type: Boolean, default: false },
  },
  setup(props, { slots }) {
    return (): VNode =>
      withTooltip(h("span", { class: "ra-tooltip-trigger", "data-ra-tooltip-trigger": "" }, slots.default?.()), {
        text: props.text,
        placement: props.placement,
        disabled: props.disabled,
        enabled: props.enabled,
      });
  },
});
