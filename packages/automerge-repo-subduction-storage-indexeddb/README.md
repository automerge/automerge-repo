# Automerge Repo Subduction IndexedDB storage adapter

Browser storage for `@automerge/automerge-repo-subduction`: an
`IndexedDBStorageAdapter` implementing
`StorageAdapter`.

```ts
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { IndexedDBStorageAdapter } from "@automerge/automerge-repo-subduction-storage-indexeddb"

const storage = new IndexedDBStorageAdapter()
const backend = new SubductionBackend({ storage })
```

It uses the `automerge-repo-subduction` database and `bytes` object store; pass
`{ database, store }` to choose names for another dedicated database. The chosen
store is created only when the database is new. Each `saveBatch` and
`removeBatch` is one readwrite transaction. A completed save does not guarantee
fsync or protection from browser eviction. `close()` releases the database
connection; later calls reopen it.

Multiple live backends (including across browser tabs) may safely share a
database: concurrent creates merge and local deletes are fenced by tree
incarnation via atomic compare-and-swap, preventing torn reads or writes.
Separate backends sharing storage do not notify each other of live edits; use a
network adapter (such as `MessageChannelNetworkAdapter` with a `SharedWorker`)
for live multi-tab synchronization.
