import type * as N from "@automerge/subduction/slim"
import type { NetworkAdapter, NetworkAdapterHost } from "./NetworkAdapter.js"

/** One revocable host. Only resources introduced through this host are closed;
 * a peer can also have links through other adapters or one-off connections. */
export class AdapterRegistration implements NetworkAdapterHost {
  #host?: Omit<NetworkAdapterHost, "close">
  #onClose?: () => void
  #adapter?: NetworkAdapter
  #closing?: Promise<void>
  readonly #dials = new Set<N.DialHandle>()
  readonly #wires = new Set<N.Transport>()
  readonly #admissions = new Set<Promise<string>>()

  constructor(host: Omit<NetworkAdapterHost, "close">, onClose?: () => void) {
    this.#host = host
    this.#onClose = onClose
  }

  start(adapter: NetworkAdapter): void {
    adapter.start({
      dial: this.dial,
      accept: this.accept,
      close: () => {
        if (!this.active) return
        this.#onClose?.()
      },
    })
    this.#adapter = adapter // only successful starts get a matching stop
  }

  get active(): boolean {
    return this.#host !== undefined
  }

  dial: NetworkAdapterHost["dial"] = (opener, options) => {
    if (!this.#host) throw new Error("Network adapter removed")
    const handle = this.#host.dial(opener, options)
    this.#dials.add(handle)
    handle.subscribe(({ state }) => {
      if (state === "closed") this.#dials.delete(handle)
    })
    return handle
  }

  accept: NetworkAdapterHost["accept"] = async (wire, audience) => {
    const host = this.#host
    if (!host) {
      await wire.disconnect()
      throw new Error("Network adapter removed")
    }
    // Removal, failed authentication and the native link-loss path can race.
    // Share one disconnect and forget the wire when cleanup has completed.
    let closing: Promise<void> | undefined
    const owned: N.Transport = {
      sendBytes: bytes => wire.sendBytes(bytes),
      recvBytes: () => wire.recvBytes(),
      onDisconnect: listener => wire.onDisconnect(listener),
      disconnect: () =>
        (closing ??= Promise.resolve()
          .then(() => wire.disconnect())
          .finally(() => this.#wires.delete(owned))),
    }
    this.#wires.add(owned)
    const pending = host.accept(owned, audience).catch(async error => {
      // Native validation can reject before taking ownership.
      await owned.disconnect()
      throw error
    })
    this.#admissions.add(pending)
    try {
      return await pending
    } finally {
      this.#admissions.delete(pending)
    }
  }

  close(): Promise<void> {
    this.#host = undefined
    this.#onClose = undefined
    // Revoke synchronously, but let the current start/admission finish its
    // synchronous registration before taking the snapshot. Reentrant removals
    // share teardown, including when adapter.stop throws.
    return (this.#closing ??= Promise.resolve().then(async () => {
      const results = await Promise.allSettled([
        ...Array.from(this.#dials, async handle => handle.close()),
        ...Array.from(this.#wires, async wire => wire.disconnect()),
        Promise.allSettled(this.#admissions), // cancellation rejects handshakes
        Promise.resolve().then(() => this.#adapter?.stop()),
      ])
      this.#adapter = undefined
      this.#dials.clear()
      this.#wires.clear()
      const errors = results.flatMap(r =>
        r.status === "rejected" ? [r.reason] : []
      )
      if (errors.length)
        throw new AggregateError(errors, "Network adapter removal failed")
    }))
  }
}
