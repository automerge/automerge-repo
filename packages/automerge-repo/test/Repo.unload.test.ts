import { afterEach, describe, expect, it, vi } from "vitest"
import { Repo } from "../src/Repo.js"
import { MemoryBackend } from "../src/sedimentree/memory/MemoryBackend.js"
import { trackSessions } from "./helpers/releases.js"
import { gcAvailable, waitForGC } from "./helpers/flushGC.js"
import { scriptedBackend } from "./helpers/scriptedBackend.js"
import { next as A } from "@automerge/automerge"
import { commitId } from "../src/sedimentree/index.js"
import {
  generateAutomergeUrl,
  parseAutomergeUrl,
} from "../src/automerge/url.js"

type Doc = { count: number; items: { n: number }[] }

const itGC = gcAvailable ? it : it.skip

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(r => (resolve = r))
  return { promise, resolve }
}

const repos: Repo[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(repos.splice(0).map(r => r.shutdown()))
})

/** A Repo whose backend's stores fail while `failing.on` is set, and wait
 * on `failing.gate` if one is set. */
function setup() {
  const failing: { on: boolean; gate?: Promise<void> } = { on: false }
  const backend = new MemoryBackend({
    beforeStore: () => {
      if (failing.on) throw new Error("disk full")
      return failing.gate
    },
  })
  const sessions = trackSessions(backend)
  const repo = new Repo({ backend })
  repos.push(repo)
  return { repo, backend, sessions, failing }
}

async function created(repo: Repo) {
  const handle = await repo.create<Doc>({ count: 0, items: [] })
  await handle.change(d => {
    d.count = 1
  })
  return handle
}

