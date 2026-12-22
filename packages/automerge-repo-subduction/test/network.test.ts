// Fullfat initializes the native runtime borrowed by the backend's slim import.
import * as N from "@automerge/subduction"
import { Repo, generateAutomergeUrl } from "@automerge/automerge-repo"
import { sedimentreeId } from "@automerge/automerge-repo/sedimentree"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  SubductionBackend,
  type NetworkAdapter,
  type NetworkAdapterHost,
  type SubductionEvent,
} from "../src/index.js"
import { runSubductionNetworkAdapterTests } from "../src/helpers/tests/subduction-network-adapter-tests.js"
import { DummySubductionStorageAdapter } from "../src/helpers/DummySubductionStorageAdapter.js"
import { LinkedAdapter } from "./linkedAdapter.js"
import { PairedTransport } from "./transport.js"
import { deferred } from "./storage.js"
import { nodeOf } from "./native.js"

function backend(network?: NetworkAdapter[]) {
  return new SubductionBackend({
    storage: new DummySubductionStorageAdapter(),
    network,
    syncTimeoutMilliseconds: 1000,
  })
}

/** Resolves once a consumer of `b`'s sessions has handled an event of `type`. */
function handled(b: SubductionBackend, type: SubductionEvent["type"]) {
  const seen = deferred()
  const open = b.open.bind(b)
  vi.spyOn(b, "open").mockImplementation(id => {
    const session = open(id)
    const { events } = session
    return {
      ...session,
      events: (async function* () {
        for await (const event of events) {
          yield event
          // The consumer pulls again only after handling `event`.
          if (event.type === type) seen.resolve()
        }
      })(),
    }
  })
  return seen.promise
}

describe("LinkedAdapter", () => {
  let remote: SubductionBackend
  runSubductionNetworkAdapterTests(async () => {
    remote = backend()
    return {
      adapter: new LinkedAdapter(remote),
      teardown: () => remote.close(),
    }
  }, "LinkedAdapter")
})

