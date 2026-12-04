import "@automerge/automerge"
import * as N from "@automerge/subduction"
import { Repo } from "@automerge/automerge-repo/slim"
import { sedimentreeId } from "@automerge/automerge-repo/sedimentree"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SubductionBackend, type SubductionEvent } from "../src/index.js"
import { DummySubductionStorageAdapter } from "../src/helpers/DummySubductionStorageAdapter.js"
import {
  encodeEphemeral,
  type EphemeralEnvelope,
  type EphemeralInbound,
} from "../src/ephemeral.js"
import {
  PairedTransport,
  connectBackends,
  type TestSigner,
} from "./transport.js"
import { deferred } from "./storage.js"
import { nodeOf } from "./native.js"

const tree = sedimentreeId("71".repeat(16) + "00".repeat(16))
// Same shortened native Topic.toString(), different complete topic.
const other = sedimentreeId("71".repeat(4) + "72".repeat(12) + "00".repeat(16))
const wait = { timeout: 8000, interval: 10 }
const message = (
  messageId: string = crypto.randomUUID()
): EphemeralEnvelope => ({
  messageId,
  origin: { kind: "repo", id: "claimed", path: ["child"] },
  payload: new Uint8Array([1, 2, 3]),
})

type Peer = {
  signer: TestSigner
  storage: DummySubductionStorageAdapter
  backend: SubductionBackend
}

