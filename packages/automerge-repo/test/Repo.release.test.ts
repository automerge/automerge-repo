import { afterEach, describe, expect, it, vi } from "vitest"
import { Repo } from "../src/Repo.js"
import { MemoryBackend } from "../src/sedimentree/memory/MemoryBackend.js"
import { generateAutomergeUrl } from "../src/automerge/url.js"
import type { DocumentId } from "../src/types.js"
import { flushGC, gcAvailable } from "./helpers/flushGC.js"
import { trackSessions } from "./helpers/releases.js"
import { scriptedBackend } from "./helpers/scriptedBackend.js"

type Doc = { count: number }

const itGC = gcAvailable ? it : it.skip

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(r => (resolve = r))
  return { promise, resolve }
}

describe("Repo document release", () => {
  const repos: Repo[] = []
  const repo = (backend: MemoryBackend) => {
    const r = new Repo({ backend })
    repos.push(r)
    return r
  }
  afterEach(async () => {
    await Promise.all(repos.splice(0).map(r => r.shutdown()))
  })

  /** Create a document with `count: 1` and drop every handle to it. */
  async function created(r: Repo): Promise<DocumentId> {
    const handle = await r.create<Doc>({ count: 0 })
    await handle.change(d => {
      d.count = 1
    })
    return handle.documentId
  }

  itGC("releases a document nothing holds, keeping its history", async () => {
    const backend = new MemoryBackend()
    const sessions = trackSessions(backend)
    const r = repo(backend)
    const id = await created(r)
    expect(await sessions.released(id)).toBe(true)
    expect(r.handles[id]).toBeUndefined()
    const found = await r.find<Doc>(id)
    expect(found.doc()).toEqual({ count: 1 })
    expect(sessions.opened(id)).toBe(2)
  })

  itGC("keeps a document loaded while its handle is held", async () => {
    const backend = new MemoryBackend()
    const sessions = trackSessions(backend)
    const r = repo(backend)
    const handle = await r.create<Doc>({ count: 0 })
    await flushGC()
    expect(sessions.closed(handle.documentId)).toBe(0)
    expect(r.handles[handle.documentId]).toBe(handle)
    expect(await r.find(handle.documentId)).toBe(handle)
  })

  itGC("keeps a document loaded while a listener is attached", async () => {
    const backend = new MemoryBackend()
    const sessions = trackSessions(backend)
    const r = repo(backend)
    // Not a mock: recorded payloads would hold the handle.
    let changes = 0
    const changed = () => void changes++
    const id = await created(r)
    ;(await r.find<Doc>(id)).on("change", changed)
    await flushGC()
    expect(sessions.closed(id)).toBe(0)
    // Edits from another handle still reach the listener.
    await (
      await r.find<Doc>(id)
    ).change(d => {
      d.count = 2
    })
    expect(changes).toBeGreaterThan(0)
    ;(await r.find<Doc>(id)).off("change", changed)
    expect(await sessions.released(id)).toBe(true)
  })

  itGC("keeps a document loaded while a query is subscribed", async () => {
    const backend = new MemoryBackend()
    const sessions = trackSessions(backend)
    const r = repo(backend)
    const id = await created(r)
    const unsubscribe = r.query(id).subscribe(() => {})
    await flushGC()
    expect(sessions.closed(id)).toBe(0)
    unsubscribe()
    expect(await sessions.released(id)).toBe(true)
  })

  itGC("releases a document once a heads query is unsubscribed", async () => {
    const backend = new MemoryBackend()
    const sessions = trackSessions(backend)
    const r = repo(backend)
    const id = await created(r)
    const url = await r
      .find<Doc>(id)
      .then(found => found.view(found.heads()).url)
    const unsubscribe = r.query(url).subscribe(() => {})
    await flushGC()
    expect(sessions.closed(id)).toBe(0)
    unsubscribe()
    // A kept unsubscribe function must not keep the document loaded.
    expect(await sessions.released(id)).toBe(true)
    void unsubscribe
  })

  itGC(
    "keeps a document loaded while a view or sub-handle is held",
    async () => {
      const backend = new MemoryBackend()
      const sessions = trackSessions(backend)
      const r = repo(backend)
      const id = await created(r)
      let view: unknown = await r
        .find<Doc>(id)
        .then(found => found.view(found.heads()))
      let sub: unknown = (await r.find<{ count: number }>(id)).sub("count")
      await flushGC()
      expect(sessions.closed(id)).toBe(0)
      view = undefined
      await flushGC()
      expect(sessions.closed(id)).toBe(0)
      sub = undefined
      expect(await sessions.released(id)).toBe(true)
      void view
      void sub
    }
  )

  itGC("keeps a document loaded while a find() is pending", async () => {
    const { backend, session } = scriptedBackend()
    const r = repo(backend)
    const finding = r.find(generateAutomergeUrl())
    const current = await session()
    await flushGC()
    expect(current.close).not.toHaveBeenCalled()
    void finding.catch(() => {})
  })

  itGC("releases only after a store in flight settles", async () => {
    const blocked = gate()
    let block = false
    const backend = new MemoryBackend({
      beforeStore: () => (block ? blocked.promise : undefined),
    })
    const sessions = trackSessions(backend)
    const r = repo(backend)
    const { id, write } = await (async () => {
      const handle = await r.create<Doc>({ count: 0 })
      block = true
      const write = handle.change(d => {
        d.count = 5
      })
      return { id: handle.documentId, write }
    })()
    await flushGC()
    // Nothing holds a handle; the store in flight keeps the document.
    expect(sessions.closed(id)).toBe(0)
    blocked.resolve()
    await write
    block = false
    expect(await sessions.released(id)).toBe(true)
    expect((await r.find<Doc>(id)).doc()).toEqual({ count: 5 })
  })

  itGC(
    "holds a document whose save failed, with its unsaved edits",
    async () => {
      let fail = false
      const backend = new MemoryBackend({
        beforeStore: () => {
          if (fail) throw new Error("disk full")
        },
      })
      const sessions = trackSessions(backend)
      const r = repo(backend)
      const id = await (async () => {
        const handle = await r.create<Doc>({ count: 0 })
        fail = true
        await expect(
          handle.change(d => {
            d.count = 1
          })
        ).rejects.toThrow("disk full")
        return handle.documentId
      })()
      fail = false
      await flushGC(5)
      expect(sessions.closed(id)).toBe(0)
      await expect(r.flush()).rejects.toThrow("Repo flush failed")
      // Found again, it is the same document, unsaved edits included.
      const found = await r.find<Doc>(id)
      expect(found.doc()).toEqual({ count: 1 })
      expect(sessions.opened(id)).toBe(1)
    }
  )

  itGC("retries closing a session on flush when it failed", async () => {
    const { backend, session } = scriptedBackend()
    const r = repo(backend)
    await (async () => {
      await r.create<Doc>({ count: 0 })
    })()
    const current = await session()
    current.close.mockRejectedValueOnce(new Error("close failed"))
    await vi.waitFor(async () => {
      await flushGC(1)
      expect(current.close).toHaveBeenCalledTimes(1)
    })
    await r.flush()
    await vi.waitFor(() => expect(current.close).toHaveBeenCalledTimes(2))
  })

  itGC("announces a document again when it is loaded again", async () => {
    const backend = new MemoryBackend()
    const sessions = trackSessions(backend)
    const r = repo(backend)
    const announced: DocumentId[] = []
    r.on("document", ({ handle }) => announced.push(handle.documentId))
    const id = await created(r)
    expect(await sessions.released(id)).toBe(true)
    await r.find(id)
    expect(announced).toEqual([id, id])
  })
})
