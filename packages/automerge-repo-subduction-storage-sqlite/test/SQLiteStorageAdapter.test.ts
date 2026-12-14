import "@automerge/subduction"
import { Repo } from "@automerge/automerge-repo"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { runSubductionStorageAdapterTests } from "@automerge/automerge-repo-subduction/helpers/tests/subduction-storage-adapter-tests.js"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, it } from "vitest"
// Exercise the published entry point, including its compiled worker.
import { SQLiteStorageAdapter } from "@automerge/automerge-repo-subduction-storage-sqlite"

let root: string
let filename: string
let storage: SQLiteStorageAdapter

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "automerge-repo-"))
  filename = join(root, "nested", "data", "repo.sqlite")
  storage = new SQLiteStorageAdapter(filename)
})
afterEach(async () => {
  await storage.close()
  await rm(root, { recursive: true, force: true })
})

runSubductionStorageAdapterTests(
  async () => ({ adapter: storage }),
  "SQLiteStorageAdapter"
)

it("serializes competing swaps across independent connections", async () => {
  const stores = [
    new SQLiteStorageAdapter(filename),
    new SQLiteStorageAdapter(filename),
    new SQLiteStorageAdapter(filename),
  ]
  try {
    const createResults = await Promise.all(
      stores.map((store, i) =>
        store.compareAndSwap("key", null, Uint8Array.of(i))
      )
    )
    expect(createResults.filter(Boolean)).toHaveLength(1)
    const winner = Uint8Array.of(createResults.indexOf(true))
    for (const store of stores)
      expect(await store.loadMany(["key"])).toEqual([winner])

    const updateResults = await Promise.all(
      stores.map((store, i) =>
        store.compareAndSwap("key", winner, Uint8Array.of(10 + i))
      )
    )
    expect(updateResults.filter(Boolean)).toHaveLength(1)
    const next = Uint8Array.of(10 + updateResults.indexOf(true))
    for (const store of stores)
      expect(await store.loadMany(["key"])).toEqual([next])
  } finally {
    await Promise.all(stores.map(store => store.close()))
  }
})

it("keeps databases in the same directory independent", async () => {
  const other = new SQLiteStorageAdapter(
    join(root, "nested", "data", "other.db")
  )
  try {
    await storage.saveBatch([["key", Uint8Array.of(1)]])
    await other.saveBatch([["key", Uint8Array.of(2)]])
    expect(await storage.loadMany(["key"])).toEqual([Uint8Array.of(1)])
    expect(await other.loadMany(["key"])).toEqual([Uint8Array.of(2)])
  } finally {
    await other.close()
  }
})

it("drains pending writes on close and reopens with exact bytes", async () => {
  const data = Buffer.from([1, 0, 255, 2])
  const saving = storage.saveBatch([
    ["marker", new Uint8Array()],
    ["value", data.subarray(1, 3)],
  ])
  data.fill(3)
  await Promise.all([saving, storage.close(), storage.close()])
  const values = await storage.loadMany(["value", "marker", "value"])
  expect(values).toEqual([
    Uint8Array.of(0, 255),
    new Uint8Array(),
    Uint8Array.of(0, 255),
  ])
  values[0]![0] = 5
  expect(values[2]).toEqual(Uint8Array.of(0, 255))
})

it("treats paths, wildcards and control bytes as literal key data", async () => {
  const prefix = "../%_\0"
  const keys = ["", prefix, prefix + "\x7f", "../xx", "../%_a"]
  await storage.saveBatch(keys.map(key => [key, Uint8Array.of(0)]))
  expect(await storage.list(prefix)).toEqual([prefix, prefix + "\x7f"])
  await storage.removeRange(prefix)
  expect(await storage.list("")).toEqual(["", "../%_a", "../xx"])
})

