import * as N from "@automerge/subduction"
import { describe, expect, it, vi } from "vitest"
import { sedimentreeId } from "@automerge/automerge-repo/sedimentree"
import { StorageBridge } from "../src/storage.js"
import { DummySubductionStorageAdapter } from "../src/helpers/DummySubductionStorageAdapter.js"

const tree = sedimentreeId("ab".repeat(16) + "00".repeat(16))
const other = sedimentreeId("cd".repeat(16) + "00".repeat(16))
const head = (n: number) => n.toString(16).padStart(64, "0")
const bytes = (...values: number[]) => new Uint8Array(values)
async function treeRoot(store: DummySubductionStorageAdapter) {
  const key = (await store.list("subduction/v1/")).find(k =>
    k.includes(`/trees/${tree}/`)
  )!
  return key.split(/\/(commits|fragments)\//)[0]
}

class CountingStore extends DummySubductionStorageAdapter {
  readonly calls: string[] = []
  override async loadMany(keys: readonly string[]) {
    this.calls.push(`loadMany:${keys.join(",")}`)
    return super.loadMany(keys)
  }
  override async saveBatch(entries: readonly [string, Uint8Array][]) {
    this.calls.push(`saveBatch:${entries.map(([key]) => key).join(",")}`)
    return super.saveBatch(entries)
  }
  override async list(prefix: string) {
    this.calls.push(`list:${prefix}`)
    return super.list(prefix)
  }
  override async loadPrefix(prefix: string) {
    this.calls.push(`loadPrefix:${prefix}`)
    return super.loadPrefix(prefix)
  }
}

describe("StorageBridge", () => {
  it("registers sedimentree IDs under distinct incarnations", async () => {
    const store = new DummySubductionStorageAdapter()
    const bridge = new StorageBridge(store)
    await bridge.saveSedimentreeId(tree)
    await bridge.saveSedimentreeId(other)
    const ids = await store.loadPrefix("subduction/v1/")
    expect(ids).toHaveLength(2)
    expect(ids[0][1]).toHaveLength(16)
    expect(ids[1][1]).not.toEqual(ids[0][1])
    expect((await bridge.loadAllSedimentreeIds()).sort()).toEqual(
      [tree, other].sort()
    )
    expect(await bridge.containsSedimentreeId(tree)).toBe(true)
    await bridge.deleteSedimentreeId(tree)
    expect(await bridge.containsSedimentreeId(tree)).toBe(false)
    expect(await bridge.loadAllSedimentreeIds()).toEqual([other])
  })

  it("keeps concurrent first writes together and never reuses a retired incarnation", async () => {
    const store = new DummySubductionStorageAdapter()
    const bridge = new StorageBridge(store)
    await Promise.all([
      bridge.loadAllCommits(tree),
      bridge.saveCommit(tree, head(1), bytes(1), bytes(2)),
      bridge.saveCommit(tree, head(2), bytes(3), bytes(4)),
    ])
    expect(await new StorageBridge(store).listCommitIds(tree)).toEqual([
      head(1),
      head(2),
    ])
    const previous = await treeRoot(store)
    await bridge.deleteSedimentreeId(tree)
    expect(await store.list(previous + "/")).toEqual([])
    await bridge.saveCommit(tree, head(3), bytes(5), bytes(6))
    expect(await treeRoot(store)).not.toBe(previous)
    expect(await new StorageBridge(store).listCommitIds(tree)).toEqual([
      head(3),
    ])
  })

  it("still retires the tree if best-effort prefix cleanup fails", async () => {
    const store = new DummySubductionStorageAdapter()
    const bridge = new StorageBridge(store)
    await bridge.saveCommit(tree, head(1), bytes(1), bytes(2))
    const previous = await treeRoot(store)
    vi.spyOn(store, "removeRange").mockRejectedValueOnce(
      new Error("cleanup failed")
    )
    await bridge.deleteSedimentreeId(tree)
    expect(await bridge.containsSedimentreeId(tree)).toBe(false)
    expect(await new StorageBridge(store).loadAllCommits(tree)).toEqual([])
    await bridge.saveCommit(tree, head(2), bytes(3), bytes(4))
    const roots = new Set(
      (await store.list("subduction/v1/"))
        .filter(k => k.includes(`/trees/${tree}/`))
        .map(k => k.split(/\/(commits|fragments)\//)[0])
    )
    expect(roots.size).toBe(2)
    expect(roots.has(previous)).toBe(true)
    expect(await new StorageBridge(store).listCommitIds(tree)).toEqual([
      head(2),
    ])
  })

  it("reports retirement rather than incomplete record if a concurrent delete tears a scan", async () => {
    const store = new DummySubductionStorageAdapter()
    const reader = new StorageBridge(store)
    const owner = new StorageBridge(store)
    await owner.saveCommit(tree, head(1), bytes(1), bytes(2))
    expect(await reader.listCommitIds(tree)).toEqual([head(1)])
    const loadPrefix = store.loadPrefix.bind(store)
    vi.spyOn(store, "loadPrefix").mockImplementationOnce(async prefix => {
      const entries = await loadPrefix(prefix)
      await owner.deleteSedimentreeId(tree)
      return entries.filter(([key]) => key.includes("/signed/"))
    })
    await expect(reader.loadAllCommits(tree)).rejects.toThrow(
      "tree incarnation was deleted"
    )
  })

  describe.each([
    ["commits", "Commit", "Commits"],
    ["fragments", "Fragment", "Fragments"],
  ] as const)("%s", (kind, singular, plural) => {
    const save = (b: StorageBridge, h: string, s: Uint8Array, v: Uint8Array) =>
      b[`save${singular}`](tree, h, s, v)

    it("stores exactly the bytes it is sent in a single write after registration", async () => {
      const store = new CountingStore()
      const bridge = new StorageBridge(store)
      await bridge.saveSedimentreeId(tree)
      store.calls.length = 0
      await save(bridge, head(1), bytes(1, 2), bytes(3))
      const calls = [...store.calls]
      const root = await treeRoot(store)
      expect(calls).toEqual([
        `saveBatch:${root}/${kind}/signed/${head(1)},${root}/${kind}/blob/${head(1)}`,
        expect.stringContaining(`/ids/${tree}`),
      ])
      expect(await bridge[`load${singular}`](tree, head(1))).toEqual({
        signed: bytes(1, 2),
        blob: bytes(3),
      })
      expect(await bridge[`load${singular}`](tree, head(2))).toBeNull()
    })

    it("loads signed metadata without reading blobs or other trees", async () => {
      const store = new CountingStore()
      const bridge = new StorageBridge(store)
      await save(bridge, head(1), bytes(1), bytes(11))
      await save(bridge, head(2), bytes(2), bytes(12))
      await bridge[`save${singular}`](other, head(3), bytes(3), bytes(13))
      const root = await treeRoot(store)
      store.calls.length = 0

      expect(await bridge[`loadAll${singular}Metas`](tree)).toEqual([
        bytes(1),
        bytes(2),
      ])
      expect(store.calls).toEqual([
        `loadPrefix:${root}/${kind}/signed/`,
        expect.stringContaining(`/ids/${tree}`),
      ])
    })

    it("overwrites a record saved under the same head", async () => {
      const bridge = new StorageBridge(new DummySubductionStorageAdapter())
      await save(bridge, head(1), bytes(1), bytes(1))
      await save(bridge, head(1), bytes(2), bytes(2))
      expect(await bridge[`loadAll${plural}`](tree)).toEqual([
        { signed: bytes(2), blob: bytes(2) },
      ])
    })

    it("lists, loads and deletes per tree", async () => {
      const bridge = new StorageBridge(new DummySubductionStorageAdapter())
      await save(bridge, head(1), bytes(1), bytes(11))
      await save(bridge, head(2), bytes(2), bytes(12))
      await bridge[`save${singular}`](other, head(3), bytes(3), bytes(13))
      expect(await bridge[`list${singular}Ids`](tree)).toEqual([
        head(1),
        head(2),
      ])
      expect(await bridge[`loadAll${plural}`](tree)).toEqual([
        { signed: bytes(1), blob: bytes(11) },
        { signed: bytes(2), blob: bytes(12) },
      ])
      await bridge[`delete${singular}`](tree, head(1))
      expect(await bridge[`list${singular}Ids`](tree)).toEqual([head(2)])
      await bridge[`deleteAll${plural}`](tree)
      expect(await bridge[`loadAll${plural}`](tree)).toEqual([])
      expect(await bridge[`list${singular}Ids`](other)).toEqual([head(3)])
    })

    it.each(["signed", "blob"] as const)(
      "rejects a record missing its %s half",
      async part => {
        const store = new DummySubductionStorageAdapter()
        const bridge = new StorageBridge(store)
        await save(bridge, head(1), bytes(1), bytes(2))
        const root = await treeRoot(store)
        await store.removeBatch([`${root}/${kind}/${part}/${head(1)}`])
        await expect(bridge[`load${singular}`](tree, head(1))).rejects.toThrow(
          "Incomplete stored record"
        )
        await expect(bridge[`loadAll${plural}`](tree)).rejects.toThrow(
          "Incomplete stored record"
        )
      }
    )
  })

  it("saves a whole batch in one atomic write", async () => {
    const store = new CountingStore()
    const bridge = new StorageBridge(store)
    const count = await bridge.saveBatchAll(
      tree,
      [
        { commitId: head(1), signedCommit: bytes(1), blob: bytes(11) },
        { commitId: head(2), signedCommit: bytes(2), blob: bytes(12) },
      ],
      [{ fragmentHead: head(3), signedFragment: bytes(3), blob: bytes(13) }]
    )
    expect(count).toBe(3)
    expect(
      store.calls.filter(call => call.startsWith("saveBatch:"))
    ).toHaveLength(1)
    expect(await bridge.listCommitIds(tree)).toEqual([head(1), head(2)])
    expect(await bridge.loadFragment(tree, head(3))).toEqual({
      signed: bytes(3),
      blob: bytes(13),
    })
  })

  it("persists and reloads native history across nodes", async () => {
    const storage = new StorageBridge(new DummySubductionStorageAdapter())
    const signer = N.createMemorySigner(new Uint8Array(32).fill(42))
    const commits = [
      { head: head(1), parents: [], blob: bytes(1, 42) },
      { head: head(2), parents: [head(1)], blob: bytes(2, 42) },
    ]
    const writer = new N.Subduction({ signer, storage })
    try {
      await writer.add(tree, { commits })
    } finally {
      await writer.close()
      writer.free()
    }
    const reader = new N.Subduction({ signer, storage })
    try {
      expect(await reader.sedimentreeIds()).toEqual([tree])
      expect(await reader.getHeads(tree)).toEqual([head(2)])
      const blobs = await reader.getBlobs(tree)
      expect(blobs.map(b => [...b]).sort((x, y) => x[0] - y[0])).toEqual([
        [1, 42],
        [2, 42],
      ])
    } finally {
      await reader.close()
      reader.free()
    }
  })
})
