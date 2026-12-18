import "@automerge/subduction"
import { Repo } from "@automerge/automerge-repo"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { DummySubductionStorageAdapter } from "@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js"
import { runSubductionNetworkAdapterTests } from "@automerge/automerge-repo-subduction/helpers/tests/subduction-network-adapter-tests.js"
import { expect, it, vi } from "vitest"
import {
  MessageChannelNetworkAdapter,
  type MessageChannelConnectionStatus,
} from "../src/index.js"

runSubductionNetworkAdapterTests(async () => {
  const { port1, port2 } = new MessageChannel()
  return {
    adapter: new MessageChannelNetworkAdapter(port1),
    teardown: () => port2.close(),
  }
}, "MessageChannelNetworkAdapter")

function backend(...network: MessageChannelNetworkAdapter[]) {
  return new SubductionBackend({
    storage: new DummySubductionStorageAdapter(),
    network,
  })
}

it("holds initial lookups on both sides during simultaneous open and syncs edits", async () => {
  const { port1, port2 } = new MessageChannel()
  const adapterA = new MessageChannelNetworkAdapter(port1)
  const adapterB = new MessageChannelNetworkAdapter(port2)
  const a = backend()
  const b = backend()
  const local = new Repo({ backend: a })
  const remote = new Repo({ backend: b })
  try {
    const original = await remote.create({ count: 1 })
    const other = await local.create({ title: "hello" })
    a.addNetworkAdapter(adapterA)
    const finding = local.find<{ count: number }>(original.url)
    b.addNetworkAdapter(adapterB)
    const [copy, otherCopy] = await Promise.all([
      finding,
      remote.find<{ title: string }>(other.url),
    ])
    expect(otherCopy.doc()).toEqual({ title: "hello" })
    expect(copy.doc()).toEqual({ count: 1 })
    await Promise.all([adapterA.connected(), adapterB.connected()])
    expect(await a.subduction.getConnectedPeerIds()).toEqual([b.peerId])
    expect(await b.subduction.getConnectedPeerIds()).toEqual([a.peerId])

    await copy.change(doc => {
      doc.count++
    })
    await vi.waitFor(() => expect(original.doc()?.count).toBe(2))
    await original.change(doc => {
      doc.count++
    })
    await vi.waitFor(() => expect(copy.doc()?.count).toBe(3))
    await b.removeNetworkAdapter(adapterB)
    await expect(adapterB.connected()).rejects.toThrow("closed")
    await vi.waitFor(async () => {
      expect(await a.subduction.getConnectedPeerIds()).toEqual([])
      expect(await b.subduction.getConnectedPeerIds()).toEqual([])
    })
  } finally {
    await Promise.all([local.shutdown(), remote.shutdown()])
  }
})

it("removes a stalled dial and closes the port", async () => {
  const { port1, port2 } = new MessageChannel()
  const adapter = new MessageChannelNetworkAdapter(port1)
  const node = backend(adapter)
  try {
    const closed = new Promise<void>(resolve =>
      port2.addEventListener("close", () => resolve())
    )
    port2.start()
    await node.removeNetworkAdapter(adapter)
    await closed
    await expect(adapter.connected()).rejects.toThrow()
    await adapter.stop()
    expect(() => node.addNetworkAdapter(adapter)).toThrow(
      "already started or closed"
    )
  } finally {
    port2.close()
    await node.close()
  }
})

it.each(["close", "messageerror", "malformed frame", "null frame"])(
  "ends the handshake on a remote %s",
  async failure => {
    const { port1, port2 } = new MessageChannel()
    const adapter = new MessageChannelNetworkAdapter(port1)
    const node = backend(adapter)
    try {
      if (failure === "close") port2.close()
      else if (failure === "messageerror")
        port1.dispatchEvent(new Event("messageerror"))
      else
        port2.postMessage(
          failure === "null frame" ? null : { type: "unexpected" }
        )
      await expect(adapter.connected()).rejects.toThrow("closed")
      expect(port1.onmessage).toBeNull()
    } finally {
      port2.close()
      await node.close()
    }
  }
)

it("authenticates known peer IDs over transferred ports", async () => {
  const { port1, port2 } = new MessageChannel()
  const transferred = structuredClone(port2, { transfer: [port2] })
  const a = backend()
  const b = backend()
  try {
    const adapterA = new MessageChannelNetworkAdapter(port1, {
      expectedPeerId: b.peerId,
    })
    const adapterB = new MessageChannelNetworkAdapter(transferred, {
      expectedPeerId: a.peerId,
    })
    b.addNetworkAdapter(adapterB)
    a.addNetworkAdapter(adapterA)
    await Promise.all([adapterA.connected(), adapterB.connected()])
    expect(await b.subduction.getConnectedPeerIds()).toEqual([a.peerId])
  } finally {
    await Promise.all([a.close(), b.close()])
  }
})

