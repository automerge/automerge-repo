import type { AnyDocType, Signing, SignedRequest } from "./DocType.js"
import type {
  SedimentreeBackend,
  SedimentreeId,
  Signer,
} from "./sedimentree/index.js"

/** Bind a document type to its backend's signer, without giving it the key. */
export class Attestation {
  static for(
    backend: SedimentreeBackend,
    type: AnyDocType,
    id?: SedimentreeId
  ) {
    const signer = backend.signer?.(id)
    if (!signer) return
    if (!type.signing)
      throw new Error(`Document type ${type.scheme} does not support signing`)
    return new Attestation(signer, type.signing)
  }

  readonly verifyingKey: Uint8Array

  private constructor(
    private signer: Signer,
    readonly signing: Signing<any>
  ) {
    this.verifyingKey = signer.verifyingKey()
    if (this.verifyingKey.length !== 32)
      throw new Error("Expected a 32-byte Ed25519 verifying key")
  }

  /** A new document has no session yet. Its first records must already
   * include their proofs when the backend allocates the ID. */
  async initial(state: unknown): Promise<unknown> {
    const signatures = await this.sign(state)
    if (signatures.length) {
      const result = this.signing.insert(state, signatures)
      if (result.error) throw result.error
      state = result.state
    }
    this.requirePublished(state)
    return state
  }

  sign(state: unknown): Promise<SignedRequest[]> {
    return Promise.all(
      this.signing.requests(state).map(async ({ message }) => ({
        message,
        signature: await this.signer.sign(message),
      }))
    )
  }

  requirePublished(state: unknown): void {
    if (this.signing.hasUnpublishedChanges(state))
      throw new Error("Document still has unpublished changes after signing")
  }
}
