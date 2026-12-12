import { RepoId, PeerId } from "../types.js"
import { PeerStateView, peerStateKey } from "./PeerStateView.js"
import { PeerSource, PresenceState } from "./types.js"

export class PeerPresenceInfo<State extends PresenceState> {
  #peerStates = new PeerStateView<State>({})

  /**
   * Build a new peer presence state.
   *
   * @param ttl in milliseconds - peers with no activity within this timeframe
   * are forgotten when {@link prune} is called.
   */
  constructor(readonly ttl: number) {}

  has(source: PeerSource) {
    return peerStateKey(source) in this.#peerStates.value
  }

  /**
   * Record that we've seen the given peer recently.
   *
   * @param source
   */
  markSeen(source: PeerSource) {
    const key = peerStateKey(source)
    if (!(key in this.#peerStates.value)) {
      // Ignore heartbeats from peers we have not seen before: they will send a snapshot
      return
    }
    this.#peerStates = new PeerStateView<State>({
      ...this.#peerStates.value,
      [key]: {
        ...this.#peerStates.value[key],
        lastSeenAt: Date.now(),
      },
    })
  }

  /**
   * Record a state update for the given peer. Note that existing state is not
   * overwritten.
   *
   * @param senderId
   * @param originId
   * @param value
   */
  update({
    senderId,
    originId,
    value,
  }: {
    senderId: PeerId
    originId: RepoId
    value: Partial<State>
  }) {
    const key = peerStateKey({ senderId, originId })
    const peerState = this.#peerStates.value[key]
    const existingState = peerState?.value ?? ({} as State)
    const now = Date.now()
    this.#peerStates = new PeerStateView<State>({
      ...this.#peerStates.value,
      [key]: {
        senderId,
        originId,
        lastSeenAt: now,
        lastActiveAt: now,
        value: {
          ...existingState,
          ...value,
        },
      },
    })
  }

  /**
   * Forget the given peer.
   *
   * @param source
   */
  delete(source: PeerSource) {
    const key = peerStateKey(source)
    this.#peerStates = new PeerStateView<State>(
      Object.fromEntries(
        Object.entries(this.#peerStates.value).filter(([existingKey]) => {
          return existingKey !== key
        })
      )
    )
  }

  /**
   * Prune all peers that have not been seen since the configured ttl has
   * elapsed.
   */
  prune() {
    const threshold = Date.now() - this.ttl
    const pruned: PeerSource[] = []
    this.#peerStates = new PeerStateView<State>(
      Object.fromEntries(
        Object.entries(this.#peerStates.value).filter(([, state]) => {
          const keep = state.lastSeenAt >= threshold
          if (!keep) {
            pruned.push({ senderId: state.senderId, originId: state.originId })
          }
          return keep
        })
      )
    )
    return pruned
  }

  /**
   * Get a snapshot of the current peer states
   */
  get states() {
    return this.#peerStates
  }
}
