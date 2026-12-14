# Automerge Repo Subduction SQLite storage for Node.js

`SQLiteStorageAdapter` persists Subduction data in a local SQLite file. It uses
Node's built-in `node:sqlite` in a worker thread, so database I/O doesn't block
the application's event loop.

Use Node 22.13+ (or 23.4+ / 24+). Older Node versions may print an experimental
SQLite warning.

```sh
npm install @automerge/automerge-repo@next @automerge/automerge-repo-subduction@next @automerge/automerge-repo-subduction-storage-sqlite@next @automerge/subduction
```

```ts
import "@automerge/subduction" // initializes Subduction's WASM
import { Repo } from "@automerge/automerge-repo"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { SQLiteStorageAdapter } from "@automerge/automerge-repo-subduction-storage-sqlite"

const storage = new SQLiteStorageAdapter("./repo.sqlite")
const repo = new Repo({ backend: new SubductionBackend({ storage }) })

const handle = await repo.create({ count: 0 })
// Save handle.url to find the document after restart.

await repo.shutdown() // flush writes and close the backend first
await storage.close()
```

Pass a filename on the local filesystem. The adapter creates the database file
and any missing parent directories on first use. Use a dedicated database and
**one live backend per database**, including across processes.
