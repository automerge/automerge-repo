import type * as N from "@automerge/subduction/slim"
import type { StorageAdapter } from "./storage/StorageAdapter.js"
import { nonce, openLayout, treePath } from "./storage/layout.js"

type Kind = "commits" | "fragments"
type Part = "signed" | "blob"
const kindPrefix = (path: string, kind: Kind) => `${path}/${kind}/`
const partPrefix = (path: string, kind: Kind, part: Part) =>
  `${kindPrefix(path, kind)}${part}/`
const recordKeys = (path: string, kind: Kind, head: string) => [
  `${partPrefix(path, kind, "signed")}${head}`,
  `${partPrefix(path, kind, "blob")}${head}`,
]
type Entry = [key: string, data: Uint8Array]
const recordEntries = (
  path: string,
  kind: Kind,
  head: string,
  signed: Uint8Array,
  blob: Uint8Array
): Entry[] => {
  const [signedKey, blobKey] = recordKeys(path, kind, head)
  return [
    [signedKey, signed],
    [blobKey, blob],
  ]
}

interface Tree {
  key: string
  incarnation: Uint8Array
  path: string
  registered: boolean
}

/** Subduction's storage callbacks over a storage adapter. Stores exactly what
 * Subduction sends, keyed by tree and head; Subduction verifies on admission
 * and checks blob agreement on load. Each record is a signed/blob key pair,
 * written atomically by `saveBatch`.
 */
export class StorageBridge implements N.SedimentreeStorage {
  #layout?: Promise<string>
  readonly #trees = new Map<string, Promise<Tree | undefined>>()

  constructor(private readonly storage: StorageAdapter) {}

