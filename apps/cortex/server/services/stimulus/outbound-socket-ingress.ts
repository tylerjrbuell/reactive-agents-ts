/**
 * Generic `OutboundSocketIngress` transport engine (WSS or SSE).
 *
 * Supports optional HTTP handshake (`handshakeUrl` + `handshakeUrlPath`) to
 * acquire a dynamic WSS URL, optional `ackTemplate` replies, `eventPath` /
 * `eventTypePath` extraction, and exponential-backoff reconnection.
 */
import { resolveDotPath } from "../triggers-eval.js";
import {
  makeDefaultSecretResolver,
  mintStimulusId,
  renderSimpleTemplate,
  scrubStimulusOutput,
  type FetchFn,
  type SecretResolver,
  type SocketIngressConfig,
  type Stimulus,
} from "./types.js";

/** Minimal WebSocket surface so tests can inject deterministic mock sockets. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

export interface OutboundSocketIngressOptions {
  readonly triggerId: string;
  readonly autonomicId: string;
  readonly config: SocketIngressConfig;
  readonly onStimulus: (stimulus: Stimulus) => void;
  readonly secretResolver?: SecretResolver | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchFn?: FetchFn | undefined;
  readonly socketFactory?: SocketFactory | undefined;
}

function defaultSocketFactory(url: string): SocketLike {
  const ws = new WebSocket(url);
  let openHandler: (() => void) | null = null;
  let messageHandler: ((event: { readonly data: unknown }) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  let errorHandler: ((event: unknown) => void) | null = null;
  return {
    send: (data: string) => { ws.send(data); },
    close: () => { ws.close(); },
    get onopen() { return openHandler; },
    set onopen(fn: (() => void) | null) { openHandler = fn; ws.onopen = fn ? () => fn() : null; },
    get onmessage() { return messageHandler; },
    set onmessage(fn: ((event: { readonly data: unknown }) => void) | null) { messageHandler = fn; ws.onmessage = fn ? (ev) => fn({ data: ev.data }) : null; },
    get onclose() { return closeHandler; },
    set onclose(fn: (() => void) | null) { closeHandler = fn; ws.onclose = fn ? () => fn() : null; },
    get onerror() { return errorHandler; },
    set onerror(fn: ((event: unknown) => void) | null) { errorHandler = fn; ws.onerror = fn ? (ev) => fn(ev) : null; },
  };
}

/** Generic outbound WSS/SSE listener emitting unified `Stimulus` envelopes. */
export class OutboundSocketIngress {
  private readonly secretResolver: SecretResolver;
  private readonly fetchFn: FetchFn;
  private readonly socketFactory: SocketFactory;
  private socket: SocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private stopped = false;
  private attempts = 0;

  constructor(private readonly opts: OutboundSocketIngressOptions) {
    this.secretResolver = opts.secretResolver ?? makeDefaultSecretResolver(opts.env);
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.socketFactory = opts.socketFactory ?? defaultSocketFactory;
  }

