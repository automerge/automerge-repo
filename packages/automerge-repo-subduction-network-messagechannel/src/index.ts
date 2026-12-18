import type {
  NetworkAdapter,
  NetworkAdapterHost,
  Transport,
  TransportAudience,
} from "@automerge/automerge-repo-subduction/slim"
import { makeMessagePortTransport } from "@automerge/subduction/slim"

const handshakeTimeout = 10_000

export type MessageChannelConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "closed"

/**
 * One end of a dedicated `MessageChannel`. Both peers initiate the handshake.
 *
 * The supplied `MessagePort` must be dedicated exclusively to Subduction: any
 * non-`ArrayBuffer` message (including `null`, which signals graceful shutdown)
 * immediately disconnects the adapter.
 *
 * Once the connection ends permanently (remote disconnect, handshake failure,
 * or `stop()`), the adapter notifies its backend host so its registration is
 * removed automatically.
 */
export class MessageChannelNetworkAdapter implements NetworkAdapter {
  #host?: NetworkAdapterHost
  #transport?: Transport
  #status: MessageChannelConnectionStatus = "idle"
  #error?: Error
  #closing?: Promise<void>
  readonly #listeners = new Set<
    (status: MessageChannelConnectionStatus) => void
  >()

  constructor(
    private readonly port: MessagePort,
    private readonly audience: TransportAudience = {
      serviceName: "automerge-repo-messagechannel",
    }
  ) {}

  get status(): MessageChannelConnectionStatus {
    return this.#status
  }

  get error(): Error | undefined {
    return this.#error
  }

  subscribe(
    callback: (status: MessageChannelConnectionStatus) => void
  ): () => void {
    if (this.#status !== "closed") this.#listeners.add(callback)
    callback(this.#status)
    return () => {
      this.#listeners.delete(callback)
    }
  }

  /** Wait for this port's authenticated Subduction connection. */
  connected(): Promise<void> {
    if (this.#status === "connected") return Promise.resolve()
    if (this.#status === "closed")
      return Promise.reject(this.#error ?? new Error("MessageChannel closed"))
    return new Promise((resolve, reject) => {
      const listener = (state: MessageChannelConnectionStatus) => {
        if (state !== "connected" && state !== "closed") return
        this.#listeners.delete(listener)
        if (state === "connected") resolve()
        else reject(this.#error ?? new Error("MessageChannel closed"))
      }
      this.#listeners.add(listener)
    })
  }

  /** Resolves once this port has permanently closed or disconnected. */
  disconnected(): Promise<void> {
    if (this.#status === "closed") return Promise.resolve()
    return new Promise(resolve => {
      const listener = (state: MessageChannelConnectionStatus) => {
        if (state !== "closed") return
        this.#listeners.delete(listener)
        resolve()
      }
      this.#listeners.add(listener)
    })
  }

  start(host: NetworkAdapterHost): void {
    if (this.#transport || this.#closing || this.#status === "closed")
      throw new Error("Adapter already started or closed")

    this.#host = host
    try {
      this.port.addEventListener("close", this.#onClose)
      this.port.addEventListener("messageerror", this.#onClose)
      this.port.addEventListener("message", this.#checkFrame)
      // The native transport sets onmessage, which starts the port.
      this.#transport = makeMessagePortTransport(this.port)
      const wire: Transport = {
        ...this.#transport,
        // The host may disconnect before reporting the handshake error; let
        // handle.subscribe report the failure and close the adapter.
        disconnect: () => this.#closeTransport(),
      }
      // Subduction's simultaneous open lets both peers register a startup dial.
      // A port cannot be reopened. Register one attempt with no retries.
      const handle = host.dial(
        {
          async connect(signal) {
            signal.throwIfAborted()
            return wire
          },
        },
        {
          audience: this.audience,
          attemptTimeoutMilliseconds: handshakeTimeout,
          settleAfterMilliseconds: handshakeTimeout,
        }
      )
      handle.subscribe(({ state, lastFailure }) => {
        if (state === "connected") {
          this.#update("connected")
        } else if (state === "closed") {
          this.#close(
            lastFailure !== undefined ? new Error(lastFailure) : undefined
          )
          void this.#closeTransport()
        } else {
          this.#update("connecting")
        }
      })
    } catch (cause) {
      this.#close(cause)
      void this.#closeTransport()
      throw cause
    }
  }

  #onClose = () => {
    void this.stop()
  }

  // Only binary frames belong to Subduction. A null frame signals graceful
  // shutdown even on browsers that don't dispatch MessagePort's close event.
  #checkFrame = (event: MessageEvent) => {
    if (event.data instanceof ArrayBuffer) return
    event.stopImmediatePropagation()
    void this.stop()
  }

  stop(): Promise<void> {
    this.#close()
    return this.#closeTransport()
  }

  #close(cause?: unknown): void {
    if (this.#status === "closed") return
    if (cause !== undefined && !this.#error) {
      this.#error =
        cause instanceof Error
          ? cause
          : typeof cause === "string"
            ? new Error(cause)
            : new Error("MessageChannel closed", { cause })
    }
    const host = this.#host
    this.#host = undefined
    this.#update("closed")
    host?.close?.()
  }

  #closeTransport(): Promise<void> {
    if (this.#closing) return this.#closing
    this.port.removeEventListener("close", this.#onClose)
    this.port.removeEventListener("messageerror", this.#onClose)
    this.port.removeEventListener("message", this.#checkFrame)
    this.port.postMessage(null)
    const transport = this.#transport
    this.#transport = undefined
    if (!transport) this.port.close()
    return (this.#closing = transport?.disconnect() ?? Promise.resolve())
  }

  #update(state: MessageChannelConnectionStatus): void {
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
