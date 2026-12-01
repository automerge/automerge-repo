import { next as A } from "@automerge/automerge/slim"
import { makeLogger } from "../Logger.js"
import { headsAreSame } from "../helpers/headsAreSame.js"
import { mergeArrays } from "../helpers/mergeArrays.js"
import { type DocumentId } from "../types.js"
import { StorageAdapterInterface } from "./StorageAdapterInterface.js"
import { ChunkInfo, StorageKey, StorageId } from "./types.js"
import { keyHash, headsHash } from "./keyHash.js"
import * as Uuid from "uuid"
import { EventEmitter } from "eventemitter3"
import { encodeHeads } from "../AutomergeUrl.js"
import { SavedHeads } from "./SavedHeads.js"
import { kTrackedDocuments } from "../internals.js"

type StorageSubsystemEvents = {
  "document-loaded": (arg: {
    documentId: DocumentId
    durationMillis: number
    numOps: number
    numChanges: number
  }) => void
  "doc-compacted": (arg: {
    documentId: DocumentId
    durationMillis: number
    savedHeads: A.Heads
  }) => void
  "doc-saved": (arg: {
    documentId: DocumentId
    durationMillis: number
    sinceHeads: A.Heads
    savedHeads: A.Heads
  }) => void
}

/**
 * The storage subsystem is responsible for saving and loading Automerge documents to and from
 * storage adapter. It also provides a generic key/value storage interface for other uses.
 */
export class StorageSubsystem extends EventEmitter<StorageSubsystemEvents> {
  /** The storage adapter to use for saving and loading documents */
  #storageAdapter: StorageAdapterInterface

  /** Record of the latest heads we've loaded or saved for each document  */
  #storedHeads: SavedHeads = new SavedHeads()

  /** Metadata on the chunks we've already loaded for each document */
  #chunkInfos: Map<DocumentId, ChunkInfo[]> = new Map()

  /**
   * Changes when {@link StorageSubsystem.saveDoc} stops tracking a document's
   * chunks or {@link StorageSubsystem.forget} drops them. Saves begun under an
   * earlier generation leave the chunk list and saved heads alone. Values come
   * from one counter for all documents, so they never repeat even after an
   * entry is removed.
   */
  #chunkGenerations: Map<DocumentId, number> = new Map()
  #lastChunkGeneration = 0

  /**
   * Saves not yet settled, per document, including ones still waiting for an
   * earlier removal, so a removal can wait for them. The entry goes once the
   * document's last save settles.
   */
  #savesInFlight: Map<DocumentId, Set<Promise<void>>> = new Map()

  /**
   * The latest removal per document, settled and never rejecting. Saves and
   * loads issued while it is pending wait for it, so a removal can't delete a
   * save issued after it or hand a load the data it is deleting.
   */
  #removals: Map<DocumentId, Promise<void>> = new Map()

  /** Flag to avoid compacting when a compaction is already underway */
  #compacting = false

  #log = makeLogger("automerge-repo:storage-subsystem")

  constructor(storageAdapter: StorageAdapterInterface) {
    super()
    this.#storageAdapter = storageAdapter
  }

  /** Release the underlying storage adapter's resources, if it holds any. */
  async close(): Promise<void> {
    await this.#storageAdapter.close?.()
  }

  async id(): Promise<StorageId> {
    const storedId = await this.#storageAdapter.load(["storage-adapter-id"])

    let id: StorageId
    if (storedId) {
      id = new TextDecoder().decode(storedId) as StorageId
    } else {
      id = Uuid.v4() as StorageId
      await this.#storageAdapter.save(
        ["storage-adapter-id"],
        new TextEncoder().encode(id)
      )
    }