it("rejects incompatible handshake audiences on both ends", async () => {
  const { port1, port2 } = new MessageChannel()
  const adapterA = new MessageChannelNetworkAdapter(port1, {
    serviceName: "one",
  })
  const adapterB = new MessageChannelNetworkAdapter(port2, {
    serviceName: "two",
  })
  const a = backend(adapterA)
  const b = backend(adapterB)
  try {
    await Promise.all([
      expect(adapterA.connected()).rejects.toThrow(),
      expect(adapterB.connected()).rejects.toThrow(),
    ])
    expect(await a.subduction.getConnectedPeerIds()).toEqual([])
    expect(await b.subduction.getConnectedPeerIds()).toEqual([])
  } finally {
    await Promise.all([a.close(), b.close()])
  }
})

it("closes a port if synchronous registration fails", async () => {
  const { port1, port2 } = new MessageChannel()
  const adapter = new MessageChannelNetworkAdapter(port1)
  const failure = new Error("registration failed")
  try {
    expect(() =>
      adapter.start({
        dial() {
          throw failure
        },
        accept: vi.fn(),
      })
    ).toThrow(failure)
    await expect(adapter.connected()).rejects.toBe(failure)
    expect(adapter.status).toBe("closed")
    expect(adapter.error).toBe(failure)
    await adapter.disconnected()
    expect(port1.onmessage).toBeNull()
  } finally {
    port2.close()
  }
})

it("reports status transitions, disconnect events, and auto-removes on remote close", async () => {
  const { port1, port2 } = new MessageChannel()
  const adapterA = new MessageChannelNetworkAdapter(port1)
  const adapterB = new MessageChannelNetworkAdapter(port2)
  const statesA: MessageChannelConnectionStatus[] = []
  const statesB: MessageChannelConnectionStatus[] = []
  const unsubA = adapterA.subscribe(s => statesA.push(s))
  const unsubB = adapterB.subscribe(s => statesB.push(s))
  expect(adapterA.status).toBe("idle")
  expect(adapterB.status).toBe("idle")

  const stopA = vi.spyOn(adapterA, "stop")
  const a = backend(adapterA)
  const b = backend(adapterB)
  try {
    await Promise.all([adapterA.connected(), adapterB.connected()])
    expect(adapterA.status).toBe("connected")
    expect(adapterB.status).toBe("connected")
    expect(adapterA.error).toBeUndefined()

    const disconnectedA = adapterA.disconnected()
    const disconnectedB = adapterB.disconnected()

    await b.removeNetworkAdapter(adapterB)
    await Promise.all([disconnectedA, disconnectedB])

    expect(adapterA.status).toBe("closed")
    expect(adapterB.status).toBe("closed")
    expect(statesA).toEqual(["idle", "connecting", "connected", "closed"])
    expect(statesB).toEqual(["idle", "connecting", "connected", "closed"])

    // adapterA was auto-removed from backend `a` when port2 closed, so closing
    // `a` should not invoke adapterA.stop() again.
    await vi.waitFor(() => expect(stopA).toHaveBeenCalledTimes(2))
    const callsBeforeBackendClose = stopA.mock.calls.length
    await a.close()
    expect(stopA).toHaveBeenCalledTimes(callsBeforeBackendClose)
  } finally {
    unsubA()
    unsubB()
    await Promise.all([a.close(), b.close()])
  }
})

it("sets error before notifying closed subscribers on handshake failure", async () => {
  const { port1, port2 } = new MessageChannel()
  const adapterA = new MessageChannelNetworkAdapter(port1, {
    serviceName: "one",
  })
  const adapterB = new MessageChannelNetworkAdapter(port2, {
    serviceName: "two",
  })
  let errorAtClose: Error | undefined
  adapterA.subscribe(state => {
    if (state === "closed") errorAtClose = adapterA.error
  })
  const a = backend(adapterA)
  const b = backend(adapterB)
  try {
    await Promise.all([adapterA.disconnected(), adapterB.disconnected()])
    expect(errorAtClose).toBeInstanceOf(Error)
    expect(adapterA.error).toBe(errorAtClose)
    await expect(adapterA.connected()).rejects.toBe(errorAtClose)
  } finally {
    await Promise.all([a.close(), b.close()])
  }
})

it("handles stop before start cleanly", async () => {
  const { port1, port2 } = new MessageChannel()
  const adapter = new MessageChannelNetworkAdapter(port1)
  try {
    await adapter.stop()
    expect(adapter.status).toBe("closed")
    await adapter.disconnected()
    await expect(adapter.connected()).rejects.toThrow("closed")
    expect(() => adapter.start({ dial: vi.fn(), accept: vi.fn() })).toThrow(
      "already started or closed"
    )
  } finally {
    port2.close()
  }
})
