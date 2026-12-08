import { RepoId, PeerId } from "../types.js"
import { PRESENCE_MESSAGE_MARKER } from "./constants.js"

export type PresenceState = Record<string, any>

/** An ephemeral message as Presence receives it. */
export type PresenceInbound = {
  /** The peer that sent it, as the backend authenticated it; several Repos
   * may share one. */
  senderId: PeerId
  /** The Repo that sent it, telling one peer's Repos apart; claimed, not
   * authenticated. */
  originId: RepoId
  /** What the sender passed to `broadcast`. */
  message: unknown
}

/**
 * A handle with ephemeral messaging, as {@link Presence} needs. A backend
 * provides it with a handle extension; see `src/presence/README.md` for how
 * the handle must behave.
 */
export interface PresenceHandle {
  broadcast(message: unknown): void
  on(
    event: "ephemeral-message",
    fn: (payload: PresenceInbound) => void
  ): unknown
  off(
    event: "ephemeral-message",
    fn?: (payload: PresenceInbound) => void
  ): unknown
}

/**
 * Peer states, one per publishing Repo. A Repo is identified by its
 * authenticated {@link PeerState.senderId} together with its claimed
 * {@link PeerState.originId}, so one sender cannot affect another's entries.
 * Keys are opaque; build one with `peerStateKey`.
 */
export type PeerStatesValue<State extends PresenceState> = Record<
  string,
  PeerState<State>
>

export type PeerState<State extends PresenceState> = {
  /** The peer that sent this state, as authenticated by the backend; several Repos may share one. */
  senderId: PeerId
  /** The Repo this state was sent for; tells one peer's Repos apart. Not authenticated. */
  originId: RepoId
  lastActiveAt: number
  lastSeenAt: number
  value: State
}

type PresenceMessageUpdate = {
  type: "update"
  channel: string
  value: any
}

type PresenceMessageSnapshot = {
  type: "snapshot"
  state: any
}

type PresenceMessageHeartbeat = {
  type: "heartbeat"
}

type PresenceMessageGoodbye = {
  type: "goodbye"
}

export type PresenceMessage = {
  [PRESENCE_MESSAGE_MARKER]:
    | PresenceMessageUpdate
    | PresenceMessageSnapshot
    | PresenceMessageHeartbeat
    | PresenceMessageGoodbye
}

export type PresenceMessageType =
  PresenceMessage[typeof PRESENCE_MESSAGE_MARKER]["type"]

/** The Repo a presence message or entry came from: an authenticated sender
 * and the Repo it claims to publish for. */
export type PeerSource = { senderId: PeerId; originId: RepoId }

export type PresenceEventUpdate = PresenceMessageUpdate & PeerSource
export type PresenceEventSnapshot = PresenceMessageSnapshot & PeerSource
export type PresenceEventHeartbeat = PresenceMessageHeartbeat & PeerSource
export type PresenceEventGoodbye = PresenceMessageGoodbye & PeerSource
export type PresenceEventPruning = { pruned: PeerSource[] }

/**
 * Events emitted by Presence when ephemeral messages are received from peers.
 */
export type PresenceEvents = {
  /**
   * Handle a state update broadcast by a peer.
   */
  update: (e: PresenceEventUpdate) => void
  /**
   * Handle a full state snapshot broadcast by a peer.
   */
  snapshot: (e: PresenceEventSnapshot) => void
  /**
   * Handle a heartbeat broadcast by a peer.
   */
  heartbeat: (e: PresenceEventHeartbeat) => void
  /**
   * Handle a disconnection broadcast by a peer.
   */
  goodbye: (e: PresenceEventGoodbye) => void
  /**
   * Handle one or more peers being pruned
   */
  pruning: (e: PresenceEventPruning) => void
}

export type PresenceConfig<State extends PresenceState> = {
  /** The full initial state to broadcast to peers */
  initialState: State
  /** How frequently to send heartbeats (default {@link DEFAULT_HEARTBEAT_INTERVAL_MS}) */
  heartbeatMs?: number
  /** How long to wait until forgetting peers with no activity  (default {@link DEFAULT_PEER_TTL_MS}) */
  peerTtlMs?: number
}
