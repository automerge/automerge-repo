import { NodeFSStorageAdapter } from "../../automerge-repo-storage-nodefs/src/index.js"
import { next as A } from "@automerge/automerge"
import assert from "assert"
import fs from "fs"
import os from "os"
import path from "path"
import { describe, it, expect } from "vitest"
import { generateAutomergeUrl, parseAutomergeUrl } from "../src/AutomergeUrl.js"
import { PeerId, cbor, Chunk } from "../src/index.js"
import { StorageSubsystem } from "../src/storage/StorageSubsystem.js"
import { StorageId, StorageKey } from "../src/storage/types.js"
import { StorageAdapterInterface } from "../src/storage/StorageAdapterInterface.js"
import { DummyStorageAdapter } from "../src/helpers/DummyStorageAdapter.js"
import * as Uuid from "uuid"
import { chunkTypeFromKey } from "../src/storage/chunkTypeFromKey.js"
import { DocumentId } from "../src/types.js"
import { kTrackedDocuments } from "../src/internals.js"
import { pause } from "../src/helpers/pause.js"

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "automerge-repo-tests"))

describe("StorageSubsystem", () => {
  const adaptersToTest = {
    dummyStorageAdapter: new DummyStorageAdapter(),
    nodeFSStorageAdapter: new NodeFSStorageAdapter(tempDir),
  }

  for (const [adapterName, adapter] of Object.entries(adaptersToTest)) {
    describe(adapterName, () => {
      describe("Automerge document storage", () => {
        it("stores and retrieves an Automerge document", async () => {
          const storage = new StorageSubsystem(adapter)

          const doc = A.change(A.init<any>(), "test", d => {
            d.foo = "bar"
          })

          // save it to storage
          const key = parseAutomergeUrl(generateAutomergeUrl()).documentId
          await storage.saveDoc(key, doc)

          // reload it from storage
          const reloadedDoc = await storage.loadDoc(key)

          // check that it's the same doc
          assert.deepStrictEqual(reloadedDoc, doc)
        })

        it("retrieves an Automerge document following lots of changes", async () => {
          const storage = new StorageSubsystem(adapter)

          type TestDoc = { foo: number }

          const key = parseAutomergeUrl(generateAutomergeUrl()).documentId

          let doc = A.init<TestDoc>()

          const N = 100
          for (let i = 0; i < N; i++) {
            doc = A.change(doc, "test", d => {
              d.foo = i
            })
            // save it to storage
            await storage.saveDoc(key, doc)
          }

          // reload it from storage, simulating a new process
          const storage2 = new StorageSubsystem(adapter)
          const reloadedDoc = await storage2.loadDoc<TestDoc>(key)

          // check that the doc has the right value
          assert.equal(reloadedDoc?.foo, N - 1)
        })

        it("stores incremental changes following a load", async () => {
          const storage = new StorageSubsystem(adapter)

          const doc = A.change(A.init<any>(), "test", d => {
            d.foo = "bar"
          })

          // save it to storage
          const key = parseAutomergeUrl(generateAutomergeUrl()).documentId
          storage.saveDoc(key, doc)

          // reload it from storage, simulating a new process
          const storage2 = new StorageSubsystem(adapter)
          const reloadedDoc = await storage2.loadDoc(key)

          assert(reloadedDoc, "doc should be loaded")

          // make a change
          const changedDoc = A.change<any>(reloadedDoc, "test 2", d => {
            d.foo = "baz"
          })

          // save it to storage
          storage2.saveDoc(key, changedDoc)
        })

        it("removes an Automerge document", async () => {
          const storage = new StorageSubsystem(adapter)

          const doc = A.change(A.init<any>(), "test", d => {
            d.foo = "bar"
          })

          // save it to storage
          const key = parseAutomergeUrl(generateAutomergeUrl()).documentId
          await storage.saveDoc(key, doc)

          // reload it from storage
          const reloadedDoc = await storage.loadDoc(key)

          // check that it's the same doc
          assert.deepStrictEqual(reloadedDoc, doc)

          // remove it
          await storage.removeDoc(key)

          // reload it from storage
          const reloadedDoc2 = await storage.loadDoc(key)

          // check that it's undefined
          assert.equal(reloadedDoc2, undefined)
        })
      })

      describe("Arbitrary key/value storage", () => {
        it("stores and retrieves a blob", async () => {
          const storage = new StorageSubsystem(adapter)

          const value = cbor.encode({ foo: "bar" })

          const namespace = "MyCoolAdapter"
          const key = "ABC123"
          await storage.save(namespace, key, value)

          const reloadedValue = await storage.load(namespace, key)
          assert.notEqual(reloadedValue, undefined)
          assert.deepEqual(cbor.decode(reloadedValue)["foo"], "bar")
        })

        it("keeps namespaces separate", async () => {
          const storage = new StorageSubsystem(adapter)

          const key = "ABC123"

          const namespace1 = "MyCoolAdapter"
          const value1 = cbor.encode({ foo: "bar" })
          await storage.save(namespace1, key, value1)

          const namespace2 = "SomeDumbAdapter"
          const value2 = cbor.encode({ baz: "pizza" })
          await storage.save(namespace2, key, value2)

          const reloadedValue1 = await storage.load(namespace1, key)
          assert.notEqual(reloadedValue1, undefined)
          assert.deepEqual(cbor.decode(reloadedValue1)["foo"], "bar")

          const reloadedValue2 = await storage.load(namespace2, key)
          assert.notEqual(reloadedValue2, undefined)
          assert.deepEqual(cbor.decode(reloadedValue2)["baz"], "pizza")
        })

        it("removes a blob", async () => {
          const storage = new StorageSubsystem(adapter)

          const value = cbor.encode({ foo: "bar" })

          const namespace = "MyCoolAdapter"
          const key = "ABC123"
          await storage.save(namespace, key, value)

          const reloadedValue = await storage.load(namespace, key)
          assert.notEqual(reloadedValue, undefined)
          assert.deepEqual(cbor.decode(reloadedValue)["foo"], "bar")

          await storage.remove(namespace, key)

          const reloadedValue2 = await storage.load(namespace, key)
          assert.equal(reloadedValue2, undefined)
        })
      })

      describe("sync state", () => {
        it("stores and retrieve sync state", async () => {
          const storage = new StorageSubsystem(adapter)

          const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
          const syncState = A.initSyncState()
          const bobStorageId = Uuid.v4() as StorageId

          const rawSyncState = A.decodeSyncState(A.encodeSyncState(syncState))

          await storage.saveSyncState(documentId, bobStorageId, syncState)
          const loadedSyncState = await storage.loadSyncState(
            documentId,
            bobStorageId
          )
          assert.deepStrictEqual(loadedSyncState, rawSyncState)
        })

        it("delete sync state if document is deleted", async () => {
          const storage = new StorageSubsystem(adapter)

          const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
          const syncState = A.initSyncState()
          const bobStorageId = Uuid.v4() as StorageId

          await storage.saveSyncState(documentId, bobStorageId, syncState)
          await storage.removeDoc(documentId)
          const loadedSyncState = await storage.loadSyncState(
            documentId,
            bobStorageId
          )
          assert.strictEqual(loadedSyncState, undefined)
        })

        it("returns a undefined if loading an existing sync state fails", async () => {
          const storage = new StorageSubsystem(adapter)

          const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
          const bobStorageId = Uuid.v4() as StorageId

          const syncStateKey = [documentId, "sync-state", bobStorageId]
          // Save garbage data to simulate a corrupted sync state
          await adapter.save(syncStateKey, Buffer.from("invalid data"))

          const loadedSyncState = await storage.loadSyncState(
            documentId,
            bobStorageId
          )
          assert.strictEqual(loadedSyncState, undefined)
        })
      })

      describe("storage id", () => {
        it("generates a unique id", async () => {
          const storage = new StorageSubsystem(adapter)

          // generate unique id and return same id on subsequence calls
          const id1 = await storage.id()
          const id2 = await storage.id()

          assert.strictEqual(Uuid.validate(id1), true)
          assert.strictEqual(Uuid.validate(id2), true)
          assert.strictEqual(id1, id2)
        })
      })

      describe("loadDoc", () => {
        it("maintains correct document state when loading chunks in order", async () => {
          const storageAdapter = new DummyStorageAdapter()
          const storage = new StorageSubsystem(storageAdapter)

          // Create a document with multiple changes
          const doc = A.init<{ foo: string }>()
          const doc1 = A.change(doc, d => {
            d.foo = "first"
          })
          const doc2 = A.change(doc1, d => {
            d.foo = "second"
          })
          const doc3 = A.change(doc2, d => {
            d.foo = "third"
          })

          // Save the document with multiple changes
          const documentId = "test-doc" as DocumentId
          await storage.saveDoc(documentId, doc3)

          // Load the document
          const loadedDoc = await storage.loadDoc<{ foo: string }>(documentId)

          // Verify the document state is correct
          expect(loadedDoc?.foo).toBe("third")
        })

        it("combines chunks with snapshot first", async () => {
          const storageAdapter = new DummyStorageAdapter()
          const storage = new StorageSubsystem(storageAdapter)

          // Create a document with multiple changes
          const doc = A.init<{ foo: string }>()
          const doc1 = A.change(doc, d => {
            d.foo = "first"
          })
          const doc2 = A.change(doc1, d => {
            d.foo = Array(10000)
              .fill(0)
              .map(() =>
                String.fromCharCode(Math.floor(Math.random() * 26) + 97)
              )
              .join("")
          })

          // Save the document with multiple changes
          const documentId = "test-doc" as DocumentId
          await storage.saveDoc(documentId, doc2)

          const doc3 = A.change(doc2, d => {
            d.foo = "third"
          })
          await storage.saveDoc(documentId, doc3)

          // Load the document
          const loadedDoc = await storage.loadDoc<{ foo: string }>(documentId)

          // Verify the document state is correct
          expect(loadedDoc?.foo).toBe(doc3.foo)

          // Get the raw binary data from storage
          const binary = await storage.loadDocData(documentId)
          expect(binary).not.toBeNull()
          if (!binary) return

          // Verify the binary starts with the Automerge magic value
          expect(binary[0]).toBe(0x85)
          expect(binary[1]).toBe(0x6f)
          expect(binary[2]).toBe(0x4a)
          expect(binary[3]).toBe(0x83)

          // Verify the chunk type is CHUNK_TYPE_DOCUMENT (0x00)
          expect(binary[8]).toBe(0x00)
        })
      })
    })
  }

  describe("concurrent save race condition", () => {
    // A storage adapter that delays save() calls, simulating slow I/O.
    // This widens the race window between concurrent saveDoc calls.
    class SlowSaveAdapter implements StorageAdapterInterface {
      #inner = new DummyStorageAdapter()
      #saveDelayMs: number

      constructor(saveDelayMs: number) {
        this.#saveDelayMs = saveDelayMs
      }

      async load(key: StorageKey) {
        return this.#inner.load(key)
      }
      async save(key: StorageKey, data: Uint8Array) {
        await new Promise(resolve => setTimeout(resolve, this.#saveDelayMs))
        return this.#inner.save(key, data)
      }
      async remove(key: StorageKey) {
        return this.#inner.remove(key)
      }
      async loadRange(keyPrefix: StorageKey) {
        return this.#inner.loadRange(keyPrefix)
      }
      async removeRange(keyPrefix: StorageKey) {
        return this.#inner.removeRange(keyPrefix)
      }
      keys() {
        return this.#inner.keys()
      }
    }

    it("concurrent saveDoc calls should not save full history as an incremental chunk", async () => {
      const adapter = new SlowSaveAdapter(50)
      const storage = new StorageSubsystem(adapter)
      const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId

      // Create a document with enough data that the snapshot exceeds 1024 bytes,
      // so that the second save won't trivially re-compact.
      let doc = A.init<{ items: string[] }>()
      doc = A.change(doc, d => {
        d.items = Array(200)
          .fill(0)
          .map((_, i) => `item-${i}-${"x".repeat(20)}`)
      })

      // Compute the size of a full save for reference
      const fullSaveSize = A.save(doc).length

      // First saveDoc: no storedHeads, enters #saveTotal, sets #compacting = true,
      // then awaits the slow adapter.save(). Don't await — let it be in-flight.
      const save1 = storage.saveDoc(documentId, doc)

      // Make a small change while the first save is still in-flight
      const doc2 = A.change(doc, d => {
        d.items.push("one-more-item")
      })

      // Second saveDoc: #compacting is true, so #shouldCompact returns false,
      // falls through to #saveIncremental with sinceHeads = [] (empty).
      const save2 = storage.saveDoc(documentId, doc2)

      // Wait for both to complete
      await Promise.all([save1, save2])

      // Now inspect what was stored. Look at all incremental chunks.
      const incrementalChunks = await adapter.loadRange([
        documentId,
        "incremental",
      ])

      // If the bug is present, the incremental chunk will contain the full
      // document history (roughly fullSaveSize). A correct incremental should
      // only contain the delta — which is much smaller.
      for (const chunk of incrementalChunks) {
        expect(
          chunk.data.length,
          `incremental chunk should be much smaller than a full save ` +
            `(${chunk.data.length} vs ${fullSaveSize}), ` +
            `indicating saveSince was called with empty heads`
        ).toBeLessThan(fullSaveSize * 0.5)
      }
    })

    it("compaction should never roll back storedHeads regardless of save timing", async () => {
      // This test reproduces an issue where a the storedHeads of the storage
      // subsystem would be rolled back to an old value. The scenario is
      // roughly that a compaction starts, but it takes a long time to
      // complete, during that time some incremental changes arrive and
      // are saved before the compaction completes. This means that the
      // storedheads are updated _after_ the compactions save call completes
      // which means that the storedHeads roll back to before the incremental
      // changes. This means that the next saveSince call will include
      // all the incremental changes.

      // An adapter where snapshot saves are slow but incremental saves are
      // instant. This guarantees that when a compaction and an incremental
      // save overlap, the compaction's adapter.save() completes *after* the
      // incremental's — exactly the interleaving that triggers the heads
      // rollback bug.
      class SlowSnapshotAdapter implements StorageAdapterInterface {
        #inner = new DummyStorageAdapter()
        #snapshotDelayMs: number

        constructor(snapshotDelayMs: number) {
          this.#snapshotDelayMs = snapshotDelayMs
        }

        async load(key: StorageKey) {
          return this.#inner.load(key)
        }
        async save(key: StorageKey, data: Uint8Array) {
          if (key[1] === "snapshot") {
            await new Promise(r => setTimeout(r, this.#snapshotDelayMs))
          }
          return this.#inner.save(key, data)
        }
        async remove(key: StorageKey) {
          return this.#inner.remove(key)
        }
        async loadRange(keyPrefix: StorageKey) {
          return this.#inner.loadRange(keyPrefix)
        }
        async removeRange(keyPrefix: StorageKey) {
          return this.#inner.removeRange(keyPrefix)
        }
      }

      const adapter = new SlowSnapshotAdapter(50)
      const storage = new StorageSubsystem(adapter)
      const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId

      // Build a document large enough to trigger compaction
      let doc = A.init<{ items: string[] }>()
      doc = A.change(doc, d => {
        d.items = Array(200)
          .fill(0)
          .map((_, i) => `item-${i}-${"x".repeat(20)}`)
      })
      await storage.saveDoc(documentId, doc)

      // Add a large incremental so the next save triggers compaction
      doc = A.change(doc, d => {
        for (let i = 0; i < 200; i++) {
          d.items.push(`extra-${i}-${"y".repeat(20)}`)
        }
      })
      await storage.saveDoc(documentId, doc)

      // Track events to verify the scenario we want actually happened
      let sawCompaction = false
      let sawIncrementalAfterCompaction = false
      storage.on("doc-compacted", () => {
        sawCompaction = true
      })
      storage.on("doc-saved", () => {
        if (sawCompaction) {
          sawIncrementalAfterCompaction = true
        }
      })

      // Fire concurrent saves. The first will trigger compaction (slow
      // snapshot save). The second will see #compacting=true and go
      // through #saveIncremental (fast), completing before the compaction.
      doc = A.change(doc, d => {
        d.items.push("change-triggering-compaction")
      })
      const save1 = storage.saveDoc(documentId, doc)

      doc = A.change(doc, d => {
        d.items.push("change-during-compaction")
      })
      const save2 = storage.saveDoc(documentId, doc)

      const lastConcurrentHeads = A.getHeads(doc)
      await Promise.all([save1, save2])

      // Verify we actually exercised the code path: a compaction happened,
      // and an incremental save occurred while it was in flight.
      expect(sawCompaction, "expected a compaction to have occurred").toBe(true)
      expect(
        sawIncrementalAfterCompaction,
        "expected an incremental save after the compaction started"
      ).toBe(true)

      // Now do a final sequential save. Its sinceHeads should match the
      // heads from the last concurrent save. If the compaction's slower
      // completion rolled back storedHeads, sinceHeads will be stale.
      doc = A.change(doc, d => {
        d.items.push("final-change")
      })

      let finalSinceHeads: A.Heads | undefined
      storage.on("doc-saved", ({ sinceHeads }) => {
        finalSinceHeads = sinceHeads
      })

      await storage.saveDoc(documentId, doc)

      expect(
        finalSinceHeads,
        "final save should have been incremental (not compaction)"
      ).toBeDefined()
      expect(
        finalSinceHeads,
        "sinceHeads was rolled back — expected heads from the latest concurrent save"
      ).toEqual(lastConcurrentHeads)
    })
  })
})

describe("StorageSubsystem bookkeeping", () => {
  it("re-saves a removed document even when its heads are unchanged", async () => {
    const adapter = new DummyStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })

    await storage.saveDoc(documentId, doc)
    await storage.removeDoc(documentId)
    await storage.saveDoc(documentId, doc)

    const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
    assert.deepStrictEqual(reloaded, doc)
  })
})

/** Wraps an adapter so chosen operations can be held until released. */
class GatedStorageAdapter extends DummyStorageAdapter {
  gates: {
    removeRange?: Promise<void>
    loadRange?: Promise<void>
    remove?: Promise<void>
    save?: Promise<void>
  } = {}

  /** Number of save() calls made, including any still held. */
  savesStarted = 0

  async save(key: StorageKey, data: Uint8Array): Promise<void> {
    this.savesStarted++
    await this.gates.save
    return super.save(key, data)
  }

  /** Resolves when a held removeRange() starts. */
  removeRangeHeld = Promise.withResolvers<void>()

  /** Thrown by removeRange() once its gate opens, if set. */
  removeRangeError?: Error

  async removeRange(keyPrefix: string[]): Promise<void> {
    this.removeRangeHeld.resolve()
    await this.gates.removeRange
    if (this.removeRangeError) throw this.removeRangeError
    return super.removeRange(keyPrefix)
  }

  /** Resolves when a remove() starts. */
  removeStarted = Promise.withResolvers<void>()

  async remove(key: string[]): Promise<void> {
    this.removeStarted.resolve()
    await this.gates.remove
    return super.remove(key)
  }

  /** Reads first, then holds the result: the read has landed but not returned. */
  async loadRange(keyPrefix: StorageKey): Promise<Chunk[]> {
    const chunks = await super.loadRange(keyPrefix)
    await this.gates.loadRange
    return chunks
  }
}

describe("StorageSubsystem removal in flight", () => {
  it("persists a document re-imported and saved while its removal is pending", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, doc)

    const gate = Promise.withResolvers<void>()
    adapter.gates.removeRange = gate.promise
    const removal = storage.removeDoc(documentId)
    const reimport = storage.saveDoc(documentId, doc) // flushed mid-removal
    gate.resolve()
    await Promise.all([removal, reimport])

    const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
    assert.deepStrictEqual(reloaded, doc)
  })

  it("finds nothing for a load issued while the removal is pending", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    await storage.saveDoc(documentId, A.from({ foo: "bar" }))

    const gate = Promise.withResolvers<void>()
    adapter.gates.removeRange = gate.promise
    const removal = storage.removeDoc(documentId)
    await adapter.removeRangeHeld.promise
    const load = storage.loadDoc(documentId)
    gate.resolve()
    await removal

    assert.equal(await load, null)
  })

  it("removes a document whose save listener removes it", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const d1 = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, d1)

    const gate = Promise.withResolvers<void>()
    adapter.gates.save = gate.promise
    let removal: Promise<void> | undefined
    // Both events are emitted before the write starts.
    const remove = () => (removal ??= storage.removeDoc(documentId))
    storage.once("doc-saved", remove)
    storage.once("doc-compacted", remove)
    const saving = storage.saveDoc(
      documentId,
      A.change(d1, d => (d.foo = "baz"))
    )
    assert(removal, "the listener ran")
    // Storage here settles in microtasks, so one macrotask is enough for a
    // removal that doesn't wait for the save to finish first.
    await pause()
    gate.resolve()
    await Promise.all([saving, removal])

    adapter.gates.save = undefined
    assert.equal(await new StorageSubsystem(adapter).loadDoc(documentId), null)
  })

  it("removes a save issued before a second removal", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, doc)

    const gate = Promise.withResolvers<void>()
    adapter.gates.removeRange = gate.promise
    const first = storage.removeDoc(documentId)
    const reimport = storage.saveDoc(documentId, doc)
    const second = storage.removeDoc(documentId)
    gate.resolve()
    await Promise.all([first, reimport, second])

    assert.equal(await new StorageSubsystem(adapter).loadDoc(documentId), null)
  })

  it("persists a save issued while a second removal is running", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, doc)

    // Hold each removal's first removeRange(): calls 0 and 3.
    const holds = new Map([
      [0, Promise.withResolvers<void>()],
      [3, Promise.withResolvers<void>()],
    ])
    const secondHeld = Promise.withResolvers<void>()
    let calls = 0
    adapter.removeRange = async keyPrefix => {
      const call = calls++
      if (call === 3) secondHeld.resolve()
      await holds.get(call)?.promise
      return DummyStorageAdapter.prototype.removeRange.call(adapter, keyPrefix)
    }
    const first = storage.removeDoc(documentId)
    const second = storage.removeDoc(documentId)
    holds.get(0)!.resolve()
    await first
    await secondHeld.promise
    const reimport = storage.saveDoc(documentId, doc)
    holds.get(3)!.resolve()
    await Promise.all([second, reimport])

    const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
    assert.deepStrictEqual(reloaded, doc)
  })

  it("runs a second removal after the first", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, doc)

    // Hold only the first removal's first removeRange().
    const gate = Promise.withResolvers<void>()
    let held = false
    adapter.removeRange = async keyPrefix => {
      if (!held) {
        held = true
        await gate.promise
      }
      return DummyStorageAdapter.prototype.removeRange.call(adapter, keyPrefix)
    }
    const first = storage.removeDoc(documentId)
    const second = storage.removeDoc(documentId)
    // Storage here settles in microtasks, so one macrotask is enough for a
    // second removal that doesn't wait for the first to finish.
    await pause()
    const reimport = storage.saveDoc(documentId, doc)
    gate.resolve()
    await Promise.all([first, second, reimport])

    const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
    assert.deepStrictEqual(reloaded, doc)
  })

  it("lets a save proceed after a removal that failed", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })

    const gate = Promise.withResolvers<void>()
    adapter.gates.removeRange = gate.promise
    adapter.removeRangeError = new Error("removeRange failed")
    const removal = storage.removeDoc(documentId)
    const saving = storage.saveDoc(documentId, doc)
    gate.resolve()
    await assert.rejects(removal, /removeRange failed/)
    await saving

    const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
    assert.deepStrictEqual(reloaded, doc)
  })

  it("persists sync state saved while the removal is pending", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const storageId = Uuid.v4() as StorageId
    await storage.saveSyncState(documentId, storageId, A.initSyncState())

    const gate = Promise.withResolvers<void>()
    adapter.gates.removeRange = gate.promise
    const removal = storage.removeDoc(documentId)
    const saving = storage.saveSyncState(
      documentId,
      storageId,
      A.initSyncState()
    )
    gate.resolve()
    await Promise.all([removal, saving])

    assert.notEqual(
      await storage.loadSyncState(documentId, storageId),
      undefined
    )
  })

  it("ignores a load that resolves after the document was removed", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, doc)

    const gate = Promise.withResolvers<void>()
    adapter.gates.loadRange = gate.promise
    const load = storage.loadDoc(documentId) // has read, has not returned
    await storage.removeDoc(documentId)
    gate.resolve()
    await load
    assert.equal(
      storage[kTrackedDocuments],
      0,
      "the late load tracks no chunks"
    )

    adapter.gates.loadRange = undefined
    await storage.saveDoc(documentId, doc)
    const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
    assert.deepStrictEqual(reloaded, doc)
  })

  // A compaction removes the old snapshot after writing the new one. Snapshot
  // keys depend only on the heads, so a re-import of the old history writes
  // that same key again, and a late remove() would delete it.
  it("keeps a re-import when a compaction from before the removal finishes late", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const d1 = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, d1)

    const gate = Promise.withResolvers<void>()
    adapter.gates.remove = gate.promise
    const compaction = storage.saveDoc(
      documentId,
      A.change(d1, d => (d.foo = "baz"))
    )
    await storage.removeDoc(documentId)
    await storage.saveDoc(documentId, d1) // re-import
    gate.resolve()
    await compaction

    adapter.gates.remove = undefined
    await storage.saveDoc(documentId, d1)
    assert.ok(await new StorageSubsystem(adapter).loadDoc(documentId))
  })

  it("keeps a re-import when a compaction's remove() was in flight before the removal", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const d1 = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, d1)

    const gate = Promise.withResolvers<void>()
    adapter.gates.remove = gate.promise
    const compaction = storage.saveDoc(
      documentId,
      A.change(d1, d => (d.foo = "baz"))
    )
    await adapter.removeStarted.promise // the old snapshot's remove() is held

    const removal = storage.removeDoc(documentId)
    const reimport = removal.then(() => storage.saveDoc(documentId, d1))
    // Storage here settles in microtasks, so one macrotask is enough for a
    // removal that doesn't wait to let the re-import land.
    await pause()
    gate.resolve()
    await Promise.all([compaction, removal, reimport])

    adapter.gates.remove = undefined
    await storage.saveDoc(documentId, d1)
    assert.ok(await new StorageSubsystem(adapter).loadDoc(documentId))
  })

  it("records no heads from a load that the removal overtook", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })
    await storage.saveDoc(documentId, doc)

    const gate = Promise.withResolvers<void>()
    adapter.gates.loadRange = gate.promise
    const load = storage.loadDoc(documentId) // has read, has not returned
    await storage.removeDoc(documentId)
    storage.forget(documentId) // as the registry would
    gate.resolve()
    await load

    adapter.gates.loadRange = undefined
    await storage.saveDoc(documentId, doc) // re-import
    const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
    assert.deepStrictEqual(reloaded, doc)
  })
})

