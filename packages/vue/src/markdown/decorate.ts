/**
 * Post-render touches on sanitised markdown HTML (callouts, code language labels, heading ids).
 * The DOM code is shared by every binding and lives in `@reactive-agents/ui-core`; re-exported here.
 */
export { decorateRendered } from "@reactive-agents/ui-core";
