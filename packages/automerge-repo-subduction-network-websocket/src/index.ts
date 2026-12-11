import type {
  NetworkAdapterHost,
  SubductionDial,
  SubductionNetworkAdapterInterface,
} from "@automerge/automerge-repo-subduction"
import { openTransport } from "./websocket.js"

export { WebSocketListenerAdapter } from "./listener.js"

export type SubductionWebSocketServer =
  | string
  | URL
  | { url: string | URL; serviceName?: string }
type DialHandle = ReturnType<SubductionDial>
export type WebSocketConnectionStatus = "idle" | DialHandle["status"]["state"]

export interface WebSocketNetworkAdapterOptions {
  /** Disable retries or override the native backoff policy. */
  retry?: false | { initialMs?: number; maxMs?: number; stableMs?: number }
  /** Time allowed for each open, handshake, and registration. Default: 10s. */
  connectTimeoutMilliseconds?: number
  /** Maximum lookup wait per startup or recovery window. Default: 10s; zero never waits. */
  settleAfterMilliseconds?: number
}

/** Supplies fresh WebSocket transports to one node-owned outbound dial. */
export class WebSocketNetworkAdapter implements SubductionNetworkAdapterInterface {
  readonly url: string
  readonly #options: Parameters<SubductionDial>[1]
  #handle?: DialHandle
  #status: WebSocketConnectionStatus = "idle"
  #error?: Error
  #closing?: Promise<void>
  readonly #listeners = new Set<(status: WebSocketConnectionStatus) => void>()

  constructor(
    server: SubductionWebSocketServer,
    options: WebSocketNetworkAdapterOptions = {}
  ) {
    const config =
      typeof server === "string" || server instanceof URL
        ? { url: server }
        : server
    const url = new URL(config.url)
    if (url.protocol !== "ws:" && url.protocol !== "wss:")
      throw new TypeError("Subduction servers must use ws: or wss:")
    this.url = url.href
    this.#options = {
      audience: { serviceName: config.serviceName ?? url.host },
      retry:
        options.retry === false
          ? undefined
          : {
              initialDelayMilliseconds: options.retry?.initialMs ?? 500,
              maxDelayMilliseconds: options.retry?.maxMs,
              healthyAfterMilliseconds: options.retry?.stableMs,
            },
      attemptTimeoutMilliseconds: options.connectTimeoutMilliseconds ?? 10_000,
      settleAfterMilliseconds: options.settleAfterMilliseconds ?? 10_000,
    }
  }

  get status(): WebSocketConnectionStatus {
    return this.#status
  }
  get error(): Error | undefined {
    return this.#error
  }

  subscribe(callback: (status: WebSocketConnectionStatus) => void): () => void {
    if (this.#status !== "closed") this.#listeners.add(callback)
    callback(this.#status)
    return () => {
      this.#listeners.delete(callback)
    }
  }

  /** Wait for authenticated registration, across retries. Never gates a lookup. */
  connected(): Promise<void> {
    if (this.#status === "connected") return Promise.resolve()
    if (this.#status === "closed")
      return Promise.reject(
        this.#error ?? new Error("Subduction connection closed")
      )
    return new Promise((resolve, reject) => {
      const listener = (state: WebSocketConnectionStatus) => {
        if (state !== "connected" && state !== "closed") return
        this.#listeners.delete(listener)
        if (state === "connected") resolve()
        else reject(this.#error ?? new Error("Subduction connection closed"))
      }
      this.#listeners.add(listener)
    })
  }

  /** End a current backoff early without interrupting an attempt or a live link. */
  retryNow(): void {
    this.#handle?.retryNow()
  }

  start({ dial }: NetworkAdapterHost): void {
    if (this.#closing || this.#handle || this.#status === "closed")
      throw new Error("Adapter already started or closed")
    this.#handle = dial(
      { connect: signal => openTransport(new URL(this.url), signal) },
      this.#options
    )
    this.#handle.subscribe(({ state, lastFailure }) => {
      this.#error =
        lastFailure === undefined ? undefined : new Error(lastFailure)
      this.#update(state)
    })
  }

  stop(): Promise<void> {
    return (this.#closing ??= Promise.resolve().then(async () => {
      await this.#handle?.close()
      this.#update("closed")
    }))
  }

  #update(state: WebSocketConnectionStatus): void {
    if (state === this.#status || this.#status === "closed") return
    this.#status = state
    for (const listener of [...this.#listeners]) {
      try {
        listener(state)
      } catch (cause) {
        console.error("Subduction connection subscriber failed", cause)
      }
    }
    if (state === "closed") this.#listeners.clear()
  }
}
