/** Optional runtime endpoint override injected by desktop shells (Tauri / Electron / embedded). */
export interface CortexRuntimeConfig {
  readonly apiBase?: string;
  readonly wsBase?: string;
}

/** Browser: current origin (dev proxy). SSR fallback: Cortex default port. */
interface BrowserGlobal {
  location?: { protocol: string; host: string };
  __CORTEX_CONFIG__?: CortexRuntimeConfig;
}
const browserGlobal = globalThis as BrowserGlobal;
const runtimeConfig = browserGlobal.__CORTEX_CONFIG__;
const browserLocation = browserGlobal.location;

const trimTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

export const CORTEX_SERVER_URL = runtimeConfig?.apiBase
  ? trimTrailingSlash(runtimeConfig.apiBase)
  : browserLocation?.host
    ? `${browserLocation.protocol}//${browserLocation.host}`
    : "http://localhost:4321";

export const WS_BASE = runtimeConfig?.wsBase
  ? trimTrailingSlash(runtimeConfig.wsBase)
  : browserLocation?.host
    ? `${browserLocation.protocol === "https:" ? "wss" : "ws"}://${browserLocation.host}`
    : "ws://localhost:4321";

export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const;
