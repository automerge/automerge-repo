import "@automerge/subduction"
import type * as N from "@automerge/subduction"
import {
  SubductionBackend,
  type SubductionDial,
} from "@automerge/automerge-repo-subduction"
import { DummySubductionStorageAdapter } from "@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js"
import { expect, it, vi } from "vitest"
import { WebSocketNetworkAdapter } from "../src/index.js"

function native(adapter: WebSocketNetworkAdapter) {
  return new SubductionBackend({
    storage: new DummySubductionStorageAdapter(),
    network: [adapter],
  })
}

it("registers one dial synchronously and delegates status, nudges, and cleanup", async () => {
  const adapter = new WebSocketNetworkAdapter(
    { url: "ws://localhost:8080", serviceName: "relay" },
    {
      retry: { initialMs: 25, maxMs: 100, stableMs: 50 },
      connectTimeoutMilliseconds: 90,
      settleAfterMilliseconds: 0,
    }
  )
  let publish!: (status: N.DialStatus) => void
  const retryNow = vi.fn()
  const close = vi.fn(async () => {})
  const handle: N.DialHandle = {
    status: { state: "connecting", blocksLookupSettlement: false },
    subscribe(listener) {
      publish = listener
      listener(this.status)
      return () => {}
    },
    retryNow,
    close,
  }
  const dial = vi.fn<SubductionDial>(() => handle)
  const network = { dial, accept: vi.fn() }
  const states: string[] = []
  const unsubscribe = adapter.subscribe(state => states.push(state))
  const ready = adapter.connected()
  expect(adapter.start(network)).toBeUndefined()
  expect(dial).toHaveBeenCalledExactlyOnceWith(
    { connect: expect.any(Function) },
    {
      audience: { serviceName: "relay" },
      retry: {
        initialDelayMilliseconds: 25,
        maxDelayMilliseconds: 100,
        healthyAfterMilliseconds: 50,
      },
      attemptTimeoutMilliseconds: 90,
      settleAfterMilliseconds: 0,
    }
  )
  expect(() => adapter.start(network)).toThrow("already")
  publish({
    state: "backoff",
    blocksLookupSettlement: false,
    lastFailure: "offline",
  })
  expect(adapter.error?.message).toBe("offline")
  adapter.retryNow()
  expect(retryNow).toHaveBeenCalledOnce()
  publish({ state: "connected", blocksLookupSettlement: false })
  await ready
  unsubscribe()
  const closing = adapter.stop()
  expect(adapter.stop()).toBe(closing)
  await closing
  expect(close).toHaveBeenCalledOnce()
  expect(states).toEqual(["idle", "connecting", "backoff", "connected"])
  expect(adapter.status).toBe("closed")
})

it("does not start a stopped adapter", async () => {
  const adapter = new WebSocketNetworkAdapter("ws://localhost")
  const stopped = adapter.stop()
  expect(() => adapter.start({ dial: vi.fn(), accept: vi.fn() })).toThrow(
    "closed"
  )
  await stopped
  await expect(adapter.connected()).rejects.toThrow("closed")
})

it("rejects invalid schemes and lets native admission validate timing options", () => {
  expect(() => new WebSocketNetworkAdapter("https://localhost")).toThrow("ws:")
  expect(() =>
    native(
      new WebSocketNetworkAdapter("ws://localhost", {
        retry: { initialMs: 100, maxMs: 1 },
      })
    )
  ).toThrow()
})

it("aborts a pending socket open when its backend closes", async () => {
  class PendingSocket {
    static opened = Promise.withResolvers<PendingSocket>()
    close = vi.fn()
    constructor() {
      PendingSocket.opened.resolve(this)
    }
  }
  vi.stubGlobal("WebSocket", PendingSocket)
  const adapter = new WebSocketNetworkAdapter("ws://offline.test")
  const backend = native(adapter)
  try {
    const ready = expect(adapter.connected()).rejects.toThrow()
    const socket = await PendingSocket.opened.promise
    let reentered: Promise<void> | undefined
    adapter.subscribe(state => {
      if (state === "closed") reentered = backend.close()
    })
    const closing = backend.close()
    await closing
    await ready
    expect(reentered).toBe(closing)
    expect(socket.close).toHaveBeenCalledOnce()
  } finally {
    await backend.close()
    vi.unstubAllGlobals()
  }
})