describe("StorageSubsystem forgetting a document with a save in flight", () => {
  /** Holds the next save of one chunk type until the test releases it. */
  class HoldOneSaveAdapter extends DummyStorageAdapter {
    hold?: {
      type: "incremental" | "snapshot"
      started: () => void
      release: Promise<void>
    }
    override async save(key: string[], binary: Uint8Array) {
      const hold = this.hold
      if (hold && key[1] === hold.type) {
        this.hold = undefined
        hold.started()
        await hold.release
      }
      return super.save(key, binary)
    }
  }

  type Doc = {
    big?: string
    c1?: boolean
    c2?: boolean
    fork?: boolean
    n?: number
  }

  /** Text that barely compresses, so each change grows the saved doc. */
  const noise = (length: number) => {
    let x = length || 1
    return Array.from({ length }, () => {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      return String.fromCharCode(33 + ((x >>> 0) % 90))
    }).join("")
  }

  const saveUntilCompacted = async (
    storage: StorageSubsystem,
    documentId: DocumentId,
    doc: A.Doc<Doc>
  ) => {
    let compacted = false
    const onCompacted = () => (compacted = true)
    storage.on("doc-compacted", onCompacted)
    for (let i = 0; i < 20 && !compacted; i++) {
      doc = A.change(doc, d => (d.n = i))
      if (i > 0) doc = A.change(doc, d => (d.big = noise(3000 + i)))
      await storage.saveDoc(documentId, doc)
    }
    storage.off("doc-compacted", onCompacted)
    assert(compacted, "the doc never compacted")
  }

  for (const priorReset of [false, true]) {
    for (const held of ["incremental", "snapshot"] as const) {
      it(`keeps the change (priorReset=${priorReset}, held=${held})`, async () => {
        const adapter = new HoldOneSaveAdapter()
        const storage = new StorageSubsystem(adapter)
        const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId

        // A large snapshot makes the next save incremental; a small one
        // makes it compact.
        let base = A.from<Doc>({
          big: noise(held === "incremental" ? 2000 : 10),
        })
        if (priorReset) {
          // Store a fork, then save a doc that lacks it: the reset path gives
          // the document a chunk generation before forget().
          await storage.saveDoc(
            documentId,
            A.change(A.clone(base), d => (d.fork = true))
          )
          base = A.change(base, d => (d.n = -1))
        }
        await storage.saveDoc(documentId, base)

        const release = Promise.withResolvers<void>()
        const started = Promise.withResolvers<void>()
        adapter.hold = {
          type: held,
          started: started.resolve,
          release: release.promise,
        }
        const inFlight = storage.saveDoc(
          documentId,
          A.change(A.clone(base), d => (d.c1 = true))
        )
        await started.promise

        storage.forget(documentId)
        const doc2 = A.change(A.clone(base), d => (d.c2 = true))
        await storage.saveDoc(documentId, doc2)
        release.resolve()
        await inFlight

        // Compaction must not delete the chunk holding c1, which doc2 lacks.
        await saveUntilCompacted(storage, documentId, doc2)
        const reloaded = await new StorageSubsystem(adapter).loadDoc<Doc>(
          documentId
        )
        assert.equal(reloaded?.c1, true)
      })
    }
  }
})

