import { Encoder } from "cbor-x"
import {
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

/** An ephemeral message, encoded on the wire as one CBOR map. Decoders
 * ignore other keys, so fields can be added later. */
export interface EphemeralEnvelope {
  /** The Repo it was published for; claimed, not verified. */
  readonly origin: RepoId
  /** What the sender passed to `broadcast`. */
  readonly message: unknown
}

/** What the backend's `ephemeral` session events carry: an encoded
 * {@link EphemeralEnvelope}, undecoded. */
export interface EphemeralInbound {
  /** The peer Subduction authenticated as the sender. */
  readonly sender: PeerId
  readonly bytes: Uint8Array
}

/** What the `ephemeral` extension needs of a session. */
export interface EphemeralSession extends SedimentreeSession {
  /** Publish an encoded {@link EphemeralEnvelope} to the peers subscribed to
   * this session's document. Rejects if it exceeds 64 KiB. `bytes` may be
   * reused once this returns. */
  publishEphemeral(bytes: Uint8Array): Promise<void>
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
/** The largest encoded envelope Subduction will publish. */
export const maxEphemeralBytes = 65536

function isEnvelope(value: unknown): value is EphemeralEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const { origin } = value as { origin?: unknown }
  return typeof origin === "string" && origin.length > 0 && "message" in value
}
/** Encode an envelope; throws if its message cannot be CBOR-encoded. Size is
 * checked by the session on publish. */
export function encodeEphemeral({
  origin,
  message,
}: EphemeralEnvelope): Uint8Array {
  const bytes = codec.encode({ origin, message })
  // A plain view: cbor-x returns a Buffer under Node.
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
/** Decode an envelope, or `undefined` if `bytes` is not one. */
export function decodeEphemeral(
  bytes: Uint8Array
): EphemeralEnvelope | undefined {
  if (bytes.byteLength > maxEphemeralBytes) return
  try {
    const value: unknown = codec.decode(bytes)
    if (!isEnvelope(value)) return
    return { origin: value.origin, message: value.message }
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
      const bytes = encodeEphemeral({ origin: context.repoId, message })
      // Nowhere to send once the document is closed.
      const { session } = context
      if (!session) return
      // Best effort: failures are logged, never thrown.
      void (async () => {
        await session.publishEphemeral(bytes)
      })().catch(error =>
        context.log("ephemeral publication failed: %o", error)
      )
    },
  },
  receive: {
    ephemeral(context, { sender, bytes }) {
      const envelope = decodeEphemeral(bytes)
      if (!envelope) {
        context.log("invalid ephemeral message from %s", sender)
        return
      }
      // Subduction also delivers a peer's own publications back to it.
      if (envelope.origin === context.repoId) return
      context.emit("ephemeral-message", {
        senderId: sender,
        originId: envelope.origin,
        message: envelope.message,
      })
    },
  },
})
