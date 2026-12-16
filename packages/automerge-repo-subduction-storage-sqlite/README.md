# Automerge Repo Subduction SQLite storage for Node.js

`SQLiteStorageAdapter` persists Subduction data in a local SQLite file. It uses
Node's built-in `node:sqlite` in a worker thread, so database I/O doesn't block
the application's event loop.

Use Node 22.13+ (or 23.4+ / 24+). Older Node versions may print an experimental
SQLite warning.

```sh
npm install @automerge/automerge-repo@next @automerge/automerge-repo-subduction@next @automerge/automerge-repo-subduction-storage-sqlite@next
```

```ts
import { Repo } from "@automerge/automerge-repo"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { SQLiteStorageAdapter } from "@automerge/automerge-repo-subduction-storage-sqlite"

const storage = new SQLiteStorageAdapter("./repo.sqlite")
const repo = new Repo({ backend: new SubductionBackend({ storage }) })

const handle = await repo.create({ count: 0 })
// Save handle.url to find the document after restart.

await repo.shutdown() // flushes writes, closes the backend and its storage
```

Pass a filename on the local filesystem. The adapter creates the database file
and any missing parent directories on first use. Multiple live backends
(including across processes) may safely share a database: concurrent creates
merge and local deletes are fenced by tree incarnation via atomic
compare-and-swap. Separate backends sharing storage do not notify each other of
live edits without a network adapter.
