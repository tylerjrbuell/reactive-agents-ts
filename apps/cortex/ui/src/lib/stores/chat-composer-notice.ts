/**
 * The chat composer's notice: one slim strip attached to the top of the composer (ChatComposer),
 * for feedback about the composer itself ("Draft replaced - Restore", "Prompt saved", "Applied
 * configuration"). These stay off the global toast stack so nothing covers the Send button. One
 * instance for the app; a newer notice replaces the older one.
 */
import { createComposerNotice } from "@reactive-agents/ui-core";

/** The chat composer's notice. */
export const composerNotice = createComposerNotice();
