// Node fullfat initializes the SAME runtime used by implementation's slim import.
import * as N from "@automerge/subduction"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  commitId,
  sedimentreeId,
  type LooseCommitRecord,
  type SedimentreeBackend,
} from "@automerge/automerge-repo/sedimentree"
import {
  SubductionBackend,
  type SubductionBackendOptions,
  type SubductionEvent,
  type SubductionSession,
} from "../src/index.js"
import { Watch } from "../src/watch.js"
import { TestStore, deferred, savedKeys, storedRecords } from "./storage.js"
import { corruptFrame } from "./frame.js"
import {
  PairedTransport,
  connectBackends,
  type TestSigner,
} from "./transport.js"
import { nodeOf, optionsOf, waitForIdle } from "./native.js"

const tree = sedimentreeId("ab".repeat(16) + "00".repeat(16))
const somePeer = "cd".repeat(32)
/** Not a fragment boundary: no leading zero byte. */
const cid = (n: number) => commitId("f" + n.toString(16).padStart(63, "0"))
const record = (n: number, parents: number[] = []): LooseCommitRecord => ({
  kind: "commit",
  id: cid(n),
  parents: parents.map(cid),
  blob: new Uint8Array([n, 42]),
})
async function initial(session: SubductionSession) {
  const iterator = session.events[Symbol.asyncIterator]()
  const records: LooseCommitRecord[] = []
  for (;;) {
    const result = await iterator.next()
    if (result.done) throw new Error("Missing local load marker")
    if (result.value.type === "failure") throw result.value.error
    if (result.value.type === "records") {
      expect(result.value.phase).toBe("initial")
      records.push(...(result.value.records as LooseCommitRecord[]))
    }
    if (result.value.type === "local-load-complete") {
      const complete = result.value
      const progress = records.length ? undefined : await waitForIdle(iterator)
      return { records, complete, progress, iterator }
    }
  }
}
/** Loose commits native holds for `tree`, hydrating on demand. */
async function nativeCommits(backend: SubductionBackend): Promise<number> {
  return ((await nodeOf(backend).getCommits(tree)) ?? []).length
}
async function next(iterator: AsyncIterator<SubductionEvent>) {
  for (;;) {
    const value = await iterator.next()
    if (value.done) throw new Error("Unexpected end")
    if (
      value.value.type !== "peer-states" &&
      value.value.type !== "lookup-progress"
    )
      return value.value
  }
}
async function until<K extends SubductionEvent["type"]>(
  iterator: AsyncIterator<SubductionEvent>,
  type: K
): Promise<Extract<SubductionEvent, { type: K }>> {
  for (;;) {
    const event = await next(iterator)
    if (event.type === type)
      return event as Extract<SubductionEvent, { type: K }>
  }
}