  /** Start the outbound socket/SSE connection with automatic reconnect. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.connectOnce();
  }

  /** Stop the listener, close active sockets, and cancel reconnect timers. */
  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.onerror = null;
      this.socket.onmessage = null;
      this.socket.close();
      this.socket = null;
    }
  }

  private async resolveConnectUrl(): Promise<string | null> {
    const cfg = this.opts.config;
    if (cfg.handshakeUrl?.trim()) {
      const headers = new Headers({ "content-type": "application/json" });
      if (cfg.authSecretRef) {
        const secret = this.secretResolver(cfg.authSecretRef);
        if (secret) {
          const headerName = cfg.authHeaderName?.trim() || "Authorization";
          const scheme = cfg.authScheme !== undefined ? cfg.authScheme.trim() : "Bearer";
          headers.set(headerName, scheme ? `${scheme} ${secret}` : secret);
        }
      }
      try {
        const res = await this.fetchFn(cfg.handshakeUrl.trim(), {
          method: cfg.handshakeMethod ?? "POST",
          headers,
        });
        if (!res.ok) return null;
        const json: unknown = await res.json();
        const urlVal = resolveDotPath(json, cfg.handshakeUrlPath?.trim() || "url");
        return typeof urlVal === "string" && urlVal.trim() ? urlVal.trim() : null;
      } catch {
        return null;
      }
    }
    return cfg.connectUrl?.trim() || null;
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    const url = await this.resolveConnectUrl();
    if (!url || this.stopped) {
      this.scheduleReconnect();
      return;
    }

    if (this.opts.config.mode === "sse") {
      await this.connectSse(url);
      return;
    }

    const sock = this.socketFactory(url);
    this.socket = sock;
    sock.onopen = () => {
      this.attempts = 0;
    };
    sock.onmessage = (ev) => {
      this.handleRawMessage(ev.data, sock);
    };
    sock.onerror = () => {
      /* close triggers reconnect */
    };
    sock.onclose = () => {
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    };
  }

  private async connectSse(url: string): Promise<void> {
    const ctrl = new AbortController();
    this.abortController = ctrl;
    const headers = new Headers({ Accept: "text/event-stream" });
    if (this.opts.config.authSecretRef) {
      const secret = this.secretResolver(this.opts.config.authSecretRef);
      if (secret) {
        const headerName = this.opts.config.authHeaderName?.trim() || "Authorization";
        const scheme = this.opts.config.authScheme !== undefined ? this.opts.config.authScheme.trim() : "Bearer";
        headers.set(headerName, scheme ? `${scheme} ${secret}` : secret);
      }
    }
    try {
      const res = await this.fetchFn(url, { method: "GET", headers, signal: ctrl.signal });
      if (!res.ok || !res.body) {
        this.scheduleReconnect();
        return;
      }
      this.attempts = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!this.stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("data:")) {
            this.handleRawMessage(line.slice(5).trim(), null);
          }
        }
      }
    } catch {
      /* reconnect unless stopped */
    }
    if (!this.stopped) this.scheduleReconnect();
  }

  private handleRawMessage(raw: unknown, sock: SocketLike | null): void {
    const text = typeof raw === "string" ? raw : String(raw ?? "");
    if (!text.trim()) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const frame = parsed as Record<string, unknown>;

    if (sock && this.opts.config.ackTemplate?.trim()) {
      const ack = renderSimpleTemplate(this.opts.config.ackTemplate.trim(), frame);
      sock.send(ack);
    }

    const extracted = this.opts.config.eventPath?.trim()
      ? resolveDotPath(frame, this.opts.config.eventPath.trim())
      : frame;
    if (extracted === undefined || extracted === null) return;

    const payload: Record<string, unknown> =
      typeof extracted === "object" && !Array.isArray(extracted)
        ? (extracted as Record<string, unknown>)
        : { value: extracted };

    const rawEventType = this.opts.config.eventTypePath?.trim()
      ? resolveDotPath(frame, this.opts.config.eventTypePath.trim())
      : undefined;
    const eventName =
      typeof rawEventType === "string" && rawEventType.trim()
        ? rawEventType.trim()
        : this.opts.config.eventName?.trim() || "socket.event";

    this.opts.onStimulus({
      id: mintStimulusId("sock"),
      triggerId: this.opts.triggerId,
      autonomicId: this.opts.autonomicId,
      transport: "socket",
      eventName,
      payload: scrubStimulusOutput(payload),
      receivedAt: Date.now(),
      tokensUsed: 0,
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const base = Math.max(10, this.opts.config.reconnectBaseMs ?? 1000);
    const max = Math.max(base, this.opts.config.reconnectMaxMs ?? 30_000);
    const delay = Math.min(max, base * Math.pow(2, this.attempts));
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, delay);
  }
}
