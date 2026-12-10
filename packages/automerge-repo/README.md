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

// Observe a document loading, locally or from peers
const query = repo.query<{ count: number }>(handle.url)
query.subscribe(state => {
  if (state.status === "ready") console.log(state.handle.doc().count)
})

// Or, in scripts which can't continue without the document
const found = await repo.find<{ count: number }>(handle.url)
```

Prefer `query()` in apps. `find` will reject if the document is not found, while `query` will move to a ready state if it appears later . See [DocumentQuery](#documentquery).

`new Repo()` uses an in-memory `MemoryBackend`: documents survive `removeFromCache`, but nothing outlives the process or reaches other peers.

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
| `find()` to load a document                           | `query()` in apps; `find()` in scripts. See [DocumentQuery](#documentquery)                                                         |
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
| `Presence` keyed by peer ID                           | Keyed by `originId`                                                                                                                 |
| 16-byte document IDs                                  | 32-byte; 16-byte IDs and URLs still work in any form and keep their URLs                                                            |
| Failed saves logged; included in the next save        | `change()` and `flush()` reject; no retry; the document rejects further local edits (peer changes still apply)                      |
| `change` event's `patchInfo.source` always `"change"` | Reports the Automerge operation: `"change"`, `"changeAt"`, `"merge"`, or `"loadIncremental"` (backend records)                      |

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
- `query<T>(id)`: loads a document locally or from peers, and observes its loading. The
  recommended way to open a document. See [DocumentQuery](#documentquery).
- `find<T>(id, { signal }?)`: waits for a document to load. Rejects if it is
  unavailable, fails, or the wait is aborted. Useful in scripts which can't continue
  without the document.
- `import<T>(binary, { docId }?)`: imports an `Automerge.save()` binary. Passing an
  existing `docId` merges into it.
- `export(id)`: exports a document as an Automerge binary.
- `clone(handle)`: copies a document, with its history, under a new ID.
- `metrics()`: per-document op and change counts.

`import`, `export`, `clone` and `metrics` are currently for Automerge handles only.

- `delete(id)`: deletes the local copy. _Not deleted on other peers._
- `removeFromCache(id)`: stores, then unloads a document without deleting it.
- `flush(ids?)`: waits until pending writes are stored. Rejects on write failures.
- `shutdown()`: stores pending writes and closes. Logs errors rather than rejecting;
  call `flush()` first if you need them.

`id` may be a document ID or an Automerge URL, including heads or a path.

### Events

```ts
repo.on("document", ({ handle }) => {})
```

- `document` `{ handle }`: a document was created, imported or loaded. Once per load.
- `delete-document` `{ documentId }`: a document was deleted locally.
- `unavailable-document` `{ documentId }`: a document was not found locally or on
  connected peers. It may still arrive later.

## DocumentQuery

Use `repo.query(id)` to open documents in apps. It returns a `DocumentQuery` and
starts loading the document if needed. Unlike `find()`, which rejects if the document
can't be found now, a query reports the document arriving later, e.g. when a peer who
has it connects. So you can show a "not found" screen which updates once it is found.

`find()` suits programs such as scripts which can't continue without the document.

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

| Status        | Meaning                                                           |
| ------------- | ----------------------------------------------------------------- |
| `loading`     | Not loaded yet.                                                   |
| `ready`       | `handle` is usable.                                               |
| `unavailable` | Not in storage or on connected peers. May still become `ready`.   |
| `deleted`     | Deleted locally. Final.                                           |
| `failed`      | Backend error or shutdown. Final; a later `query()` starts again. |

`find()` resolves on `ready` and rejects on anything else and uses DocumentQuery under the hood.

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
repo.query(counter.url, { docType: gcounter })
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
