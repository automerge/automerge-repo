import type * as N from "@automerge/subduction/slim"

/** Scoped to one adapter registration. Removal closes all its dials and
 * disconnects all wires handed to accept, including pending handshakes. */
export interface NetworkAdapterHost {
  /** Throws if this registration is no longer active. */
  dial: N.Subduction["dial"]
  /** Takes ownership of a fresh inbound wire immediately. After removal,
   * disconnects the offered wire and rejects. */
  accept: N.Subduction["acceptTransport"]
  /** Signal that a one-shot adapter has permanently ended so the backend
   * removes its registration automatically. No-op once already removed. */
  close?: () => void
}
export type SubductionDial = NetworkAdapterHost["dial"]

export interface NetworkAdapter {
  /** Register startup dials and attach listeners before returning; the backend
   * does not await start. Listeners pass each arriving wire to accept.
   * If start throws, undo any partial adapter-local setup: the backend only stops adapters
   * that started successfully. */
  start(host: NetworkAdapterHost): void

  /** Detach listeners and release adapter-local resources. The backend
   * closes this registration's network resources concurrently with stop. */
  stop(): Promise<void>
}
