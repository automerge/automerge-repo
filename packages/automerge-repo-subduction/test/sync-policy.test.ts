import * as A from "@automerge/automerge"
// Fullfat initializes the native runtime borrowed by the backend's slim import.
import * as N from "@automerge/subduction"
import {
  Repo,
  parseAutomergeUrl,
  type AutomergeUrl,
  type DocHandle,
} from "@automerge/automerge-repo"
import {
  sedimentreeId,
  type SedimentreeId,
} from "@automerge/automerge-repo/sedimentree"
import { extractRecords } from "@automerge/automerge-repo/sedimentree/automerge"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  SubductionBackend,
  syncAll,
  syncRule,
  type SyncPolicy,
  type SyncRule,
  type SyncRuleSignal,
  type SubductionExtensions,
} from "../src/index.js"
import { DummySubductionStorageAdapter } from "../src/helpers/DummySubductionStorageAdapter.js"
import { RepoTransport } from "./repoTransport.js"
import { connectBackends, type TestSigner } from "./transport.js"
import { nodeOf, waitForIdle } from "./native.js"
import { deferred } from "./storage.js"

type State = { count: number }
const wait = { timeout: 8000, interval: 20 }
const deny: SyncRule = { access: false, announce: false }

/** Fixed actor and time keep hashes stable and clear of boundaries ("00…"). */
const fixture = (actor: string, count: number) =>
  A.change(A.init<State>({ actor }), { time: 0 }, d => {
    d.count = count
  })

const treeOf = (url: AutomergeUrl): SedimentreeId =>
  sedimentreeId(parseAutomergeUrl(url).binaryDocumentId)

/** One settable signal per document and peer, created on first ask. */
function pairRules(initial: SyncRule = syncAll) {
  const signals = new Map<string, ReturnType<typeof syncRule>>()
  const signal = (doc: SedimentreeId, peer: string) => {
    const key = `${doc}/${peer}`
    let found = signals.get(key)
    if (!found) signals.set(key, (found = syncRule(initial)))
    return found
  }
  return {
    policy: ((doc, peer) => signal(doc, peer)) as SyncPolicy,
    set(doc: SedimentreeId, peer: string, rule: Partial<SyncRule>) {
      const s = signal(doc, peer)
      s.set({ ...s.value, ...rule })
    },
  }
}

describe("syncRule", () => {
  it("notifies on change only, until unsubscribed", () => {
    const rule = syncRule(syncAll)
    const seen = vi.fn()
    const unsubscribe = rule.subscribe(seen)
    rule.set({ access: true, announce: true })
    expect(seen).not.toHaveBeenCalled()
    rule.set(deny)
    expect(rule.value).toEqual(deny)
    expect(seen).toHaveBeenCalledWith(deny)
    unsubscribe()
    rule.set(syncAll)
    expect(seen).toHaveBeenCalledOnce()
  })
})

type Peer = {
  repo: Repo<SubductionExtensions>
  backend: SubductionBackend
  signer: TestSigner
  rules: ReturnType<typeof pairRules>
}

