import type { Action } from "svelte/action";

/**
 * Move `node` under `target`, keeping keyboard focus. Re-parenting a node blurs the
 * element focused inside it, so an overlay that focused its first control before the
 * move (the kit Overlay does, in its mount effect) would leave focus on `<body>`; this
 * puts focus back on that element after the move.
 */
function moveKeepingFocus(node: HTMLElement, target: HTMLElement): void {
  const active = document.activeElement;
  const held = active instanceof HTMLElement && node.contains(active) ? active : null;
  target.appendChild(node);
  held?.focus();
}

/**
 * Reparents the node to `target` (default `document.body`) so `position: fixed`
 * is viewport-relative. Required when ancestors use `backdrop-filter` or
 * `transform`, which create a containing block and break fixed tooltips.
 * Focus inside the node survives the move.
 */
export const portal: Action<HTMLElement, HTMLElement | undefined> = (node, target) => {
  if (typeof document === "undefined" || target === undefined) {
    return { destroy() {} };
  }
  moveKeepingFocus(node, target);
  return {
    update(newTarget) {
      if (typeof document === "undefined" || newTarget === undefined) return;
      if (node.parentNode !== newTarget) moveKeepingFocus(node, newTarget);
    },
    destroy() {
      node.remove();
    },
  };
};
