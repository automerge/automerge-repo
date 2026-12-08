import { Encoder, decode } from "cbor-x"
import {
  BackendError,
  defineExtension,
  type SedimentreeSession,
} from "@automerge/automerge-repo/sedimentree"
import type {
  AutomergeKind,
  DocHandle,
  HandleKind,
  PeerId,
  RepoId,
  PresenceHandle,
  PresenceInbound,
} from "@automerge/automerge-repo/slim"

/** An ephemeral message on the wire, encoded as a CBOR map. Decoders ignore
 * other keys, so fields can be added later. */
export interface EphemeralEnvelope {
  /** The Repo it was published for; claimed, not verified. */
  readonly origin: RepoId
  /** The CBOR-encoded message. */
  readonly payload: Uint8Array
}

/** What the backend's `ephemeral` session events carry. */
export interface EphemeralInbound {
  readonly message: EphemeralEnvelope
  /** The peer Subduction authenticated as the sender. */
  readonly sender: PeerId
}

/** What the `ephemeral` extension needs of a session. */
export interface EphemeralSession extends SedimentreeSession {
  /** Publish to the peers subscribed to this session's document. */
  publishEphemeral(message: EphemeralEnvelope): Promise<void>
}

/**
 * Emitted when an ephemeral message is received for the document. `senderId`
 * is the peer Subduction authenticated; `originId` is the sending Repo's `id`.
 * `K` is the document's doc type's handles; Automerge's by default.
 */
export interface EphemeralMessagePayload<
  T = unknown,
  K extends HandleKind = AutomergeKind,
> extends PresenceInbound {
  handle: DocHandle<T, EphemeralSpec, K>
}

/** What the `ephemeral` extension adds to a handle. */
export interface EphemeralMembers {
  /**
   * Sends an arbitrary ephemeral message out to all reachable peers who would receive sync messages
   * from you. It has no guarantee of delivery, and is not persisted to the underlying automerge doc
   * in any way. It is sent from this Repo's peer on behalf of this Repo: receivers see the peer
   * Subduction authenticated as `senderId`, which several Repos (e.g. tabs sharing one signer)
   * may share, and this Repo's `id` as `originId`, which tells those Repos apart. Neither is a
   * user identifier. Messages are scoped to the whole document: a sub-handle's broadcasts reach
   * the root and every other handle of it.
   *
   * Throws if `message` cannot be CBOR-encoded (a function, a symbol, a circular object). Send
   * failures are logged, never thrown. Once the document is closed, it does nothing.
   */
  broadcast(message: unknown): void
}

/** The events the `ephemeral` extension emits on handles. */
export interface EphemeralEvents {
  /** Emitted with the handle as {@link EphemeralMessagePayload}. */
  "ephemeral-message": PresenceInbound
}

/** The `ephemeral` extension's types: the session it needs, what the backend
 * sends it, and what it adds to handles. */
export interface EphemeralSpec {
  session: EphemeralSession
  receives: { ephemeral: EphemeralInbound }
  members: EphemeralMembers
  events: EphemeralEvents
}

// Fails to compile if handles with this extension stop fitting Presence.
type Fits<Contract, _Handle extends Contract> = Contract
type _FitsPresence = Fits<PresenceHandle, DocHandle<unknown, EphemeralSpec>>

// Untagged byte strings keep the encoding identical with and without Node's Buffer.
const codec = new Encoder({ useRecords: false, tagUint8Array: false })
export const maxEphemeralBytes = 65536

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
}
function isEnvelope(value: unknown): value is EphemeralEnvelope {
  const message = value as EphemeralEnvelope | undefined
  return (
    typeof message === "object" &&
    message !== null &&
    !Array.isArray(message) &&
    text(message.origin) &&
    message.payload instanceof Uint8Array
  )
}
function invalid(message: string): BackendError {
  return new BackendError("extension", "invalid-record", message)
}
export function encodeEphemeral(message: EphemeralEnvelope): Uint8Array {
  if (!isEnvelope(message)) throw invalid("Invalid ephemeral envelope")
  const { origin, payload } = message
  const bytes = codec.encode({ origin, payload })
  if (bytes.byteLength > maxEphemeralBytes)
    throw invalid("Encoded ephemeral exceeds 65536 bytes")
  // A plain view: cbor-x returns a Buffer under Node.
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
/** Decoded metadata is frozen; the payload is a view of `bytes`. */
export function decodeEphemeral(
  bytes: Uint8Array
): EphemeralEnvelope | undefined {
  if (bytes.byteLength > maxEphemeralBytes) return
  try {
    const message: unknown = codec.decode(bytes)
    if (!isEnvelope(message)) return
    const { origin, payload } = message
    return Object.freeze({ origin, payload })
  } catch {
    return
  }
}

/**
 * Ephemeral messaging on every handle: `broadcast()` and the
 * `ephemeral-message` event, carried by Subduction's ephemeral topics.
 */
export const ephemeral = defineExtension<EphemeralSpec>({
  members: {
    broadcast(context, _handle, message) {
      // Encoded now, so later changes to `message` are not sent.
      const bytes = codec.encode(message)
      const payload = new Uint8Array(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength
      )
      const envelope: EphemeralEnvelope = { origin: context.repoId, payload }
      // Nowhere to send once the document is closed.
      const { session } = context
      if (!session) return
      // Best effort: failures are logged, never thrown.
      void (async () => {
        await session.publishEphemeral(envelope)
      })().catch(error =>
        context.log("ephemeral publication failed: %o", error)
      )
    },
  },
  receive: {
    ephemeral(context, { message, sender }) {
      // Subduction also delivers a peer's own publications back to it.
      if (message.origin === context.repoId) return
      let decoded: unknown
      try {
        decoded = decode(message.payload)
      } catch (error) {
        context.log("invalid ephemeral message: %o", error)
        return
      }
      context.emit("ephemeral-message", {
        senderId: sender,
        originId: message.origin,
        message: decoded,
      })
    },
  },
})
