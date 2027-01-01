import { useCallback, useEffect, useState } from "react"

import {
  Presence,
  PresenceConfig,
  PresenceHandle,
  PeerStateView,
  PresenceState,
} from "@automerge/automerge-repo/slim"

export type UsePresenceConfig<State extends PresenceState> =
  PresenceConfig<State> & {
    /**
     * Its Repo's backend must provide ephemeral messaging. Another object here
     * restarts presence, so memoize a handle you build yourself.
     */
    handle: PresenceHandle
  }

export type UsePresenceResult<State extends PresenceState> = {
  /**
   * Presence view of our peers.
   */
  peerStates: PeerStateView<State>
  /**
   * Our own presence state, as last set by `update` or the initial value.
   */
  localState: State | undefined
  /**
   * Update our presence state for the given channel and broadcast
   * it to our peers.
   *
   * @param channel
   * @param value
   */
  update: <Channel extends keyof State>(
    channel: Channel,
    value: State[Channel]
  ) => void
  /**
   * Resume presence broadcasting and listening to peer presence.
   *
   * Note that this only needs to be called after `stop` has been called:
   * usePresence starts running immediately.
   */
  start: (config?: Partial<PresenceConfig<State>>) => void
  /**
   * Stop broadcasting presence state and listening to peer presence.
   */
  stop: () => void
}

/**
 * This hook encapsulates ephemeral state communication for a specific doc
 * handle. It tracks caller-provided local state and broadcasts that state to
 * all peers. It sends periodic heartbeats when there are no state updates.
 *
 * It also tracks ephemeral state broadcast by peers and forces a re-render when
 * the state of a peer changes.
 *
 * It cleans up (stops sending heartbeats and processing ephemeral messages)
 * when it unmounts. When given another handle, it does the same for the last
 * one and starts afresh on the new one, from the current `initialState` and
 * options and with no peers. Options passed to `start` do not carry over, and
 * the new one starts even if `stop` was called on the last one.
 *
 * It is implemented using {@link Presence}.
 *
 * @param config - see {@link UsePresenceConfig}. Note that initialState only
 * determines the initial value for a handle. Updates to this param, heartbeatMs
 * or peerTtlMs have no effect until the handle changes.
 *
 * @returns see {@link UsePresenceResult}
 */
export function usePresence<State extends PresenceState>({
  handle,
  initialState,
  heartbeatMs,
  peerTtlMs,
}: UsePresenceConfig<State>): UsePresenceResult<State> {
  const [localState, setLocalState] = useState<State>(initialState)
  const [peerStates, setPeerStates] = useState(new PeerStateView<State>({}))
  // Don't re-render based on changes to the options: they are not expected to
  // change but may be passed in as object literals
  const newSession = () => ({
    handle,
    presence: new Presence<State>({ handle }),
    initialState,
    opts: { heartbeatMs, peerTtlMs },
  })
  const [session, setSession] = useState(newSession)
  if (session.handle !== handle) {
    setSession(newSession())
    setLocalState(initialState)
    setPeerStates(new PeerStateView<State>({}))
  }
  const { presence, opts: firstOpts } = session

  useEffect(() => {
    const { presence, initialState, opts } = session
    presence.start({ initialState, ...opts })
    presence.on("heartbeat", () => setPeerStates(presence.getPeerStates()))
    presence.on("snapshot", () => setPeerStates(presence.getPeerStates()))
    presence.on("update", () => setPeerStates(presence.getPeerStates()))
    presence.on("goodbye", () => setPeerStates(presence.getPeerStates()))
    presence.on("pruning", () => setPeerStates(presence.getPeerStates()))

    return () => {
      presence.stop()
      presence.removeAllListeners()
    }
  }, [session])

  const start = useCallback(
    (config?: Partial<PresenceConfig<State>>) => {
      // Fall back to the last state if not provided when restarting
      const initialState = config?.initialState ?? presence.getLocalState()
      const opts = {
        ...firstOpts,
        ...config,
        initialState,
      }
      presence.start(opts)
    },
    [presence, firstOpts]
  )
  const stop = useCallback(() => {
    presence.stop()
  }, [presence])

  const update = useCallback(
    <Channel extends keyof State>(channel: Channel, msg: State[Channel]) => {
      presence.broadcast(channel, msg)
      const updated = presence.getLocalState()
      setLocalState(updated)
    },
    [presence]
  )

  return {
    peerStates,
    localState,
    update,
    start,
    stop,
  }
}