  // The backend constructor is synchronous. Gate every native callback on
  // the same first open, and allow retry after a storage failure.
  #root() {
    return (this.#layout ??= openLayout(this.storage).catch(error => {
      this.#layout = undefined
      throw error
    }))
  }

  async #tree(id: string, create = false): Promise<Tree | undefined> {
    // Share the lookup as well as the incarnation. A delayed read must not
    // repopulate the cache with an old incarnation after a local deletion.
    const pending = this.#trees.get(id)
    if (pending) {
      const tree = await pending
      // An initial read racing the first write may have found no registration.
      return !tree && create ? this.#tree(id, true) : tree
    }
    const lookup = this.#lookup(id, create)
    this.#trees.set(id, lookup)
    try {
      const tree = await lookup
      if (!tree) this.#trees.delete(id)
      return tree
    } catch (error) {
      this.#trees.delete(id)
      throw error
    }
  }

  async #lookup(id: string, create: boolean) {
    const root = await this.#root()
    const key = `${root}ids/${id}`
    const [stored] = await this.storage.loadMany([key])
    if (!stored && !create) return
    const incarnation = stored ?? nonce()
    return {
      key,
      incarnation,
      path: treePath(root, id, incarnation),
      registered: !!stored,
    }
  }

  async #save(id: string, records: (path: string) => Entry[]) {
    const tree = (await this.#tree(id, true))!
    const entries = records(tree.path)
    // Single-record callbacks precede registration in the WASM binding.
    // Commit the first record and its incarnation together in that case.
    if (!tree.registered) entries.push([tree.key, tree.incarnation])
    if (!entries.length) return
    await this.storage.saveBatch(entries)
    tree.registered = true
  }

  async #loadRecord(
    tree: string,
    kind: Kind,
    head: string
  ): Promise<N.StoredCommit | null> {
    const location = await this.#tree(tree)
    if (!location) return null
    const [signed, blob] = await this.storage.loadMany(
      recordKeys(location.path, kind, head)
    )
    if (signed === undefined && blob === undefined) return null
    if (signed === undefined || blob === undefined)
      throw new Error("Incomplete stored record")
    return { signed, blob }
  }

  async #listHeads(tree: string, kind: Kind): Promise<string[]> {
    const location = await this.#tree(tree)
    if (!location) return []
    const prefix = partPrefix(location.path, kind, "signed")
    return (await this.storage.list(prefix)).map(key =>
      key.slice(prefix.length)
    )
  }

  async #loadAll(tree: string, kind: Kind): Promise<N.StoredCommit[]> {
    const location = await this.#tree(tree)
    if (!location) return []
    const signedPrefix = partPrefix(location.path, kind, "signed")
    const blobPrefix = partPrefix(location.path, kind, "blob")
    const records = new Map<string, Partial<N.StoredCommit>>()
    for (const [key, value] of await this.storage.loadPrefix(
      kindPrefix(location.path, kind)
    )) {
      const part = key.startsWith(signedPrefix)
        ? "signed"
        : key.startsWith(blobPrefix)
          ? "blob"
          : undefined
      if (!part) throw new Error("Malformed storage key")
      const head = key.slice(
        (part === "signed" ? signedPrefix : blobPrefix).length
      )
      const record = records.get(head) ?? {}
      record[part] = value
      records.set(head, record)
    }
    return [...records.values()].map(({ signed, blob }) => {
      if (signed === undefined || blob === undefined)
        throw new Error("Incomplete stored record")
      return { signed, blob }
    })
  }

  async #loadAllMetas(tree: string, kind: Kind): Promise<Uint8Array[]> {
    const location = await this.#tree(tree)
    if (!location) return []
    const entries = await this.storage.loadPrefix(
      partPrefix(location.path, kind, "signed")
    )
    return entries.map(([, signed]) => signed)
  }

  async #removeRecord(tree: string, kind: Kind, head: string) {
    const location = await this.#tree(tree)
    if (location)
      await this.storage.removeBatch(recordKeys(location.path, kind, head))
  }

  async #removeAll(tree: string, kind: Kind) {
    const location = await this.#tree(tree)
    if (location)
      await this.storage.removeRange(kindPrefix(location.path, kind))
  }

  async saveSedimentreeId(tree: N.SedimentreeId): Promise<void> {
    await this.#save(tree, () => [])
  }
  async deleteSedimentreeId(tree: N.SedimentreeId): Promise<void> {
    const location = await this.#tree(tree)
    if (!location) return
    try {
      await this.storage.removeBatch([location.key])
    } finally {
      this.#trees.delete(tree)
    }
  }
  async loadAllSedimentreeIds(): Promise<N.SedimentreeId[]> {
    const ids = (await this.#root()) + "ids/"
    return (await this.storage.list(ids)).map(key => key.slice(ids.length))
  }
  async containsSedimentreeId(tree: N.SedimentreeId): Promise<boolean> {
    const [marker] = await this.storage.loadMany([
      `${await this.#root()}ids/${tree}`,
    ])
    return marker !== undefined
  }

  async saveCommit(
    tree: N.SedimentreeId,
    head: N.CommitId,
    signed: Uint8Array,
    blob: Uint8Array
  ): Promise<void> {
    await this.#save(tree, path =>
      recordEntries(path, "commits", head, signed, blob)
    )
  }
  loadCommit(tree: N.SedimentreeId, head: N.CommitId) {
    return this.#loadRecord(tree, "commits", head)
  }
  listCommitIds(tree: N.SedimentreeId) {
    return this.#listHeads(tree, "commits")
  }
  loadAllCommits(tree: N.SedimentreeId) {
    return this.#loadAll(tree, "commits")
  }
  loadAllCommitMetas(tree: N.SedimentreeId) {
    return this.#loadAllMetas(tree, "commits")
  }
  deleteCommit(tree: N.SedimentreeId, head: N.CommitId) {
    return this.#removeRecord(tree, "commits", head)
  }
  deleteAllCommits(tree: N.SedimentreeId) {
    return this.#removeAll(tree, "commits")
  }

  async saveFragment(
    tree: N.SedimentreeId,
    head: N.CommitId,
    signed: Uint8Array,
    blob: Uint8Array
  ): Promise<void> {
    await this.#save(tree, path =>
      recordEntries(path, "fragments", head, signed, blob)
    )
  }
  loadFragment(tree: N.SedimentreeId, head: N.CommitId) {
    return this.#loadRecord(tree, "fragments", head)
  }
  listFragmentIds(tree: N.SedimentreeId) {
    return this.#listHeads(tree, "fragments")
  }
  loadAllFragments(tree: N.SedimentreeId) {
    return this.#loadAll(tree, "fragments")
  }
  loadAllFragmentMetas(tree: N.SedimentreeId) {
    return this.#loadAllMetas(tree, "fragments")
  }
  deleteFragment(tree: N.SedimentreeId, head: N.CommitId) {
    return this.#removeRecord(tree, "fragments", head)
  }
  deleteAllFragments(tree: N.SedimentreeId) {
    return this.#removeAll(tree, "fragments")
  }

  async saveBatchAll(
    tree: N.SedimentreeId,
    commits: Parameters<N.SedimentreeStorage["saveBatchAll"]>[1],
    fragments: Parameters<N.SedimentreeStorage["saveBatchAll"]>[2]
  ): Promise<number> {
    await this.#save(tree, path => [
      ...commits.flatMap(c =>
        recordEntries(path, "commits", c.commitId, c.signedCommit, c.blob)
      ),
      ...fragments.flatMap(f =>
        recordEntries(
          path,
          "fragments",
          f.fragmentHead,
          f.signedFragment,
          f.blob
        )
      ),
    ])
    return commits.length + fragments.length
  }
}