describe("repo.unload", () => {
  it("unloads a document whose handles are held, invalidating them", async () => {
    const { repo, sessions } = setup()
    const handle = await created(repo)
    const sub = handle.sub("items")
    const view = handle.view(handle.heads())
    const states: string[] = []
    repo.query(handle.url).subscribe(state => states.push(state.status))
    const unloaded = vi.fn()
    handle.on("unload", unloaded)
    const announced: string[] = []
    repo.on("unload-document", ({ documentId }) => announced.push(documentId))

    await repo.unload(handle.url)

    expect(unloaded).toHaveBeenCalledWith({ handle })
    expect(handle.isUnloaded()).toBe(true)
    expect(states.at(-1)).toBe("unloaded")
    expect(announced).toEqual([handle.documentId])
    expect(sessions.closed(handle.documentId)).toBe(1)
    expect(repo.handles[handle.documentId]).toBeUndefined()
    for (const h of [handle, sub, view]) {
      expect(h.isUnloaded()).toBe(true)
      expect(() => h.doc()).toThrow("Document is unloaded")
      expect(() => h.heads()).toThrow("Document is unloaded")
    }
    expect(() =>
      handle.change(d => {
        d.count = 2
      })
    ).toThrow("Document is unloaded")
  })

  itGC(
    "lets the document's state be collected while its handles are held",
    async () => {
      const { repo } = setup()
      const handle = await created(repo)
      const state = new WeakRef(handle.doc())
      await repo.unload(handle.url)
      expect(await waitForGC(() => state.deref() === undefined)).toBe(true)
      expect(handle.isUnloaded()).toBe(true)
    }
  )

  it("tells no more listeners of a change once a listener unloads the document", async () => {
    const { repo } = setup()
    const handle = await created(repo)
    const other = handle.sub("items")
    handle.on("change", () => void repo.unload(handle.url))
    const later = vi.fn()
    handle.on("change", later)
    other.on("change", later)
    await handle.change(d => {
      d.items.push({ n: 1 })
    })
    expect(handle.isUnloaded()).toBe(true)
    expect(later).not.toHaveBeenCalled()
  })

  itGC("lets history received while loading be collected", async () => {
    const scripted = scriptedBackend()
    const repo = new Repo({ backend: scripted.backend })
    repos.push(repo)
    const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
    const query = repo.query(documentId)
    const session = await scripted.session()
    const received = await (async () => {
      const [blob] = A.getAllChanges(A.from({ count: 1 }))
      const change = A.decodeChange(blob)
      await session.push({
        type: "records",
        phase: "initial",
        sequence: 1,
        records: [
          {
            kind: "commit",
            id: commitId(change.hash),
            parents: [],
            blob,
          },
        ],
      })
      return new WeakRef(blob)
    })()
    // Still loading: the backend hasn't finished its scan.
    expect(query.state().status).toBe("loading")
    await repo.unload(documentId)
    expect(await waitForGC(() => received.deref() === undefined)).toBe(true)
    expect(query.state().status).toBe("unloaded")
  })

  it("loads a new copy when the document is found again", async () => {
    const { repo } = setup()
    const handle = await created(repo)
    await repo.unload(handle.documentId)
    const found = await repo.find<Doc>(handle.url)
    expect(found).not.toBe(handle)
    expect(found.doc()).toEqual({ count: 1, items: [] })
    await found.change(d => {
      d.count = 2
    })
    expect(() => handle.doc()).toThrow("Document is unloaded")
  })

  it("waits for stores in flight", async () => {
    const { repo, backend, failing } = setup()
    const handle = await created(repo)
    const blocked = gate()
    failing.gate = blocked.promise
    const write = handle.change(d => {
      d.count = 5
    })
    let done = false
    const unloading = repo.unload(handle.url).then(() => (done = true))
    await new Promise(r => setTimeout(r, 10))
    expect(done).toBe(false)
    failing.gate = undefined
    blocked.resolve()
    await Promise.all([write, unloading])
    const other = new Repo({ backend })
    repos.push(other)
    expect((await other.find<Doc>(handle.url)).doc()?.count).toBe(5)
  })

  it("recovers a document whose save failed, dropping the unsaved edits", async () => {
    const { repo, failing } = setup()
    const handle = await created(repo)
    failing.on = true
    await expect(
      handle.change(d => {
        d.count = 9
      })
    ).rejects.toThrow("disk full")
    failing.on = false
    await repo.unload(handle.url)
    await expect(repo.flush()).resolves.toBeUndefined()
    const found = await repo.find<Doc>(handle.url)
    expect(found.doc()?.count).toBe(1)
    // The new copy can be edited, and its edits are stored.
    await found.change(d => {
      d.count = 2
    })
    await expect(repo.flush()).resolves.toBeUndefined()
  })

  it("announces the unload even if closing the session fails, closing it on flush", async () => {
    const backend = new MemoryBackend()
    const closes: string[] = []
    const open = backend.open.bind(backend)
    backend.open = id => {
      const session = open(id)
      const close = session.close.bind(session)
      session.close = async () => {
        if (!closes.length) {
          closes.push("failed")
          throw new Error("close failed")
        }
        await close()
        closes.push("closed")
      }
      return session
    }
    const repo = new Repo({ backend })
    repos.push(repo)
    const handle = await created(repo)
    const announced = vi.fn()
    repo.on("unload-document", announced)

    await expect(repo.unload(handle.url)).rejects.toThrow("close failed")
    expect(announced).toHaveBeenCalledWith({ documentId: handle.documentId })
    expect(handle.isUnloaded()).toBe(true)
    await repo.flush()
    expect(closes).toEqual(["failed", "closed"])
  })

  it("rejects a find() still waiting for the document", async () => {
    const backend = new MemoryBackend()
    const writer = new Repo({ backend })
    const repo = new Repo({ backend })
    repos.push(writer, repo)
    const { url } = await writer.create<Doc>({ count: 0, items: [] })
    const finding = repo.find(url)
    const rejected = expect(finding).rejects.toThrow("unloaded")
    await repo.unload(url)
    await rejected
  })

  it("does nothing, with a warning, for a document that isn't loaded", async () => {
    const { repo } = setup()
    const handle = await created(repo)
    await repo.unload(handle.url)
    const announced = vi.fn()
    repo.on("unload-document", announced)
    await repo.unload(handle.url)
    expect(announced).not.toHaveBeenCalled()
  })
})