describe("real local Subduction", () => {
  let storage: TestStore, signer: TestSigner
  let backends: SubductionBackend[]
  const create = (limits: Partial<SubductionBackendOptions> = {}) => {
    const backend = new SubductionBackend({
      storage,
      signer,
      ...limits,
    })
    backends.push(backend)
    return backend
  }
  beforeEach(async () => {
    storage = new TestStore()
    signer = N.createMemorySigner(new Uint8Array(32).fill(42))
    backends = []
  })
  afterEach(async () => {
    for (const backend of backends) {
      await backend.flush().catch(() => {})
      await backend.close().catch(() => {})
    }
    vi.restoreAllMocks()
  })

  it("defaults to in-memory storage when storage is omitted", async () => {
    const backend = new SubductionBackend()
    backends.push(backend)
    const id = await backend.create([record(1)])
    expect((await initial(backend.open(id))).records).toEqual([record(1)])
  })

  it("signs no documents: its signer is only its peer identity", () => {
    const backend: SedimentreeBackend = create()
    // oxlint-disable-next-line typescript/unbound-method -- asserts the optional method is absent
    expect(backend.signer).toBeUndefined()
  })

  it("exposes the Subduction instance it built", () => {
    const backend = create()
    expect(backend.subduction).toBe(nodeOf(backend))
  })

  it("mints distinct IDs and stores initial history before returning", async () => {
    const backend = create()
    const first = await backend.create([record(1)])
    const second = await backend.create([record(1)])
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(second).toMatch(/^[0-9a-f]{64}$/)
    expect(second).not.toBe(first)
    expect((await initial(backend.open(first))).records).toEqual([record(1)])
    expect((await initial(backend.open(second))).records).toEqual([record(1)])
    await expect(backend.create([])).rejects.toMatchObject({
      operation: "create",
      code: "invalid-record",
    })
  })

  it("mints IDs with the mintDocumentId hook, given the initial records", async () => {
    const keyhive = sedimentreeId("cd".repeat(32))
    const mintDocumentId = vi.fn(() => Buffer.from(keyhive, "hex"))
    const backend = create({ mintDocumentId })
    const id = await backend.create([record(1)])
    expect(id).toBe(keyhive)
    expect(mintDocumentId).toHaveBeenCalledWith([record(1)])
    expect((await initial(backend.open(id))).records).toEqual([record(1)])
    // A supplied ID bypasses the hook.
    const supplied = sedimentreeId("ef".repeat(16) + "00".repeat(16))
    await expect(
      backend.create([record(1)], { documentId: supplied })
    ).resolves.toBe(supplied)
    expect(mintDocumentId).toHaveBeenCalledTimes(1)
  })

  it("adds to existing history when a custom mint returns the same ID", async () => {
    const backend = create({
      mintDocumentId: () => Buffer.from(tree, "hex"),
    })
    await expect(backend.create([record(1)])).resolves.toBe(tree)
    await expect(backend.create([record(2)])).resolves.toBe(tree)
    expect((await initial(backend.open(tree))).records).toEqual([
      record(1),
      record(2),
    ])
  })

  describe("concurrent storage", () => {
    it("keeps both histories when two backends create the same document", async () => {
      const slow = create({ mintDocumentId: () => Buffer.from(tree, "hex") })
      const fast = create()
      const staged = deferred(),
        resume = deferred()
      storage.afterSave = async keys => {
        if (keys.some(key => key.endsWith(`/signed/${cid(1)}`))) {
          staged.resolve()
          await resume.promise
        }
      }
      const pending = slow.create([record(1)])
      await staged.promise
      try {
        await fast.create([record(2)], { documentId: tree })
        expect(await storedRecords(storage, tree)).toEqual([record(2)])
      } finally {
        resume.resolve()
      }
      await expect(pending).resolves.toBe(tree)
      await slow.store(tree, [record(3, [1])])
      await fast.store(tree, [record(4, [2])])
      expect(await storedRecords(storage, tree)).toEqual([
        record(1),
        record(2),
        record(3, [1]),
        record(4, [2]),
      ])
      // 1 registration key + 4 commits (signed + blob each); losing creator's
      // staged prefix was cleaned up.
      expect(await storage.list("subduction/v1/")).toHaveLength(9)
    })

    it("rejects a concurrent creator if the document it joins is replaced during the retry", async () => {
      const slow = create(),
        fast = create()
      let saves = 0
      storage.afterSave = async keys => {
        if (!keys.some(key => key.endsWith(`/signed/${cid(1)}`))) return
        if (++saves === 1) {
          // Publish while the slow creator still has a private copy.
          await fast.create([record(2)], { documentId: tree })
        } else {
          // The slow creator has now written into the published document.
          await fast.deleteLocal(tree)
          await fast.create([record(3)], { documentId: tree })
        }
      }
      await expect(
        slow.create([record(1)], { documentId: tree })
      ).rejects.toMatchObject({
        operation: "create",
        code: "io",
      })
      expect(saves).toBe(2)
      await expect(slow.store(tree, [record(4)])).rejects.toMatchObject({
        code: "io",
      })
      expect(await storedRecords(storage, tree)).toEqual([record(3)])
    })

    it("does not expose staging or publish failed history on retry", async () => {
      const a = create()
      storage.afterSave = async keys => {
        if (!keys.some(key => key.includes("/commits/"))) return
        expect(await storedRecords(storage, tree)).toEqual([])
        expect(await create().subduction.sedimentreeIds()).toEqual([])
        throw new Error("staging failed")
      }
      await expect(a.create([record(1)], { documentId: tree })).rejects.toThrow(
        "staging failed"
      )
      storage.afterSave = undefined
      expect(await storedRecords(storage, tree)).toEqual([])
      await a.create([record(2)], { documentId: tree })
      expect(await storedRecords(storage, tree)).toEqual([record(2)])
    })

    it("persists independent edits in the same incarnation without swapping the marker", async () => {
      const a = create(),
        b = create()
      await a.store(tree, [record(1)])
      await initial(b.open(tree))
      const cas = vi.spyOn(storage, "compareAndSwap")
      await Promise.all([
        a.store(tree, [record(2, [1])]),
        b.store(tree, [record(3, [1])]),
      ])
      expect(cas).not.toHaveBeenCalled()
      expect(await storedRecords(storage, tree)).toEqual([
        record(1),
        record(2, [1]),
        record(3, [1]),
      ])
    })

    it("does not acknowledge a write racing deletion or follow a replacement", async () => {
      const stale = create(),
        other = create()
      await stale.store(tree, [record(1)])
      const entered = deferred(),
        resume = deferred()
      storage.beforeSave = async key => {
        if (key.endsWith(`/signed/${cid(2)}`)) {
          entered.resolve()
          await resume.promise
        }
      }
      const writing = stale.store(tree, [record(2, [1])])
      await entered.promise
      try {
        await other.deleteLocal(tree)
        expect(await storedRecords(storage, tree)).toEqual([])
        await other.create([record(3)], { documentId: tree })
      } finally {
        resume.resolve()
      }
      await expect(writing).rejects.toMatchObject({
        operation: "store",
        code: "io",
      })
      await expect(
        stale.store(tree, [record(4), record(5)])
      ).rejects.toMatchObject({ code: "io" })
      await expect(stale.deleteLocal(tree)).rejects.toMatchObject({
        code: "io",
      })
      expect(await storedRecords(storage, tree)).toEqual([record(3)])
    })

    it("does not resurrect a deleted ID on a stale append or reopen retired bytes", async () => {
      const reader = create(),
        owner = create()
      await owner.store(tree, [record(1)])
      const session = reader.open(tree)
      expect((await initial(session)).records).toEqual([record(1)])
      await session.close()
      await owner.deleteLocal(tree)
      expect(await storage.list("subduction/v1/")).toEqual([])
      await expect(reader.store(tree, [record(2, [1])])).rejects.toMatchObject({
        code: "io",
      })
      expect(await owner.subduction.sedimentreeIds()).toEqual([])
      expect(await storedRecords(storage, tree)).toEqual([])
      const reopened = reader.open(tree).events[Symbol.asyncIterator]()
      expect(await next(reopened)).toMatchObject({
        type: "failure",
        error: { operation: "open", code: "io", retryable: false },
      })
      expect((await reopened.next()).done).toBe(true)
    })

    it("keeps an old delete pinned even if the previous reply was lost", async () => {
      const stale = create()
      await stale.store(tree, [record(1)])
      const swap = storage.compareAndSwap.bind(storage)
      vi.spyOn(storage, "compareAndSwap").mockImplementationOnce(
        async (...args) => {
          await swap(...args)
          throw new Error("lost delete reply")
        }
      )
      await expect(stale.deleteLocal(tree)).rejects.toThrow("lost delete reply")
      await create().create([record(2)], { documentId: tree })
      await expect(stale.deleteLocal(tree)).rejects.toMatchObject({
        code: "io",
      })
      expect(await storedRecords(storage, tree)).toEqual([record(2)])
    })
  })

  it("snapshots create input before an async mint", async () => {
    const keyhive = sedimentreeId("cd".repeat(32))
    const backend = create({
      mintDocumentId: async () => Buffer.from(keyhive, "hex"),
    })
    const input = [record(1)]
    const pending = backend.create(input)
    ;(input[0].blob as Uint8Array).fill(0)
    input.push(record(2))
    const id = await pending
    expect((await initial(backend.open(id))).records).toEqual([record(1)])
  })

  it.each([
    ["returns a wrong length", () => new Uint8Array(16)],
    [
      "throws",
      () => {
        throw new Error("no keyhive")
      },
    ],
    ["rejects", () => Promise.reject(new Error("no keyhive"))],
  ])("rejects create when mintDocumentId %s", async (_, mintDocumentId) => {
    const backend = create({ mintDocumentId })
    await expect(backend.create([record(1)])).rejects.toMatchObject({
      name: "BackendError",
      operation: "create",
      code: "invalid-id",
    })
    await expect(backend.flush()).resolves.toBeUndefined()
  })

  /** Hold this store's first scan of `id` until released. */
  function blockScan(id = tree) {
    const entered = deferred(),
      release = deferred()
    let blocked = false
    const pause = async () => {
      if (blocked) return
      blocked = true
      entered.resolve()
      await release.promise
    }
    const lookup = storage.loadMany.bind(storage)
    vi.spyOn(storage, "loadMany").mockImplementation(async keys => {
      if (keys.some(key => key.endsWith(`/ids/${id}`))) await pause()
      return lookup(keys)
    })
    const load = storage.loadPrefix.bind(storage)
    vi.spyOn(storage, "loadPrefix").mockImplementation(async prefix => {
      if (prefix.includes(`/trees/${id}/`)) await pause()
      return load(prefix)
    })
    return { entered: entered.promise, release: release.resolve }
  }

  it("passes the sync timeout to Subduction, which validates it", async () => {
    expect(() => create({ syncTimeoutMilliseconds: -1 })).toThrow(TypeError)
    expect(() => create({ syncTimeoutMilliseconds: 1.5 })).toThrow(TypeError)
    const backend = create({ syncTimeoutMilliseconds: 1234 })
    const store = vi.spyOn(nodeOf(backend), "add")
    await backend.store(tree, [record(1), record(2, [1])])
    expect(store.mock.calls[0][2]).toEqual({ sync: "forward" })
  })

  it("passes maxResidentTrees to Subduction, which validates it", () => {
    expect(() => create({ maxResidentTrees: -1 })).toThrow(TypeError)
    expect(() => create({ maxResidentTrees: 1.5 })).toThrow(TypeError)
    expect(optionsOf(create({ maxResidentTrees: 8 })).maxResidentTrees).toBe(8)
    expect(optionsOf(create()).maxResidentTrees).toBeUndefined()
  })

  it("stores a single commit as one forwarding batch", async () => {
    const backend = create()
    const store = vi.spyOn(nodeOf(backend), "add")
    const save = vi.spyOn(storage, "saveBatch")
    const swap = vi.spyOn(storage, "compareAndSwap")
    const commit = record(1)
    await backend.store(tree, [commit])
    expect(store).toHaveBeenCalledExactlyOnceWith(
      tree,
      {
        commits: [
          { head: commit.id, parents: commit.parents, blob: commit.blob },
        ],
        fragments: [],
      },
      { sync: "forward" }
    )
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0].map(([key]) => key)).toEqual([
      expect.stringContaining("/commits/signed/"),
      expect.stringContaining("/commits/blob/"),
    ])
    expect(swap).toHaveBeenCalledWith(
      expect.stringContaining(`/ids/${tree}`),
      null,
      expect.any(Uint8Array)
    )
  })

  it("opens via a native stored stream", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const native = vi.spyOn(nodeOf(backend), "loadAndWatch")
    const loaded = await initial(backend.open(tree))
    expect(native).toHaveBeenCalledOnce()
    expect(loaded.records).toEqual([record(1)])
    expect(loaded.complete).toEqual({ type: "local-load-complete" })
  })

  it("passes each scanned item on as its own initial record, then local completion", async () => {
    const backend = create()
    const records = [record(1), record(2, [1]), record(3, [2])]
    await backend.store(tree, records)
    const iterator = backend.open(tree).events[Symbol.asyncIterator]()
    const events: SubductionEvent[] = []
    for (;;) {
      const event = await next(iterator)
      events.push(event)
      if (event.type === "local-load-complete") break
    }
    expect(events.map(event => event.type)).toEqual([
      "records",
      "records",
      "records",
      "local-load-complete",
    ])
    for (const event of events.slice(0, 3))
      expect(event).toMatchObject({
        phase: "initial",
        records: [expect.anything()],
      })
    expect(
      events.flatMap(event => (event.type === "records" ? event.records : []))
    ).toEqual(expect.arrayContaining(records))
    expect(events.at(-1)).toEqual({ type: "local-load-complete" })
  })

  it("delivers record bytes isolated between sessions", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const first = await initial(backend.open(tree))
    const second = await initial(backend.open(tree))
    expect(first.records[0].blob).not.toBe(second.records[0].blob)
    first.records[0].blob.fill(0)
    expect(second.records).toEqual([record(1)])
    expect((await initial(backend.open(tree))).records).toEqual([record(1)])
  })

  it("starts unrelated opens while another initial scan is pending", async () => {
    const backend = create()
    const otherTree = sedimentreeId("cd".repeat(16) + "00".repeat(16))
    const scan = blockScan()
    const first = backend.open(tree)
    await scan.entered
    const other = await initial(backend.open(otherTree))
    expect(other.records).toEqual([])
    scan.release()
    expect((await initial(first)).records).toEqual([])
    await backend.close()
  })

  it("closes while an initial scan is pending", async () => {
    const backend = create()
    const engine = nodeOf(backend)
    const scan = blockScan()
    const freed = vi.spyOn(engine, "free")
    const iterator = backend.open(tree).events[Symbol.asyncIterator]()
    await scan.entered
    const closing = backend.close()
    scan.release()
    await closing
    expect(freed).toHaveBeenCalledOnce()
    expect((await iterator.next()).done).toBe(true)
  })

  it("deletes while an initial scan is pending and keeps other sessions observing", async () => {
    const backend = create()
    const otherTree = sedimentreeId("cd".repeat(16) + "00".repeat(16))
    const other = await initial(backend.open(otherTree))
    const scan = blockScan()
    const iterator = backend.open(tree).events[Symbol.asyncIterator]()
    await scan.entered
    const deletion = backend.deleteLocal(tree)
    scan.release()
    await deletion
    expect(await next(iterator)).toMatchObject({ type: "deleted" })
    await backend.store(otherTree, [record(1)])
    // Live, or within the restarted stream's replay.
    let event = await next(other.iterator)
    while (event.type !== "records") event = await next(other.iterator)
    expect(event.records[0].blob).toEqual(record(1).blob)
    await backend.close()
  })

  it("delivers a save between native commit and fragment loads", async () => {
    const writer = create()
    await writer.store(tree, [record(1)])
    const reader = create()
    const load = storage.loadPrefix.bind(storage)
    let intercepted = false
    vi.spyOn(storage, "loadPrefix").mockImplementation(async prefix => {
      const entries = await load(prefix)
      if (!intercepted && prefix.includes("/commits/")) {
        intercepted = true
        // Queued behind this scan in the reader's bridge.
        void reader.store(tree, [record(2, [1])])
      }
      return entries
    })
    const loaded = await initial(reader.open(tree))
    expect(intercepted).toBe(true)
    // Native retries a scan overlapped by its own write; no gap either way.
    if (loaded.records.length < 2)
      expect(await next(loaded.iterator)).toMatchObject({
        type: "records",
        phase: "live",
        records: [record(2, [1])],
      })
    else expect(loaded.records).toEqual([record(1), record(2, [1])])
  })

  it("delivers a save overlapping the initial scan without a gap", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const scan = blockScan()
    const session = backend.open(tree)
    await scan.entered
    const write = backend.store(tree, [record(2, [1])])
    scan.release()
    const loaded = await initial(session)
    await write
    // Native may fold the save into the scan or deliver it live after.
    if (loaded.records.length < 2)
      expect(await next(loaded.iterator)).toMatchObject({
        type: "records",
        phase: "live",
        records: [record(2, [1])],
      })
    else expect(loaded.records).toEqual([record(1), record(2, [1])])
    await backend.close()
  })

  it("reports a rejected storage read as a terminal open failure", async () => {
    const backend = create()
    vi.spyOn(storage, "loadMany").mockRejectedValue(
      new Error("unreadable storage")
    )
    const iterator = backend.open(tree).events[Symbol.asyncIterator]()
    expect(await next(iterator)).toMatchObject({
      type: "failure",
      error: {
        operation: "open",
        message: expect.stringContaining("unreadable storage"),
      },
    })
    expect((await iterator.next()).done).toBe(true)
  })

  it("merges concurrent creates with supplied IDs and allows reuse after deletion", async () => {
    const backend = create()
    const full = sedimentreeId("cd".repeat(32))
    for (const id of [tree, full]) {
      const empty = backend.open(id)
      await initial(empty)
      await empty.close()
      const ids = await Promise.all([
        backend.create([record(1)], { documentId: id }),
        backend.create([record(2)], { documentId: id }),
      ])
      expect(ids).toEqual([id, id])
      expect((await initial(backend.open(id))).records).toEqual([
        record(1),
        record(2),
      ])
      await backend.flush()
      await backend.deleteLocal(id)
      await expect(
        backend.create([record(2)], { documentId: id })
      ).resolves.toBe(id)
    }
    await expect(
      backend.create([record(1)], { documentId: "invalid" as typeof tree })
    ).rejects.toMatchObject({ operation: "create", code: "invalid-id" })
  })

  it("persists native signed bytes, opaque commit identities and parents; reloads through a fresh engine", async () => {
    const backend = create()
    await backend.store(tree, [record(2, [1]), record(1)])
    const keys = await storage.list("subduction/")
    const key = keys.find(k => k.endsWith(`/signed/${cid(2)}`))!
    expect((await storage.load(key))!.length).toBeGreaterThan(0)
    const engine = nodeOf(backend)
    const commit = ((await engine.getCommits(tree)) ?? []).find(
      c => c.head === cid(2)
    )!
    expect(commit.parents).toEqual([cid(1)])
    expect(commit.head).not.toBe(commit.blobMeta.digest)
    expect((await initial(backend.open(tree))).records).toEqual([
      record(1),
      record(2, [1]),
    ])
    await backend.close()
    // Signer is borrowed and remains usable after backend close.
    expect((await signer.sign(new Uint8Array([1]))).length).toBe(64)
    const loadPrefix = vi.spyOn(storage, "loadPrefix")
    const reload = create()
    const hydration = vi.spyOn(nodeOf(reload), "getCommits")
    const loaded = await initial(reload.open(tree))
    // Native reads commits and fragments once each.
    expect(hydration).not.toHaveBeenCalled()
    expect(loadPrefix).toHaveBeenCalledTimes(2)
    expect(loaded.records).toEqual([record(1), record(2, [1])])
    // Native hydrates on demand from storage and finds both commits.
    await expect(nativeCommits(reload)).resolves.toBe(2)
  })

  it("converges on repeated duplicate stores", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const { iterator } = await initial(backend.open(tree))
    for (let i = 0; i < 3; i++) await backend.store(tree, [record(1)])
    await iterator.return!()
    expect((await initial(backend.open(tree))).records).toEqual([record(1)])
    await expect(nativeCommits(backend)).resolves.toBe(1)
  })

  it("passes 32-byte IDs to native unchanged and rejects other lengths", async () => {
    const full = sedimentreeId("ab".repeat(16) + "cd".repeat(16))
    const backend = create()
    const short = "ab".repeat(16) as typeof tree
    const invalid = { name: "BackendError", code: "invalid-id" }
    expect(() => backend.open(short)).toThrow(
      expect.objectContaining({ ...invalid, operation: "open" })
    )
    await expect(backend.store(short, [record(1)])).rejects.toMatchObject({
      ...invalid,
      operation: "store",
    })
    await expect(backend.flush([short])).rejects.toMatchObject({
      ...invalid,
      operation: "flush",
    })
    await expect(backend.deleteLocal(short)).rejects.toMatchObject({
      ...invalid,
      operation: "delete",
    })
    await backend.store(tree, [record(1)])
    await backend.store(full, [record(2)])
    expect((await initial(backend.open(tree))).records).toEqual([record(1)])
    expect((await initial(backend.open(full))).records).toEqual([record(2)])
  })

  it("delivers writes accepted after open without a gap and copies inputs before await", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const session = backend.open(tree)
    const parents = [cid(1)],
      blob = Buffer.from([2, 42])
    const write = backend.store(tree, [
      { kind: "commit", id: cid(2), parents, blob },
    ])
    parents.length = 0
    blob.fill(0)
    await write
    const loaded = await initial(session)
    // The native scan may include a write accepted just after open.
    if (loaded.records.length < 2) {
      const live = await next(loaded.iterator)
      expect(live).toMatchObject({
        type: "records",
        phase: "live",
        records: [record(2, [1])],
      })
      if (live.type === "records") live.records[0].blob.fill(0)
    } else expect(loaded.records).toEqual([record(1), record(2, [1])])
    loaded.records.forEach(record => record.blob.fill(0))
    expect((await initial(backend.open(tree))).records).toEqual([
      record(1),
      record(2, [1]),
    ])
  })

  it("keeps local records independent of explicit synchronization", async () => {
    const backend = create()
    const { iterator } = await initial(backend.open(tree))
    const engine = nodeOf(backend)
    const rounds = vi
      .spyOn(engine, "syncWithAllPeers")
      .mockRejectedValue(
        new Error("explicit sync must not be called by the adapter")
      )
    await backend.store(tree, [record(1), record(2, [1])])
    await backend.flush()
    expect(await until(iterator, "records")).toMatchObject({ phase: "live" })
    expect(rounds).not.toHaveBeenCalled()
  })

  it("reports an idle empty lookup without starting an extra round", async () => {
    const backend = create()
    const engine = nodeOf(backend)
    const rounds = vi.spyOn(engine, "syncWithAllPeers")
    const { complete, progress } = await initial(backend.open(tree))
    expect(complete).toEqual({ type: "local-load-complete" })
    expect(progress).toEqual({ type: "lookup-progress", state: "idle" })
    expect(rounds).not.toHaveBeenCalled()
  })

  /** Control snapshots independently of timing in the native transport. */
  async function scriptedSnapshots() {
    const backend = create()
    const engine = nodeOf(backend)
    const updates = new Watch<N.WatchEvent>(() => {})
    updates.initialize([])
    const pull = vi.fn(() => updates.next())
    const stream = {
      // Required by the pinned native API; the adapter doesn't call it.
      stopLookup() {
        throw new Error("Unexpected stopLookup call")
      },
      next: pull,
      [Symbol.asyncIterator]() {
        return this
      },
      close() {
        updates.finish()
      },
    }
    vi.spyOn(engine, "loadAndWatch").mockReturnValue(stream)
    const rounds = vi.spyOn(engine, "syncWithAllPeers")
    const heads = vi.spyOn(engine, "getHeads").mockResolvedValue([])
    const session = backend.open(tree)
    const events: SubductionEvent[] = []
    const consuming = (async () => {
      for await (const event of session.events) events.push(event)
    })()
    async function emit(update: N.WatchEvent) {
      const before = pull.mock.calls.length
      updates.push(update)
      // The observer requests the next item after handling this one.
      await vi.waitFor(() =>
        expect(pull.mock.calls.length).toBeGreaterThan(before)
      )
    }
    await emit({ type: "storageChecked" })
    return {
      events,
      heads,
      rounds,
      emit,
      snapshot: (peers: N.PeerState[]) => emit({ type: "peerStates", peers }),
      async close() {
        await session.close()
        await consuming
      },
    }
  }

  it("does not repeat local completion after a recovery scan", async () => {
    const script = await scriptedSnapshots()
    try {
      await script.emit({ type: "rescanRequired" })
      await script.emit({ type: "storageChecked" })
      expect(script.events).toEqual([{ type: "local-load-complete" }])
    } finally {
      await script.close()
    }
  })

  it("translates native lookup progress independently of peer states", async () => {
    const script = await scriptedSnapshots()
    try {
      await script.emit({ type: "lookupSearching" })
      expect(script.events.at(-1)).toEqual({
        type: "lookup-progress",
        state: "searching",
      })
      await script.snapshot([
        { peerId: somePeer, status: { state: "unavailable" } },
      ])
      expect(script.events.at(-1)).toMatchObject({ type: "peer-states" })
      await script.emit({
        type: "lookupSettled",
        heads: [],
        peers: [{ peerId: somePeer, outcome: "unavailable" }],
      })
      expect(script.events.at(-1)).toEqual({
        type: "lookup-progress",
        state: "idle",
      })
      await script.emit({ type: "lookupSearching" })
      expect(script.events.at(-1)).toEqual({
        type: "lookup-progress",
        state: "searching",
      })
      expect(script.heads).not.toHaveBeenCalled()
      expect(script.rounds).not.toHaveBeenCalled()
    } finally {
      await script.close()
    }
  })

  it("delivers replacement peer snapshots in stream order without reading heads", async () => {
    const script = await scriptedSnapshots()
    try {
      const other = "ef".repeat(32)
      await script.snapshot([
        { peerId: somePeer, status: { state: "syncing" } },
        { peerId: other, status: { state: "syncing" } },
      ])
      const syncing = script.events.at(-1)
      expect(syncing).toMatchObject({
        type: "peer-states",
        peers: [
          {
            peer: somePeer,
            state: "syncing",
          },
          { peer: other, state: "syncing" },
        ],
      })
      await script.emit({
        type: "commit",
        metadata: {
          sedimentreeId: tree,
          head: cid(1),
          parents: [],
          blobMeta: { digest: "00".repeat(32), sizeBytes: 2n },
        },
        blob: new Uint8Array([1, 42]),
      })
      await script.snapshot([{ peerId: somePeer, status: { state: "synced" } }])
      expect(script.events.slice(-2)).toMatchObject([
        { type: "records", records: [record(1)] },
        {
          type: "peer-states",
          peers: [{ peer: somePeer, state: "synced" }],
        },
      ])
      await script.snapshot([])
      expect(script.events.at(-1)).toMatchObject({
        type: "peer-states",
        peers: [],
      })
      expect(syncing).toMatchObject({
        peers: [{ state: "syncing" }, { state: "syncing" }],
      })
      expect(script.heads).not.toHaveBeenCalled()
      expect(script.rounds).not.toHaveBeenCalled()
    } finally {
      await script.close()
    }
  })

  it("stores none of a batch after a mid-batch failure; a full retry completes it", async () => {
    const backend = create()
    const { iterator } = await initial(backend.open(tree))
    const records = Array.from({ length: 10 }, (_, i) =>
      record(i + 1, i ? [i] : [])
    )
    let writes = 0
    storage.beforeSave = async key => {
      // Fail the 5th record: the whole batch must be refused.
      if (key.includes("/commits/") && ++writes === 5)
        throw new Error("disk failed")
    }
    const engine = nodeOf(backend)
    // With a peer reported connected, a scheduled round would reach native.
    const connected = vi
      .spyOn(engine, "getConnectedPeerIds")
      .mockResolvedValue([somePeer])
    const rounds = vi.spyOn(engine, "syncWithAllPeers")
    await expect(backend.store(tree, records)).rejects.toThrow()
    // A failed batch stored nothing, so no round propagates it.
    expect(rounds).not.toHaveBeenCalled()
    connected.mockRestore()
    // Native recovers by rescanning: nothing of the failed batch surfaces.
    expect((await initial(backend.open(tree))).records).toEqual([])
    storage.beforeSave = undefined
    // The observer's next records are a later, unrelated store.
    const unrelated = record(20)
    await backend.store(tree, [unrelated])
    expect(await next(iterator)).toMatchObject({
      type: "records",
      phase: "live",
      records: [unrelated],
    })
    const save = vi.spyOn(storage, "saveBatch")
    await backend.store(tree, records)
    // Stage the records in one batch before publishing the registration.
    expect(
      save.mock.calls.filter(([entries]) =>
        entries.some(([key]) => key.includes("/commits/"))
      )
    ).toHaveLength(1)
    expect(
      savedKeys(save).filter(key => key.includes("/commits/"))
    ).toHaveLength(20)
    const reloaded = await initial(backend.open(tree))
    expect(reloaded.records).toHaveLength(11)
    expect(reloaded.records).toEqual(
      expect.arrayContaining([unrelated, ...records])
    )
  })

  it("stores with constant storage work and no history rereads after the initial scan", async () => {
    const backend = create()
    const engine = nodeOf(backend)
    const getHeads = vi.spyOn(engine, "getHeads")
    await backend.store(tree, [record(1)])
    const session = backend.open(tree)
    const { iterator } = await initial(session)
    // Native hydrates metadata lazily on the first edit to a cold tree.
    await nativeCommits(backend)
    const list = vi.spyOn(storage, "list")
    const scan = vi.spyOn(storage, "loadPrefix")
    const swap = vi.spyOn(storage, "compareAndSwap")
    const load = vi.spyOn(storage, "loadMany")
    await backend.store(tree, [record(2, [1])])
    expect(await next(iterator)).toMatchObject({
      type: "records",
      records: [record(2, [1])],
    })
    expect(list).not.toHaveBeenCalled()
    expect(scan).not.toHaveBeenCalled()
    expect(swap).not.toHaveBeenCalled()
    expect(getHeads).not.toHaveBeenCalled()
    // Only validate the incarnation, not the history.
    expect(load).toHaveBeenCalledExactlyOnceWith([
      expect.stringContaining(`/ids/${tree}`),
    ])
    // Readers still validate the authoritative stored history.
    expect((await initial(backend.open(tree))).records).toEqual([
      record(1),
      record(2, [1]),
    ])
  })

  it("delivers live records to concurrent sessions", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const a = await initial(backend.open(tree))
    const b = await initial(backend.open(tree))
    await backend.store(tree, [record(2, [1])])
    expect(await next(a.iterator)).toMatchObject({ type: "records" })
    expect(await next(b.iterator)).toMatchObject({ type: "records" })
    await backend.store(tree, [record(3, [2])])
    expect(await next(a.iterator)).toMatchObject({
      type: "records",
      records: [record(3, [2])],
    })
  })

  it("waits for persistence before publishing a live record", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const { iterator } = await initial(backend.open(tree))
    const engine = nodeOf(backend)
    const native = tree
    // Hydrate the resident tree first so getHeads below reads in-memory state
    // rather than blocking on the in-flight mutation.
    expect(await engine.getHeads(native)).toEqual([cid(1)])
    const entered = deferred(),
      release = deferred()
    const headsDuringSave: string[][] = []
    storage.afterSave = async keys => {
      if (!keys.some(key => key.endsWith(`/signed/${cid(2)}`))) return
      headsDuringSave.push((await engine.getHeads(native)) ?? [])
      entered.resolve()
      await release.promise
    }
    try {
      const writing = backend.store(tree, [record(2, [1])])
      await entered.promise
      expect(headsDuringSave).toEqual([[cid(1)]])
      release.resolve()
      await writing
      expect(await next(iterator)).toMatchObject({
        type: "records",
        records: [record(2, [1])],
      })
    } finally {
      release.resolve()
      storage.afterSave = undefined
    }
  })

  it("delivers both branches of a live batch without a history reread", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const { iterator } = await initial(backend.open(tree))
    const heads = vi.spyOn(nodeOf(backend), "getHeads")
    await backend.store(tree, [record(2, [1]), record(3, [1])])
    for (const n of [2, 3]) {
      expect(await next(iterator)).toMatchObject({
        type: "records",
        records: [record(n, [1])],
      })
    }
    expect(heads).not.toHaveBeenCalled()
  })

  it("reopening after a session closes reloads records and keeps observing", async () => {
    const backend = create()
    await backend.store(tree, [record(1), record(2, [1])])
    const first = backend.open(tree)
    await initial(first)
    await first.close()
    const second = backend.open(tree)
    const { iterator, records } = await initial(second)
    expect(records).toEqual([record(1), record(2, [1])])
    await backend.store(tree, [record(3, [2])])
    expect(await next(iterator)).toMatchObject({
      type: "records",
      records: [record(3, [2])],
    })
  })

  it("reports malformed persisted fragments rather than treating them as absent", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const key = (await storage.list("subduction/v1/")).find(k =>
      k.includes("/commits/signed/")
    )!
    await storage.save(
      key.replace("/commits/", "/fragments/"),
      new Uint8Array([1])
    )
    const iterator = backend.open(tree).events[Symbol.asyncIterator]()
    expect(await next(iterator)).toMatchObject({
      type: "failure",
      error: { code: "io" },
    })
    expect((await iterator.next()).done).toBe(true)
    // Deletion goes through native and does not need a readable tree.
    await backend.deleteLocal(tree)
    expect(await storage.list("subduction/v1/")).toEqual([])
  })

  // The bridge pairs stored values and decodes signed frames; Subduction
  // checks blob integrity after receiving them.
  it.each(["malformed", "missing-blob", "signed", "blob"] as const)(
    "fails loudly on persisted %s corruption",
    async kind => {
      const backend = create()
      await backend.store(tree, [record(1)])
      await backend.close()
      const key = (await storage.list("subduction/")).find(k =>
        k.includes("/commits/signed/")
      )!
      if (kind === "missing-blob")
        await storage.remove(key.replace("/signed/", "/blob/"))
      else if (kind === "blob")
        await storage.save(
          key.replace("/signed/", "/blob/"),
          new Uint8Array([99])
        )
      else
        await storage.save(
          key,
          kind === "malformed"
            ? new Uint8Array([1])
            : corruptFrame((await storage.load(key))!, "signed")
        )
      const iterator = create().open(tree).events[Symbol.asyncIterator]()
      expect(await next(iterator)).toMatchObject({ type: "failure" })
      expect((await iterator.next()).done).toBe(true)
    }
  )

  it("rescans after a failed batch and retries safely", async () => {
    const backend = create()
    const { iterator } = await initial(backend.open(tree))
    let count = 0
    storage.beforeSave = async key => {
      if (key.includes("/commits/") && ++count === 2)
        throw new Error("disk failed")
    }
    await expect(backend.store(tree, [record(1), record(2)])).rejects.toThrow()
    expect((await initial(backend.open(tree))).records).toEqual([])
    storage.beforeSave = undefined
    await backend.store(tree, [record(1), record(2)])
    // The original session keeps observing after recovery.
    let event = await next(iterator)
    while (event.type !== "records") event = await next(iterator)
    expect(event).toMatchObject({ phase: "live" })
    expect((await initial(backend.open(tree))).records).toEqual([
      record(1),
      record(2),
    ])
  })

  it("recovers record observations when publication commits but then rejects", async () => {
    const backend = create()
    const { iterator } = await initial(backend.open(tree))
    const swap = storage.compareAndSwap.bind(storage)
    vi.spyOn(storage, "compareAndSwap").mockImplementationOnce(
      async (...args) => {
        await swap(...args)
        throw new Error("ambiguous publication")
      }
    )
    await expect(backend.store(tree, [record(1)])).rejects.toThrow()
    // The committed bytes return through native's recovery scan.
    expect(await next(iterator)).toMatchObject({
      type: "records",
      phase: "live",
      records: [record(1)],
    })
    const retry = await initial(backend.open(tree))
    expect(retry.records).toEqual([record(1)])
    await backend.store(tree, [record(1)])
    expect(await next(retry.iterator)).toMatchObject({
      type: "records",
      phase: "live",
      records: [record(1)],
    })
    await retry.iterator.return!()
    expect((await initial(backend.open(tree))).records).toEqual([record(1)])
  })

  it("registers a single record's tree only once the record is durable", async () => {
    const backend = create()
    storage.beforeSave = async key => {
      if (key.includes("/commits/")) throw new Error("disk failed")
    }
    await expect(backend.store(tree, [record(1)])).rejects.toThrow()
    expect(await storage.list("subduction/v1/")).toEqual([])
  })

  it("does not publish a tree when its initial batch fails", async () => {
    const backend = create()
    storage.beforeSave = async key => {
      if (key.includes("/commits/")) throw new Error("disk failed")
    }
    await expect(
      backend.store(tree, [record(1), record(2, [1])])
    ).rejects.toThrow()
    expect(await backend.subduction.sedimentreeIds()).toEqual([])
  })

  it("flush drains in-flight stores and reports their failures without retaining them", async () => {
    const backend = create()
    const gate = deferred(),
      entered = deferred()
    storage.beforeSave = async key => {
      if (key.includes("/commits/")) {
        entered.resolve()
        await gate.promise
        throw new Error("disk failed")
      }
    }
    const writing = backend.store(tree, [record(1)]).catch(e => e)
    await entered.promise
    let settled = false
    const flushing = backend.flush([tree]).finally(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    gate.resolve()
    await expect(flushing).rejects.toBeInstanceOf(AggregateError)
    await writing
    storage.beforeSave = undefined
    // Repo keeps each document's failure; the backend does not.
    await backend.flush()
    await backend.close()
    await expect(backend.flush()).rejects.toMatchObject({ code: "closed" })
  })

  it("acknowledges stores to one tree in submission order", async () => {
    const backend = create()
    // A stored, resident tree, as for edits to an open document.
    await backend.store(tree, [record(0)])
    const gate = deferred(),
      entered = deferred()
    storage.beforeSave = async key => {
      if (key.endsWith(`/signed/${cid(1)}`)) {
        entered.resolve()
        await gate.promise
        throw new Error("disk failed")
      }
    }
    const first = backend.store(tree, [record(1, [0])]).catch(e => e)
    await entered.promise
    // The later save completes on its own, but is not acknowledged before or
    // without the earlier one.
    let acknowledged = false
    const second = backend.store(tree, [record(2, [1])]).then(() => {
      acknowledged = true
    })
    await vi.waitFor(async () =>
      expect(
        (await storage.list("subduction/")).some(key =>
          key.endsWith(`/signed/${cid(2)}`)
        )
      ).toBe(true)
    )
    expect(acknowledged).toBe(false)
    gate.resolve()
    await expect(second).rejects.toMatchObject({ operation: "store" })
    expect(await first).toBeInstanceOf(Error)
  })

  it("fences deletion immediately and allows later reacquisition", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    const { iterator } = await initial(backend.open(tree))
    const gate = deferred()
    const swap = storage.compareAndSwap.bind(storage)
    vi.spyOn(storage, "compareAndSwap").mockImplementationOnce(
      async (...args) => {
        await gate.promise
        return swap(...args)
      }
    )
    const deleting = backend.deleteLocal(tree)
    try {
      expect(await next(iterator)).toMatchObject({ type: "deleted" })
      expect((await iterator.next()).done).toBe(true)
      await expect(backend.store(tree, [record(2)])).rejects.toMatchObject({
        code: "deleted",
      })
    } finally {
      gate.resolve()
    }
    await deleting
    expect(await storage.list("subduction/v1/")).toEqual([])
    expect((await initial(backend.open(tree))).records).toEqual([])
    await backend.store(tree, [record(2)])
    expect((await initial(backend.open(tree))).records).toEqual([record(2)])
  })

  it("deletion drains a local write already in flight", async () => {
    const backend = create()
    const gate = deferred(),
      entered = deferred()
    storage.beforeSave = async key => {
      if (key.includes("/commits/")) {
        entered.resolve()
        await gate.promise
      }
    }
    const writing = backend.store(tree, [record(1)])
    await entered.promise
    const deleting = backend.deleteLocal(tree)
    gate.resolve()
    await writing
    await deleting
    expect(await storage.list("subduction/v1/")).toEqual([])
  })

  it("flush waits for an accepted deletion, but not another document's", async () => {
    const backend = create()
    const otherTree = sedimentreeId("cd".repeat(16) + "00".repeat(16))
    await backend.store(tree, [record(1)])
    const gate = deferred(),
      entered = deferred()
    const swap = storage.compareAndSwap.bind(storage)
    vi.spyOn(storage, "compareAndSwap").mockImplementationOnce(
      async (...args) => {
        entered.resolve()
        await gate.promise
        return swap(...args)
      }
    )
    const deleting = backend.deleteLocal(tree)
    await backend.flush([otherTree])
    await entered.promise
    let flushed = false
    const flushing = backend.flush([tree]).then(() => {
      flushed = true
    })
    // A later flush with nothing to wait for has settled.
    await backend.flush([otherTree])
    expect(flushed).toBe(false)
    gate.resolve()
    await flushing
    expect(await storage.list("subduction/v1/")).toEqual([])
    await deleting
  })

  it("flush reports a failed deletion once; later stores start fresh", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    vi.spyOn(storage, "compareAndSwap").mockRejectedValueOnce(
      new Error("removal failed")
    )
    const deleting = backend.deleteLocal(tree)
    const flushing = backend.flush([tree])
    await expect(deleting).rejects.toMatchObject({ operation: "delete" })
    await expect(flushing).rejects.toMatchObject({
      errors: [expect.objectContaining({ operation: "flush" })],
    })
    await backend.flush([tree])
    expect(await storedRecords(storage, tree)).toEqual([record(1)])
    await expect(backend.store(tree, [record(2)])).resolves.toBeUndefined()
  })

  it("close ends watches immediately but waits for accepted persistence before closing storage", async () => {
    const backend = create()
    const { iterator } = await initial(backend.open(tree))
    const pending = iterator.next()
    const gate = deferred(),
      entered = deferred()
    storage.beforeSave = async key => {
      if (key.includes("/commits/")) {
        entered.resolve()
        await gate.promise
      }
    }
    const writing = backend.store(tree, [record(1)])
    await entered.promise
    const closing = backend.close()
    expect(backend.close()).toBe(closing)
    expect((await pending).done).toBe(true)
    await expect(backend.store(tree, [record(2)])).rejects.toMatchObject({
      code: "closed",
    })
    let done = false
    void closing.then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(false)
    expect(storage.closeCount).toBe(0)
    gate.resolve()
    await writing
    await closing
    expect(storage.closeCount).toBe(1)
    expect((await initial(create().open(tree))).records).toEqual([record(1)])
  })

  it("closes storage once, after freeing native", async () => {
    const backend = create()
    const freed = vi.spyOn(nodeOf(backend), "free")
    storage.beforeClose = () => {
      expect(freed).toHaveBeenCalledOnce()
    }
    await Promise.all([backend.close(), backend.close()])
    expect(storage.closeCount).toBe(1)
  })

  it("rejects close when storage close fails, still freeing native", async () => {
    const backend = create()
    const freed = vi.spyOn(nodeOf(backend), "free")
    storage.beforeClose = () => {
      throw new Error("storage close failed")
    }
    const rejection = await backend.close().catch(error => error)
    expect(rejection).toBeInstanceOf(AggregateError)
    expect(rejection.errors).toEqual([new Error("storage close failed")])
    expect(freed).toHaveBeenCalledOnce()
  })

  it("closes storage even when native close fails", async () => {
    const backend = create()
    vi.spyOn(nodeOf(backend), "close").mockRejectedValue(
      new Error("native close failed")
    )
    await expect(backend.close()).rejects.toThrow("Backend close failed")
    expect(storage.closeCount).toBe(1)
  })

  it("settles close and closes storage when native close throws", async () => {
    const backend = create()
    const native = nodeOf(backend)
    const realClose = native.close.bind(native)
    const failure = new Error("native close threw")
    vi.spyOn(native, "close").mockImplementationOnce(() => {
      void realClose().catch(() => {})
      throw failure
    })
    const freed = vi.spyOn(native, "free")

    const closing = backend.close()
    const rejection = await closing.catch(error => error)
    expect(rejection).toBeInstanceOf(AggregateError)
    expect(rejection.errors).toEqual([failure])
    expect(backend.close()).toBe(closing)
    expect(freed).toHaveBeenCalledOnce()
    expect(storage.closeCount).toBe(1)
  })

  it("pins initial batches and allows immediate return during blocked acquisition", async () => {
    const backend = create()
    await backend.store(tree, [record(1)])
    await backend.store(tree, [record(2)])
    const session = backend.open(tree)
    const loaded = await initial(session)
    expect(loaded.records).toEqual([record(1), record(2)])
    const gate = deferred(),
      entered = deferred()
    storage.beforeSave = async key => {
      if (key.includes("/commits/")) {
        entered.resolve()
        await gate.promise
      }
    }
    const write = backend.store(tree, [record(3)])
    await entered.promise
    const waiting = backend.open(tree).events[Symbol.asyncIterator]()
    const pending = waiting.next()
    await waiting.return!()
    expect((await pending).done).toBe(true)
    gate.resolve()
    await write
  })
})