describe("backend-owned network adapters", () => {
  const cleanup: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step()
    vi.restoreAllMocks()
  })
  function repo(b: SubductionBackend) {
    const r = new Repo({ backend: b })
    cleanup.push(async () => {
      await r.shutdown()
      await b.close()
    })
    return r
  }

  it("defaults the signer and exposes its peer ID", () => {
    const signer = N.createMemorySigner()
    const supplied = new SubductionBackend({
      storage: new DummySubductionStorageAdapter(),
      signer,
    })
    const generated = backend()
    cleanup.push(() => supplied.close())
    cleanup.push(() => generated.close())
    expect(supplied.peerId).toBe(signer.peerId())
    expect(generated.peerId).toMatch(/^[0-9a-f]{64}$/)
    expect(generated.peerId).not.toBe(supplied.peerId)
  })

  it("finds a document from a server that connects after the lookup", async () => {
    const remote = backend()
    const remoteRepo = repo(remote)
    const source = await remoteRepo.create({ count: 1 })
    await remoteRepo.flush()
    const hold = deferred()
    const local = backend([new LinkedAdapter(remote, hold.promise)])
    const searched = handled(local, "lookup-progress")
    const localRepo = repo(local)
    let settled = false
    const found = localRepo.find<{ count: number }>(source.url).finally(() => {
      settled = true
    })
    await searched
    expect(localRepo.query(source.url).state().status).toBe("loading")
    expect(settled).toBe(false)
    hold.resolve()
    expect((await found).doc()).toEqual({ count: 1 })
  }, 10_000)

  it("reports a document unavailable once an unreachable adapter has failed", async () => {
    const hold = deferred()
    const local = backend([new LinkedAdapter(undefined, hold.promise)])
    const searched = handled(local, "lookup-progress")
    const localRepo = repo(local)
    const url = generateAutomergeUrl()
    let settled = false
    const found = localRepo.find(url).finally(() => {
      settled = true
    })
    void found.catch(() => {})
    await searched
    expect(localRepo.query(url).state().status).toBe("loading")
    expect(settled).toBe(false)
    hold.resolve()
    await expect(found).rejects.toThrow("unavailable")
  })

  it("reports a document unavailable at once without adapters", async () => {
    const localRepo = repo(backend())
    await expect(localRepo.find(generateAutomergeUrl())).rejects.toThrow(
      "unavailable"
    )
  })

  it("does not wait again after a settled adapter disconnects", async () => {
    const remote = backend()
    repo(remote)
    const adapter = new LinkedAdapter(remote)
    const local = backend([adapter])
    const localRepo = repo(local)
    const engine = nodeOf(local)
    await vi.waitFor(async () =>
      expect(await engine.getConnectedPeerIds()).toHaveLength(1)
    )
    await adapter.wires[0].disconnect()
    await vi.waitFor(async () =>
      expect(await engine.getConnectedPeerIds()).toHaveLength(0)
    )
    await expect(localRepo.find(generateAutomergeUrl())).rejects.toThrow(
      "unavailable"
    )
  })

  const audience = { serviceName: "registration.test" }
  function listener() {
    let host: NetworkAdapterHost
    return {
      start: vi.fn((h: NetworkAdapterHost) => {
        host = h
      }),
      stop: vi.fn(async () => {}),
      get host() {
        return host
      },
    }
  }

  it("cancels an unretained dial and releases its lookup window", async () => {
    const local = backend()
    const localRepo = repo(local)
    const attempt = Promise.withResolvers<AbortSignal>()
    const opener = {
      connect: vi.fn((signal: AbortSignal) => {
        attempt.resolve(signal)
        return new Promise<N.Transport>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          })
        )
      }),
    }
    const adapter = {
      start: vi.fn(({ dial }: NetworkAdapterHost) => {
        dial(opener, { audience, retry: {}, settleAfterMilliseconds: 10_000 })
      }),
      stop: vi.fn(async () => {}),
    }
    local.addNetworkAdapter(adapter)
    local.addNetworkAdapter(adapter)
    expect(adapter.start).toHaveBeenCalledOnce()
    const signal = await attempt.promise
    const lookup = expect(
      localRepo.find(generateAutomergeUrl())
    ).rejects.toThrow("unavailable")
    await Promise.all([local.removeNetworkAdapter(adapter), lookup])
    expect(signal.aborted).toBe(true)
    expect(opener.connect).toHaveBeenCalledOnce()
    await local.removeNetworkAdapter(adapter)
    expect(adapter.stop).toHaveBeenCalledOnce()
  })

  it("disconnects pending and authenticated accepts without dropping another link to the same peer", async () => {
    const first = listener(),
      second = listener()
    const local = backend([first]),
      remote = backend()
    cleanup.push(
      () => remote.close(),
      () => local.close()
    )
    local.addNetworkAdapter(second)
    async function connect(host: NetworkAdapterHost) {
      const [a, b] = PairedTransport.pair()
      await Promise.all([
        host.accept(a, audience),
        remote.subduction.connectTransport(b, audience),
      ])
      return a
    }
    const a = await connect(first.host),
      b = await connect(second.host)
    const [silent] = PairedTransport.pair()
    const handshake = expect(
      first.host.accept(silent, audience)
    ).rejects.toThrow()
    await local.removeNetworkAdapter(first)
    await handshake
    expect(a.disconnected).toBe(true)
    expect(silent.disconnected).toBe(true)
    expect(b.disconnected).toBe(false)
    expect(await local.subduction.getConnectedPeerIds()).toEqual([
      remote.peerId,
    ])
    await local.removeNetworkAdapter(second)
    expect(b.disconnected).toBe(true)
    await vi.waitFor(async () =>
      expect(await local.subduction.getConnectedPeerIds()).toEqual([])
    )
  })

  it("revokes the old host before stop and joins an in-progress removal on shutdown", async () => {
    const adapter = listener(),
      gate = Promise.withResolvers<void>()
    adapter.stop.mockImplementation(() => gate.promise)
    const local = backend([adapter])
    const [pending] = PairedTransport.pair()
    const handshake = expect(
      adapter.host.accept(pending, audience)
    ).rejects.toThrow()
    const removed = local.removeNetworkAdapter(adapter)
    expect(() => local.addNetworkAdapter(adapter)).toThrow(
      "removal in progress"
    )
    const [late] = PairedTransport.pair()
    await expect(adapter.host.accept(late, audience)).rejects.toThrow("removed")
    expect(late.disconnected).toBe(true)
    expect(() => adapter.host.dial({ connect: vi.fn() }, { audience })).toThrow(
      "removed"
    )
    const closing = expect(local.close()).rejects.toThrow("close failed")
    const failed = expect(removed).rejects.toThrow("removal failed")
    await handshake // does not wait for stop to finish
    gate.reject(new Error("stop failed"))
    await Promise.all([closing, failed])
    expect(adapter.stop).toHaveBeenCalledOnce()
    expect(() => local.addNetworkAdapter(listener())).toThrow("closed")
  })

  it("keeps an old host revoked after the same adapter is registered again", async () => {
    const local = backend(),
      adapter = listener()
    cleanup.push(() => local.close())
    local.addNetworkAdapter(adapter)
    const old = adapter.host
    await local.removeNetworkAdapter(adapter)
    local.addNetworkAdapter(adapter)
    expect(() => old.dial({ connect: vi.fn() }, { audience })).toThrow(
      "removed"
    )
    expect(adapter.host).not.toBe(old)
    const [invalid] = PairedTransport.pair()
    const disconnect = vi.spyOn(invalid, "disconnect")
    await expect(
      adapter.host.accept(invalid, { expectedPeerId: "invalid" })
    ).rejects.toThrow()
    await local.removeNetworkAdapter(adapter)
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it("rolls back a failed dynamic start without stopping other registrations", async () => {
    const active = listener(),
      broken = listener()
    const local = backend([active])
    cleanup.push(() => local.close())
    const [wire] = PairedTransport.pair()
    let handshake: Promise<unknown> | undefined
    broken.start.mockImplementation(({ accept }) => {
      handshake = expect(accept(wire, audience)).rejects.toThrow()
      throw new Error("start failed")
    })
    expect(() => local.addNetworkAdapter(broken)).toThrow("start failed")
    await local.removeNetworkAdapter(broken)
    await handshake
    expect(wire.disconnected).toBe(true)
    expect(broken.stop).not.toHaveBeenCalled()
    expect(active.stop).not.toHaveBeenCalled()
  })

  it("stops previously started adapters if a later admission fails", async () => {
    const first = new LinkedAdapter(undefined, new Promise(() => {}))
    const stop = vi.spyOn(first, "stop")
    const invalid: NetworkAdapter = {
      start({ dial }) {
        dial(
          { connect: () => new Promise(() => {}) },
          {
            audience: { serviceName: "invalid" },
            attemptTimeoutMilliseconds: 0,
          }
        )
      },
      stop: async () => {},
    }
    expect(() => backend([first, invalid])).toThrow()
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce())
    await stop.mock.results[0].value
    expect(first.wires).toHaveLength(0)
  })

  it("stops its adapters on close and reports stop failures", async () => {
    const adapter = new LinkedAdapter()
    const stop = vi
      .spyOn(adapter, "stop")
      .mockRejectedValueOnce(new Error("stop failed"))
    const b = backend([adapter])
    const closing = b.close()
    expect(b.close()).toBe(closing)
    await expect(closing).rejects.toThrow("close failed")
    expect(stop).toHaveBeenCalledOnce()
  })

  it("unblocks pending lookups when closed while an adapter is connecting", async () => {
    const adapter: NetworkAdapter = {
      start: ({ dial }) => {
        dial(
          { connect: () => new Promise(() => {}) },
          {
            audience: { serviceName: "offline" },
            settleAfterMilliseconds: 10_000,
          }
        )
      },
      stop: async () => {},
    }
    const b = backend([adapter])
    const session = b.open(sedimentreeId("72".repeat(16) + "00".repeat(16)))
    const searching = deferred()
    const events = (async () => {
      for await (const event of session.events)
        if (event.type === "lookup-progress" && event.state === "searching")
          searching.resolve()
    })()
    await searching.promise
    await b.close()
    await events
  })

  it("removes a one-shot adapter automatically when it calls host.close()", async () => {
    const local = backend()
    cleanup.push(() => local.close())
    const adapter = listener()
    local.addNetworkAdapter(adapter)
    const firstHost = adapter.host
    firstHost.close?.()
    // Revoked synchronously.
    expect(() => firstHost.dial({ connect: vi.fn() }, { audience })).toThrow(
      "removed"
    )
    await vi.waitFor(() => expect(adapter.stop).toHaveBeenCalledOnce())
    // Wait for removal from #network to finish so re-adding succeeds.
    await local.removeNetworkAdapter(adapter)
    // Re-adding starts a fresh registration; stale host.close() cannot close it.
    local.addNetworkAdapter(adapter)
    expect(adapter.start).toHaveBeenCalledTimes(2)
    firstHost.close?.()
    // Removal revokes synchronously; re-adding an active registration is a no-op.
    local.addNetworkAdapter(adapter)
    expect(adapter.start).toHaveBeenCalledTimes(2)
    expect(adapter.stop).toHaveBeenCalledOnce()
    // Closing the second registration stops it once and leaves nothing for backend.close().
    adapter.host.close?.()
    await vi.waitFor(() => expect(adapter.stop).toHaveBeenCalledTimes(2))
    await local.close()
    expect(adapter.stop).toHaveBeenCalledTimes(2)
  })
})