describe("real native ephemerals", () => {
  const peers: ReturnType<typeof peer>[] = []
  const wires: PairedTransport[] = []
  const iterators: AsyncIterator<unknown>[] = []
  const repos: Repo[] = []
  const releases: (() => void)[] = []
  function peer(): Peer {
    const signer = N.createMemorySigner()
    const storage = new DummySubductionStorageAdapter()
    const backend = new SubductionBackend({ signer, storage })
    const result = { signer, storage, backend }
    peers.push(result)
    return result
  }
  async function observe(p: ReturnType<typeof peer>, id = tree) {
    const session = p.backend.open(id)
    const events: SubductionEvent[] = []
    const iterator = session.events[Symbol.asyncIterator]()
    iterators.push(iterator)
    void (async () => {
      for (;;) {
        const next = await iterator.next()
        if (next.done) return
        events.push(next.value)
      }
    })()
    await vi.waitFor(
      () =>
        expect(events.some(e => e.type === "local-load-complete")).toBe(true),
      wait
    )
    return { session, events }
  }
  /** Give stray duplicates or echoes time to arrive before asserting counts. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 200))
  function ephemerals(events: SubductionEvent[]) {
    return events.flatMap(e =>
      e.type === "extension" && e.kind === "ephemeral"
        ? [e.payload as EphemeralInbound]
        : []
    )
  }
  async function connect(
    a: ReturnType<typeof peer>,
    b: ReturnType<typeof peer>
  ) {
    const pair = PairedTransport.pair()
    wires.push(...pair)
    await connectBackends(a, b, pair)
    // Ordered sends ensure native interest announcements have arrived.
    await Promise.all([
      nodeOf(a.backend).getConnectedPeerIds(),
      nodeOf(b.backend).getConnectedPeerIds(),
    ])
    return pair
  }
  afterEach(async () => {
    releases.splice(0).forEach(release => release())
    await Promise.allSettled(wires.splice(0).map(w => w.disconnect()))
    await Promise.allSettled(iterators.splice(0).map(i => i.return?.()))
    await Promise.allSettled(repos.splice(0).map(r => r.shutdown()))
    await Promise.allSettled(peers.splice(0).map(p => p.backend.close()))
    vi.restoreAllMocks()
  })

  it("delivers once to the peer, never back to the publisher, isolates documents, and never persists", async () => {
    const a = peer(),
      b = peer()
    const left = await observe(a),
      right = await observe(b),
      isolated = await observe(b, other)
    const twin = await observe(b)
    await connect(a, b)
    const outgoing = message("same")
    await left.session.publishEphemeral(outgoing)
    await vi.waitFor(
      () => expect(ephemerals(right.events)).toHaveLength(1),
      wait
    )
    expect(ephemerals(right.events)[0]).toMatchObject({
      message: outgoing,
      sender: { kind: "subduction", id: a.signer.peerId(), path: [] },
    })
    await settle()
    expect(ephemerals(right.events)).toHaveLength(1)
    expect(ephemerals(twin.events)).toHaveLength(1)
    expect(ephemerals(left.events)).toHaveLength(0)
    await left.session.publishEphemeral(message("distinct"))
    await vi.waitFor(
      () => expect(ephemerals(right.events)).toHaveLength(2),
      wait
    )
    await settle()
    expect(ephemerals(right.events)).toHaveLength(2)
    expect(ephemerals(left.events)).toHaveLength(0)
    expect(ephemerals(isolated.events)).toHaveLength(0)
    await vi.waitFor(
      () => expect(ephemerals(twin.events)).toHaveLength(2),
      wait
    )
    expect(ephemerals(twin.events)[0].message).toEqual(outgoing)
    await Promise.all([a.backend.flush(), b.backend.flush()])
    expect(await a.storage.list("subduction/")).toEqual([])
    expect(await b.storage.list("subduction/")).toEqual([])
  })

  it("does not replay offline messages; restores interests after reopen and reconnect", async () => {
    const a = peer(),
      b = peer()
    const left = await observe(a),
      right = await observe(b)
    await left.session.publishEphemeral(message("offline"))
    const wire = await connect(a, b)
    await left.session.publishEphemeral(message("online"))
    await vi.waitFor(
      () => expect(ephemerals(right.events)).toHaveLength(1),
      wait
    )
    wire[0].drop = true
    await expect(
      left.session.publishEphemeral(message("dropped"))
    ).resolves.toBeUndefined()
    wire[0].drop = false
    await right.session.close()
    const fresh = await observe(b)
    await wire[0].disconnect()
    await connect(a, b)
    await left.session.publishEphemeral(message("reconnected"))
    await vi.waitFor(
      () => expect(ephemerals(fresh.events)).toHaveLength(1),
      wait
    )
    await left.session.publishEphemeral(message("restored"))
    await vi.waitFor(
      () => expect(ephemerals(fresh.events)).toHaveLength(2),
      wait
    )
    await settle()
    expect(ephemerals(fresh.events)).toHaveLength(2)
    expect(ephemerals(fresh.events).map(e => e.message.messageId)).toEqual([
      "reconnected",
      "restored",
    ])
  })

  it.each([false, true])(
    "preserves the signed originator through relays (cycle: %s)",
    async cycle => {
      const a = peer(),
        relay = peer(),
        b = peer()
      const left = await observe(a),
        middle = await observe(relay),
        right = await observe(b)
      await connect(a, relay)
      await connect(relay, b)
      if (cycle) await connect(b, a)
      const outgoing = message()
      await left.session.publishEphemeral(outgoing)
      await vi.waitFor(
        () => expect(ephemerals(right.events)).toHaveLength(1),
        wait
      )
      expect(ephemerals(right.events)[0].sender.id).toBe(a.signer.peerId())
      expect(ephemerals(right.events)[0].sender.id).not.toBe(
        relay.signer.peerId()
      )
      expect(ephemerals(right.events)[0].message).toEqual(outgoing)
      expect(ephemerals(left.events)).toHaveLength(0)
      await vi.waitFor(
        () => expect(ephemerals(middle.events)).toHaveLength(1),
        wait
      )
      // With a cycle, b hears from a directly and via relay; native drops one.
      await settle()
      expect(ephemerals(right.events)).toHaveLength(1)
      expect(ephemerals(middle.events)).toHaveLength(1)
      await left.session.publishEphemeral(message())
      await vi.waitFor(() => {
        expect(ephemerals(right.events)).toHaveLength(2)
        expect(ephemerals(middle.events)).toHaveLength(2)
      }, wait)
      await settle()
      expect(ephemerals(right.events)).toHaveLength(2)
      expect(ephemerals(middle.events)).toHaveLength(2)
      expect(ephemerals(left.events)).toHaveLength(0)
    }
  )

  it("reconciles last-release/reopen and keeps paused control/send/replay outside persistence", async () => {
    const a = peer(),
      b = peer()
    const left = await observe(a),
      right = await observe(b)
    const [wire] = await connect(a, b)
    const native = nodeOf(a.backend)
    const control = vi.spyOn(wire, "sendBytes")
    wire.pause()
    await left.session.close()
    await vi.waitFor(() => expect(control).toHaveBeenCalled(), wait)
    const fresh = await observe(a)
    await a.backend.store(tree, [])
    await a.backend.flush()
    wire.resume()
    await settle()
    wire.pause()
    const sent = vi.spyOn(wire, "sendBytes")
    const publishing = fresh.session.publishEphemeral(message())
    await vi.waitFor(() => expect(sent).toHaveBeenCalled(), wait)
    await a.backend.store(tree, [])
    await a.backend.flush()
    wire.resume()
    await publishing
    await wire.disconnect()
    // Native connectTransport replays topics before resolving; gate only that phase.
    const entered = deferred(),
      replayRelease = deferred()
    releases.push(replayRelease.resolve)
    const add = native.connectTransport.bind(native)
    vi.spyOn(native, "connectTransport").mockImplementation(
      async (transport, audience) => {
        entered.resolve()
        await replayRelease.promise
        return add(transport, audience)
      }
    )
    const reconnecting = connect(a, b)
    await entered.promise
    await a.backend.store(tree, [])
    await a.backend.flush()
    replayRelease.resolve()
    await reconnecting
  })

  it("copies before waiting and rejects oversized publications even offline", async () => {
    const a = peer(),
      b = peer()
    const left = await observe(a),
      right = await observe(b)
    await expect(
      left.session.publishEphemeral({
        ...message(),
        payload: new Uint8Array(65536),
      })
    ).rejects.toMatchObject({ operation: "extension", code: "invalid-record" })
    await connect(a, b)
    const input = message()
    const work = left.session.publishEphemeral(input)
    input.payload.fill(8)
    ;(input.origin.path as string[]).push("mutated")
    await work
    await vi.waitFor(
      () => expect(ephemerals(right.events)).toHaveLength(1),
      wait
    )
    expect(ephemerals(right.events)[0].message.payload).toEqual(
      new Uint8Array([1, 2, 3])
    )
    expect(ephemerals(right.events)[0].message.origin.path).toEqual(["child"])
    const large = message()
    const overhead =
      encodeEphemeral({ ...large, payload: new Uint8Array(65000) }).length -
      65000
    const exact = { ...large, payload: new Uint8Array(65536 - overhead) }
    expect(encodeEphemeral(exact)).toHaveLength(65536)
    await left.session.publishEphemeral(exact)
    await vi.waitFor(
      () => expect(ephemerals(right.events)).toHaveLength(2),
      wait
    )
    expect(ephemerals(right.events)[1].message.payload).toHaveLength(
      exact.payload.length
    )
  })

  it("gives each session its own payload and freezes identity metadata", async () => {
    const a = peer(),
      b = peer()
    const one = await observe(b),
      two = await observe(b)
    const sent = message()
    const publishing = await observe(a)
    await connect(a, b)
    await publishing.session.publishEphemeral(sent)
    await vi.waitFor(() => {
      expect(ephemerals(one.events)).toHaveLength(1)
      expect(ephemerals(two.events)).toHaveLength(1)
    }, wait)
    const [first] = ephemerals(one.events)
    const [second] = ephemerals(two.events)
    expect(first.message).toEqual(sent)
    expect(second.message.payload).not.toBe(first.message.payload)
    expect(second.message.payload.buffer).not.toBe(first.message.payload.buffer)
    first.message.payload.fill(9)
    expect(second.message.payload).toEqual(sent.payload)
    expect(second.message.origin).toEqual(first.message.origin)
    expect(second.sender).toEqual(first.sender)
    expect(() => (first.message.origin.path as string[]).push("x")).toThrow(
      TypeError
    )
    expect(() => (first.sender.path as string[]).push("x")).toThrow(TypeError)
  })

  it("drops malformed payloads and never observes an unrelated topic", async () => {
    const a = peer(),
      b = peer()
    const observed = await observe(b)
    await connect(a, b)
    const sender = nodeOf(a.backend)
    await sender.publishEphemeral(tree, new Uint8Array([255]))
    await sender.publishEphemeral(other, encodeEphemeral(message()))
    await sender.publishEphemeral(tree, encodeEphemeral(message()))
    await vi.waitFor(
      () => expect(ephemerals(observed.events)).toHaveLength(1),
      wait
    )
  })

  it("shares one interest until the last watch closes, then reacquires it", async () => {
    const a = peer(),
      b = peer()
    const first = await observe(a)
    const second = await observe(a)
    await connect(a, b)
    const sender = nodeOf(b.backend)
    const send = () => sender.publishEphemeral(tree, encodeEphemeral(message()))
    await first.session.close()
    await send()
    await vi.waitFor(
      () => expect(ephemerals(second.events)).toHaveLength(1),
      wait
    )
    await iterators[1].return?.()
    await settle()
    const wire = wires[1]
    const frames = vi.spyOn(wire, "sendBytes")
    await send()
    expect(frames).not.toHaveBeenCalled()
    const reopened = await observe(a)
    await vi.waitFor(async () => {
      await send()
      expect(ephemerals(reopened.events).length).toBeGreaterThan(0)
    }, wait)
    await a.backend.deleteLocal(tree)
    await settle()
    frames.mockClear()
    await send()
    expect(frames).not.toHaveBeenCalled()
  })

  it("deleting another document leaves this session's ephemerals working", async () => {
    const a = peer(),
      b = peer()
    const observed = await observe(a)
    const remote = await observe(b)
    await connect(a, b)
    const deleting = a.backend.deleteLocal(other)
    const publishing = observed.session.publishEphemeral(message())
    await remote.session.publishEphemeral(message())
    await expect(publishing).resolves.toBeUndefined()
    await deleting
    await vi.waitFor(
      () => expect(ephemerals(observed.events)).toHaveLength(1),
      wait
    )
  })

  it("delivers Repo broadcasts end-to-end without changing document history", async () => {
    const a = peer(),
      b = peer()
    const repoA = new Repo({ backend: a.backend }),
      repoB = new Repo({ backend: b.backend })
    repos.push(repoA, repoB)
    const local = await repoA.create({ count: 1 })
    await connect(a, b)
    const remote = await repoB.find<{ count: number }>(local.documentId)
    const received = vi.fn(),
      echo = vi.fn()
    remote.on("ephemeral-message", received)
    local.on("ephemeral-message", echo)
    local.broadcast({ cursor: [2, 3] })
    await vi.waitFor(() => expect(received).toHaveBeenCalledOnce(), wait)
    expect(received.mock.calls[0][0]).toMatchObject({
      handle: remote,
      senderId: a.signer.peerId(),
      originId: repoA.id,
      message: { cursor: [2, 3] },
    })
    expect(echo).not.toHaveBeenCalled()
    expect(remote.doc()).toEqual({ count: 1 })
  })
})
