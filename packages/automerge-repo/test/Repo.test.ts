import { next as A } from "@automerge/automerge"
import bs58check from "bs58check"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Repo, type RepoConfig } from "../src/Repo.js"
import { DocHandle } from "../src/types/DocHandle.js"
import {
  binaryToDocumentId,
  documentIdToBinary,
  encodeHeads,
  stringifyDocumentUrl,
} from "../src/DocumentUrl.js"
import {
  generateAutomergeUrl,
  parseAutomergeUrl,
  stringifyAutomergeUrl,
  type AutomergeUrl,
} from "../src/automerge/url.js"
import { MemoryBackend } from "../src/sedimentree/memory/MemoryBackend.js"
import { commitId, idBytes, sedimentreeId } from "../src/sedimentree/index.js"
import {
  extractRecords,
  isBoundary,
} from "../src/sedimentree/automerge/index.js"
import { commitStores } from "./helpers/commitStores.js"
import { scriptedBackend } from "./helpers/scriptedBackend.js"
import { setLoggerFactory } from "../src/Logger.js"
import type {
  AnyDocumentId,
  BinaryDocumentId,
  DocumentId,
  RepoId,
} from "../src/types.js"

const backendIdOf = (id: DocumentId) => sedimentreeId(documentIdToBinary(id)!)

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

