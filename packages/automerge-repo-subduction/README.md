# Automerge Repo Subduction backend

A [Sedimentree backend](../automerge-repo/src/sedimentree/README.md) for Automerge Repo,
built on [Subduction](https://github.com/inkandswitch/subduction).

## Quick start

```ts
import {
  MemoryStorageAdapter,
  SubductionBackend,
} from "@automerge/automerge-repo-subduction"
import { WebSocketNetworkAdapter } from "@automerge/automerge-repo-subduction-network-websocket"

const backend = new SubductionBackend({
  // Optional:
  storage: new MemoryStorageAdapter(), // default: new MemoryStorageAdapter()
  network: [new WebSocketNetworkAdapter("ws://127.0.0.1:8080")],
  // signer, // default: new in-memory identity
  syncTimeoutMilliseconds: 30_000, // default: Subduction's own
  // mintDocumentId: async initialRecords => id, // see Document IDs
  // syncPolicy: syncAll, // see Sync policy
})
```

Pass `backend` to `new Repo({ backend })`; see the
[automerge-repo quick start](../automerge-repo/README.md#quick-start).

### Base64 & slim entrypoints

- `@automerge/automerge-repo-subduction` (default): initializes Subduction's
  WASM automatically (uses top-level `await` in browsers to fetch the `.wasm`
  binary).
- `@automerge/automerge-repo-subduction/base64`: initializes Subduction's WASM
  synchronously from an inlined base64 binary with **no top-level `await`** —
  ideal for module `SharedWorker` / `Worker` environments.
- `@automerge/automerge-repo-subduction/slim`: does not initialize WASM at
  import time. Call `initializeWasm()` (or `initializeBase64Wasm()`) before
  constructing a `SubductionBackend`. It also exports `Subduction`
  (`@automerge/subduction/slim`) so you can share the same Subduction version
  and WASM instance.

## Options

| Option                    | Default                      | Notes                                                                                                                 |
| ------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `storage`                 | `new MemoryStorageAdapter()` | A [storage adapter](#storage-adapters).                                                                               |
| `network`                 | `[]`                         | [Network adapters](#network-adapters). Owned by the backend.                                                          |
| `signer`                  | new in-memory identity       | Signs records and handshakes; this peer's identity, not a document signer. `backend.peerId` is its hex verifying key. |
| `syncTimeoutMilliseconds` | Subduction's default (30 s)  | Deadline for sync requests.                                                                                           |
| `mintDocumentId`          | 16 random + 16 zero bytes    | Mints the ID for `create()`. See [Document IDs](#document-ids).                                                       |
| `syncPolicy`              | everything syncs             | Which documents sync with which peers. See [Sync policy](#sync-policy).                                               |

## Lifecycle

- The default entrypoint initializes Subduction's WASM automatically. If using
  `@automerge/automerge-repo-subduction/slim`, initialize WASM first with
  `initializeWasm` (or `initializeBase64Wasm`).
- The backend starts the adapters in `network` at construction. `close()` removes all remaining adapters, including ones added later.
- The in-memory signer and `MemoryStorageAdapter` do not survive restart. Inject a
  persistent signer if peer identity must. See
  [Persistent identity](#persistent-identity).
- `repo.shutdown()` closes the backend, and `backend.close()` closes its storage adapter (if the adapter has `close()`) once accepted writes have settled. Storage close failures make `backend.close()` reject.

## Persistent identity

`backend.peerId` comes from the signer. The default signer is new on each start,
so the peer ID changes on every restart, and clients that pinned it (such as the
[WebSocket client](../automerge-repo-subduction-network-websocket/README.md))
reject the reconnect. Pass a signer built from a stored key to keep the ID.

On Node.js, keep a 32-byte seed in a private file and pass it to
`createMemorySigner`. The file is the secret key.

```ts
import { readFile, writeFile } from "node:fs/promises"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { Subduction } from "@automerge/automerge-repo-subduction/slim"

async function loadOrCreateSeed(path: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(path))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    const seed = crypto.getRandomValues(new Uint8Array(32))
    await writeFile(path, seed, { flag: "wx", mode: 0o600 })
    return seed
  }
}

const signer = Subduction.createMemorySigner(
  await loadOrCreateSeed("./signing-key")
)
const backend = new SubductionBackend({ storage, signer })
```

In browsers, `createWebCryptoSigner()` creates a key on first use and keeps it in
the origin's IndexedDB (database `subduction-signer`), so later page loads get the
same peer ID until site data is cleared:

```ts
const signer = await Subduction.createWebCryptoSigner()
const backend = new SubductionBackend({ storage, signer })
```

Importing `Subduction` from `/slim` alongside the default entrypoint uses the
same WASM instance, so no separate `@automerge/subduction` dependency is needed.

## Browsers

For Vite, use `vite-plugin-wasm` and target `esnext` (including for module workers if you use a `SharedWorker`):

```ts
import { defineConfig } from "vite"
import wasm from "vite-plugin-wasm"

export default defineConfig({
  plugins: [wasm()],
  build: { target: "esnext" },
  worker: {
    format: "es",
    plugins: () => [wasm()],
  },
  optimizeDeps: {
    // Keep esbuild from pre-bundling the WASM packages (which breaks .wasm
    // asset URLs). Do NOT exclude `@automerge/automerge-repo`, so Vite still
    // pre-bundles its CommonJS `eventemitter3` dependency for ESM dev mode.
    exclude: ["@automerge/automerge", "@automerge/subduction"],
  },
})
```

### SharedWorker

The default entrypoint of `@automerge/automerge-repo-subduction` (as well as
`vite-plugin-wasm`'s ESM WASM transform) uses top-level `await` to initialize
WASM. In Chromium, a module `SharedWorker` whose static import graph suspends on
top-level `await` loses the first tab's `connect` event if the listener is
registered afterward.

In a `SharedWorker`, import from `@automerge/automerge-repo-subduction/base64`
(which initializes WASM synchronously with no top-level `await`), **or** register
`self.addEventListener("connect", ...)` synchronously and dynamically
`import("@automerge/automerge-repo-subduction")` (or use `/slim` with
`initializeWasm()`) if you prefer to keep the `.wasm` file external. See the
[SharedWorker example](../automerge-repo-subduction-network-messagechannel/README.md#connect-tabs-through-a-sharedworker).

## Storage adapters

For persistent storage, we recommend:

- [IndexedDB](../automerge-repo-subduction-storage-indexeddb/README.md) in browsers
- [SQLite](../automerge-repo-subduction-storage-sqlite/README.md) on Node.js

For ephemeral or in-memory peers (and tests), omit `storage` or pass `new MemoryStorageAdapter()`.

Multiple backends (each with its own adapter instance, since `backend.close()` closes its adapter) may safely share an underlying database: concurrent creates merge and deletions are fenced by tree incarnation via atomic compare-and-swap, though separate backends still need a network adapter to observe each other's live edits without reloading.

An adapter implements `StorageAdapter`.

When the adapter rejects a write, the edit's `store` rejects, and neither the
backend nor Repo retries it; see
[Storage failures](../automerge-repo/README.md#storage-failures). Retry
transient failures inside the adapter.

## Network adapters

- [automerge-repo-subduction-network-messagechannel](../automerge-repo-subduction-network-messagechannel/README.md):
  Connect browser windows and workers over a pair of message ports.
- [automerge-repo-subduction-network-websocket](../automerge-repo-subduction-network-websocket/README.md):
  WebSocket client and listener.

Pass initial adapters as `network`, or add and remove them later by instance:

```ts
backend.addNetworkAdapter(adapter)
await backend.removeNetworkAdapter(adapter)
```

Adding an active instance or removing an absent one does nothing. Removal waits
for cleanup, even when it races backend shutdown. To reconnect after removing a
built-in WebSocket adapter, add a fresh instance: its `stop()` is terminal.

A `NetworkAdapter` implements `start({ dial, accept })` and `stop()`. It can
dial endpoints, listen for incoming transports, or do both. The backend does
not await `start`: register startup dials and listeners before returning, not
after an `await`. If `start` throws, undo any partial adapter-local setup; the backend only
calls `stop` on adapters whose `start` returned successfully.

- **Dial:** during `start`, synchronously register configured outbound endpoints
  with `dial(opener, options)`. Each opener supplies a fresh byte transport for
  one attempt. The node owns retries and bounded startup and recovery windows.
  Keep the returned handle only if you need status, retry, or early close.
- **Listen:** attach a handler during `start`. For each incoming open transport,
  call `accept(transport, audience)`. The promise resolves to the peer
  ID after responder authentication and registration. A passive listener does
  not keep document lookups searching while it waits for a connection.

The host belongs to one registration. When it is removed, the backend closes
its dials and disconnects every wire handed to `accept`, even if authentication
is still pending. A late `dial` throws; a late `accept` disconnects the offered
wire and rejects. An adapter's `stop()` only needs to detach listeners and
release resources it hasn't handed to the host. Advanced callers can still use
`backend.subduction` directly; connections made that way do not belong to an
adapter and are not closed when an adapter is removed.

## Document IDs

- IDs are 32 bytes
- By default `create()` mints 16 random bytes followed by 16 zero bytes
- Use `mintDocumentId` for anything else:

```ts
const backend = new SubductionBackend({
  storage,
  mintDocumentId: async initialRecords =>
    createBespokeDocumentId(initialRecords),
})
```

## Sync policy

- `syncPolicy` accepts a static `SyncRule` (such as `syncAll`), a shared
  `SyncRuleSignal` (from `syncRule()`), or a function
  `(documentId, peerId) => SyncRuleSignal | Promise<SyncRuleSignal>`.
  `documentId` is the hex sedimentree ID; `peerId` is a hex key, like
  `backend.peerId`.
- `access: false`: nothing about the document moves either way, ephemeral messages included
- `announce: false`: we don't start rounds with the peer, but still answer it and push to it
  once it has asked
- **Default (when `syncPolicy` is omitted):** all peers have `access: true`, and
  `announce` follows connection direction — peers we **dialed** are treated as
  upstream (we initiate rounds and announce commits to them), while passively
  **accepted** peers (e.g. inbound clients on `WebSocketListenerAdapter`) only
  sync documents they ask for or subscribe to.
  - In a relay hub where every peer is dialed (for example, a `SharedWorker`
    connecting to tabs with `MessageChannelNetworkAdapter` — which dials from
    both ends — and to a server with `WebSocketNetworkAdapter`), the default
    policy already relays commits between all peers.
  - Pass `syncPolicy: syncAll` if a hub also accepts passive inbound connections
    and should proactively announce documents to all connected peers.

### Usage

```ts
// Static rule for every document and peer:
const open = new SubductionBackend({ syncPolicy: syncAll })

// Shared settable signal (any { value, subscribe } works):
const rule = syncRule({ access: false, announce: false })
const backend = new SubductionBackend({ storage, syncPolicy: rule })
rule.set(syncAll) // e.g. on login
```

## Ephemeral messages

Every handle of a Repo on this backend has
[ephemeral messaging](../automerge-repo/README.md#ephemeral-messages):

```ts
const repo = new Repo({ backend })
const handle = await repo.find(url)
handle.on("ephemeral-message", ({ handle, senderId, originId, message }) => {})
handle.broadcast({ cursor: 3 })
```

- `handle.broadcast(message)` sends `message` to the peers with the document open. Messages
  are scoped to the whole document: a sub-handle's broadcasts reach every handle of it.
- `ephemeral-message` `{ handle, senderId, originId, message }` is emitted on every handle of
  the document when one arrives. A Repo never receives its own broadcasts.

The handle's type is `DocHandle<T, SubductionExtensions>`, and a Repo on this backend is
a `Repo<SubductionExtensions>`. The handles work with
[`Presence`](../automerge-repo/README.md#presence) and the presence hooks.

- Best-effort and not stored. Send failures are logged, not thrown.
- `senderId` is the peer ID of the backend that signed the message, even when it arrives via a
  relay. Several Repos can share one, e.g. browser tabs using one signer.
- `originId` is the sending Repo's `repo.id`; the sender sets it and it is not verified.
- On the wire, a message is one CBOR map `{ origin, message }`. The handle extension encodes and
  decodes it; the backend only carries the bytes. Receivers ignore other keys. Repo 2.x
  can't read it.
- Encoded messages are limited to 64 KiB.
- `broadcast` throws for a message it can't encode, such as a function or a circular object.
- After `repo.shutdown()`, `broadcast` does nothing.
- Publishing the same message twice delivers it twice.
