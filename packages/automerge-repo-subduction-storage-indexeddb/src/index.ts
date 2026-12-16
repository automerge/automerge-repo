import type { StorageAdapter } from "@automerge/automerge-repo-subduction/slim"

/** Browser IndexedDB storage adapter. Safe to share across concurrent
 * Subduction backends (e.g. multiple browser tabs). */
export class IndexedDBStorageAdapter implements StorageAdapter {
  #db?: Promise<IDBDatabase>

  constructor(
    private readonly options: { database?: string; store?: string } = {}
  ) {}

  get #storeName(): string {
    return this.options.store ?? "bytes"
  }

  #open(): Promise<IDBDatabase> {
    if (this.#db) return this.#db
    const name = this.options.database ?? "automerge-repo-subduction"
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onupgradeneeded = () =>
        request.result.createObjectStore(this.#storeName)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        if (this.#db !== opening) {
          db.close()
          resolve(db)
          return
        }
        const invalidate = () => {
          if (this.#db === opening) this.#db = undefined
        }
        db.onclose = invalidate
        db.onversionchange = () => {
          db.close()
          invalidate()
        }
        resolve(db)
      }
    })
    this.#db = opening
    void opening.catch(() => {
      if (this.#db === opening) this.#db = undefined
    })
    return opening
  }

  async #run<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => () => T
  ): Promise<T> {
    const db = await this.#open()
    const transaction = db.transaction(this.#storeName, mode)
    return new Promise<T>((resolve, reject) => {
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("IndexedDB transaction failed"))
      try {
        const result = operation(transaction.objectStore(this.#storeName))
        // Request success alone is not a committed write.
        transaction.oncomplete = () => {
          try {
            resolve(result())
          } catch (error) {
            reject(error)
          }
        }
      } catch (error) {
        transaction.abort()
        reject(error)
      }
    })
  }

  loadMany(keys: readonly string[]): Promise<(Uint8Array | undefined)[]> {
    if (!keys.length) return Promise.resolve([])
    const owned = [...keys]
    return this.#run("readonly", store => {
      const requests = owned.map(key => store.get(key))
      return () =>
        requests.map(request => request.result as Uint8Array | undefined)
    })
  }

  compareAndSwap(
    key: string,
    expected: Uint8Array | null,
    replacement: Uint8Array | null
  ): Promise<boolean> {
    const before = expected && new Uint8Array(expected)
    const after = replacement && new Uint8Array(replacement)
    return this.#run("readwrite", store => {
      let matched = false
      const read = store.get(key)
      // Queue the write while the same transaction is still active.
      read.onsuccess = () => {
        const value: Uint8Array | undefined = read.result
        matched =
          before === null
            ? value === undefined
            : value?.length === before.length &&
              before.every((b, i) => value[i] === b)
        if (!matched) return
        if (after === null) store.delete(key)
        else store.put(after, key)
      }
      return () => matched
    })
  }

  /** One readwrite transaction: IndexedDB commits every put or none. */
  saveBatch(entries: readonly [string, Uint8Array][]): Promise<void> {
    const copies = entries.map(
      ([key, bytes]) => [key, new Uint8Array(bytes)] as const
    )
    if (!copies.length) return Promise.resolve()
    return this.#run("readwrite", store => {
      for (const [key, bytes] of copies) store.put(bytes, key)
      return () => {}
    })
  }

  /** One readwrite transaction: IndexedDB commits every delete or none. */
  removeBatch(keys: readonly string[]): Promise<void> {
    const owned = [...keys]
    if (!owned.length) return Promise.resolve()
    return this.#run("readwrite", store => {
      for (const key of owned) store.delete(key)
      return () => {}
    })
  }

  removeRange(prefix: string): Promise<void> {
    return this.#run("readwrite", store => {
      store.delete(IDBKeyRange.bound(prefix, prefix + "\uffff"))
      return () => {}
    })
  }

  list(prefix: string): Promise<string[]> {
    return this.#run("readonly", store => {
      const request = store.getAllKeys(
        IDBKeyRange.bound(prefix, prefix + "\uffff")
      )
      return () => request.result as string[]
    })
  }

  loadPrefix(prefix: string): Promise<[string, Uint8Array][]> {
    return this.#run("readonly", store => {
      const range = IDBKeyRange.bound(prefix, prefix + "\uffff")
      const values = store.getAll(range)
      const keys = store.getAllKeys(range)
      return () =>
        (keys.result as string[]).map(
          (key, index) => [key, values.result[index]] as [string, Uint8Array]
        )
    })
  }

  /** Close the connection after any pending database open; later calls reopen it. */
  async close(): Promise<void> {
    const opening = this.#db
    this.#db = undefined
    if (opening) (await opening).close()
  }
}
