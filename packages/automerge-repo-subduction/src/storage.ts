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
  publishing?: Promise<void>
}

const RETIRED = "Repo storage: tree incarnation was deleted"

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

  #check(tree: Tree, current: Uint8Array | undefined) {
    if (
      current?.length !== tree.incarnation.length ||
      !tree.incarnation.every((byte, i) => current[i] === byte)
    )
      throw new Error(RETIRED)
  }

  async #validate(tree: Tree) {
    const [current] = await this.storage.loadMany([tree.key])
    this.#check(tree, current)
  }

  // Validate after the operation: in particular a read must not return
  // records written by an old writer after the incarnation was retired.
  async #withTree<T>(
    id: string,
    missing: T,
    operation: (path: string) => Promise<T>
  ) {
    const tree = await this.#tree(id)
    if (!tree?.registered) return missing
    let result: T
    try {
      result = await operation(tree.path)
    } catch (error) {
      await this.#validate(tree)
      throw error
    }
    await this.#validate(tree)
    return result
  }

  async #publish(id: string, tree: Tree, records: (path: string) => Entry[]) {
    try {
      const stagedPath = tree.path
      const entries = records(stagedPath)
      if (entries.length) await this.storage.saveBatch(entries)
      const published = await this.storage.compareAndSwap(
        tree.key,
        null,
        tree.incarnation
      )
      if (published) {
        tree.registered = true
        return
      }

      // Our staged prefix was never published; clean it up best-effort.
      if (entries.length)
        await this.storage.removeRange(`${stagedPath}/`).catch(() => {})

      // A concurrent creator registered first. Only an unpublished writer
      // can join that incarnation. Pin it before retrying the batch so a
      // racing deletion cannot redirect a subsequent write to a replacement.
      const current = await this.#lookup(id, false)
      if (!current) throw new Error(RETIRED)
      tree.incarnation = current.incarnation
      tree.path = current.path
      tree.registered = true
      await this.#append(tree, records)
    } finally {
      tree.publishing = undefined
      // Never reuse staged history, even if a CAS lost its reply.
      if (!tree.registered) this.#trees.delete(id)
    }
  }

  async #save(id: string, records: (path: string) => Entry[]) {
    const tree = (await this.#tree(id, true))!
    // Only serialize initial publication. Later writes to this incarnation
    // may proceed concurrently, as required by native mutation admission.
    if (tree.publishing) await tree.publishing
    if (!tree.registered) {
      tree.publishing = this.#publish(id, tree, records)
      return tree.publishing
    }
    await this.#append(tree, records)
  }

  async #append(tree: Tree, records: (path: string) => Entry[]) {
    const entries = records(tree.path)
    if (entries.length) await this.storage.saveBatch(entries)
    // An overlapping delete may leave these bytes unreachable, but must
    // never be acknowledged as a successful edit to the new document.
    await this.#validate(tree)
  }

  async #loadRecord(
    tree: string,
    kind: Kind,
    head: string
  ): Promise<N.StoredCommit | null> {
    const location = await this.#tree(tree)
    if (!location?.registered) return null
    const [signed, blob, current] = await this.storage.loadMany([
      ...recordKeys(location.path, kind, head),
      location.key,
    ])
    this.#check(location, current)
    if (signed === undefined && blob === undefined) return null
    if (signed === undefined || blob === undefined)
      throw new Error("Incomplete stored record")
    return { signed, blob }
  }

  async #listHeads(tree: string, kind: Kind): Promise<string[]> {
    return this.#withTree(tree, [], async path => {
      const prefix = partPrefix(path, kind, "signed")
      return (await this.storage.list(prefix)).map(key =>
        key.slice(prefix.length)
      )
    })
  }

  async #loadAll(tree: string, kind: Kind): Promise<N.StoredCommit[]> {
    return this.#withTree(tree, [], path => this.#records(path, kind))
  }

  async #records(path: string, kind: Kind): Promise<N.StoredCommit[]> {
    const signedPrefix = partPrefix(path, kind, "signed")
    const blobPrefix = partPrefix(path, kind, "blob")
    const records = new Map<string, Partial<N.StoredCommit>>()
    for (const [key, value] of await this.storage.loadPrefix(
      kindPrefix(path, kind)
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
    return this.#withTree(tree, [], async path => {
      const entries = await this.storage.loadPrefix(
        partPrefix(path, kind, "signed")
      )
      return entries.map(([, signed]) => signed)
    })
  }

  async #removeRecord(tree: string, kind: Kind, head: string) {
    await this.#withTree(tree, undefined, path =>
      this.storage.removeBatch(recordKeys(path, kind, head))
    )
  }

  async #removeAll(tree: string, kind: Kind) {
    await this.#withTree(tree, undefined, path =>
      this.storage.removeRange(kindPrefix(path, kind))
    )
  }

  async saveSedimentreeId(tree: N.SedimentreeId): Promise<void> {
    await this.#save(tree, () => [])
  }
  async deleteSedimentreeId(tree: N.SedimentreeId): Promise<void> {
    const location = await this.#tree(tree)
    if (!location) return
    if (location.registered) {
      const removed = await this.storage.compareAndSwap(
        location.key,
        location.incarnation,
        null
      )
      if (!removed) {
        // An earlier delete may have committed and lost its reply. A different
        // registration, however, is never ours to delete, even on retry.
        const [current] = await this.storage.loadMany([location.key])
        if (current !== undefined) throw new Error(RETIRED)
      }
      this.#trees.delete(tree)
      // Best-effort cleanup of the retired incarnation's records. The CAS
      // above already retired the tree; any crash or concurrent writer in
      // flight may still leave unreachable stragglers.
      await this.storage.removeRange(`${location.path}/`).catch(() => {})
      return
    }
    this.#trees.delete(tree)
  }
  async loadAllSedimentreeIds(): Promise<N.SedimentreeId[]> {
    const ids = (await this.#root()) + "ids/"
    return (await this.storage.list(ids)).map(key => key.slice(ids.length))
  }

  async containsSedimentreeId(tree: N.SedimentreeId): Promise<boolean> {
    const cached = this.#trees.has(tree)
    const location = await this.#tree(tree)
    if (!location?.registered) return false
    if (cached) await this.#validate(location)
    return true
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

/** Adapt the current WASM node's compound operations. It calls register
 * before a batch and after a single record. The record callbacks themselves
 * now publish the ID, never before the initial history is durable.
 *
 * removeSedimentree calls deleteAllCommits, deleteAllFragments, then
 * deleteSedimentreeId. Only the final CAS retires the tree (followed by
 * best-effort removal of the retired prefix): clearing either prefix first
 * would damage a live tree on failure or a concurrent read. Reclaiming
 * stragglers left by crashes or overlapping writes is deliberately deferred.
 */
export class ManagedStorage extends StorageBridge {
  override async saveSedimentreeId(): Promise<void> {}
  override async deleteAllCommits(): Promise<void> {}
  override async deleteAllFragments(): Promise<void> {}
}
