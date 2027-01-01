// Fullfat initializes the native runtime borrowed by the backend's slim import.
import * as N from "@automerge/subduction"
import {
  Repo,
  documentIdToBinary,
  type DocHandle,
  type PeerId,
} from "@automerge/automerge-repo"
import { sedimentreeId } from "@automerge/automerge-repo/sedimentree"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SubductionBackend } from "../src/index.js"
import { TestStore, storedRecords } from "./storage.js"
import { RepoTransport } from "./repoTransport.js"
import { connectBackends } from "./transport.js"
import {
  gcAvailable,
  waitForGC,
} from "../../automerge-repo/test/helpers/flushGC.js"
import { trackSessions } from "../../automerge-repo/test/helpers/sessionCounts.js"

const describeGC = gcAvailable ? describe : describe.skip

type Peer = {
  repo: Repo
  backend: SubductionBackend
  storage: TestStore
  sessions: ReturnType<typeof trackSessions>
}

/** Resolves once `peer` reports `handle`'s current heads. */
function acknowledged(handle: DocHandle<unknown>, peer: PeerId) {
  const sorted = (heads: readonly string[]) => [...heads].sort().join(",")
  const done = () =>
    sorted(handle.getSyncInfo(peer)?.lastHeads ?? []) === sorted(handle.heads())
  return new Promise<void>(resolve => {
    if (done()) return resolve()
    const check = () => {
      if (!done()) return
      handle.off("remote-heads", check)
      resolve()
    }
    handle.on("remote-heads", check)
  })
}

/** Resolves once `handle` satisfies `predicate`. */
function until<T>(
  handle: DocHandle<T>,
  predicate: (doc: T | undefined) => boolean
) {
  return new Promise<void>(resolve => {
    if (predicate(handle.doc())) return resolve()
    const check = () => {
      if (!predicate(handle.doc())) return
      handle.off("change", check)
      resolve()
    }
    handle.on("change", check)
  })
}

describeGC("Subduction Repo release of documents served to peers", () => {
  const peers: Peer[] = []
  const wires: RepoTransport[] = []

  function peer(): Peer {
    const signer = N.createMemorySigner(
      new Uint8Array(32).fill(peers.length + 1)
    )
    const storage = new TestStore()
    const backend = new SubductionBackend({
      storage,
      signer,
      syncTimeoutMilliseconds: 1000,
    })
    // The helper is typed against the core package's source, not its build.
    const sessions = trackSessions(
      backend as unknown as Parameters<typeof trackSessions>[0]
    )
    const result = { repo: new Repo({ backend }), backend, storage, sessions }
    peers.push(result)
    return result
  }

  async function connect(a: Peer, b: Peer) {
    const pair = RepoTransport.pair()
    wires.push(...pair)
    await connectBackends(a.backend, b.backend, pair)
    return pair
  }

  afterEach(async () => {
    await Promise.allSettled(wires.splice(0).map(wire => wire.disconnect()))
    await Promise.allSettled(peers.map(p => p.repo.shutdown()))
    await Promise.allSettled(peers.splice(0).map(p => p.backend.close()))
  }, 20000)

  it.fails("collects a document the server found once sync settles", async () => {
    // Sync-server shape: the server looks a document up for a peer, then
    // nothing on its side holds a handle to it.
    const editor = peer()
    const server = peer()
    await connect(editor, server)
    const source = await editor.repo.create<{ n: number }>({ n: 0 })

    let probe!: WeakRef<object>
    await (async () => {
      const found = await server.repo.find<{ n: number }>(source.url)
      probe = new WeakRef(found)
      expect(found.doc()).toEqual({ n: 0 })
    })()

    expect(await waitForGC(probe, 3000)).toBe(true)
    expect(await server.sessions.released(source.documentId, 3000)).toBe(true)

    // A fresh find loads it again.
    const again = await server.repo.find<{ n: number }>(source.url)
    expect(again.doc()).toEqual({ n: 0 })
  }, 20000)

  it.fails("a viewer keeps receiving changes after the server releases the document", async () => {
    const editor = peer()
    const server = peer()
    const viewer = peer()
    await connect(editor, server)
    await connect(viewer, server)

    const editorHandle = await editor.repo.create<{ n: number }>({ n: 0 })
    const { documentId } = editorHandle
    await acknowledged(editorHandle, server.backend.peerId)
    const viewerHandle = await viewer.repo.find<{ n: number }>(editorHandle.url)

    // The server loads the document, then drops it.
    await (async () => {
      await server.repo.find(editorHandle.url)
    })()
    expect(await server.sessions.released(documentId, 3000)).toBe(true)

    const received = until(viewerHandle, doc => doc?.n === 1)
    await editorHandle.change(d => {
      d.n = 1
    })
    await received
    expect(viewerHandle.doc()).toEqual({ n: 1 })
  }, 20000)

  it("sends an edit made offline on reconnect after its handle is dropped", async () => {
    const editor = peer()
    const server = peer()
    const wire = await connect(editor, server)

    const { url, documentId, tree } = await (async () => {
      const handle = await editor.repo.create<{ n: number }>({ n: 0 })
      await acknowledged(handle, server.backend.peerId)
      return {
        url: handle.url,
        documentId: handle.documentId,
        tree: sedimentreeId(documentIdToBinary(handle.documentId)!),
      }
    })()
    const commits = async () =>
      (await storedRecords(server.storage, tree)).filter(
        record => record.kind === "commit"
      ).length
    const before = await commits()

    await wire[0].disconnect()
    await (async () => {
      const handle = await editor.repo.find<{ n: number }>(url)
      await handle.change(d => {
        d.n = 1
      })
    })()
    await editor.repo.flush()
    // Gives the editor's Repo the chance to release the document; the edit
    // must reach the server either way.
    await editor.sessions.released(documentId, 1000)

    await connect(editor, server)
    await vi.waitFor(async () => expect(await commits()).toBe(before + 1), {
      timeout: 5000,
    })
  }, 20000)
})