describe("connected peers", () => {
  const twoPeers = () =>
    [1, 2].map(n => {
      const signer = N.createMemorySigner(new Uint8Array(32).fill(n))
      return {
        signer,
        backend: new SubductionBackend({ storage: new TestStore(), signer }),
      }
    })

  it("a store accepted right after create reaches a connected peer", async () => {
    const peers = twoPeers()
    const [a, b] = peers
    const pair = PairedTransport.pair()
    try {
      await connectBackends(a.backend, b.backend, pair)
      const id = await a.backend.create([record(1)])
      // Same tick: accepted while create's round is still in flight.
      void a.backend.store(id, [record(2, [1])])
      await vi.waitFor(
        async () =>
          expect(await nodeOf(b.backend).getHeads(id)).toEqual([cid(2)]),
        { timeout: 3000, interval: 20 }
      )
    } finally {
      await pair[0].disconnect()
      for (const p of peers) await p.backend.close()
    }
  })

  it("a store accepted as a peer connects reaches that peer", async () => {
    const peers = twoPeers()
    const [a, b] = peers
    const pair = PairedTransport.pair()
    try {
      const id = await a.backend.create([record(1)])
      // An open session syncs each new connection itself.
      const session = a.backend.open(id)
      await initial(session)
      await connectBackends(a.backend, b.backend, pair)
      // Same tick: accepted while the new connection's first round is in flight.
      void a.backend.store(id, [record(2, [1])])
      await vi.waitFor(
        async () =>
          expect(await nodeOf(b.backend).getHeads(id)).toEqual([cid(2)]),
        { timeout: 3000, interval: 20 }
      )
    } finally {
      await pair[0].disconnect()
      for (const p of peers) await p.backend.close()
    }
  })
})
