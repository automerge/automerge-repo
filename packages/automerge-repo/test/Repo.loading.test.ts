import { next as A } from "@automerge/automerge"
import { next as SlimA } from "@automerge/automerge/slim"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Repo } from "../src/Repo.js"
import type { DocHandle } from "../src/types/DocHandle.js"
import { binaryToDocumentId, encodeHeads } from "../src/DocumentId.js"
import {
  generateAutomergeUrl,
  parseAutomergeUrl,
} from "../src/automerge/url.js"
import type { BinaryDocumentId, PeerId } from "../src/types.js"
import { MemoryBackend } from "../src/sedimentree/memory/MemoryBackend.js"
import {
  BackendError,
  commitId,
  type PeerSyncState,
} from "../src/sedimentree/index.js"
import {
  extractNewCommits,
  extractRecords,
} from "../src/sedimentree/automerge/index.js"
import {
  lookupProgress,
  scriptedBackend,
  type ScriptedSession,
} from "./helpers/scriptedBackend.js"

// Native ESM exports are sealed; forward through a configurable namespace for spies.
vi.mock("@automerge/automerge/slim", async importOriginal => {
  const actual =
    await importOriginal<typeof import("@automerge/automerge/slim")>()
  return { ...actual, next: { ...actual.next } }
})

type Doc = { count: number; nested?: { value: number } }

const heads = (doc: A.Doc<unknown>) => A.getHeads(doc).map(commitId)

const remoteHeads = (peer: string, heads: ReturnType<typeof commitId>[]) => ({
  type: "remote-heads" as const,
  sequence: 1,
  remote: peer as PeerId,
  heads,
})

const peerStates = (...entries: [string, PeerSyncState][]) => ({
  type: "peer-states" as const,
  sequence: 1,
  peers: entries.map(([id, state]) => ({
    peer: id as PeerId,
    state,
  })),
})

