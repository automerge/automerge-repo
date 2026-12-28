import { EventEmitter } from "eventemitter3"

import {
  PresenceConfig,
  PresenceHandle,
  PresenceInbound,
  PresenceEvents,
  PresenceMessage,
  PresenceMessageType,
  PresenceState,
} from "./types.js"
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_PEER_TTL_MS,
  PRESENCE_MESSAGE_MARKER,
} from "./constants.js"
import { PeerPresenceInfo } from "./PeerPresenceInfo.js"

/**
 * Presence encapsulates ephemeral state communication for a specific doc
 * handle. It tracks caller-provided local state and broadcasts that state to
 * all peers. It sends periodic heartbeats when there are no state updates.
 *
 * It also tracks ephemeral state broadcast by peers and emits events when peers
 * send ephemeral state updates (see {@link PresenceEvents}).
 *
 * Presence starts out in an inactive state. Call {@link start} and {@link stop}
 * to activate and deactivate it.
 */
export class Presence<
  State extends PresenceState,
> extends EventEmitter<PresenceEvents> {
  #handle: PresenceHandle
  #peers: PeerPresenceInfo<State>
  #localState: State
  #heartbeatMs?: number

  #handleEphemeralMessage: ((e: PresenceInbound) => void) | undefined

  #heartbeatInterval: ReturnType<typeof setInterval> | undefined
  #pruningInterval: ReturnType<typeof setInterval> | undefined
  #hellos: ReturnType<typeof setTimeout>[] = []

  #running = false

  /**
   * Create a new Presence to share ephemeral state with peers.
   *
   * @param config see {@link PresenceConfig}
   * @returns
   */
  constructor({ handle }: { handle: PresenceHandle }) {
    super()
    this.#handle = handle
    this.#peers = new PeerPresenceInfo<State>(DEFAULT_PEER_TTL_MS)
    this.#localState = {} as State
  }

  /**
   * Start listening to ephemeral messages on the handle, broadcast initial
   * state to peers, and start sending heartbeats.
   */
  start({ initialState, heartbeatMs, peerTtlMs }: PresenceConfig<State>) {
    if (this.#running) {
      return
    }
    this.#running = true

    this.#heartbeatMs = heartbeatMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.#peers = new PeerPresenceInfo<State>(peerTtlMs ?? DEFAULT_PEER_TTL_MS)
    this.#localState = initialState

    // N.B.: We can't use a regular member function here since member functions
    // of two distinct objects are identical, and we need to be able to stop
    // listening to the handle for just this Presence instance in stop()
    this.#handleEphemeralMessage = (e: PresenceInbound) => {
      const envelope = e.message as PresenceMessage

      if (
        typeof envelope !== "object" ||
        envelope === null ||
        !(PRESENCE_MESSAGE_MARKER in envelope)
      ) {
        return
      }

      const message = envelope[PRESENCE_MESSAGE_MARKER]
      // originId is claimed, so entries are kept per authenticated sender:
      // one sender cannot update or remove another's.
      const { senderId, originId } = e
      const source = { senderId, originId }

      if (!this.#peers.has(source)) {
        // A partial update can't restore channels we pruned. The sender may
        // still know us, so explicitly ask for its snapshot in our hello.
        this.#announce(message.type === "update")
      } else if (
        message.type === "snapshot" &&
        message.requestSnapshot === true &&
        this.#hellos.length === 0
      ) {
        // One pending announcement answers all requests. Never echo the flag.
        this.#announce()
      }

      switch (message.type) {
        case "heartbeat":
          this.#peers.markSeen(source)
          this.emit("heartbeat", { type: "heartbeat", senderId, originId })
          break
        case "goodbye":
          this.#peers.delete(source)
          this.emit("goodbye", { type: "goodbye", senderId, originId })
          break
        case "update":
          this.#peers.update({
            senderId,
            originId,
            value: { [message.channel]: message.value } as Partial<State>,
          })
          this.emit("update", {
            type: "update",
            senderId,
            originId,
            channel: message.channel,
            value: message.value,
          })
          break
        case "snapshot":
          this.#peers.update({
            senderId,
            originId,
            value: message.state as State,
          })
          this.emit("snapshot", {
            type: "snapshot",
            senderId,
            originId,
            state: message.state,
          })
          break
      }
    }
    this.#handle.on("ephemeral-message", this.#handleEphemeralMessage)

    this.#broadcastLocalState() // also starts heartbeats
    this.#startPruningPeers()
  }

  /**
   * Return a view of current peer states.
   */
  getPeerStates() {
    return this.#peers.states
  }

  /**
   * Return a view of current local state.
   */
  getLocalState() {
    return this.#localState
  }

  /**
   * Update state for the specific channel, and broadcast new state to all
   * peers.
   *
   * @param channel
   * @param value
   */
  broadcast<Channel extends keyof State>(
    channel: Channel,
    value: State[Channel]
  ) {
    this.#localState = Object.assign({}, this.#localState, {
      [channel]: value,
    })
    this.#broadcastChannelState(channel)
  }

  /**
   * Whether this Presence is currently active. See
   * {@link start} and {@link stop}.
   */
  get running() {
    return this.#running
  }

  /**
   * Stop this Presence: broadcast a "goodbye" message (when received, other
   * peers will immediately forget the sender), stop sending heartbeats, and
   * stop listening to ephemeral-messages broadcast from peers.
   *
   * This can be used with browser events like
   * {@link https://developer.mozilla.org/en-US/docs/Web/API/Window/pagehide_event | "pagehide"}
   * or
   * {@link https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event | "visibilitychange"}
   * to stop sending and receiving updates when not active.
   */
  stop() {
    if (!this.#running) {
      return
    }
    this.#hellos.forEach(timeoutId => {
      clearTimeout(timeoutId)
    })
    this.#hellos = []
    this.#handle.off("ephemeral-message", this.#handleEphemeralMessage)
    this.#stopHeartbeats()
    this.#stopPruningPeers()
    this.#send({ type: "goodbye" })
    this.#running = false
  }

  #announce(requestSnapshot = false) {
    // TODO: We currently need to wait for the peer to be ready, but waiting
    // some arbitrary amount of time is brittle
    const helloId = setTimeout(() => {
      this.#broadcastLocalState(requestSnapshot)
      this.#hellos = this.#hellos.filter(id => id !== helloId)
    }, 500)
    this.#hellos.push(helloId)
  }

  #broadcastLocalState(requestSnapshot = false) {
    this.#doBroadcast("snapshot", {
      state: this.#localState,
      ...(requestSnapshot && { requestSnapshot }),
    })
    this.#resetHeartbeats()
  }

  #broadcastChannelState<Channel extends keyof State>(channel: Channel) {
    const value = this.#localState[channel]
    this.#doBroadcast("update", { channel, value })
    this.#resetHeartbeats()
  }

  #resetHeartbeats() {
    // Reset heartbeats every time we broadcast a message to avoid sending
    // unnecessary heartbeats when there is plenty of actual update activity
    // happening.
    this.#stopHeartbeats()
    this.#startHeartbeats()
  }

  #doBroadcast(type: PresenceMessageType, extra?: Record<string, unknown>) {
    this.#send({
      type,
      ...extra,
    })
  }

  #send(message: Record<string, unknown>) {
    if (!this.#running) {
      return
    }
    this.#handle.broadcast({
      [PRESENCE_MESSAGE_MARKER]: message,
    })
  }

  #startHeartbeats() {
    if (this.#heartbeatInterval !== undefined) {
      return
    }
    this.#heartbeatInterval = setInterval(() => {
      this.#send({ type: "heartbeat" })
    }, this.#heartbeatMs)
  }

  #stopHeartbeats() {
    if (this.#heartbeatInterval === undefined) {
      return
    }
    clearInterval(this.#heartbeatInterval)
    this.#heartbeatInterval = undefined
  }

  #startPruningPeers() {
    if (this.#pruningInterval !== undefined) {
      return
    }
    // Pruning happens at the heartbeat frequency, not on a peer ttl frequency,
    // to minimize variance between peer expiration, since the heartbeat frequency
    // is expected to be several times higher.
    this.#pruningInterval = setInterval(() => {
      const pruned = this.#peers.prune()
      if (pruned.length > 0) {
        this.emit("pruning", { pruned })
      }
    }, this.#heartbeatMs)
  }

  #stopPruningPeers() {
    if (this.#pruningInterval === undefined) {
      return
    }
    clearInterval(this.#pruningInterval)
    this.#pruningInterval = undefined
  }
}
