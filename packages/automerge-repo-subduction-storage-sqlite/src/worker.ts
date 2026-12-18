import type { StorageAdapter } from "@automerge/automerge-repo-subduction/slim"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { parentPort, workerData } from "node:worker_threads"

export type Request = {
  [K in keyof Required<StorageAdapter>]: [
    K,
    ...Parameters<NonNullable<StorageAdapter[K]>>,
  ]
}[keyof StorageAdapter]
export type Reply = { result: unknown } | { error: unknown }

const BUSY_TIMEOUT_MS = 5000
const SQLITE_BUSY = 5
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))

const port = parentPort!
const filename: string = workerData
mkdirSync(dirname(filename), { recursive: true })
const db = new DatabaseSync(filename)

const hasIsTransaction = "isTransaction" in db
let inTransaction = false

function transaction<T>(operation: () => T, immediate = false): T {
  db.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN")
  inTransaction = true
  const result = operation()
  db.exec("COMMIT")
  inTransaction = false
  return result
}

function rollbackIfNeeded() {
  const active = hasIsTransaction ? db.isTransaction : inTransaction
  inTransaction = false
  if (!active) return
  try {
    db.exec("ROLLBACK")
  } catch (error) {
    // Without db.isTransaction (Node 22.13–22.15 and 23.4+), SQLite may
    // already have auto-rolled-back the transaction (e.g. RAISE(ROLLBACK)).
    if (
      hasIsTransaction ||
      !(
        error instanceof Error &&
        error.message.includes("no transaction is active")
      )
    ) {
      throw error
    }
  }
}

function isBusy(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    (error.errcode & 0xff) === SQLITE_BUSY
  )
}

function initializeDatabase() {
  db.exec(
    `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA synchronous = FULL;`
  )
  const deadline = Date.now() + BUSY_TIMEOUT_MS
  for (;;) {
    try {
      // Enabling WAL on a new database upgrades SHARED -> EXCLUSIVE, which
      // can return SQLITE_BUSY immediately without waiting for busy_timeout
      // when two connections open the same file concurrently.
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
        db.exec("PRAGMA journal_mode = WAL")
      }
      transaction(() => {
        db.exec(
          "CREATE TABLE IF NOT EXISTS entries (key BLOB PRIMARY KEY NOT NULL, data BLOB NOT NULL)"
        )
      }, true)
      return
    } catch (error) {
      rollbackIfNeeded()
      if (!isBusy(error) || Date.now() >= deadline) throw error
      Atomics.wait(sleepBuffer, 0, 0, 10 + Math.floor(Math.random() * 20))
    }
  }
}

initializeDatabase()

const get = db.prepare("SELECT data FROM entries WHERE key = ?")
// Node 22 can bind a transferred zero-length Uint8Array as SQL NULL.
// Subduction stores empty blobs as presence markers, not missing values.
const put = db.prepare(
  "INSERT OR REPLACE INTO entries (key, data) VALUES (?, COALESCE(?, X''))"
)
const remove = db.prepare("DELETE FROM entries WHERE key = ?")
const range = "WHERE key >= ? AND key < ?"
const removeRange = db.prepare(`DELETE FROM entries ${range}`)
const list = db.prepare(`SELECT key FROM entries ${range} ORDER BY key`)
const loadPrefix = db.prepare(
  `SELECT key, data FROM entries ${range} ORDER BY key`
)

// BLOB ordering keeps keys byte-exact (including NUL). No encoded key
// contains 0xff, so even the empty prefix can use the same indexed range.
function bounds(prefix: string): [Buffer, Buffer] {
  const lower = Buffer.from(prefix)
  const upper = Buffer.alloc(lower.length + 1, 0xff)
  lower.copy(upper)
  return [lower, upper]
}

function execute(request: Request) {
  switch (request[0]) {
    case "loadMany":
      return transaction(() =>
        request[1].map(key => get.get(Buffer.from(key))?.data)
      )
    case "list":
      return list
        .all(...bounds(request[1]))
        .map(row => Buffer.from(row.key as Uint8Array).toString())
    case "loadPrefix":
      return loadPrefix
        .all(...bounds(request[1]))
        .map(row => [Buffer.from(row.key as Uint8Array).toString(), row.data])
    case "compareAndSwap": {
      const [, key, expected, replacement] = request
      const encoded = Buffer.from(key)
      return transaction(() => {
        const current = get.get(encoded)?.data as Uint8Array | undefined
        const matched =
          expected === null
            ? current === undefined
            : current !== undefined && Buffer.compare(current, expected) === 0
        if (!matched) return false
        if (replacement === null) {
          if (current !== undefined) remove.run(encoded)
        } else {
          put.run(encoded, replacement)
        }
        return true
      }, true)
    }
    case "saveBatch":
      return transaction(() => {
        for (const [key, data] of request[1]) put.run(Buffer.from(key), data)
      }, true)
    case "removeBatch":
      return transaction(() => {
        for (const key of request[1]) remove.run(Buffer.from(key))
      }, true)
    case "removeRange":
      removeRange.run(...bounds(request[1]))
      return
    case "close":
      db.close()
      return
  }
}

port.on("message", (request: Request) => {
  let reply: Reply
  try {
    reply = { result: execute(request) }
  } catch (error) {
    // A failed statement or COMMIT may leave the transaction active.
    // If rollback itself fails, let the worker fail rather than reuse it.
    rollbackIfNeeded()
    reply = { error }
  }
  port.postMessage(reply)
  if (request[0] === "close") port.close()
})
