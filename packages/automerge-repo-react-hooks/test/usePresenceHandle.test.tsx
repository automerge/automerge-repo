import {
  Presence,
  peerStateKey,
  type PeerId,
  type PresenceHandle,
  type PresenceInbound,
  type RepoId,
} from "@automerge/automerge-repo"
import { act, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { usePresence } from "../src/usePresence"

type State = { cursor: number }

/** Stands in for a handle with ephemeral messaging. */
class FakePresenceHandle implements PresenceHandle {
  readonly sent: unknown[] = []
  readonly listeners = new Set<(payload: PresenceInbound) => void>()

  broadcast(message: unknown) {
    this.sent.push((message as { __presence: unknown }).__presence)
  }

  on(_event: "ephemeral-message", fn: (payload: PresenceInbound) => void) {
    this.listeners.add(fn)
  }

  off(_event: "ephemeral-message", fn?: (payload: PresenceInbound) => void) {
    if (fn) this.listeners.delete(fn)
    else this.listeners.clear()
  }

  receiveSnapshot(peer: string, state: State) {
    for (const fn of [...this.listeners])
      fn({
        senderId: peer as PeerId,
        originId: peer as RepoId,
        message: { __presence: { type: "snapshot", state } },
      })
  }
}

const keyOf = (peer: string) =>
  peerStateKey({ senderId: peer as PeerId, originId: peer as RepoId })

function setup({ reactStrictMode = false } = {}) {
  const first = new FakePresenceHandle()
  const second = new FakePresenceHandle()
  const hook = renderHook(
    (props: { handle: PresenceHandle; cursor: number; heartbeatMs?: number }) =>
      usePresence<State>({
        handle: props.handle,
        initialState: { cursor: props.cursor },
        heartbeatMs: props.heartbeatMs,
      }),
    { initialProps: { handle: first, cursor: 0 }, reactStrictMode }
  )
  return { first, second, ...hook }
}

describe("usePresence given another handle", () => {
  it("leaves the last document and announces itself on the new one", () => {
    const { first, second, rerender, unmount } = setup()

    rerender({ handle: second, cursor: 5 })
    expect(first.sent.at(-1)).toEqual({ type: "goodbye" })
    expect(first.listeners.size).toBe(0)
    expect(second.sent).toEqual([{ type: "snapshot", state: { cursor: 5 } }])

    unmount()
    expect(second.sent.at(-1)).toEqual({ type: "goodbye" })
    expect(second.listeners.size).toBe(0)
  })

  it("replaces the local state and the peers", () => {
    const { first, second, result, rerender } = setup()
    act(() => {
      result.current.update("cursor", 3)
      first.receiveSnapshot("alice", { cursor: 1 })
    })
    expect(result.current.localState).toEqual({ cursor: 3 })
    expect(Object.keys(result.current.peerStates.value)).toEqual([
      keyOf("alice"),
    ])

    rerender({ handle: second, cursor: 5 })
    expect(result.current.localState).toEqual({ cursor: 5 })
    expect(result.current.peerStates.value).toEqual({})

    act(() => second.receiveSnapshot("bob", { cursor: 2 }))
    expect(Object.keys(result.current.peerStates.value)).toEqual([keyOf("bob")])
  })

  it("sends updates to the new document only", () => {
    const { first, second, result, rerender } = setup()
    rerender({ handle: second, cursor: 0 })
    const sentToFirst = first.sent.length

    act(() => result.current.update("cursor", 7))
    expect(second.sent.at(-1)).toEqual({
      type: "update",
      channel: "cursor",
      value: 7,
    })
    expect(first.sent).toHaveLength(sentToFirst)
  })

  it("keeps running on the same handle when other options change", () => {
    const { first, result, rerender } = setup()
    act(() => result.current.update("cursor", 3))
    const sent = first.sent.length

    rerender({ handle: first, cursor: 9, heartbeatMs: 5 })
    expect(result.current.localState).toEqual({ cursor: 3 })
    expect(first.sent).toHaveLength(sent)
  })

  it("listens once to each document in StrictMode", () => {
    const start = vi.spyOn(Presence.prototype, "start")
    const { first, second, result, rerender } = setup({ reactStrictMode: true })
    const firstPresence = start.mock.contexts.at(-1)!
    expect(first.listeners.size).toBe(1)
    expect(firstPresence.listenerCount("snapshot")).toBe(1)

    rerender({ handle: second, cursor: 5 })
    expect(first.sent.at(-1)).toEqual({ type: "goodbye" })
    expect(first.listeners.size).toBe(0)
    expect(firstPresence.listenerCount("snapshot")).toBe(0)
    expect(second.listeners.size).toBe(1)
    expect(start.mock.contexts.at(-1)!.listenerCount("snapshot")).toBe(1)

    act(() => second.receiveSnapshot("bob", { cursor: 2 }))
    expect(Object.keys(result.current.peerStates.value)).toEqual([keyOf("bob")])
  })
})
