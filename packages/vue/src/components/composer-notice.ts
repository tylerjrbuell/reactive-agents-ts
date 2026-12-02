/**
 * `ComposerNotice`: the slim strip for feedback about the composer (Draft replaced - Restore).
 */
import { defineComponent, h, type PropType, type VNode } from "vue";
import type { ComposerNoticeState, ComposerNoticeStore, IconRegistry } from "@reactive-agents/ui-core";
import { RaButton, RaIcon } from "./primitives.js";
import { useStoreRef } from "./utils.js";

/**
 * A slim notice strip for the composer: one message, an optional action button (Restore, Undo),
 * and a dismiss button. Feed it a `notice` from `createComposerNotice()` (`@reactive-agents/ui-core`);
 * it renders nothing while the notice is empty. Place it where the composer is (the consumer decides
 * how it attaches, for example absolutely above the text box with a class on the component), so
 * feedback about the composer never lands in the global toast stack where it could cover Send.
 * Announced politely (`role="status"`); the action is a real button, reachable by keyboard. No
 * animation under reduced motion.
 *
 * Customize: `--ra-*` variables; `dismissLabel`; the `icons` registry; `data-ra-composer-notice`
 * and `data-ra-notice-action` hooks.
 */
export const ComposerNotice = defineComponent({
  name: "RaComposerNotice",
  props: {
    /** The notice to render (from ui-core `createComposerNotice()`). */
    notice: { type: Object as PropType<ComposerNoticeStore>, required: true },
    /** Accessible name of the dismiss button. */
    dismissLabel: { type: String, default: "Dismiss" },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  setup(props) {
    // Seeded from the current notice so a server render (where hooks do not run) shows it too.
    const current = useStoreRef<ComposerNoticeState | null>(() => props.notice, props.notice.get());
    return (): VNode | null => {
      const n = current.value;
      if (!n) return null;
      return h("div", { class: "ra-notice", role: "status", "data-ra-composer-notice": "" }, [
        h("span", { class: "ra-notice-msg" }, n.message),
        n.action ? h(RaButton, { variant: "primary", "data-ra-notice-action": "", onClick: () => props.notice.runAction(n.id) }, () => n.action?.label) : null,
        h("button", { type: "button", class: "ra-notice-x", "aria-label": props.dismissLabel, onClick: () => props.notice.dismiss(n.id) }, [
          h(RaIcon, { name: "x", size: 14, icons: props.icons }),
        ]),
      ]);
    };
  },
});