describe("StorageSubsystem bookkeeping release", () => {
  it("tracks nothing for a document storage does not hold", async () => {
    const storage = new StorageSubsystem(new DummyStorageAdapter())
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId

    assert.equal(await storage.loadDoc(documentId), null)
    assert.equal(storage[kTrackedDocuments], 0)
  })

  // find() on a document storage doesn't hold yet, while sync delivers it.
  it("keeps a save that lands after an empty load tracked", async () => {
    const adapter = new GatedStorageAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })

    const loadGate = Promise.withResolvers<void>()
    const saveGate = Promise.withResolvers<void>()
    adapter.gates.loadRange = loadGate.promise
    adapter.gates.save = saveGate.promise
    const load = storage.loadDoc(documentId)
    const save = storage.saveDoc(documentId, doc)
    loadGate.resolve()
    assert.equal(await load, null)
    saveGate.resolve()
    await save

    assert.equal(storage[kTrackedDocuments], 1, "the save tracks its chunk")
    const writes = adapter.savesStarted
    await storage.saveDoc(documentId, doc)
    assert.equal(adapter.savesStarted, writes, "unchanged doc not rewritten")
  })

  it("keeps tracking a chunk a save wrote while a load was reading", async () => {
    const adapter = new GatedStorageAdapter()
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const doc = A.from({ foo: "bar" })
    await new StorageSubsystem(adapter).saveDoc(documentId, doc)

    const storage = new StorageSubsystem(adapter)
    const loadGate = Promise.withResolvers<void>()
    adapter.gates.loadRange = loadGate.promise
    const load = storage.loadDoc(documentId)
    const doc2 = A.change(doc, d => {
      d.foo = "baz"
    })
    await storage.saveDoc(documentId, doc2)
    loadGate.resolve()
    await load

    // The next compaction replaces every snapshot, including the one the
    // load read too early to see.
    await storage.saveDoc(
      documentId,
      A.change(doc2, d => {
        d.foo = "qux"
      })
    )
    const snapshots = await adapter.loadRange([documentId, "snapshot"])
    assert.equal(snapshots.length, 1)
  })
})

