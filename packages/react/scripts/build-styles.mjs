// Emits dist/styles.css: the shared --ra-* token sheet (the one source, owned by the Svelte
// package so there is a single copy of every token) followed by the React block rules.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const tokens = readFileSync(join(root, "..", "svelte", "src", "components", "styles.css"), "utf8");
const blocks = readFileSync(join(root, "src", "components.css"), "utf8");
mkdirSync(join(root, "dist"), { recursive: true });
writeFileSync(join(root, "dist", "styles.css"), `${tokens}\n${blocks}`);
