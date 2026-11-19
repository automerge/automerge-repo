import {
  mintDocumentId,
  sedimentreeId,
  type CommitId,
  type SedimentreeId,
} from "./ids.js"
import type { RecordBatch } from "./records.js"
import type {
  AnyHandleExtension,
  ExtensionEvent,
  HandleExtensionSpec,
} from "./extension.js"

/**
 * An interface for storing and syncing sedimentrees. `X` is the spec of its
 * handle extensions, worked out from the list; a backend need not state it.
 */
export interface SedimentreeBackend<X extends HandleExtensionSpec = {}> {
  create(
    initialRecords: RecordBatch,
    options?: { documentId?: SedimentreeId }
  ): Promise<SedimentreeId>

  open(id: SedimentreeId): SedimentreeSession

  store(id: SedimentreeId, batch: RecordBatch): Promise<void>

  flush(ids?: readonly SedimentreeId[]): Promise<void>

  deleteLocal(id: SedimentreeId): Promise<void>

  close(): Promise<void>

  /**
   * The signer for `id`, or the default signer if `id` is omitted. Unknown
   * IDs get the default. Undefined if the backend has none.
   */
  signer?(id?: SedimentreeId): Signer | undefined

  readonly handleExtensions?: HandleExtensions<X>
}

/** Signs as a peer with an Ed25519 key. */
export interface Signer {
  /** The 64-byte Ed25519 signature of `message`. */
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>
  /** The 32-byte Ed25519 verifying (public) key. */
  verifyingKey(): Uint8Array
}

/**
 * The extensions a backend lists, `X` being the intersection of their specs;
 * made with {@link provides}.
 */
export type HandleExtensions<X = {}> = readonly AnyHandleExtension[] & {
  /** Type only: never set. */
  readonly "~spec"?: X
}

export interface SedimentreeSession {
  readonly events: AsyncIterable<SedimentreeEvent | ExtensionEvent>

  /**
   * The consumer has verified its initial load; the backend may stop work done
   * only for readiness. Likely to change
   *
   * @experimental
   */
  markReady(): void

  close(): Promise<void>
}

export type BackendOperation =
  | "create"
  | "open"
  | "store"
  | "flush"
  | "delete"
  | "synchronize"
  | "extension"
  | "close"

export class BackendError extends Error {
  constructor(
    readonly operation: BackendOperation,
    readonly code:
      | "closed"
      | "deleted"
      | "invalid-id"
      | "invalid-record"
      | "conflict"
      | "unsupported"
      | "io",
    message: string,
    readonly retryable = false,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = "BackendError"
  }
}

export function backendId(
  operation: BackendOperation,
  value: string | Uint8Array
): SedimentreeId {
  try {
    return sedimentreeId(value)
  } catch (cause) {
    throw new BackendError(
      operation,
      "invalid-id",
      cause instanceof Error ? cause.message : String(cause),
      false,
      { cause }
    )
  }
}

export type MintDocumentId = (
  initialRecords: RecordBatch
) => Uint8Array | Promise<Uint8Array>

export async function mintBackendId(
  initialRecords: RecordBatch,
  mint?: MintDocumentId
): Promise<SedimentreeId> {
  if (!mint) return mintDocumentId()
  let minted: Uint8Array
  try {
    minted = await mint(initialRecords)
  } catch (cause) {
    throw new BackendError(
      "create",
      "invalid-id",
      "Minting a document ID failed",
      false,
      { cause }
    )
  }
  return backendId("create", minted)
}

/** Identifies a peer or Repo. */
export interface BackendIdentity {
  readonly kind: string
  readonly id: string
  readonly path: readonly string[]
}

/** Current document-sync state of a connected peer, not ongoing equality. */
export type PeerSyncState = "syncing" | "synced" | "unavailable" | "excluded"

export interface PeerState {
  readonly peer: BackendIdentity
  readonly state: PeerSyncState
}

/** A session event. A backend with handle extensions unions its own
 * `extension` event types with this; see {@link ExtensionEvent}. */
export type SedimentreeEvent =
  /** `initial` records form the local load; `live` records follow. */
  | {
      readonly type: "records"
      readonly sequence: number
      readonly phase: "initial" | "live"
      readonly records: RecordBatch
    }
  /** End of the initial local load, independent of network progress. */
  | {
      readonly type: "local-load-complete"
      /** Whether the initial load delivered any records. */
      readonly found: boolean
    }
  /** Complete replacement snapshot for this document. Report a peer as
   * `syncing` before its first round's records arrive. Accepted records and
   * any recovery replay precede the transition to `synced`. A synced peer
   * may have supplied no history; later rounds need not change its status. */
  | {
      readonly type: "peer-states"
      readonly sequence: number
      readonly peers: readonly PeerState[]
    }
  /** Current lookup progress, independent of the initial local scan.
   * `searching` means the backend is pursuing work that may supply history.
   * `idle` means it has no more such work pending; accepted records from
   * completed work precede it. The watch remains live and may search again. */
  | { readonly type: "lookup-progress"; readonly state: "searching" | "idle" }
  | {
      readonly type: "remote-heads"
      readonly sequence: number
      readonly remote: BackendIdentity
      readonly heads: readonly CommitId[]
    }
  /** A nonretryable failure ends the stream. */
  | {
      readonly type: "failure"
      readonly sequence: number
      readonly error: BackendError
    }
  /** Ends the stream. */
  | { readonly type: "deleted"; readonly sequence: number }
