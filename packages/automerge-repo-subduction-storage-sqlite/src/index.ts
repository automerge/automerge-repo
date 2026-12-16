import type { StorageAdapter } from "@automerge/automerge-repo-subduction/slim"
import { resolve } from "node:path"
import { Worker } from "node:worker_threads"
import type { Request, Reply } from "./worker.js"

/** SQLite storage adapter for Node.js. Safe to share across concurrent
 * Subduction backends. */
export class SQLiteStorageAdapter implements StorageAdapter {
  readonly #filename: string
  #worker?: Worker
  #pending: ((reply: Reply) => void)[] = []
  #closing?: Promise<void>

  /** The database file and missing parent directories are created on first use. */
  constructor(filename: string) {
    this.#filename = resolve(filename)
  }

  #open(): Worker {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: this.#filename,
      execArgv: [],
    })
    // The worker handles each request synchronously and replies in FIFO order.
    worker.on("message", (reply: Reply) => {
      this.#pending.shift()!(reply)
      if (!this.#pending.length) worker.unref()
    })
    const fail = (error: Error) => {
      if (this.#worker !== worker) return
      this.#worker = undefined
      for (const finish of this.#pending.splice(0)) finish({ error })
    }
    worker.on("error", fail)
    worker.on("exit", code =>
      fail(new Error(`Storage worker exited with code ${code}`))
    )
    return worker
  }

  #request<T>(request: Request, transfer: ArrayBuffer[] = []): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.#closing) throw new Error("Storage is closing")
      const worker = (this.#worker ??= this.#open())
      worker.postMessage(request, transfer)
      worker.ref()
      this.#pending.push(reply => {
        if ("error" in reply) reject(reply.error)
        else resolve(reply.result as T)
      })
    })
  }

  loadMany(keys: readonly string[]): Promise<(Uint8Array | undefined)[]> {
    return this.#request(["loadMany", keys])
  }

  loadPrefix(prefix: string): Promise<[string, Uint8Array][]> {
    return this.#request(["loadPrefix", prefix])
  }

  list(prefix: string): Promise<string[]> {
    return this.#request(["list", prefix])
  }

  compareAndSwap(
    key: string,
    expected: Uint8Array | null,
    replacement: Uint8Array | null
  ): Promise<boolean> {
    const before = expected && new Uint8Array(expected)
    const after = replacement && new Uint8Array(replacement)
    const transfer: ArrayBuffer[] = []
    if (before) transfer.push(before.buffer)
    if (after) transfer.push(after.buffer)
    return this.#request(["compareAndSwap", key, before, after], transfer)
  }

  saveBatch(entries: readonly [string, Uint8Array][]): Promise<void> {
    // Transfer only the supplied slices, not the caller's backing buffers
    // (which may be shared with other views or a whole WASM heap).
    const copies = entries.map(
      ([key, data]): [string, Uint8Array<ArrayBuffer>] => [
        key,
        new Uint8Array(data),
      ]
    )
    return this.#request(
      ["saveBatch", copies],
      copies.map(([, data]) => data.buffer)
    )
  }

  removeBatch(keys: readonly string[]): Promise<void> {
    return this.#request(["removeBatch", keys])
  }

  removeRange(prefix: string): Promise<void> {
    return this.#request(["removeRange", prefix])
  }

  /** Drain earlier requests and close the database. Later calls reopen it. */
  close(): Promise<void> {
    if (this.#closing) return this.#closing
    if (!this.#worker) return Promise.resolve()
    this.#closing = this.#request<void>(["close"]).finally(() => {
      this.#worker = undefined
      this.#closing = undefined
    })
    return this.#closing
  }
}
