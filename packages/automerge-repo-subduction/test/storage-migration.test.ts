import "@automerge/subduction"
import { type AutomergeUrl, Repo } from "@automerge/automerge-repo"
import { describe, expect, it, vi } from "vitest"
import { SubductionBackend } from "../src/index.js"
import { StorageBridge } from "../src/storage.js"
import { deferred, TestStore } from "./storage.js"

const tree = "ab".repeat(32)
const head = "36239bf5d53df0c3ca3830716fda422b6497edb27714463ea10cea77e7bf7a42"
const version = "subduction/version"
const bytes = (...values: number[]) => new Uint8Array(values)

// A Repo created with the unversioned bridge (b8af0017), not the code under test.
const url =
  "automerge:2Jc6VooH5wxteNEnVgqR8hNw3Pb58bphqk1myKZpXwrCfzJMhM" as AutomergeUrl
const blob = Uint8Array.from(
  Buffer.from(
    "hW9KgzYjm/UBOQAQmHXt/PNTXDsz8wAHV/q71QEBheiE2QYAAAYVCTQBQgJWAlcBcAJ/B2NvdW50ZXIBfwF/FAF/AA==",
    "base64"
  )
)
const signed = Uint8Array.from(
  Buffer.from(
    "U1RDALbtfPt+GKJSL6o86Pj1KIJonyAbztZfRl75gl67xnZfq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s2I5v11T3ww8o4MHFv2kIrZJftsncURj6hDOp35796Qpwo2Abtneas9m9Puts1WbEiXY0sylYJ6PS7GRyMu9r+AENTlIT4JzB3mz1uwj6oBh1xThz0aGjiAR1tLTGVS7D9mjPC0w81DvoGQIIfBEQWKaxa1GcxFZQERXUaUOuBE3AM",
    "base64"
  )
)

async function legacyStore() {
  const store = new TestStore()
  await store.saveBatch([
    [`subduction/ids/${tree}`, bytes()],
    [`subduction/trees/${tree}/commits/blob/${head}`, blob],
    [`subduction/trees/${tree}/commits/signed/${head}`, signed],
  ])
  return store
}

describe("store-wide Subduction layout migration", () => {
  it("opens, edits and reopens a real v0 document under the original URL", async () => {
    const storage = await legacyStore()
    const open = () => new Repo({ backend: new SubductionBackend({ storage }) })
    const repo = open()
    try {
      const handle = await repo.find<{ counter: number }>(url)
      expect(handle.doc()).toEqual({ counter: 1 })
      await handle.change(d => {
        d.counter++
      })
    } finally {
      await repo.shutdown()
    }
    expect(await storage.list("subduction/trees/")).toEqual([])
    expect(await storage.list("subduction/ids/")).toEqual([])
    const header = await storage.load(version)
    expect(header?.[0]).toBe(1)
    const reopened = open()
    try {
      expect((await reopened.find(url)).doc()).toEqual({ counter: 2 })
      expect(await storage.load(version)).toEqual(header)
    } finally {
      await reopened.shutdown()
    }
  })

  it("copies empty IDs, records saved before registration and multiple chunks without touching other namespaces", async () => {
    const store = await legacyStore()
    const empty = "cd".repeat(32)
    const other = "ef".repeat(32)
    await store.save(`subduction/ids/${empty}`, bytes())
    await store.save("keyhive/archive", bytes(99))
    for (let i = 0; i < 40; i++) {
      const key = `subduction/trees/${other}/fragments`
      const id = i.toString(16).padStart(64, "0")
      await store.saveBatch([
        [`${key}/signed/${id}`, bytes(i)],
        [`${key}/blob/${id}`, bytes(40 - i)],
      ])
    }
    const bridge = new StorageBridge(store)
    const cas = vi.spyOn(store, "compareAndSwap")
    const [ids, fragments, commit] = await Promise.all([
      bridge.loadAllSedimentreeIds(),
      bridge.loadAllFragments(other),
      bridge.loadCommit(tree, head),
    ])
    expect(cas).toHaveBeenCalledOnce()
    expect(ids).toEqual([tree, empty, other])
    expect(commit).toEqual({ signed, blob })
    expect(fragments).toEqual(
      Array.from({ length: 40 }, (_, i) => ({
        signed: bytes(i),
        blob: bytes(40 - i),
      }))
    )
    expect(await store.load("keyhive/archive")).toEqual(bytes(99))
  })

  it("leaves v0 usable on failure and retries on the same bridge", async () => {
    const store = await legacyStore()
    const before = await store.loadPrefix("")
    const bridge = new StorageBridge(store)
    store.beforeSave = key => {
      if (key.includes("/ids/")) throw new Error("disk full")
    }
    await expect(bridge.containsSedimentreeId(tree)).rejects.toThrow(
      "disk full"
    )
    expect(await store.loadPrefix("")).toEqual(before)
    store.beforeSave = undefined
    expect(await bridge.loadCommit(tree, head)).toEqual({ signed, blob })
  })

  it("never discards a published copy if CAS committed but then rejected", async () => {
    const store = await legacyStore()
    const swap = store.compareAndSwap.bind(store)
    vi.spyOn(store, "compareAndSwap").mockImplementationOnce(
      async (...args) => {
        await swap(...args)
        throw new Error("lost reply")
      }
    )
    const bridge = new StorageBridge(store)
    await expect(bridge.loadAllSedimentreeIds()).rejects.toThrow("lost reply")
    await store.removeRange("subduction/trees/")
    expect(await bridge.loadCommit(tree, head)).toEqual({ signed, blob })
  })

  it("a paused migrator follows the winner without overwriting newer records", async () => {
    const store = await legacyStore()
    const swap = store.compareAndSwap.bind(store)
    const entered = deferred(),
      resume = deferred()
    vi.spyOn(store, "compareAndSwap").mockImplementationOnce(
      async (...args) => {
        entered.resolve()
        await resume.promise
        return swap(...args)
      }
    )
    const slow = new StorageBridge(store).loadCommit(tree, head)
    await entered.promise
    const winner = new StorageBridge(store)
    try {
      await winner.saveCommit(tree, head, bytes(9), bytes(8))
    } finally {
      resume.resolve()
    }
    expect(await slow).toEqual({ signed: bytes(9), blob: bytes(8) })
    expect(await store.list("subduction/v1/")).toHaveLength(3)
  })

  it("uses v1 on reopen even if cleanup fails", async () => {
    const store = await legacyStore()
    vi.spyOn(store, "removeRange").mockRejectedValue(
      new Error("cleanup failed")
    )
    const bridge = new StorageBridge(store)
    await bridge.saveCommit(tree, head, bytes(7), bytes(6))
    expect(await new StorageBridge(store).loadCommit(tree, head)).toEqual({
      signed: bytes(7),
      blob: bytes(6),
    })
  })

  it.each([bytes(2), bytes(1), bytes()])(
    "refuses unknown or malformed headers without writing (%j)",
    async header => {
      const store = await legacyStore()
      await store.save(version, header)
      const before = await store.loadPrefix("")
      const bridge = new StorageBridge(store)
      await expect(bridge.saveSedimentreeId(tree)).rejects.toThrow(/version/)
      expect(await store.loadPrefix("")).toEqual(before)
    }
  )
})