describe("backend-driven Repo", () => {
  const repos: Repo[] = []
  const releases: (() => void)[] = []
  const repo = (backend?: MemoryBackend, config: RepoConfig = {}) => {
    const result = new Repo({ backend, ...config })
    repos.push(result)
    return result
  }
  afterEach(async () => {
    releases.splice(0).forEach(release => release())
    await Promise.all(repos.splice(0).map(r => r.shutdown()))
  })

  it("keeps zero-config creation local and returns full shared DocHandles", async () => {
    const r = repo()
    const creating = r.create({ count: 0 })
    expect(creating).toBeInstanceOf(Promise)
    const handle = await creating
    expect(handle).toBeInstanceOf(DocHandle)
    expect(documentIdToBinary(handle.documentId)).toHaveLength(32)
    expect(await r.find(handle.url)).toBe(handle)
    expect(await r.find(handle.documentId)).toBe(handle)
    expect(r.handles[handle.documentId]).toBe(handle)
    expect(handle.doc()).toEqual({ count: 0 })
    expect((await r.create()).doc()).toEqual({})
    await expect(r.find(generateAutomergeUrl())).rejects.toThrow("unavailable")
  })

  it("has a configured or generated id and rejects an empty one", () => {
    expect(repo(undefined, { id: "tab-1" as RepoId }).id).toBe("tab-1")
    expect(repo().id).toMatch(/^[0-9a-f-]{36}$/)
    expect(() => new Repo({ id: "" as RepoId })).toThrow(TypeError)
  })

  it.each([
    "network",
    "storage",
    "sharePolicy",
    "shareConfig",
    "denylist",
    "peerId",
    "isEphemeral",
    "enableRemoteHeadsGossiping",
    "saveDebounceRate",
    "idFactory",
  ])("rejects the v2 option %s", key => {
    const config = { [key]: {} } as RepoConfig
    expect(() => new Repo(config)).toThrow(TypeError)
    expect(() => new Repo(config)).toThrow(`RepoConfig.${key} `)
  })

  it("creates documents under the backend's minted 32-byte ID", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    const bytes = documentIdToBinary(handle.documentId)!
    expect(bytes).toHaveLength(32)
    await r.removeFromCache(handle.documentId)
    expect((await r.find(handle.url)).doc()).toEqual({ count: 0 })
  })

  it("merges stored history after the backend mints the same ID again", async () => {
    const backend = new MemoryBackend({
      mintDocumentId: () => new Uint8Array(32).fill(5),
    })
    const r = repo(backend)
    const first = await r.create({ left: 1 })
    await r.removeFromCache(first.documentId)
    const second = await r.create({ right: 2 })
    expect(second.documentId).toBe(first.documentId)
    await vi.waitFor(() => expect(second.doc()).toEqual({ left: 1, right: 2 }))
    expect(await r.create({ third: 3 })).toBe(second)
    expect(second.doc()).toEqual({ left: 1, right: 2, third: 3 })
  })

  it("uses the backend's mintDocumentId", async () => {
    const minted = new Uint8Array(32).fill(5)
    const backend = new MemoryBackend({ mintDocumentId: () => minted })
    const handle = await repo(backend).create({ count: 0 })
    expect(documentIdToBinary(handle.documentId)).toEqual(minted)
  })

  it("opens a v2 ID in any form as one handle, without rewriting its URL", async () => {
    const backend = new MemoryBackend()
    const short = new Uint8Array(16).fill(3) as BinaryDocumentId
    const shortUrl = `automerge:${binaryToDocumentId(short)}` as AutomergeUrl
    const long = new Uint8Array(32) as BinaryDocumentId
    long.set(short)
    const longUrl = `automerge:${bs58check.encode(long)}` as AutomergeUrl
    await backend.store(
      sedimentreeId(long),
      extractRecords(A.from({ count: 7 }))
    )
    const r = repo(backend)
    const handle = await r.find<{ count: number }>(shortUrl)
    expect(handle.doc()).toEqual({ count: 7 })
    expect(handle.url).toBe(shortUrl)
    expect(documentIdToBinary(handle.documentId)).toEqual(long)
    for (const id of [short, long, binaryToDocumentId(long), longUrl]) {
      expect(await r.find(id)).toBe(handle)
    }
    expect(r.query(longUrl)).toBe(r.query(shortUrl))
  })

  it("imports into an unavailable lookup and announces it once", async () => {
    const r = repo()
    const id = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const announced = vi.fn()
    r.on("document", announced)
    const query = r.findWithProgress<{ count: number }>(id)
    const handle = r.handles[id] as DocHandle<{ count: number }>
    await vi.waitFor(() => expect(query.peek().state).toBe("unavailable"))
    expect(await r.import(A.save(A.from({ count: 1 })), { docId: id })).toBe(
      handle
    )
    expect(handle.doc()).toEqual({ count: 1 })
    expect(query.peek().state).toBe("ready")
    expect(await query.whenReady()).toBe(handle)
    expect(announced).toHaveBeenCalledOnce()
    await handle.change(d => (d.count = 2))
    expect(handle.doc()).toEqual({ count: 2 })
  })

  it("does not allow edits or announce a document before its first snapshot", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const id = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const announced = vi.fn()
    r.on("document", announced)
    const query = r.query<{ count: number }>(id)
    const handle = r.handles[id] as DocHandle<{ count: number }>
    expect(handle.isReady()).toBe(false)
    expect(query.state().status).toBe("loading")
    expect(announced).not.toHaveBeenCalled()
    expect(() => handle.change(d => (d.count = 2))).toThrow("not ready")

    const source = A.from({ count: 1 })
    await backend.store(backendIdOf(id), extractRecords(source))
    await vi.waitFor(() =>
      expect(query.state()).toEqual({ status: "ready", handle })
    )
    expect(await r.find(id)).toBe(handle)
    expect(handle.isReady()).toBe(true)
    expect(handle.doc()).toEqual({ count: 1 })
    expect(announced).toHaveBeenCalledOnce()
    expect(announced).toHaveBeenCalledWith({ handle })
    await handle.change(d => (d.count = 2))
    expect(announced).toHaveBeenCalledOnce()
  })

  it("preserves change options, event payloads, scoped handles and fixed views", async () => {
    const r = repo(new MemoryBackend())
    const handle = await r.create({ count: 0, nested: { value: 1 } })
    const old = handle.view(handle.heads())
    const sub = handle.sub("nested", "value")
    const changed = vi.fn()
    sub.on("change", changed)
    const saving = sub.change(2, { message: "edit", time: 0 })
    expect(saving).toBeInstanceOf(Promise)
    expect(sub.doc()).toBe(2)
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({ handle: sub, doc: 2 })
    )
    expect(old.doc()).toEqual({ count: 0, nested: { value: 1 } })
    await saving
    expect(await r.find(sub.url)).toBe(sub)
    expect(await r.find(old.url)).toBe(old)
    expect(
      A.inspectChange(handle.fullDoc(), A.getHeads(handle.fullDoc())[0])
        ?.message
    ).toBe("edit")
    expect(handle.history()).toHaveLength(2)
  })

  it("applies edits immediately but waits for local recoverability", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    const blocked = gate(),
      started = gate()
    releases.push(blocked.resolve)
    const store = backend.store.bind(backend)
    vi.spyOn(backend, "store").mockImplementation(async (id, records) => {
      started.resolve()
      await blocked.promise
      await store(id, records)
    })
    let settled = false
    const saved = handle.change(doc => {
      doc.count = 1
    })
    void saved.then(() => {
      settled = true
    })
    expect(handle.doc()).toEqual({ count: 1 })
    await started.promise
    expect(settled).toBe(false)
    const flushing = r.flush()
    blocked.resolve()
    await Promise.all([saved, flushing])
    expect(settled).toBe(true)
  })

  it("treats an ambiguous store failure as failed and does not retry it", async () => {
    let fail = false
    const backend = new MemoryBackend({
      beforeStore: () => {
        if (!fail) return
        fail = false
        throw new Error("saved but receipt lost")
      },
    })
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    const store = vi.spyOn(backend, "store")
    fail = true
    await expect(
      handle.change(doc => {
        doc.count = 1
      })
    ).rejects.toThrow("receipt lost")
    expect(handle.doc()).toEqual({ count: 1 })
    await expect(r.flush()).rejects.toThrow("Repo flush failed")
    await expect(r.flush()).rejects.toThrow("Repo flush failed")
    expect(store).toHaveBeenCalledOnce()
  })

  it("flush rejects remaining failures; shutdown still attempts every cleanup", async () => {
    let fail = false
    const backend = new MemoryBackend({
      beforeStore: () => {
        if (fail) throw new Error("disk unavailable")
      },
    })
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    fail = true
    const close = vi.spyOn(backend, "close")
    await expect(
      handle.change(doc => {
        doc.count++
      })
    ).rejects.toThrow("disk unavailable")
    await expect(r.flush()).rejects.toThrow("Repo flush failed")
    await expect(r.shutdown()).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledTimes(1)
    expect(handle.doc()).toEqual({ count: 1 })
    expect(() =>
      handle.change(doc => {
        doc.count++
      })
    ).toThrow("closed")
    await expect(r.create()).rejects.toThrow("shut down")
    expect(r.shutdown()).toBe(r.shutdown())
  })

  it("awaits backend creation without promising remote delivery", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const blocked = gate(),
      created = gate()
    releases.push(blocked.resolve)
    const create = backend.create.bind(backend)
    vi.spyOn(backend, "create").mockImplementation(async records => {
      created.resolve()
      await blocked.promise
      return create(records)
    })
    let settled = false
    const creating = r.create({ count: 0 })
    void creating.then(() => {
      settled = true
    })
    await created.promise
    expect(settled).toBe(false)
    blocked.resolve()
    const handle = await creating
    expect(handle.doc()).toEqual({ count: 0 })
  })

  it("adopts a lookup that starts while backend creation is pending", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const blocked = gate(),
      stored = gate()
    releases.push(blocked.resolve)
    const create = backend.create.bind(backend)
    let documentId!: ReturnType<typeof binaryToDocumentId>
    vi.spyOn(backend, "create").mockImplementation(async records => {
      const id = await create(records)
      documentId = binaryToDocumentId(idBytes(id) as BinaryDocumentId)
      stored.resolve()
      await blocked.promise
      return id
    })
    const creating = r.create({ count: 1 })
    await stored.promise
    const finding = r.find(documentId)
    const loaded = await finding
    blocked.resolve()
    expect(await creating).toBe(loaded)
    expect(loaded.doc()).toEqual({ count: 1 })
  })

  it("drains pending creation at shutdown without late handle registration", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const blocked = gate(),
      started = gate()
    releases.push(blocked.resolve)
    const create = backend.create.bind(backend)
    vi.spyOn(backend, "create").mockImplementation(async records => {
      started.resolve()
      await blocked.promise
      return create(records)
    })
    const creating = r.create({ count: 0 })
    const rejected = expect(creating).rejects.toThrow("shut down")
    await started.promise
    const closing = r.shutdown()
    blocked.resolve()
    await Promise.all([closing, rejected])
    expect(r.handles).toEqual({})
  })

  it("imports supplied IDs, merges existing history, and preserves handle identity", async () => {
    const r = repo(new MemoryBackend())
    const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
    const handle = await r.import<{
      count: number
      left?: number
      right?: number
    }>(A.save(A.from({ count: 0 })), { docId: documentId })
    expect(handle.documentId).toBe(documentId)
    const fork = A.change(A.clone(handle.fullDoc()), doc => {
      doc.right = 2
    })
    await handle.change(doc => {
      doc.left = 1
    })
    expect(await r.import(A.save(fork), { docId: documentId })).toBe(handle)
    expect(handle.doc()).toEqual({ count: 0, left: 1, right: 2 })
    const exported = await r.export(handle.url)
    expect(A.load(exported!)).toEqual(handle.doc())
    const cloned = await r.clone(handle)
    expect(cloned.documentId).not.toBe(handle.documentId)
    expect(cloned.heads()).toEqual(handle.heads())
    await r.flush()
  })

  it("reloads a fragmented import merged into an existing ID", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const handle = await r.create({ count: 0, local: false })
    let fork = A.clone(handle.fullDoc())
    let count = 0
    // Hashes are random: keep going until some commit is a fragment boundary.
    let fragmented = false
    while (count < 1200 || !fragmented) {
      fork = A.change(fork, { time: 0 }, doc => {
        doc.count = ++count
      })
      fragmented ||= isBoundary(commitId(A.getHeads(fork)[0]))
    }
    await handle.change(doc => {
      doc.local = true
    })
    const store = vi.spyOn(backend, "store")
    expect(await r.import(A.save(fork), { docId: handle.documentId })).toBe(
      handle
    )
    // A merge stores its commits and their fragments in one batch.
    const stores = commitStores(store)
    expect(stores).toHaveLength(1)
    const kinds = new Set(stores[0][1].map(record => record.kind))
    expect(kinds).toEqual(new Set(["commit", "fragment"]))
    const heads = A.getHeads(handle.fullDoc())
    const historyLength = A.getAllChanges(handle.fullDoc()).length
    await r.removeFromCache(handle.documentId)
    const reloaded = await r.find<{ count: number; local: boolean }>(
      handle.documentId
    )
    expect(reloaded.doc()).toEqual({ count, local: true })
    expect(A.getHeads(reloaded.fullDoc())).toEqual(heads)
    expect(A.getAllChanges(reloaded.fullDoc())).toHaveLength(historyLength)
  })

  it("imports into an uncached stored document without replacing its history", async () => {
    const r = repo(new MemoryBackend())
    const handle = await r.create<{
      count: number
      left?: number
      right?: number
    }>({ count: 0 })
    const fork = A.change(A.clone(handle.fullDoc()), doc => {
      doc.right = 2
    })
    await handle.change(doc => {
      doc.left = 1
    })
    await r.removeFromCache(handle.documentId)
    expect(() =>
      handle.change(doc => {
        doc.count++
      })
    ).toThrow("closed")
    const imported = await r.import(A.save(fork), { docId: handle.documentId })
    expect(imported).not.toBe(handle)
    expect(imported.doc()).toEqual({ count: 0, left: 1, right: 2 })
  })

  it("deletes a generation and permits explicit ID reuse", async () => {
    const r = repo(new MemoryBackend())
    const handle = await r.create({ count: 0 })
    const sub = handle.sub("count")
    const deleted = vi.fn()
    sub.on("delete", deleted)
    await r.delete(handle.url)
    expect(handle.isDeleted()).toBe(true)
    expect(deleted).toHaveBeenCalledTimes(1)
    expect(r.query(handle.url).state().status).toBe("loading")
    const imported = await r.import(A.save(A.from({ count: 10 })), {
      docId: handle.documentId,
    })
    expect(imported).not.toBe(handle)
    expect(imported.doc()).toEqual({ count: 10 })
    expect(
      sedimentreeId(documentIdToBinary(imported.documentId)!)
    ).toBeDefined()
  })

  it("deletes unopened stored history without opening a session", async () => {
    const backend = new MemoryBackend()
    const tree = await backend.create(extractRecords(A.from({ old: 1 })))
    const documentId = binaryToDocumentId(idBytes(tree) as BinaryDocumentId)
    const r = repo(backend)
    const open = vi.spyOn(backend, "open")
    const remove = vi.spyOn(backend, "deleteLocal")
    const deleted = vi.fn()
    r.on("delete-document", deleted)
    const deleting = r.delete(documentId)
    expect(open).not.toHaveBeenCalled()
    await expect(r.find(documentId)).rejects.toMatchObject({ code: "deleted" })
    expect(r.handles[documentId]).toBeUndefined()
    await deleting
    expect(remove).toHaveBeenCalledOnce()
    expect(deleted).toHaveBeenCalledWith({ documentId })
    expect(r.handles[documentId]).toBeUndefined()
    const imported = await r.import(A.save(A.from({ count: 10 })), {
      docId: documentId,
    })
    expect(imported.doc()).toEqual({ count: 10 })
  })

  it("deleting an unknown ID still asks the backend and emits", async () => {
    const r = repo()
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const deleted = vi.fn()
    r.on("delete-document", deleted)
    await expect(r.delete(documentId)).resolves.toBeUndefined()
    // The backend cannot prove the ID held no history, so deletion is reported.
    expect(deleted).toHaveBeenCalledWith({ documentId })
    expect(r.handles[documentId]).toBeUndefined()
  })

  describe("default backend", () => {
    it("keeps history for find() after a document leaves the cache", async () => {
      const r = repo()
      const handle = await r.create({ count: 0 })
      await handle.change(d => (d.count = 1))
      await r.removeFromCache(handle.documentId)
      expect(r.handles[handle.documentId]).toBeUndefined()
      const found = await r.find<{ count: number }>(handle.url)
      expect(found).not.toBe(handle)
      expect(found.doc()).toEqual({ count: 1 })
    })

    it("reports an unknown document as unavailable", async () => {
      const r = repo()
      const id = parseAutomergeUrl(generateAutomergeUrl()).documentId
      await expect(r.find(id)).rejects.toThrow(/unavailable/)
    })

    it("does not share history between Repos", async () => {
      const handle = await repo().create({ count: 0 })
      await expect(repo().find(handle.url)).rejects.toThrow(/unavailable/)
    })
  })

  it("shutdown cannot overtake an already accepted deletion", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    const remove = vi.spyOn(backend, "deleteLocal")
    const deleting = r.delete(handle.url)
    expect(() =>
      handle.change(doc => {
        doc.count++
      })
    ).toThrow("deleted")
    await Promise.all([deleting, r.shutdown()])
    expect(remove).toHaveBeenCalledTimes(1)
    expect(handle.isDeleted()).toBe(true)
  })

  it("deletion listeners cannot prevent backend deletion or teardown", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    const remove = vi.spyOn(backend, "deleteLocal")
    handle.on("delete", () => {
      void r.shutdown()
      throw new Error("listener failed")
    })
    await expect(r.delete(handle.url)).resolves.toBeUndefined()
    await r.shutdown()
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it("backend-observed deletion unregisters the old generation", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    await backend.deleteLocal(
      sedimentreeId(documentIdToBinary(handle.documentId)!)
    )
    await vi.waitFor(() => expect(handle.isDeleted()).toBe(true))
    expect(r.handles[handle.documentId]).toBeUndefined()
    const imported = await r.import(A.save(A.from({ count: 2 })), {
      docId: handle.documentId,
    })
    expect(imported).not.toBe(handle)
    expect(imported.doc()).toEqual({ count: 2 })
  })

  it("backend deletion listeners cannot acquire the invalidated handle", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const handle = await r.create({ count: 0 })
    let finding: Promise<unknown> | undefined
    let rejected: Promise<unknown> | undefined
    handle.on("delete", () => {
      finding = r.find(handle.documentId)
      rejected = expect(finding).rejects.toMatchObject({ code: "deleted" })
    })
    await backend.deleteLocal(
      sedimentreeId(documentIdToBinary(handle.documentId)!)
    )
    await vi.waitFor(() => expect(finding).toBeDefined())
    await rejected
  })

  it.each(["shutdown", "delete", "removeFromCache"] as const)(
    "%s rejects pending fixed-head lookups and releases listeners",
    async operation => {
      const r = repo(new MemoryBackend())
      const handle = await r.create({ count: 0 })
      const fork = A.change(A.clone(handle.fullDoc()), doc => {
        doc.count = 2
      })
      const url = stringifyAutomergeUrl({
        documentId: handle.documentId,
        heads: encodeHeads(A.getHeads(fork)),
      })
      const baseline = handle.listenerCount("heads-changed")
      const finding = r.find(url)
      const rejected = expect(finding).rejects.toThrow()
      await Promise.resolve()
      if (operation === "shutdown") await r.shutdown()
      else if (operation === "delete") await r.delete(handle.url)
      else await r.removeFromCache(handle.documentId)
      await rejected
      expect(handle.listenerCount("heads-changed")).toBe(baseline)
    }
  )

  it("throwing progress subscribers cannot interrupt shutdown", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const close = vi.spyOn(backend, "close")
    const url = generateAutomergeUrl()
    r.query(url).subscribe(() => {
      throw new Error("subscriber failed")
    })
    const finding = r.find(url)
    const rejected = expect(finding).rejects.toThrow("shut down")
    await expect(r.shutdown()).resolves.toBeUndefined()
    await rejected
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("shutdown logs a rejected backend close and still resolves", async () => {
    const error = vi.fn()
    setLoggerFactory(() => ({ ...console, error }))
    try {
      const backend = new MemoryBackend()
      const r = repo(backend)
      const one = await r.create({ count: 0 })
      const two = await r.create({ count: 0 })
      const failure = new Error("close failed")
      const flush = vi.spyOn(backend, "flush")
      const closeBackend = backend.close.bind(backend)
      const close = vi.spyOn(backend, "close").mockImplementation(async () => {
        await closeBackend()
        throw failure
      })
      const writing = one.change(doc => {
        doc.count++
      })
      const finding = r.find(generateAutomergeUrl())
      const rejected = expect(finding).rejects.toThrow("shut down")
      await expect(r.shutdown()).resolves.toBeUndefined()
      await expect(writing).resolves.toBeUndefined()
      await rejected
      expect(close).toHaveBeenCalledTimes(1)
      expect(flush.mock.invocationCallOrder[0]).toBeLessThan(
        close.mock.invocationCallOrder[0]
      )
      expect(error).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledWith("error during Repo shutdown", failure)
      for (const handle of [one, two])
        expect(() =>
          handle.change(doc => {
            doc.count++
          })
        ).toThrow("closed")
    } finally {
      setLoggerFactory(() => console)
    }
  })

  it("aborts only one caller's wait and retains progress during loading", async () => {
    const scripted = scriptedBackend()
    const r = repo(scripted.backend)
    const url = generateAutomergeUrl()
    const controller = new AbortController()
    const one = r.find(url, { signal: controller.signal })
    const rejected = expect(one).rejects.toBe("cancelled")
    const two = r.find(url)
    const stillWaiting = vi.fn()
    void two.then(stillWaiting, stillWaiting)
    controller.abort("cancelled")
    await rejected
    expect(r.query(url).state().status).toBe("loading")
    const session = await scripted.session()
    await session.push({ type: "local-load-complete" })
    expect(stillWaiting).not.toHaveBeenCalled()
    expect(r.query(url).state().status).toBe("loading")
  })

  it("makes an empty lookup unavailable without preventing later history", async () => {
    const backend = new MemoryBackend()
    const r = repo(backend)
    const url = generateAutomergeUrl()
    const { documentId } = parseAutomergeUrl(url)
    const progress = r.query<{ count: number }>(url)
    const states: string[] = []
    progress.subscribe(state => states.push(state.status))
    await vi.waitFor(() => expect(progress.state().status).toBe("unavailable"))
    await backend.store(
      backendIdOf(documentId),
      extractRecords(A.from({ count: 3 }))
    )
    await vi.waitFor(() => expect(progress.state().status).toBe("ready"))
    expect((await r.find<{ count: number }>(url)).doc()).toEqual({ count: 3 })
    expect(states).toContain("unavailable")
    expect(states).not.toContain("failed")
  })

  it("reports open errors as query failures", async () => {
    const backend = new MemoryBackend()
    vi.spyOn(backend, "open").mockImplementation(() => {
      throw new Error("open failed")
    })
    const r = repo(backend)
    expect(r.query(generateAutomergeUrl()).state()).toMatchObject({
      status: "failed",
      error: { message: "open failed" },
    })
  })

  it("query validates ids like find", () => {
    const r = repo(new MemoryBackend())
    expect(() => r.query("not-an-id" as AnyDocumentId)).toThrow()
  })

  it("query settles deleted on Repo.delete and DocHandle.delete", async () => {
    const r = repo(new MemoryBackend())
    const a = await r.create({ count: 0 })
    const b = await r.create({ count: 0 })
    const qa = r.query(a.url)
    const qb = r.query(b.url)
    const deleted = vi.fn()
    r.on("delete-document", deleted)
    await r.delete(a.url)
    b.delete()
    expect(qa.state()).toEqual({ status: "deleted" })
    expect(qb.state()).toEqual({ status: "deleted" })
    expect(deleted).toHaveBeenCalledWith({ documentId: a.documentId })
    expect(deleted).toHaveBeenCalledWith({ documentId: b.documentId })
    await expect(r.find(b.url)).resolves.not.toBe(b)
  })

  it("rejects a URL of another doc type without a matching type", async () => {
    const r = repo(new MemoryBackend())
    const handle = await r.create({ n: 0 })
    const url = stringifyDocumentUrl({
      documentId: handle.documentId,
      scheme: "gcounter",
    })
    // @ts-expect-error a gcounter URL needs its doc type
    expect(() => r.query(url)).toThrow(/of doc type gcounter/)
    // @ts-expect-error a gcounter URL needs its doc type
    await expect(r.find(url)).rejects.toThrow(/of doc type gcounter/)
  })

  it("query resolves heads and path URLs to view and sub handles", async () => {
    const r = repo(new MemoryBackend())
    const handle = await r.create({ items: ["a"] })
    const at = handle.heads()
    await handle.change(d => void d.items.push("b"))
    const view = r
      .query<any>(
        stringifyAutomergeUrl({ documentId: handle.documentId, heads: at })
      )
      .state()
    expect(view.status === "ready" && view.handle.doc()).toEqual({
      items: ["a"],
    })
    const sub = r.query<any>(handle.sub("items").url).state()
    expect(sub.status === "ready" && sub.handle.doc()).toEqual(["a", "b"])
  })

  it("find(url#heads) still resolves after removeAllListeners", async () => {
    const r = repo(new MemoryBackend())
    const handle = await r.create({ n: 0 })
    const fork = A.change(A.clone(handle.fullDoc()), d => void (d.n = 1))
    const url = stringifyAutomergeUrl({
      documentId: handle.documentId,
      heads: encodeHeads(A.getHeads(fork)),
    })
    const found = r.find<{ n: number }>(url)
    handle.removeAllListeners()
    await r.import(A.save(fork), { docId: handle.documentId })
    expect((await found).doc().n).toBe(1)
  })

  it("findWithProgress maps deletion to the deprecated failed state", async () => {
    const r = repo(new MemoryBackend())
    const handle = await r.create({ count: 0 })
    const progress = r.findWithProgress(handle.url)
    expect(progress.peek().sources).toEqual({ backend: "ready" })
    await r.delete(handle.url)
    expect(progress.peek()).toMatchObject({
      state: "failed",
      error: { message: expect.stringContaining("deleted") },
    })
  })
})
