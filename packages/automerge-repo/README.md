# Automerge Repo

A wrapper for the [Automerge](https://github.com/automerge/automerge) CRDT library which
supports working with many documents at once, with pluggable persistence and synchronization.

Automerge Repo 3 switches from the use of 1st party network and storage adapters to using the new [Sedimentree Backend](./src/sedimentree/README.md) interface.
We have included a [Subduction Backend](../automerge-repo-subduction/) in this beta release.

> **Beta.** This is not yet ready for use in production

## Quick Start

While v3 is in beta, install from the `next` dist-tag:

```sh
npm install @automerge/automerge-repo@next @automerge/automerge-repo-subduction@next @automerge/automerge-repo-subduction-storage-indexeddb@next @automerge/automerge-repo-subduction-network-websocket@next @automerge/subduction
```

```ts
import "@automerge/subduction" // initializes Subduction's WASM
import { Repo } from "@automerge/automerge-repo"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { IndexedDBStorageAdapter } from "@automerge/automerge-repo-subduction-storage-indexeddb"
import { WebSocketNetworkAdapter } from "@automerge/automerge-repo-subduction-network-websocket"

const storage = new IndexedDBStorageAdapter()
const backend = new SubductionBackend({
  storage,
  network: [
    new WebSocketNetworkAdapter("wss://subduction.sync.inkandswitch.com"),
  ],
})
const repo = new Repo({
  backend,
})

const handle = await repo.create({ count: 0 })
await handle.change(doc => {
  doc.count++
})

const found = await repo.find<{ count: number }>(handle.url)
```

`new Repo()` uses an in-memory `MemoryBackend`: documents survive being unloaded (see [Document lifetime](#document-lifetime)), but nothing outlives the process or reaches other peers.

When you are finished, close down the repo. This also closes the backend and flushes any pending writes.

```ts
await repo.shutdown()
await storage.close()
```

See [automerge-repo-subduction](../automerge-repo-subduction/) for backend configuration.

### Slim entrypoint

The default entrypoint initializes Automerge's WASM. If you prefer not to,
use `@automerge/automerge-repo/slim` and call its `initializeWasm` (or
`initializeBase64Wasm`) before creating a Repo. It also exports `Automerge`
(`@automerge/automerge/slim`) so you can use the same version of Automerge that Repo uses.

## Changes from v2

Probably the most important things here are:

- Networking and storage are now managed by Subduction
- `repo.create()` is now asynchronous
- We recommend using `repo.query()` instead of `repo.find()` see the
  [DocumentQuery](#documentquery) section for more details.
- If you're using TypeScript you'll notice that the `DocHandle` has a few extra
  generics. This is because the backend supports
  [extensions](#extensions)

| v2                                                    | v3                                                                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `new Repo({ network, storage, sharePolicy, ... })`    | `new Repo({ backend })`                                                                                                             |
| Network/storage adapter packages                      | Subduction backend with its own storage and network adapters                                                                        |
| `sharePolicy`, `shareConfig`, `denylist`              | Backend option; see [Sync policy](../automerge-repo-subduction/README.md#sync-policy)                                               |
| `RepoConfig.peerId`, `repo.peerId`                    | `RepoConfig.id`, `repo.id` (a `RepoId`)                                                                                             |
| `repo.peers`, `StorageId`                             | Removed                                                                                                                             |
| `create()`, `import()`, `clone()` return `DocHandle`  | Return `Promise<DocHandle>`                                                                                                         |
| `handle.change()` returns `void`                      | Returns `Promise<void>`, resolving once the edit is stored                                                                          |
| `repo.delete()` returns `void`                        | Returns `Promise<void>`                                                                                                             |
| `findWithProgress()`                                  | Deprecated; use `query()`                                                                                                           |
| `handle.whenReady()`, `inState()`                     | Removed; handles from `find()`/`create()` are always ready                                                                          |
| `getRemoteHeads(storageId)`, `getSyncInfo(storageId)` | `getSyncInfo(peerId)`                                                                                                               |
| `remote-heads` event's `storageId`                    | `peerId`                                                                                                                            |
| `ephemeral-message` event's `senderId`                | `senderId` (authenticated peer) and `originId` (sending Repo)                                                                       |
| `doc-metrics` event                                   | Removed                                                                                                                             |
| `ephemeral-message-outbound` event                    | Removed                                                                                                                             |
| `handle.broadcast()`, `ephemeral-message` event       | Added by the backend, e.g. the Subduction backend; absent on `MemoryBackend` handles. See [Ephemeral messages](#ephemeral-messages) |
| `DocHandleEphemeralMessagePayload`                    | `EphemeralMessagePayload` from `@automerge/automerge-repo-subduction`                                                               |
| `Presence<State, DocType>`                            | `Presence<State>`, taking any handle with ephemeral messaging (`PresenceHandle`)                                                    |
| `useLocalAwareness`, `useRemoteAwareness`             | Removed; use `usePresence`                                                                                                          |
| `BackendError` operation `"ephemeral"`                | `"extension"`                                                                                                                       |
| `Presence` keyed by peer ID                           | Keyed by `senderId` and `originId` together; see `peerStateKey`. `pruning` lists `{ senderId, originId }`                           |
| 16-byte document IDs                                  | 32-byte; 16-byte IDs and URLs still work in any form and keep their URLs                                                            |
| Failed saves logged; included in the next save        | `change()` and `flush()` reject; no retry; the document rejects further local edits (peer changes still apply)                      |
| `change` event's `patchInfo.source` always `"change"` | Reports the Automerge operation: `"change"`, `"changeAt"`, `"merge"`, or `"loadIncremental"` (backend records)                      |
| Documents stay loaded until `removeFromCache()`       | Unloaded once nothing holds a handle to them; `removeFromCache()` removed. See [Document lifetime](#document-lifetime)              |
| `repo.handles`, `metrics()`: every document opened    | Only documents in use                                                                                                               |

### `Repo.id` and peer IDs

In v2, `peerId` identified both the Repo and its network peer. v3 splits them:

- The **peer ID** belongs to the backend (`backend.peerId`, from Subduction's signer). It is
  authenticated, and several Repos may share it, e.g. browser tabs using one signer.
- **`repo.id`** identifies the Repo instance. It is a random UUID unless set with
  `RepoConfig.id`, must be unique among live Repos, and is not verified.

## New in v3

- `repo.query(id)` observes loading. See [DocumentQuery](#documentquery).
- `repo.flush()` rejects if any write has failed, and keeps rejecting for that document.
- `repo.find(id, { signal })` can be aborted.
- `handle.hasHeads(heads)` checks whether the document contains the given heads.
- Document types other than Automerge: `repo.create(init, { docType })`. See
  [Document types](#document-types).

## Repo

### Usage

- `create<T>(initialValue?)`: creates a document. Resolves once it is stored locally.
- `find<T>(id, { signal }?)`: loads a document locally or from peers. Rejects if it is
  unavailable, fails, or the wait is aborted.
- `query<T>(id)`: observes a document's loading. See [DocumentQuery](#documentquery).
- `import<T>(binary, { docId }?)`: imports an `Automerge.save()` binary. Passing an
  existing `docId` merges into it.
- `export(id)`: exports a document as an Automerge binary.
- `clone(handle)`: copies a document, with its history, under a new ID.
- `metrics()`: per-document op and change counts.

`import`, `export`, `clone` and `metrics` are currently for Automerge handles only.

- `delete(id)`: deletes the local copy. _Not deleted on other peers._
- `flush(ids?)`: waits until pending writes are stored. Rejects on write failures.
- `shutdown()`: stores pending writes and closes. Logs errors rather than rejecting;
  call `flush()` first if you need them.

`id` may be a document ID or an Automerge URL, including heads or a path.

### Events

```ts
repo.on("document", ({ handle }) => {})
```

- `document` `{ handle }`: a document was created, imported or loaded. Once per load: a
  document that is unloaded and found again is announced again.
- `delete-document` `{ documentId }`: a document was deleted locally.
- `unavailable-document` `{ documentId }`: a document was not found locally or on
  connected peers. It may still arrive later.

### Document lifetime

A document stays loaded while your code holds one of its handles or queries, has a
listener on a handle, or is subscribed to a query. Once none of these remain, the Repo
unloads it after the next garbage collection: it closes the backend session and frees
the document's memory. Its history stays in the backend, and `find()` loads it again.

- To keep a document loaded, keep a handle to it. An app-side cache, such as an LRU of
  handles, is how you choose how long unused documents stay loaded.
- A document with a store in flight stays loaded until the store settles.
- A document whose save failed stays loaded for the life of the Repo, as it holds the
  only copy of the unsaved edits; `flush()` keeps reporting the failure.
- Until a document is unloaded it keeps syncing, even if nothing uses it.

#### Keeping offline edits loaded until a peer has them

When a connection opens, the backend syncs the documents that are loaded. A document
edited offline and then unloaded is not offered to the peer, so its edits stay local
until something loads it again. If that matters to your app, keep the document loaded
until a peer reports heads that include your edits:

```ts
function holdUntilSynced(handle: DocHandle<unknown>, heads = handle.heads()) {
  const onRemoteHeads = ({ heads: remote }: { heads: UrlHeads }) => {
    // The peer has the edits once its heads, which we have too, include ours.
    if (handle.hasHeads(remote) && handle.view(remote).hasHeads(heads)) {
      handle.off("remote-heads", onRemoteHeads)
    }
  }
  // The listener keeps the document loaded until it is removed.
  handle.on("remote-heads", onRemoteHeads)
}

await handle.change(doc => {
  doc.count++
})
holdUntilSynced(handle)
```

This holds only for the life of the process: an edit made offline is still not offered
after a restart until its document is loaded.

## DocHandle

- `doc()`: the current document.
- `change(fn, options?)`: applies an edit. Returns a promise which resolves when the change has been stored locally.
- `changeAt(heads, fn, options?)`: edits as if at `heads`. Resolves with the new heads.
- `heads()`, `history()`, `diff()`, `view(heads)`: as in v2.
- `merge(otherHandle)`: merges another document into this one.
- `sub(...path)`: a handle scoped to a path inside the document. `remove()` deletes it.

`changeAt`, `history`, `diff`, `sub` and `remove` are Automerge only; other document
types have `doc`, `change`, `heads`, `merge` and (if the type has views) `view`, plus
their own members.

### Extensions

A backend can add its own features to handles eg [ephemeral messages](#ephemeral-messages).
Handles returned from the Repo will be automatically typed with the extended members and events,
and there are type helpers available if you need to use them explicitly.

```ts
const repo = new Repo({ backend })
type AppRepo = typeof repo // or by the backend's extensions: Repo<SubductionExtensions>
type AppHandle<T> = HandleOf<AppRepo, T>
```

To add features to handles from your own backend, see
[Handle extensions](./src/sedimentree/EXTENSIONS.md).

### Document types

Automerge is the default document type returned by repo. Other types can be created, queried and found
by passing a docType option. See [Document types](./src/DOCTYPES.md).

```ts
const counter = await repo.create(5, { docType: gcounter }) // gcounter:…
await counter.increment()
await repo.find(counter.url, { docType: gcounter })
```

### Events

```ts
const onChange = ({ doc, patches }) => {}
handle.on("change", onChange)
handle.off("change", onChange)
```

- `change` `{ handle, doc, patches, patchInfo, scopeReplaced }`: a local or remote edit.
  On a sub-handle, `doc` and `patches` are scoped to its path, and `scopeReplaced` is
  `true` when the whole subtree was replaced or removed.
- `heads-changed` `{ handle, doc }`: the document's heads changed.
- `delete` `{ handle }`: the document was deleted.
- `remote-heads` `{ peerId, heads, timestamp }`: a peer reported its heads

## DocumentQuery

`repo.query(id)` returns a `DocumentQuery`, and starts loading the document if
needed. This is different to `find()`. `find()` rejects if it
was unable to find the document - even if a peer connects later who has the
document. `query()` on the other hand returns a `DocumentQuery` which gives you
a way to subscribe to observe the document arriving later. For most
applications this is more useful as you can show a "not found" screen which
updates when the document is found. The exception is in programs like scripts
which can't do anything at all if the document is not found.

`DocumentQuery` has the following properties:

- `documentId`: the queried document ID
- `state()`: the current QueryState.
- `subscribe(fn)`: calls `fn` with the current QueryState before returning, then on every
  status change. Returns an unsubscribe function.

```ts
const query = repo.query<{ count: number }>(url)
const unsubscribe = query.subscribe(state => {
  if (state.status === "ready") render(state.handle.doc())
  if (state.status === "failed") console.error(state.error)
})
```

`subscribe` reports loading only, once `ready`, the handle is returned and handle events can be subscribed to for changes.

| Status        | Meaning                                                          |
| ------------- | ---------------------------------------------------------------- |
| `loading`     | Not loaded yet.                                                  |
| `ready`       | `handle` is usable.                                              |
| `unavailable` | Not in storage or on connected peers. May still become `ready`.  |
| `deleted`     | Deleted locally. Final.                                          |
| `unloaded`    | Reserved for unloading a document explicitly; not reported yet.  |
| `failed`      | Backend error or shutdown. Final; a later `find()` starts again. |

`find()` resolves on `ready` and rejects on anything else and uses DocumentQuery under the hood.

## Ephemeral Messages

Ephemeral messages are a backend feature and should not be assumed to be a part of every handle.
For example, the [Subduction backend](../automerge-repo-subduction/README.md#ephemeral-messages) does.

### Presence

`Presence` shares short-lived state, such as who is online or where their cursor is, over
ephemeral messages. It needs a handle that fits the
[`PresenceHandle`](./src/presence/README.md#handles) interface.
See [Presence](./src/presence/README.md).

## Bindings

- [React hooks](../automerge-repo-react-hooks/)
- [Svelte stores](../automerge-repo-svelte-store/)
- [Solid primitives](../automerge-repo-solid-primitives/)

## Acknowledgements

Originally authored by Peter van Hardenberg.

With gratitude for contributions by:

- Herb Caudill
- Jeremy Rose
- Alex Currie-Clark
- Dylan Mackenzie
- Maciek Sakrejda
- George Su
- Neftaly Hernandez
- Bijela Gora
- Mykola Veremchuk
- Blaine Cook
