import type { Attestation } from "./Attestation.js"
import type { DocumentState } from "./DocumentState.js"

/**
 * One signing batch at a time. Edits before a batch starts share its
 * snapshot; edits while it is in flight schedule another one. Only owned
 * messages cross the await, never a document snapshot.
 *
 * A flush must wait for submission, NOT durability: the backend may need
 * flush itself to settle a store. Change promises wait for both.
 */
export class SignedWrites {
  submitted: Promise<void> = Promise.resolve()
  #queued?: { stores: Promise<void>[]; durable: Promise<void> }

  constructor(
    private state: DocumentState,
    private attestation: Attestation
  ) {}

  enqueue(stored: Promise<void>): Promise<void> {
    if (!this.#queued) {
      const stores: Promise<void>[] = []
      this.submitted = this.submitted
        .then(() => this.#publish(stores))
        .catch(error => {
          if (!this.state.deleted) this.state.writeFailure ??= { error }
          throw error
        })
      const durable = this.submitted.then(async () => {
        await Promise.all(stores)
      })
      this.#queued = { stores, durable }
    }
    // A local merge can already have submitted published records and the
    // store may reject before signing completes.
    void stored.catch(() => {})
    this.#queued.stores.push(stored)
    return this.#queued.durable
  }

  async #publish(stores: Promise<void>[]): Promise<void> {
    this.#queued = undefined
    const { state, attestation } = this
    if (state.deleted) throw new Error("Document is deleted")
    if (state.writeFailure) throw state.writeFailure.error
    const signatures = await attestation.sign(state.current)
    if (signatures.length)
      stores.push(state.insertSignatures(attestation.signing, signatures))
    // Later edits may still be drafts. Check once the last batch settles.
    if (!this.#queued) attestation.requirePublished(state.current)
  }
}