describe("StorageSubsystem compaction recovery", () => {
  it("keeps compacting after a failed snapshot write (does not get stuck not-compacting)", async () => {
    // Simulate a storage write that fails mid-compaction. Real, usually
    // transient causes:
    //   - IndexedDB: quota exceeded, or a transaction aborted under memory
    //     pressure (often succeeds on retry).
    //   - Remote/HTTP-backed adapter: a 503, a timeout, or an expired auth
    //     token (refreshed before the next save).
    //   - Local filesystem: disk full, or a momentary lock from another tab.
    // This adapter fails the second snapshot write and succeeds otherwise.
    class FlakySnapshotAdapter extends DummyStorageAdapter {
      snapshotSaves = 0
      override async save(key: string[], binary: Uint8Array) {
        if (key[1] === "snapshot") {
          this.snapshotSaves++
          if (this.snapshotSaves === 2) {
            throw new Error("snapshot write failed")
          }
        }
        return super.save(key, binary)
      }
    }

    const adapter = new FlakySnapshotAdapter()
    const storage = new StorageSubsystem(adapter)
    const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId

    // A small doc compacts on every change (snapshot size < 1024).
    let doc = A.from<{ n: number }>({ n: 0 })

    // Save 1: compacts to snapshot #1 (succeeds).
    doc = A.change(doc, d => {
      d.n = 1
    })
    await storage.saveDoc(documentId, doc)

    // Save 2: compaction attempt fails on the snapshot write, leaving the
    // subsystem mid-compaction.
    doc = A.change(doc, d => {
      d.n = 2
    })
    await expect(storage.saveDoc(documentId, doc)).rejects.toThrow(
      "snapshot write failed"
    )

    // Save 3: should compact again.
    doc = A.change(doc, d => {
      d.n = 3
    })
    await storage.saveDoc(documentId, doc)

    assert.equal(
      adapter.snapshotSaves,
      3,
      "after a failed compaction the next save should compact again, not be stuck doing incrementals"
    )

    // The change from the failed save is not lost: a fresh reload from the same
    // adapter still sees the latest state.
    const reloaded = await new StorageSubsystem(adapter).loadDoc<{ n: number }>(
      documentId
    )
    assert.equal(reloaded?.n, 3, "a reload should see the latest update (n=3)")
  })
})

