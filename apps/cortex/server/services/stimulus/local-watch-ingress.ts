/**
 * Generic `LocalWatchIngress` transport engine.
 *
 * Watches local filesystem paths using `node:fs` (`watch`), filters by optional
 * glob pattern, debounces rapid writes (`debounceMs`), and emits unified
 * `Stimulus` envelopes.
 */
import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import { mintStimulusId, type LocalWatchConfig, type Stimulus } from "./types.js";

export interface LocalWatchIngressOptions {
  readonly triggerId: string;
  readonly autonomicId: string;
  readonly config: LocalWatchConfig;
  readonly onStimulus: (stimulus: Stimulus) => void;
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .trim()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

function matchesGlob(filename: string, glob: string | undefined): boolean {
  if (!glob || !glob.trim()) return true;
  const normalized = filename.replace(/\\/g, "/");
  const re = globToRegex(glob);
  return re.test(normalized) || re.test(basename(normalized));
}

/** Debounced local filesystem watcher emitting unified `Stimulus` envelopes. */
export class LocalWatchIngress {
  private readonly watchers: FSWatcher[] = [];
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(private readonly opts: LocalWatchIngressOptions) {}

  /** Start watching all configured paths. */
  start(): void {
    this.stopped = false;
    const debounceMs = Math.max(10, this.opts.config.debounceMs ?? 300);
    const eventName = this.opts.config.eventName?.trim() || "local_watch.changed";

    for (const targetPath of this.opts.config.paths) {
      const trimmed = targetPath.trim();
      if (!trimmed || !existsSync(trimmed)) continue;
      try {
        const w = watch(trimmed, (eventType, filename) => {
          if (this.stopped) return;
          const rel = typeof filename === "string" ? filename : basename(trimmed);
          if (!matchesGlob(rel, this.opts.config.glob)) return;
          const fullPath = rel === basename(trimmed) && !trimmed.endsWith("/") ? trimmed : join(trimmed, rel);
          const key = `${trimmed}::${rel}`;
          const prev = this.timers.get(key);
          if (prev !== undefined) clearTimeout(prev);
          const timer = setTimeout(() => {
            this.timers.delete(key);
            if (this.stopped) return;
            this.opts.onStimulus({
              id: mintStimulusId("watch"),
              triggerId: this.opts.triggerId,
              autonomicId: this.opts.autonomicId,
              transport: "local_watch",
              eventName,
              itemId: fullPath,
              payload: {
                path: fullPath,
                watchRoot: trimmed,
                filename: rel,
                eventType: String(eventType),
              },
              receivedAt: Date.now(),
              tokensUsed: 0,
            });
          }, debounceMs);
          this.timers.set(key, timer);
        });
        this.watchers.push(w);
      } catch {
        /* ignore unwatcheable paths cleanly */
      }
    }
  }

  /** Stop all watchers and clear pending debounce timers. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        /* ignore close errors */
      }
    }
    this.watchers.length = 0;
  }
}