it("reads whole batches in submission order while writes are pending", async () => {
  const pair = (value: number): [string, Uint8Array][] => [
    ["blob", Uint8Array.of(value)],
    ["signed", Uint8Array.of(value)],
  ]
  const [, first, , second, , remaining] = await Promise.all([
    storage.saveBatch(pair(1)),
    storage.loadMany(["blob", "signed"]),
    storage.saveBatch(pair(2)),
    storage.loadPrefix(""),
    storage.removeRange(""),
    storage.list(""),
  ])
  expect(first).toEqual([Uint8Array.of(1), Uint8Array.of(1)])
  expect(second).toEqual(pair(2))
  expect(remaining).toEqual([])
})

it("rolls back earlier writes and deletes on a mid-batch failure", async () => {
  const initial: [string, Uint8Array][] = [
    ["a", Uint8Array.of(1)],
    ["b", Uint8Array.of(2)],
  ]
  await storage.saveBatch(initial)
  const db = new DatabaseSync(filename)
  try {
    db.exec(`
      CREATE TRIGGER fail_put BEFORE INSERT ON entries WHEN NEW.key = CAST('b' AS BLOB)
      BEGIN SELECT RAISE(ABORT, 'put failed'); END;
      CREATE TRIGGER rollback_put BEFORE INSERT ON entries WHEN NEW.key = CAST('c' AS BLOB)
      BEGIN SELECT RAISE(ROLLBACK, 'auto rolled back'); END;
      CREATE TRIGGER fail_delete BEFORE DELETE ON entries WHEN OLD.key = CAST('b' AS BLOB)
      BEGIN SELECT RAISE(ABORT, 'delete failed'); END;
    `)
  } finally {
    db.close()
  }
  await expect(
    storage.saveBatch([
      ["a", Uint8Array.of(3)],
      ["b", Uint8Array.of(4)],
    ])
  ).rejects.toThrow("put failed")
  expect(await storage.loadPrefix("")).toEqual(initial)
  await expect(
    storage.saveBatch([
      ["a", Uint8Array.of(3)],
      ["c", Uint8Array.of(4)],
    ])
  ).rejects.toThrow("auto rolled back")
  expect(await storage.loadPrefix("")).toEqual(initial)
  await expect(storage.removeBatch(["a", "b"])).rejects.toThrow("delete failed")
  expect(await storage.loadPrefix("")).toEqual(initial)
  await expect(
    storage.compareAndSwap("b", Uint8Array.of(2), Uint8Array.of(5))
  ).rejects.toThrow("put failed")
  expect(
    await storage.compareAndSwap("b", Uint8Array.of(9), Uint8Array.of(5))
  ).toBe(false)
  await expect(
    storage.compareAndSwap("b", Uint8Array.of(2), null)
  ).rejects.toThrow("delete failed")
  expect(await storage.loadPrefix("")).toEqual(initial)
  await storage.close()
  expect(await storage.loadPrefix("")).toEqual(initial)
})

it("rejects queued requests when opening fails and allows retry", async () => {
  const blocker = join(root, "nested")
  await writeFile(blocker, "not a directory")
  const results = await Promise.allSettled([
    storage.list(""),
    storage.loadMany(["key"]),
  ])
  expect(results.map(r => r.status)).toEqual(["rejected", "rejected"])
  await rm(blocker)
  expect(await storage.list("")).toEqual([])
})

it("recovers a changed document through a fresh Repo and adapter", async () => {
  const repo = new Repo({ backend: new SubductionBackend({ storage }) })
  const handle = await repo.create({ count: 1 })
  await handle.change(doc => {
    doc.count++
  })
  await repo.shutdown()
  await storage.close()

  storage = new SQLiteStorageAdapter(filename)
  const reopened = new Repo({ backend: new SubductionBackend({ storage }) })
  try {
    const found = await reopened.find<{ count: number }>(handle.url)
    expect(found.doc()).toEqual({ count: 2 })
  } finally {
    await reopened.shutdown()
  }
})
