import type {
  NetworkAdapter,
  NetworkAdapterHost,
} from "@automerge/automerge-repo-subduction/slim"
import {
  listenWebSocket,
  type WebSocketListenerOptions,
} from "@automerge/subduction/slim"

/** Accept Subduction connections on a caller-owned WebSocket server. */
export class WebSocketListenerAdapter implements NetworkAdapter {
  #listener?: ReturnType<typeof listenWebSocket>
  #closing?: Promise<void>

  constructor(
    private readonly server: Parameters<typeof listenWebSocket>[1],
    private readonly options: WebSocketListenerOptions
  ) {}

  start({ accept }: NetworkAdapterHost): void {
    if (this.#listener || this.#closing)
      throw new Error("Adapter already started or closed")
    this.#listener = listenWebSocket(
      { acceptTransport: accept },
      this.server,
      this.options
    )
  }

  stop(): Promise<void> {
    return (this.#closing ??= this.#listener?.close() ?? Promise.resolve())
  }
}