describe("Repo loading", () => {
  const repos: Repo[] = []
  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(repos.splice(0).map(r => r.shutdown()))
    vi.restoreAllMocks()
  })

  /** A lookup of a document the backend has not yet delivered anything for. */
  async function lookup() {
    const scripted = scriptedBackend()
    const r = new Repo({ backend: scripted.backend })
    repos.push(r)
    const id = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const progress = r.query<Doc>(id)
    const handle = r.handles[id] as DocHandle<Doc>
    const session = await scripted.session()
    return { r, id, handle, progress, session, scripted }
  }

  /** A locally created document, ready from the start. */
  async function created(doc: A.Doc<Doc> = A.from({ count: 0 })) {
    const scripted = scriptedBackend()
    const r = new Repo({ backend: scripted.backend })
    repos.push(r)
    const handle = await r.import<Doc>(A.save(doc))
    const session = await scripted.session()
    return { r, handle, session, scripted }
  }

  /** One storage scan: each change as its own initial record, then completion. */
  async function scan(session: ScriptedSession, changes: Uint8Array[]) {
    const records = changes.map(blob => {
      const change = A.decodeChange(blob)
      return {
        kind: "commit" as const,
        id: commitId(change.hash),
        parents: change.deps.map(commitId),
        blob,
      }
    })
    for (const record of records)
      await session.push({
        type: "records",
        phase: "initial",
        sequence: 1,
        records: [record],
      })
    await session.push({ type: "local-load-complete" })
  }

  describe("initial records", () => {
    it("loads the first storage scan without creating an empty document", async () => {
      const { handle, session } = await lookup()
      const load = vi.spyOn(SlimA, "load")
      const incremental = vi.spyOn(SlimA, "loadIncremental")
      await scan(session, A.getAllChanges(A.from({ count: 1 })))
      expect(load).toHaveBeenCalledOnce()
      expect(incremental).not.toHaveBeenCalled()
      expect(load.mock.calls[0][1]).toEqual({ allowMissingChanges: true })
      expect(handle.doc()).toEqual({ count: 1 })
    })

    it("fails the lookup when the first load fails", async () => {
      const { handle, session, progress } = await lookup()
      vi.spyOn(SlimA, "load").mockImplementationOnce(() => {
        throw new Error("invalid bytes")
      })
      const incremental = vi.spyOn(SlimA, "loadIncremental")
      await scan(session, A.getAllChanges(A.from({ count: 1 })))
      expect(incremental).not.toHaveBeenCalled()
      expect(handle.heads()).toEqual([])
      await vi.waitFor(() =>
        expect(progress.state()).toMatchObject({
          status: "failed",
          error: { message: "invalid bytes" },
        })
      )
    })

    it("retains missing dependencies from an incomplete first storage batch", async () => {
      const first = A.from({ count: 1 })
      const second = A.change(first, doc => {
        doc.count = 2
      })
      const { handle, session, progress } = await lookup()
      await scan(session, A.getChanges(first, second))
      expect(handle.doc()?.count).toBeUndefined()
      // No peer supplied anything, but the initial scan did. Its record
      // is still pending and must not be mistaken for an absent document.
      await session.push(lookupProgress("idle"))
      expect(progress.state().status).toBe("loading")
      await session.push({
        type: "records",
        phase: "live",
        sequence: 2,
        records: extractRecords(first),
      })
      expect(handle.doc()).toEqual({ count: 2 })
    })

    it("throws on edits before readiness without materializing an empty doc", async () => {
      const { handle, session } = await lookup()
      expect(() =>
        handle.change(doc => {
          doc.count = 1
        })
      ).toThrow("Document is not ready")
      const load = vi.spyOn(SlimA, "load")
      await scan(session, A.getAllChanges(A.from({ nested: { value: 2 } })))
      expect(load).toHaveBeenCalledOnce()
      expect(handle.doc()).toEqual({ nested: { value: 2 } })
    })

    it("does not replace pending peer history with the first storage batch", async () => {
      const remote = A.from({ count: 1 })
      const newer = A.change(remote, doc => {
        doc.count = 2
      })
      const laterHead = A.getHeads(newer)[0]
      const { handle, session } = await lookup()
      await session.push({
        type: "records",
        phase: "live",
        sequence: 1,
        records: extractRecords(newer).filter(
          r => r.kind === "commit" && r.id === laterHead
        ),
      })
      expect(handle.heads()).toEqual([])
      const load = vi.spyOn(SlimA, "load")
      await scan(session, A.getAllChanges(remote))
      expect(load).not.toHaveBeenCalled()
      expect(handle.doc()).toEqual({ count: 2 })
    })

    it("keeps a pre-load snapshot observed by a caller", async () => {
      const { handle, session } = await lookup()
      const before = handle.fullDoc()
      const actor = A.getActorId(before)
      const load = vi.spyOn(SlimA, "load")
      const incremental = vi.spyOn(SlimA, "loadIncremental")
      await scan(session, A.getAllChanges(A.from({ count: 1 })))
      expect(load).not.toHaveBeenCalled()
      expect(incremental).toHaveBeenCalledOnce()
      expect(A.getActorId(handle.fullDoc())).toBe(actor)
      expect(handle.doc()).toEqual({ count: 1 })
    })

    it("applies one initial record without retaining its input bytes", async () => {
      const blob = A.getAllChanges(A.from({ count: 1 }))[0]
      const { handle, session } = await lookup()
      await scan(session, [blob])
      expect(handle.doc()).toEqual({ count: 1 })
      blob.fill(0)
      expect(handle.doc()).toEqual({ count: 1 })
    })

    it("buffers initial records and applies them in one load on completion", async () => {
      // A boundary head exports the whole history as a single fragment.
      let records
      do {
        const source = A.change(A.from({ count: 1 }), doc => {
          doc.count = 2
        })
        records = extractRecords(source)
      } while (records.length < 2)
      const { handle, session, progress } = await lookup()
      const load = vi.spyOn(SlimA, "load")
      const incremental = vi.spyOn(SlimA, "loadIncremental")
      const changed = vi.fn()
      handle.on("change", changed)
      for (const record of records)
        await session.push({
          type: "records",
          phase: "initial",
          sequence: 1,
          records: [record],
        })
      expect(load).not.toHaveBeenCalled()
      expect(handle.heads()).toEqual([])
      expect(changed).not.toHaveBeenCalled()
      await session.push({ type: "local-load-complete" })
      expect(load).toHaveBeenCalledOnce()
      expect(load.mock.calls[0][1]).toEqual({ allowMissingChanges: true })
      expect(incremental).not.toHaveBeenCalled()
      expect(handle.doc()).toEqual({ count: 2 })
      expect(changed).toHaveBeenCalledOnce()
      expect(progress.state().status).toBe("ready")
    })

    it("delivers initial change patches to root and scoped listeners", async () => {
      const source = A.from({ count: 1, nested: { value: 2 } })
      const { handle, session } = await lookup()
      const root = vi.fn()
      const scoped = vi.fn()
      handle.on("change", root)
      handle.sub("nested").on("change", scoped)
      await scan(session, A.getAllChanges(source))
      expect(root).toHaveBeenCalledOnce()
      expect(root.mock.calls[0][0].patches.length).toBeGreaterThan(0)
      expect(scoped).toHaveBeenCalledOnce()
      expect(scoped.mock.calls[0][0].doc).toEqual({ value: 2 })
    })

    it("delivers initial change to a listener attached during heads-changed", async () => {
      const { handle, session } = await lookup()
      const changed = vi.fn()
      handle.once("heads-changed", () => handle.on("change", changed))
      await scan(session, A.getAllChanges(A.from({ count: 1 })))
      expect(changed).toHaveBeenCalledOnce()
      expect(changed.mock.calls[0][0].doc).toEqual({ count: 1 })
    })

    it("does not compute an initial change with no change listeners", async () => {
      const { handle, session } = await lookup()
      const diff = vi.spyOn(SlimA, "diff")
      const headsChanged = vi.fn()
      handle.on("heads-changed", headsChanged)
      await scan(session, A.getAllChanges(A.from({ count: 1 })))
      expect(handle.doc()).toEqual({ count: 1 })
      expect(headsChanged).toHaveBeenCalledOnce()
      expect(diff).not.toHaveBeenCalled()
    })

    it("only treats the first incoming update as initial", async () => {
      const first = A.from({ count: 1 })
      const firstRecords = extractRecords(first)
      const second = A.change(first, doc => {
        doc.count = 2
      })
      const { handle, session } = await lookup()
      const headsChanged = vi.fn()
      handle.on("heads-changed", headsChanged)
      await session.push({
        type: "records",
        phase: "live",
        sequence: 1,
        records: firstRecords,
      })
      expect(headsChanged).toHaveBeenCalledOnce()
      const changed = vi.fn()
      handle.on("change", changed)
      await session.push({
        type: "records",
        phase: "live",
        sequence: 2,
        records: extractRecords(second),
      })
      expect(headsChanged).toHaveBeenCalledTimes(2)
      expect(handle.doc()).toEqual({ count: 2 })
      expect(changed).toHaveBeenCalledOnce()
      expect(changed.mock.calls[0][0].doc).toEqual({ count: 2 })
    })

    it("still delivers the first local edit as a change", async () => {
      const { handle } = await created()
      const changed = vi.fn()
      handle.on("change", changed)
      await handle.change(doc => {
        doc.count = 1
      })
      expect(changed).toHaveBeenCalledOnce()
    })
  })

  describe("readiness", () => {
    it("does not report unavailability before local loading completes", async () => {
      const { session, progress } = await lookup()
      await session.push(lookupProgress("idle"))
      expect(progress.state().status).toBe("loading")
      await scan(session, [])
      expect(progress.state().status).toBe("unavailable")
    })

    it("leaves synchronization after an empty local load to the backend", async () => {
      const { session, progress } = await lookup()
      await session.push({ type: "local-load-complete" })
      expect(progress.state().status).toBe("loading")
    })

    it("keeps a verified snapshot ready as lookup progress continues", async () => {
      const { session, progress } = await lookup()
      await scan(session, A.getAllChanges(A.from({ count: 3 })))
      expect(progress.state().status).toBe("ready")
      await session.push(lookupProgress("searching"))
      expect(progress.state().status).toBe("ready")
      await session.push(lookupProgress("idle"))
      expect(progress.state().status).toBe("ready")
    })

    it("waits for the synced snapshot after a peer's records, not for every peer", async () => {
      const { session, handle, progress } = await lookup()
      const first = A.from({ count: 1 })
      const second = A.change(A.clone(first), doc => {
        doc.count = 2
      })
      await scan(session, [])
      await session.push(
        peerStates(["sending", "syncing"], ["slow", "syncing"])
      )
      await session.push({
        type: "records",
        phase: "live",
        sequence: 1,
        records: extractRecords(first),
      })
      expect(handle.doc()).toEqual({ count: 1 })
      expect(progress.state().status).toBe("loading")
      await session.push({
        type: "records",
        phase: "live",
        sequence: 2,
        records: extractNewCommits(first, second),
      })
      expect(progress.state().status).toBe("loading")
      await session.push(peerStates(["sending", "synced"], ["slow", "syncing"]))
      expect(progress.state().status).toBe("ready")
      expect(handle.doc()).toEqual({ count: 2 })
    })

    it("does not treat a synced peer or a received but unapplied record as readiness", async () => {
      const { session, handle, progress } = await lookup()
      const parent = A.from({ count: 1 })
      const child = A.change(A.clone(parent), doc => {
        doc.count = 2
      })
      await scan(session, [])
      await session.push(peerStates(["peer", "syncing"]))
      await session.push({
        type: "records",
        phase: "live",
        sequence: 1,
        records: extractNewCommits(parent, child),
      })
      await session.push(peerStates(["peer", "synced"]))
      await session.push(lookupProgress("idle"))
      expect(handle.heads()).toEqual([])
      expect(progress.state().status).toBe("loading")
      await session.push({
        type: "records",
        phase: "live",
        sequence: 2,
        records: extractRecords(parent),
      })
      expect(progress.state().status).toBe("ready")
      expect(handle.doc()).toEqual({ count: 2 })
    })

    it("does not retain a pending peer after a replacement snapshot removes it", async () => {
      const { session, progress } = await lookup()
      await scan(session, [])
      await session.push(peerStates(["gone", "syncing"]))
      await session.push(peerStates())
      expect(progress.state().status).toBe("loading")
      await session.push({
        type: "records",
        phase: "live",
        sequence: 1,
        records: extractRecords(A.from({ count: 1 })),
      })
      expect(progress.state().status).toBe("ready")
    })

    it("derives readiness from all the scanned history, not just the prefix it can apply", async () => {
      const { handle, session, progress } = await lookup()
      const first = A.from({ count: 1 })
      const second = A.change(A.clone(first), doc => {
        doc.count = 2
      })
      const third = A.change(A.clone(second), doc => {
        doc.count = 3
      })
      // Both A and C were delivered locally, but C needs B. The backend
      // supplies no head target; Repo must derive it from those records.
      await scan(session, [
        ...A.getAllChanges(first),
        ...A.getChanges(second, third),
      ])
      expect(handle.doc()).toEqual({ count: 1 })
      expect(progress.state().status).toBe("loading")
      await session.push({
        type: "records",
        records: extractNewCommits(first, second),
        phase: "live",
        sequence: 2,
      })
      expect(progress.state().status).toBe("ready")
      expect(handle.doc()).toEqual({ count: 3 })
    })

    it("reports idle empty lookups as unavailable and can search again", async () => {
      const { session, progress, r, id } = await lookup()
      const unavailable = vi.fn()
      r.on("unavailable-document", unavailable)
      await session.push({ type: "local-load-complete" })
      await session.push(lookupProgress("idle"))
      expect(progress.state().status).toBe("unavailable")
      expect(unavailable).toHaveBeenCalledExactlyOnceWith({ documentId: id })
      await expect(r.find(id)).rejects.toThrow("unavailable")
      await session.push(lookupProgress("searching"))
      expect(progress.state().status).toBe("loading")
      const finding = r.find<Doc>(id)
      const remote = A.from({ count: 3 })
      await session.push({
        type: "records",
        records: extractRecords(remote),
        phase: "live",
        sequence: 1,
      })
      expect(progress.state().status).toBe("ready")
      expect((await finding).doc()).toEqual({ count: 3 })
    })

    it("does not infer an empty lookup from peer statuses", async () => {
      const { session, progress } = await lookup()
      await session.push({ type: "local-load-complete" })
      await session.push(lookupProgress("searching"))
      await session.push(peerStates(["failed", "unavailable"]))
      await session.push(peerStates())
      expect(progress.state().status).toBe("loading")
      await session.push(lookupProgress("idle"))
      expect(progress.state().status).toBe("unavailable")
    })

    it("logs retryable failures and fails on nonretryable ones, releasing the session", async () => {
      const { r, id, session, progress, handle } = await lookup()
      await session.push({
        type: "failure",
        sequence: 0,
        error: new BackendError("synchronize", "io", "retry", true),
      })
      expect(progress.state().status).toBe("loading")
      await session.push({
        type: "failure",
        sequence: 1,
        error: new BackendError("open", "io", "read failed"),
      })
      expect(progress.state()).toMatchObject({
        status: "failed",
        error: { message: "read failed" },
      })
      // The failed session is released rather than left delivering data.
      await vi.waitFor(() => expect(session.closed).toBe(true))
      expect(() => handle.change(d => void (d.count = 5))).toThrow("closed")
      // A settled query is final; a later lookup starts afresh.
      expect(r.query(id)).not.toBe(progress)
      expect(r.query(id).state().status).toBe("loading")
    })

    it("fails partial loading on a nonretryable failure", async () => {
      const { r, id, session, progress } = await lookup()
      const local = A.from({ count: 1 })
      const incomplete = A.change(A.clone(local), doc => {
        doc.count = 2
      })
      await scan(session, A.getChanges(local, incomplete))
      expect(progress.state().status).toBe("loading")
      const waiting = r.find(id)
      const failed = expect(waiting).rejects.toThrow("read interrupted")
      await session.push({
        type: "failure",
        sequence: 1,
        error: new BackendError("open", "io", "read interrupted"),
      })
      expect(progress.state().status).toBe("failed")
      await failed
    })

    it("fails and closes the handle when observation ends unexpectedly", async () => {
      const { session, handle, r } = await created()
      const progress = r.query<Doc>(handle.documentId)
      await session.end()
      await vi.waitFor(() =>
        expect(progress.state()).toMatchObject({
          status: "failed",
          error: { message: "Backend observation ended" },
        })
      )
      expect(() => handle.change(d => void (d.count = 2))).toThrow("closed")
    })

    it("fails the lookup when the backend cannot open a session", async () => {
      const backend = new MemoryBackend()
      vi.spyOn(backend, "open").mockImplementation(() => {
        throw new Error("cannot open")
      })
      const r = new Repo({ backend })
      repos.push(r)
      await expect(r.find(generateAutomergeUrl())).rejects.toThrow(
        "cannot open"
      )
    })
  })

  describe("records", () => {
    it("marks inbound history before reentrant edits to a ready document", async () => {
      const initial = A.from({ count: 1 })
      const remote = A.change(A.clone(initial), d => {
        d.count = 2
      })
      const { handle, session, scripted } = await created(initial)
      const store = vi.spyOn(scripted.backend, "store")
      let write: Promise<void> | undefined
      handle.once("heads-changed", () => {
        write = handle.change(d => {
          d.count = 3
        })
      })
      const changes: number[] = []
      handle.on("change", event => {
        changes.push(event.doc!.count)
      })
      await session.push({
        type: "records",
        records: extractNewCommits(initial, remote),
        phase: "live",
        sequence: 1,
      })
      await write
      expect(handle.doc()?.count).toBe(3)
      expect(changes).toEqual([2, 3])
      expect(store).toHaveBeenCalledOnce()
      expect(store.mock.calls[0][1]).toHaveLength(1)
      await session.push({
        type: "records",
        records: extractRecords(remote),
        phase: "live",
        sequence: 2,
      })
      expect(store).toHaveBeenCalledOnce()
      expect(handle.doc()?.count).toBe(3)
    })

    it("does not validate a record whose claimed head is already applied", async () => {
      const doc = A.from({ count: 1 })
      const { handle, session } = await created(doc)
      const before = handle.fullDoc()
      const record = extractRecords(before)[0]
      const blob = record.blob.slice()
      blob[4] ^= 0xff
      await session.push({
        type: "records",
        records: [{ ...record, blob }],
        phase: "live",
        sequence: 1,
      })
      expect(handle.fullDoc()).toBe(before)
    })

    it("applies unknown records in a batch that also contains known heads", async () => {
      let remote = A.from({ count: 1 })
      const first = extractRecords(remote)
      remote = A.change(remote, d => {
        d.count = 2
      })
      const { handle, session } = await lookup()
      await session.push({
        type: "records",
        records: first,
        phase: "live",
        sequence: 1,
      })
      const before = handle.fullDoc()
      await session.push({
        type: "records",
        records: [...first, ...extractRecords(remote)],
        phase: "live",
        sequence: 2,
      })
      expect(handle.fullDoc()).not.toBe(before)
      expect(handle.doc()?.count).toBe(2)
    })

    it("applies new fragments and skips their later echoes", async () => {
      let remote = A.from({ count: 0 })
      for (let i = 1; i <= 2000; i++)
        remote = A.change(remote, d => {
          d.count = i
        })
      const records = extractRecords(remote)
      expect(records.some(r => r.kind === "fragment")).toBe(true)
      const { handle, session } = await lookup()
      await session.push({
        type: "records",
        records,
        phase: "initial",
        sequence: 1,
      })
      await session.push({ type: "local-load-complete" })
      expect(handle.doc()?.count).toBe(2000)
      const loaded = handle.fullDoc()
      await session.push({
        type: "records",
        records,
        phase: "live",
        sequence: 2,
      })
      expect(handle.fullDoc()).toBe(loaded)
    })

    it("does not treat a queued, unapplied head as known", async () => {
      let remote = A.from({ count: 0 })
      const first = extractRecords(remote)
      const before = remote
      remote = A.change(remote, d => {
        d.count = 1
      })
      // Loose commits only: a boundary fragment would also cover `first`.
      const second = extractNewCommits(before, remote)
      const { handle, session } = await lookup()
      await session.push({
        type: "records",
        records: second,
        phase: "live",
        sequence: 1,
      })
      expect(handle.doc()?.count).toBeUndefined()
      await session.push({
        type: "records",
        records: first,
        phase: "live",
        sequence: 2,
      })
      expect(handle.doc()?.count).toBe(1)
    })

    it("reports loadIncremental for initial and live backend records, and merge for import", async () => {
      let remote = A.from<Doc>({ count: 1 })
      const initial = A.getAllChanges(remote)
      const { r, id, handle, session } = await lookup()
      const sources: A.PatchSource[] = []
      handle.on("change", ({ patchInfo }) => sources.push(patchInfo.source))

      await scan(session, initial)
      expect(sources).toEqual(["loadIncremental"])

      const prev = remote
      remote = A.change(remote, d => {
        d.count = 2
      })
      handle.once("heads-changed", () => {
        void handle.change(d => {
          d.count = 3
        })
      })
      await session.push({
        type: "records",
        records: extractNewCommits(prev, remote),
        phase: "live",
        sequence: 2,
      })
      expect(sources).toEqual(["loadIncremental", "loadIncremental", "change"])

      const extra = A.from<Doc>({ count: 9 })
      await r.import<Doc>(A.save(extra), { docId: id })
      expect(sources).toEqual([
        "loadIncremental",
        "loadIncremental",
        "change",
        "merge",
      ])
    })
  })

  describe("peers", () => {
    it("records remote heads while loading without resolving readiness or dispatching", async () => {
      const { handle, session, progress } = await lookup()
      const advertised = [commitId("01".repeat(32))]
      const listener = vi.fn()
      handle.on("remote-heads", listener)
      await session.push(remoteHeads("peer", advertised))
      expect(listener).not.toHaveBeenCalled()
      expect(progress.state().status).toBe("loading")
      expect(handle.getSyncInfo("peer" as PeerId)?.lastHeads).toEqual(
        encodeHeads([...advertised])
      )
    })

    it("delivers the latest pre-ready report per peer once the handle is ready", async () => {
      vi.useFakeTimers()
      const { r, id, session } = await lookup()
      const stale = [commitId("01".repeat(32))]
      const latest = [commitId("02".repeat(32))]
      const other = [commitId("03".repeat(32))]
      await session.push(remoteHeads("a", stale))
      await session.push(remoteHeads("a", latest))
      await session.push(remoteHeads("b", other))
      // Avoid a chunk boundary by fixing the time and actor (like in the sync-policy fixture)
      // to prevent starting compaction timers that would fail the assertion below
      const doc = A.change(A.init<Doc>({ actor: "aabbcc" }), { time: 0 }, d => {
        d.count = 1
      })
      await scan(session, A.getAllChanges(doc))
      const handle = await r.find<Doc>(id)
      const listener = vi.fn()
      handle.on("remote-heads", listener)
      expect(listener).not.toHaveBeenCalled()
      await vi.runOnlyPendingTimersAsync()
      expect(vi.getTimerCount()).toBe(0)
      expect(listener).toHaveBeenCalledTimes(2)
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          peerId: "a",
          heads: encodeHeads([...latest]),
          timestamp: handle.getSyncInfo("a" as PeerId)?.lastSyncTimestamp,
        })
      )
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          peerId: "b",
          heads: encodeHeads([...other]),
        })
      )
    })

    it("dispatches remote heads immediately once ready", async () => {
      const { handle, session } = await created()
      const listener = vi.fn()
      handle.on("remote-heads", listener)
      const advertised = [commitId("01".repeat(32))]
      await session.push(remoteHeads("peer", advertised))
      expect(listener).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          peerId: "peer",
          heads: encodeHeads([...advertised]),
        })
      )
    })

    it("discards pre-ready reports when the document becomes unavailable", async () => {
      vi.useFakeTimers()
      const { handle, session, progress } = await lookup()
      const listener = vi.fn()
      handle.on("remote-heads", listener)
      await session.push(remoteHeads("peer", [commitId("01".repeat(32))]))
      await session.push({ type: "local-load-complete" })
      await session.push(lookupProgress("idle"))
      expect(progress.state().status).toBe("unavailable")
      const remote = A.from({ count: 3 })
      await session.push({
        type: "records",
        records: extractRecords(remote),
        phase: "live",
        sequence: 1,
      })
      expect(progress.state().status).toBe("ready")
      await vi.runOnlyPendingTimersAsync()
      expect(vi.getTimerCount()).toBe(0)
      expect(listener).not.toHaveBeenCalled()
    })

    it("discards pre-ready reports when the document is deleted", async () => {
      vi.useFakeTimers()
      const { r, id, handle, session } = await lookup()
      const listener = vi.fn()
      handle.on("remote-heads", listener)
      await session.push(remoteHeads("peer", [commitId("01".repeat(32))]))
      await r.delete(id)
      await vi.runOnlyPendingTimersAsync()
      expect(vi.getTimerCount()).toBe(0)
      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe("creation races", () => {
    it("returns a minted ID immediately and merges an in-flight lookup when it finishes", async () => {
      const { r, handle, session, scripted } = await lookup()
      const create = scripted.backend.create.bind(scripted.backend)
      vi.spyOn(scripted.backend, "create").mockImplementationOnce(records =>
        create(records, { documentId: session.id })
      )
      expect(await r.create({ count: 1 })).toBe(handle)
      expect(handle.doc()).toEqual({ count: 1 })
      await scan(session, A.getAllChanges(A.from({ nested: { value: 2 } })))
      expect(handle.doc()).toEqual({ count: 1, nested: { value: 2 } })
    })

    it("waits for the local scan but not a syncing peer when creating during a lookup", async () => {
      const { r, id, handle, progress, session } = await lookup()
      await session.push(peerStates(["peer", "syncing"]))
      const importing = r.import<Doc>(A.save(A.from({ count: 5 })), {
        docId: id,
      })
      await vi.waitFor(() => expect(handle.heads()).toHaveLength(1))
      expect(progress.state().status).toBe("loading")
      await scan(session, [])
      expect((await importing).doc()).toEqual({ count: 5 })
    })

    it("adopts a lookup that began while backend creation was pending", async () => {
      const backend = new MemoryBackend()
      let release!: () => void
      const create = backend.create.bind(backend)
      vi.spyOn(backend, "create").mockImplementationOnce(
        async (batch, options) => {
          await new Promise<void>(resolve => {
            release = resolve
          })
          return create(batch, options)
        }
      )
      const r = new Repo({ backend })
      repos.push(r)
      const id = binaryToDocumentId(
        crypto.getRandomValues(new Uint8Array(32)) as BinaryDocumentId
      )
      const importing = r.import<Doc>(A.save(A.from({ count: 5 })), {
        docId: id,
      })
      await vi.waitFor(() => expect(release).toBeDefined())
      // The lookup's empty local load settles as unavailable with no peers;
      // creation then adopts the same entry and makes it ready.
      const progress = r.query<Doc>(id)
      const announced = vi.fn()
      r.on("document", announced)
      await vi.waitFor(() =>
        expect(progress.state().status).toBe("unavailable")
      )
      release()
      const imported = await importing
      expect(progress.state().status).toBe("ready")
      expect(await r.find<Doc>(id)).toBe(imported)
      expect(imported.doc()).toEqual({ count: 5 })
      expect(announced).toHaveBeenCalledOnce()
    })
  })
})
