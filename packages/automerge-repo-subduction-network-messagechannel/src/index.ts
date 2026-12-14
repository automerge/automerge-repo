import type {
  NetworkAdapter,
  NetworkAdapterHost,
  Transport,
  TransportAudience,
} from "@automerge/automerge-repo-subduction/slim"
import { makeMessagePortTransport } from "@automerge/subduction/slim"

const handshakeTimeout = 10_000

/** One end of a dedicated MessageChannel. Both peers initiate the handshake. */
export class MessageChannelNetworkAdapter implements NetworkAdapter {
  readonly #ready = Promise.withResolvers<void>()
  #transport?: Transport
  #closing?: Promise<void>

  constructor(
    private readonly port: MessagePort,
    private readonly audience: TransportAudience = {
      serviceName: "automerge-repo-messagechannel",
    }
  ) {
    // Observing the handshake is optional.
    void this.#ready.promise.catch(() => {})
  }

  /** Wait for this port's authenticated Subduction connection. */
  async connected(): Promise<void> {
    await this.#ready.promise
    if (this.#closing) throw new Error("MessageChannel closed")
  }

  start({ dial }: NetworkAdapterHost): void {
    if (this.#transport || this.#closing)
      throw new Error("Adapter already started or closed")

    try {
      this.port.addEventListener("close", this.#onClose)
      this.port.addEventListener("messageerror", this.#onClose)
      this.port.addEventListener("message", this.#checkFrame)
      // The native transport sets onmessage, which starts the port.
      this.#transport = makeMessagePortTransport(this.port)
      const wire: Transport = {
        ...this.#transport,
        // The host may disconnect before reporting the handshake error.
        disconnect: () => this.#disconnect(),
      }
      // Subduction's simultaneous open lets both peers register a startup dial.
      // A port cannot be reopened. Register one attempt with no retries.
      const handle = dial(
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
        if (state === "connected") this.#ready.resolve()
        if (state === "closed")
          this.#fail(new Error(lastFailure ?? "MessageChannel closed"))
      })
    } catch (cause) {
      this.#fail(cause)
      throw cause
    }
  }

  #fail(cause: unknown) {
    this.#ready.reject(cause)
    void this.#disconnect()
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
    this.#ready.reject(new Error("MessageChannel closed"))
    return this.#disconnect()
  }

  #disconnect(): Promise<void> {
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
}