describe("StorageSubsystem saving a doc that lacks the stored heads", () => {
  // Holds every save until the test releases it, so the test controls the
  // order in which concurrent saves complete.
  class GatedSaveAdapter extends DummyStorageAdapter {
    held: Array<() => void> = []
    override async save(key: string[], binary: Uint8Array) {
      await new Promise<void>(resolve => this.held.push(resolve))
      return super.save(key, binary)
    }
  }

  for (const order of ["newer save first", "older save first"] as const) {
    it(`keeps changes from a concurrent newer save (${order})`, async () => {
      const adapter = new GatedSaveAdapter()
      const storage = new StorageSubsystem(adapter)
      const documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId

      const older = A.from<Record<string, number>>({ a: 1 })
      const stored = A.change(A.clone(older), d => {
        d.b = 2
      })
      const newer = A.change(A.clone(stored), d => {
        d.c = 3
      })
      const saveReleased = async (doc: A.Doc<unknown>) => {
        const saving = storage.saveDoc(documentId, doc)
        adapter.held.shift()!()
        await saving
      }
      await saveReleased(older)
      await saveReleased(stored)

      const savingNewer = storage.saveDoc(documentId, newer)
      const savingOlder = storage.saveDoc(documentId, older)
      expect(adapter.held.length).toBe(2)
      const [releaseNewer, releaseOlder] = adapter.held.splice(0)
      if (order === "newer save first") {
        releaseNewer()
        await savingNewer
        releaseOlder()
        await savingOlder
      } else {
        releaseOlder()
        await savingOlder
        releaseNewer()
        await savingNewer
      }

      // A further save of the older lineage compacts the tracked chunks.
      await saveReleased(
        A.change(A.clone(older), d => {
          d.z = 9
        })
      )

      const reloaded = await new StorageSubsystem(adapter).loadDoc(documentId)
      expect(reloaded).toEqual({ a: 1, b: 2, c: 3, z: 9 })
    })
  }
})