    return id
  }

  // ARBITRARY KEY/VALUE STORAGE

  // The `load`, `save`, and `remove` methods are for generic key/value storage, as opposed to
  // Automerge documents. For example, they're used by the LocalFirstAuthProvider to persist the
  // encrypted team graph that encodes group membership and permissions.
  //
  // The namespace parameter is to prevent collisions with other users of the storage subsystem.
  // Typically this will be the name of the plug-in, adapter, or other system that is using it. For
  // example, the LocalFirstAuthProvider uses the namespace `LocalFirstAuthProvider`.

  /** Loads a value from storage. */
  async load(
    /** Namespace to prevent collisions with other users of the storage subsystem. */
    namespace: string,

    /** Key to load. Typically a UUID or other unique identifier, but could be any string. */
    key: string
  ): Promise<Uint8Array | undefined> {
    const storageKey = [namespace, key] as StorageKey
    return await this.#storageAdapter.load(storageKey)
  }

  /** Saves a value in storage. */
  async save(
    /** Namespace to prevent collisions with other users of the storage subsystem. */
    namespace: string,

    /** Key to load. Typically a UUID or other unique identifier, but could be any string. */
    key: string,

    /** Data to save, as a binary blob. */
    data: Uint8Array
  ): Promise<void> {
    const storageKey = [namespace, key] as StorageKey
    await this.#storageAdapter.save(storageKey, data)
  }

  /** Removes a value from storage. */
  async remove(
    /** Namespace to prevent collisions with other users of the storage subsystem. */
    namespace: string,

    /** Key to remove. Typically a UUID or other unique identifier, but could be any string. */
    key: string
  ): Promise<void> {
    const storageKey = [namespace, key] as StorageKey
    await this.#storageAdapter.remove(storageKey)
  }

  // AUTOMERGE DOCUMENT STORAGE

  /**
   * Loads and combines document chunks from storage, with snapshots first.
   */
  async loadDocData(documentId: DocumentId): Promise<Uint8Array | null> {
    if (this.#removals.has(documentId)) await this.#afterRemoval(documentId)
    const generation = this.#chunkGeneration(documentId)
    // Load snapshots first
    const snapshotChunks = await this.#storageAdapter.loadRange([
      documentId,
      "snapshot",
    ])
    const incrementalChunks = await this.#storageAdapter.loadRange([
      documentId,
      "incremental",
    ])

    const binaries: Uint8Array[] = []
    const chunkInfos: ChunkInfo[] = []

    // Process snapshots first
    for (const chunk of snapshotChunks) {
      if (chunk.data === undefined) continue
      chunkInfos.push({
        key: chunk.key,
        type: "snapshot",
        size: chunk.data.length,
      })
      binaries.push(chunk.data)
    }

    // Then process incrementals
    for (const chunk of incrementalChunks) {
      if (chunk.data === undefined) continue
      chunkInfos.push({
        key: chunk.key,
        type: "incremental",
        size: chunk.data.length,
      })
      binaries.push(chunk.data)
    }

    // A removal or reset during the load leaves the chunk list to whoever
    // changed the generation.
    if (this.#chunkGenerations.get(documentId) === generation) {
      // A save that landed during the load tracked a chunk the load may have
      // read too early to see; keep it, so a compaction removes it.
      const read = new Set(chunkInfos.map(c => c.key.join("/")))
      for (const chunk of this.#chunkInfos.get(documentId) ?? []) {
        if (!read.has(chunk.key.join("/"))) chunkInfos.push(chunk)
      }
      // A missing entry reads as "no chunks", so a document storage doesn't
      // hold leaves no entry behind; otherwise every id ever looked up would.
      if (chunkInfos.length > 0) {
        this.#chunkInfos.set(documentId, chunkInfos)
      } else {
        this.#chunkInfos.delete(documentId)
        // A save still writing shares this generation; keep it so that save
        // tracks its chunk and records its heads.
        if (!this.#savesInFlight.has(documentId)) {
          this.#chunkGenerations.delete(documentId)
        }
      }
    }

    // If no chunks were found, return null
    if (binaries.length === 0) {
      return null
    }

    // Merge the chunks into a single binary
    return mergeArrays(binaries)
  }

  /**
   * Loads the Automerge document with the given ID from storage.
   */
  async loadDoc<T>(documentId: DocumentId): Promise<A.Doc<T> | null> {
    if (this.#removals.has(documentId)) await this.#afterRemoval(documentId)
    const headsHandle = this.#storedHeads.lastSavedHeads(documentId)
    const generation = this.#chunkGeneration(documentId)
    // Load and combine chunks
    const binary = await this.loadDocData(documentId)
    if (!binary) return null

    // Load into an Automerge document
    const start = performance.now()
    const newDoc = A.loadIncremental(A.init(), binary) as A.Doc<T>
    const end = performance.now()
    this.emit("document-loaded", {
      documentId,
      durationMillis: end - start,
      ...A.stats(newDoc),
    })

    // Record the latest heads for the document, unless a removal or reset
    // overtook the load
    if (this.#chunkGenerations.get(documentId) === generation) {
      headsHandle.update(A.getHeads(newDoc))
    }

    return newDoc
  }

  /**
   * Saves the provided Automerge document to storage.
   *
   * @remarks
   * Under the hood this makes incremental saves until the incremental size is greater than the
   * snapshot size, at which point the document is compacted into a single snapshot.
   */
  async saveDoc(documentId: DocumentId, doc: A.Doc<unknown>): Promise<void> {
    const removal = this.#removals.get(documentId)
    await this.#trackSave(documentId, async () => {
      if (removal) await removal
      await this.#writeDoc(documentId, doc)
    })
  }

  /**
   * Runs a save of the document, after the removal pending when it was
   * issued, if any. The save is registered before it starts, so a removal
   * issued later (even from a listener on the save's own synchronous events)
   * waits for it and then deletes what it wrote. Without a pending removal,
   * the write starts synchronously.
   */
  async #trackSave(
    documentId: DocumentId,
    save: () => Promise<void>
  ): Promise<void> {
    const settled = Promise.withResolvers<void>()
    let saves = this.#savesInFlight.get(documentId)
    if (!saves) {
      saves = new Set()
      this.#savesInFlight.set(documentId, saves)
    }
    saves.add(settled.promise)
    try {
      await save()
    } finally {
      settled.resolve()
      saves.delete(settled.promise)
      if (saves.size === 0) this.#savesInFlight.delete(documentId)
    }
  }

  /**
   * Waits until no removal of the document is pending. Callers check
   * `#removals` first, so an uncontended load starts without yielding.
   */
  async #afterRemoval(documentId: DocumentId): Promise<void> {
    let removal: Promise<void> | undefined
    while ((removal = this.#removals.get(documentId))) await removal
  }

  async #writeDoc(documentId: DocumentId, doc: A.Doc<unknown>): Promise<void> {
    // Don't bother saving if the document hasn't changed
    if (!this.#shouldSave(documentId, doc)) return

    // The tracked chunks hold changes this doc lacks (e.g. an older binary
    // imported after the handle was dropped). Leave them on disk, where the
    // next load merges them in, and track from a fresh snapshot.
    const savedHeads = this.#storedHeads.lastSavedHeads(documentId).value
    // getMissingDeps also reports deps of queued changes, so keep only the
    // stored heads themselves. Unlike hasHeads it does not rebuild changes.
    if (
      savedHeads &&
      A.getMissingDeps(doc, savedHeads).some(h => savedHeads.includes(h))
    ) {
      this.#chunkGenerations.set(documentId, ++this.#lastChunkGeneration)
      this.#chunkInfos.delete(documentId)
      await this.#saveTotal(documentId, doc, [])
      return
    }

    const sourceChunks = this.#chunkInfos.get(documentId) ?? []

    if (this.#shouldCompact(sourceChunks)) {
      await this.#saveTotal(documentId, doc, sourceChunks)
    } else {
      await this.#saveIncremental(documentId, doc)
    }
  }

  /**
   * Removes the Automerge document with the given ID from storage.
   *
   * @remarks
   * Saves issued before it finish first; saves, loads and sync-state writes
   * issued meanwhile wait until the removal is done. A save that never
   * settles therefore holds up the removal, and with it later saves and
   * loads of this document.
   */
  async removeDoc(documentId: DocumentId) {
    const earlier = this.#removals.get(documentId)
    const removal = this.#removeDoc(documentId, earlier)
    const settled = removal.then(
      () => {},
      () => {}
    )
    this.#removals.set(documentId, settled)
    try {
      await removal
    } finally {
      if (this.#removals.get(documentId) === settled) {
        this.#removals.delete(documentId)
      }
    }
  }

  async #removeDoc(documentId: DocumentId, earlier?: Promise<void>) {
    // Forget before the first await, so saves already running leave the chunk
    // list and saved heads alone.
    this.forget(documentId)
    // Let saves issued before this removal land first, including ones still
    // waiting for an earlier removal. Take them now: a save issued later
    // waits for this removal instead. A compaction's remove() that landed
    // after the removal could delete a re-import of the same history, which
    // writes the same snapshot key.
    const saves = [...(this.#savesInFlight.get(documentId) ?? [])]
    await earlier
    await Promise.allSettled(saves)
    await this.#storageAdapter.removeRange([documentId, "snapshot"])
    await this.#storageAdapter.removeRange([documentId, "incremental"])
    await this.#storageAdapter.removeRange([documentId, "sync-state"])
    // Anything that began before this point (a load, a save, or a re-import
    // flushed while the removal was running) may have recorded heads or chunks
    // for data that is now gone. Forget them again, and leave a heads floor
    // that outranks them rather than no entry, which an older handle would
    // overwrite.
    this.forget(documentId)
    this.#storedHeads.reset(documentId)
  }

  /**
   * Drop the in-memory bookkeeping (last saved heads and known chunks) for a
   * document. The next load rebuilds both from storage, and a save without
   * them writes a full snapshot instead of an incremental. A save already in
   * flight leaves its chunk untracked, so a later compaction can't delete it.
   *
   * @hidden
   */
  forget(documentId: DocumentId): void {
    this.#storedHeads.delete(documentId)
    this.#chunkInfos.delete(documentId)
    this.#chunkGenerations.delete(documentId)
  }

  /**
   * The document's chunk generation, assigned on first use. A save tracks its
   * chunk only if the generation is unchanged once the write lands.
   */
  #chunkGeneration(documentId: DocumentId): number {
    let generation = this.#chunkGenerations.get(documentId)
    if (generation === undefined) {
      generation = ++this.#lastChunkGeneration
      this.#chunkGenerations.set(documentId, generation)
    }
    return generation
  }

  /**
   * Number of documents with tracked chunks. For tests.
   *
   * @internal
   */
  get [kTrackedDocuments](): number {
    return this.#chunkInfos.size
  }

  /**
   * Saves just the incremental changes since the last save.
   */
  async #saveIncremental(
    documentId: DocumentId,
    doc: A.Doc<unknown>
  ): Promise<void> {
    const headsHandle = this.#storedHeads.lastSavedHeads(documentId)
    const generation = this.#chunkGeneration(documentId)
    const sinceHeads = headsHandle.value
    if (!sinceHeads || sinceHeads.length === 0) {
      // No prior save recorded — save a full snapshot instead of calling
      // saveSince with empty heads (which would save the entire history).
      await this.#saveTotal(
        documentId,
        doc,
        this.#chunkInfos.get(documentId) ?? []
      )
      return
    }
    const start = performance.now()
    const binary = A.saveSince(doc, sinceHeads)
    const end = performance.now()
    this.emit("doc-saved", {
      documentId,
      durationMillis: end - start,
      sinceHeads,
      savedHeads: A.getHeads(doc),
    })

    if (binary && binary.length > 0) {
      const key = [documentId, "incremental", keyHash(binary)]
      this.#log.debug(`Saving incremental ${key} for document ${documentId}`)
      await this.#storageAdapter.save(key, binary)
      if (this.#chunkGenerations.get(documentId) === generation) {
        if (!this.#chunkInfos.has(documentId)) {
          this.#chunkInfos.set(documentId, [])
        }
        this.#chunkInfos.get(documentId)!.push({
          key,
          type: "incremental",
          size: binary.length,
        })
        headsHandle.update(A.getHeads(doc))
      }
    } else {
      return Promise.resolve()
    }
  }

  /**
   * Compacts the document storage into a single shapshot.
   */
  async #saveTotal(
    documentId: DocumentId,
    doc: A.Doc<unknown>,
    sourceChunks: ChunkInfo[]
  ): Promise<void> {
    this.#compacting = true
    try {
      const headsHandle = this.#storedHeads.lastSavedHeads(documentId)
      const generation = this.#chunkGeneration(documentId)

      const start = performance.now()
      const binary = A.save(doc)
      const end = performance.now()
      this.emit("doc-compacted", {
        documentId,
        durationMillis: end - start,
        savedHeads: A.getHeads(doc),
      })

      const snapshotHash = headsHash(A.getHeads(doc))
      const key = [documentId, "snapshot", snapshotHash]
      const oldKeys = new Set(
        sourceChunks.map(c => c.key).filter(k => k[2] !== snapshotHash)
      )

      this.#log.debug(`Saving snapshot ${key} for document ${documentId}`)
      this.#log.debug(`deleting old chunks ${Array.from(oldKeys)}`)

      await this.#storageAdapter.save(key, binary)

      for (const key of oldKeys) {
        // Once the chunks are reset or forgotten, the old keys are no longer
        // this save's to remove: a re-import may have written one again.
        if (this.#chunkGenerations.get(documentId) !== generation) break
        await this.#storageAdapter.remove(key)
      }

      if (this.#chunkGenerations.get(documentId) === generation) {
        const newChunkInfos =
          this.#chunkInfos.get(documentId)?.filter(c => !oldKeys.has(c.key)) ??
          []
        newChunkInfos.push({ key, type: "snapshot", size: binary.length })

        this.#chunkInfos.set(documentId, newChunkInfos)
        headsHandle.update(A.getHeads(doc))
      }
    } finally {
      this.#compacting = false
    }
  }

  async loadSyncState(
    documentId: DocumentId,
    storageId: StorageId
  ): Promise<A.SyncState | undefined> {
    const key = [documentId, "sync-state", storageId]
    try {
      const loaded = await this.#storageAdapter.load(key)
      return loaded ? A.decodeSyncState(loaded) : undefined
    } catch (e) {
      this.#log.error(
        `Error loading sync state for ${documentId} from ${storageId}`,
        e
      )
      return undefined
    }
  }

  async saveSyncState(
    documentId: DocumentId,
    storageId: StorageId,
    syncState: A.SyncState
  ): Promise<void> {
    const removal = this.#removals.get(documentId)
    const key = [documentId, "sync-state", storageId]
    await this.#trackSave(documentId, async () => {
      if (removal) await removal
      await this.#storageAdapter.save(key, A.encodeSyncState(syncState))
    })
  }

  /**
   * Returns true if the document has changed since the last time it was saved.
   */
  #shouldSave(documentId: DocumentId, doc: A.Doc<unknown>): boolean {
    const oldHeads = this.#storedHeads.lastSavedHeads(documentId).value
    if (!oldHeads) {
      // we haven't saved this document before
      return true
    }

    const newHeads = A.getHeads(doc)
    if (headsAreSame(encodeHeads(newHeads), encodeHeads(oldHeads))) {
      // the document hasn't changed
      return false
    }

    return true // the document has changed
  }

  /**
   * We only compact if the incremental size is greater than the snapshot size.
   */
  #shouldCompact(sourceChunks: ChunkInfo[]) {
    if (this.#compacting) return false

    let snapshotSize = 0
    let incrementalSize = 0
    for (const chunk of sourceChunks) {
      if (chunk.type === "snapshot") {
        snapshotSize += chunk.size
      } else {
        incrementalSize += chunk.size
      }
    }
    // if the file is currently small, don't worry, just compact
    // this might seem a bit arbitrary (1k is arbitrary) but is designed to ensure compaction
    // for documents with only a single large change on top of an empty (or nearly empty) document
    // for example: imported NPM modules, images, etc.
    // if we have even more incrementals (so far) than the snapshot, compact
    return snapshotSize < 1024 || incrementalSize >= snapshotSize
  }
}