describe("SubductionBackend sync policy", () => {
  const peers: Peer[] = []
  const wires: RepoTransport[] = []

  function peer(policy?: SyncPolicy | SyncRule | SyncRuleSignal): Peer {
    const signer = N.createMemorySigner(
      new Uint8Array(32).fill(peers.length + 1)
    )
    const rules = pairRules()
    const backend = new SubductionBackend({
      storage: new DummySubductionStorageAdapter(),
      signer,
      syncPolicy: policy ?? rules.policy,
      syncTimeoutMilliseconds: 1000,
    })
    const result = { repo: new Repo({ backend }), backend, signer, rules }
    peers.push(result)
    return result
  }

  async function connect(a: Peer, b: Peer) {
    const pair = RepoTransport.pair()
    wires.push(...pair)
    await connectBackends(a.backend, b.backend, pair)
    return pair
  }

  async function ready<T>(handle: DocHandle<T>, state: T) {
    await vi.waitFor(() => expect(handle.doc()).toEqual(state), wait)
  }

  /** A sync round `from` starts with `to`. When it returns, `to` has handled
   * what `from` sent before it. */
  async function round(from: Peer, to: Peer, id: SedimentreeId) {
    await nodeOf(from.backend).syncWithPeer(to.backend.peerId, id)
  }

  /** The hash of the last change made through `handle`. */
  const lastChange = (handle: DocHandle<unknown>) =>
    A.decodeChange(A.getLastLocalChange(handle.fullDoc())!).hash

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.allSettled(wires.splice(0).map(wire => wire.disconnect()))
    await Promise.allSettled(peers.map(p => p.repo.shutdown()))
    await Promise.allSettled(peers.splice(0).map(p => p.backend.close()))
  }, 20000)

  it("does not serve a document to a peer denied access", async () => {
    const a = peer(),
      b = peer()
    const hidden = await a.repo.create<State>({ count: 1 })
    const shared = await a.repo.create<State>({ count: 2 })
    a.rules.set(treeOf(hidden.url), b.backend.peerId, deny)
    await a.repo.flush()
    await connect(a, b)
    await expect(b.repo.find(hidden.url)).rejects.toThrow("unavailable")
    expect((await b.repo.find<State>(shared.url)).doc()).toEqual({ count: 2 })
  }, 20000)

  it("does not accept a document from a peer denied access", async () => {
    const a = peer(),
      b = peer()
    const source = await b.repo.create<State>({ count: 1 })
    await b.repo.flush()
    a.rules.set(treeOf(source.url), b.backend.peerId, deny)
    await connect(a, b)
    await expect(a.repo.find(source.url)).rejects.toThrow("unavailable")
    // Native's own rounds and b's pushes may still deliver; a must drop them.
    await source.change(d => {
      d.count = 2
    })
    await b.repo.flush()
    await round(b, a, treeOf(source.url))
    expect(await nodeOf(a.backend).getHeads(treeOf(source.url))).toBeFalsy()
  }, 20000)

  it("stops exchanging changes once denied, and catches up when granted", async () => {
    const a = peer(),
      b = peer()
    const source = await a.repo.create<State>({ count: 0 })
    await connect(a, b)
    const receiver = await b.repo.find<State>(source.url)
    await ready(receiver, { count: 0 })
    const id = treeOf(source.url)
    a.rules.set(id, b.backend.peerId, { access: false })
    await receiver.change(d => {
      d.count = 1
    })
    await source.change(d => {
      d.count = 2
    })
    await b.repo.flush()
    await a.repo.flush()
    await round(b, a, id)
    expect(await nodeOf(a.backend).getHeads(id)).toEqual([lastChange(source)])
    expect(await nodeOf(b.backend).getHeads(id)).toEqual([lastChange(receiver)])
    // No further write: the grant alone starts a round.
    a.rules.set(id, b.backend.peerId, { access: true })
    const merged = A.merge(A.clone(source.fullDoc()), receiver.fullDoc())
    await ready(source, merged)
    await ready(receiver, merged)
  }, 20000)

  it("lets native keep a single signal listener until the last session closes", async () => {
    const stop = vi.fn()
    const subscribe = vi.fn(() => stop)
    const signal: SyncRuleSignal = { value: deny, subscribe }
    const a = peer(() => signal),
      b = peer()
    await connect(a, b)
    const id = sedimentreeId("a1".repeat(32))
    const first = a.backend.open(id),
      second = a.backend.open(id)
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce(), wait)
    await first.close()
    expect(stop).not.toHaveBeenCalled()
    await second.close()
    expect(stop).toHaveBeenCalledOnce()
  })

  it("reads the current rule after installing the listener", async () => {
    let rule = deny
    const stop = vi.fn()
    const signal: SyncRuleSignal = {
      get value() {
        return rule
      },
      subscribe(listener) {
        rule = syncAll
        listener(rule)
        return stop
      },
    }
    const a = peer(() => signal),
      b = peer()
    const doc = await b.repo.create<State>({ count: 1 })
    await b.repo.flush()
    await connect(a, b)
    await expect(a.repo.find<State>(doc.url)).resolves.toBeDefined()
    await a.backend.close()
    expect(stop).toHaveBeenCalledOnce()
  }, 20000)

  it("does not hold a durable write or flush behind a pending policy", async () => {
    const release = deferred()
    const requested = vi.fn()
    const a = peer(async () => {
        requested()
        await release.promise
        return syncRule(deny)
      }),
      b = peer()
    await connect(a, b)
    const id = sedimentreeId("a2".repeat(32))
    const local = a.backend.store(id, extractRecords(fixture("4a4a4a", 2)))
    let durable = false
    const persisted = local
      .then(() => a.backend.flush([id]))
      .then(() => {
        durable = true
      })
    void persisted.catch(() => {})
    try {
      await vi.waitFor(
        () => {
          expect(requested).toHaveBeenCalled()
          expect(durable).toBe(true)
        },
        { timeout: 800, interval: 20 }
      )
    } finally {
      release.resolve()
    }
    await persisted
  })

  it("applies an asynchronous policy, and catches up when its signal changes", async () => {
    const signals = new Map<string, ReturnType<typeof syncRule>>()
    const asked = deferred(),
      answer = deferred()
    const a = peer(async (doc, peerId) => {
      asked.resolve()
      await answer.promise
      const signal = syncRule(deny)
      signals.set(`${doc}/${peerId}`, signal)
      return signal
    })
    const b = peer()
    const source = await b.repo.create<State>({ count: 1 })
    await b.repo.flush()
    await connect(a, b)
    const id = treeOf(source.url)
    const watching = a.backend.open(id)
    const events = watching.events[Symbol.asyncIterator]()
    await asked.promise
    answer.resolve()
    expect((await events.next()).value).toEqual({ type: "local-load-complete" })
    await waitForIdle(events)
    expect(await nodeOf(a.backend).getHeads(id)).toBeFalsy()
    signals.get(`${id}/${b.backend.peerId}`)!.set(syncAll)
    await vi.waitFor(
      async () =>
        expect(await nodeOf(a.backend).getHeads(id)).toEqual(
          await nodeOf(b.backend).getHeads(id)
        ),
      wait
    )
    await watching.close()
  }, 20000)

  it("catches up a granted subscriber even when it is not upstream", async () => {
    const a = peer(),
      b = peer()
    const local = await a.repo.create<State>({ count: 0 })
    const id = treeOf(local.url)
    a.rules.set(id, b.backend.peerId, { announce: false })
    // B dials A and establishes its subscription by looking up the document.
    await connect(b, a)
    const remote = await b.repo.find<State>(local.url)
    await ready(remote, { count: 0 })
    a.rules.set(id, b.backend.peerId, { access: false })
    const before = A.getHeads(local.fullDoc())
    await local.change(d => {
      d.count = 1
    })
    await a.repo.flush()
    await round(b, a, id)
    expect(await nodeOf(b.backend).getHeads(id)).toEqual(before)
    a.rules.set(id, b.backend.peerId, { access: true })
    await ready(remote, { count: 1 })
  }, 20000)

  it("exchanges no ephemeral messages with a peer denied access", async () => {
    const a = peer(),
      b = peer()
    const local = await a.repo.create<State>({ count: 0 })
    await connect(a, b)
    const remote = await b.repo.find<State>(local.url)
    const atA = vi.fn(),
      atB = vi.fn()
    local.on("ephemeral-message", atA)
    remote.on("ephemeral-message", atB)
    const id = treeOf(local.url)
    a.rules.set(id, b.backend.peerId, { access: false })
    local.broadcast("denied")
    remote.broadcast("denied")
    await round(b, a, id)
    a.rules.set(id, b.backend.peerId, { access: true })
    local.broadcast("allowed")
    remote.broadcast("allowed")
    await vi.waitFor(() => {
      expect(atA).toHaveBeenCalled()
      expect(atB).toHaveBeenCalled()
    }, wait)
    for (const received of [atA, atB])
      expect(received.mock.calls.map(([event]) => event.message)).toEqual([
        "allowed",
      ])
  }, 20000)

  it("does not start rounds with a peer it does not announce to", async () => {
    const a = peer(),
      b = peer(),
      c = peer()
    const [outgoing] = await connect(a, b)
    await connect(a, c)
    const send = vi.spyOn(outgoing, "sendBytes")
    // SUM framing: 4-byte schema, 4-byte length, then the request tag.
    const requests = () =>
      send.mock.calls.filter(
        ([frame]) =>
          frame[0] === 0x53 &&
          frame[1] === 0x55 &&
          frame[2] === 0x4d &&
          frame[8] === 0x04
      )
    const first = fixture("6a6a6a", 5)
    const second = A.change(
      A.change(
        A.clone(first, { actor: "6b6b6b" }),
        { time: 0 },
        d => void d.count++
      ),
      { time: 0 },
      d => void d.count++
    )
    const id = sedimentreeId("b2".repeat(16) + "00".repeat(16))
    a.rules.set(id, b.backend.peerId, { announce: false })
    await a.backend.create(extractRecords(first), { documentId: id })
    await a.backend.flush()
    // The same publication reaches a peer it does announce to.
    await vi.waitFor(
      async () =>
        expect(await nodeOf(c.backend).getHeads(id)).toEqual(A.getHeads(first)),
      wait
    )
    expect(requests()).toHaveLength(0)
    expect(await nodeOf(b.backend).getHeads(id)).toBeFalsy()
    a.rules.set(id, b.backend.peerId, { announce: true })
    // No watch means the policy change alone does not wake publication.
    expect(requests()).toHaveLength(0)
    expect(await nodeOf(b.backend).getHeads(id)).toBeFalsy()
    await a.backend.store(id, extractRecords(second))
    await vi.waitFor(
      async () =>
        expect(await nodeOf(b.backend).getHeads(id)).toEqual(
          A.getHeads(second)
        ),
      wait
    )
    expect(requests()).toHaveLength(1)
  }, 20000)

  it("still announces to other peers when the policy fails for one", async () => {
    let failing = ""
    const a = peer(async (_doc, peerId) => {
      if (peerId === failing) throw new Error("lookup failed")
      return syncRule(syncAll)
    })
    const b = peer(),
      c = peer()
    failing = b.backend.peerId
    await connect(a, b)
    await connect(a, c)
    const id = sedimentreeId("b3".repeat(16) + "00".repeat(16))
    await a.backend.create(extractRecords(fixture("5d5d5d", 1)), {
      documentId: id,
    })
    await vi.waitFor(
      async () => expect(await nodeOf(c.backend).getHeads(id)).toHaveLength(1),
      wait
    )
    expect(await nodeOf(b.backend).getHeads(id)).toBeFalsy()
  }, 20000)

  it("serves and pushes to a peer that asks, without announcing to it", async () => {
    const a = peer(),
      b = peer()
    const source = await a.repo.create<State>({ count: 0 })
    a.rules.set(treeOf(source.url), b.backend.peerId, { announce: false })
    await a.repo.flush()
    await connect(a, b)
    const receiver = await b.repo.find<State>(source.url)
    expect(receiver.doc()).toEqual({ count: 0 })
    await source.change(d => {
      d.count = 1
    })
    await ready(receiver, { count: 1 })
  }, 20000)

  it("accepts a static SyncRule directly as syncPolicy", async () => {
    const a = peer(syncAll)
    const b = peer(deny)
    const c = peer(syncAll)
    await connect(a, b)
    await connect(a, c)
    const doc = await a.repo.create<State>({ count: 7 })
    await a.repo.flush()
    const id = treeOf(doc.url)
    await vi.waitFor(
      async () => expect(await nodeOf(c.backend).getHeads(id)).toHaveLength(1),
      wait
    )
    await expect(b.repo.find(doc.url)).rejects.toThrow("unavailable")
    expect(await nodeOf(b.backend).getHeads(id)).toBeFalsy()
  }, 20000)

  it("accepts a shared SyncRuleSignal directly as syncPolicy", async () => {
    const gate = syncRule(deny)
    const a = peer(gate)
    const b = peer(syncAll)
    const source = await a.repo.create<State>({ count: 1 })
    await a.repo.flush()
    await connect(a, b)
    await expect(b.repo.find(source.url)).rejects.toThrow("unavailable")
    gate.set(syncAll)
    const id = treeOf(source.url)
    await vi.waitFor(
      async () => expect(await nodeOf(b.backend).getHeads(id)).toHaveLength(1),
      wait
    )
    const copy = await b.repo.find<State>(source.url)
    expect(copy.doc()).toEqual({ count: 1 })
  }, 20000)
})
