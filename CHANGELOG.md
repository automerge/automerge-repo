# Changelog

This changelog covers the default release group. See the
[Keyhive changelog](packages/automerge-repo-keyhive/CHANGELOG.md) for Keyhive releases.
This changelog follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) from v3 onward.
For v2 and earlier releases, see [GitHub Releases](https://github.com/automerge/automerge-repo/releases).

## [Unreleased]

## [3.0.0-rc.1] - 2026-12-12

### Breaking

- Removed `addConnection()` and `acceptConnection()` from `SubductionBackend`
  and `KeyhiveBackend`. Register adapters with `network` or `addNetworkAdapter()`;
  adapters initiate and accept connections through `host.dial()` and `host.accept()`.
  For direct access to the native node, `SubductionBackend.subduction` is unchanged.
- Replaced `WebSocketNetworkAdapter.reconnect()` with `retryNow()`, which
  shortens backoff without interrupting an active connection attempt.
- Renamed `SubductionNetworkAdapterInterface` to `NetworkAdapter` and
  `SubductionStorageAdapterInterface` to `StorageAdapter` in
  `@automerge/automerge-repo-subduction`.
- Added an `unloaded` status to `QueryState`, reserved for unloading a
  document explicitly.
- Keyed `Presence` peer states by `senderId` and `originId` together, so a
  peer cannot update or remove another peer's entry by claiming its
  `originId`. Keys are opaque; build one with `peerStateKey`. The `pruning`
  event now lists `{ senderId, originId }` instead of origin IDs.
- Replaced `BackendIdentity` in the backend contract with `PeerId`:
  `PeerState.peer` and `remote-heads.remote` are now peer IDs.
- Changed the Subduction ephemeral message format to one CBOR map
  `{ origin, message }`, dropping `messageId`.
- Made the Subduction session's ephemeral interface carry bytes only:
  `publishEphemeral(bytes)` and `ephemeral` events `{ sender, bytes }`. The
  handle extension encodes and decodes; `EphemeralEnvelope` is now
  `{ origin, message }`.
- A `Repo` now holds documents weakly. A document stays loaded while code
  holds one of its handles or queries, has a listener on a handle, or is
  subscribed to a query; after that, it is unloaded some time after its
  handles are garbage collected, closing its backend session. A document with a store in flight
  waits for it to settle, and one whose save failed stays loaded. See
  [Document lifetime](./packages/automerge-repo/README.md#document-lifetime).
- Removed `repo.removeFromCache()`. Drop a document's handles to unload it.
- `repo.handles` and `repo.metrics()` now cover only documents in use, not
  every document opened.
- The `document` event fires each time a document is loaded, so a document
  unloaded and found again is announced again.

### Changed

- The React hooks no longer keep handles of documents they have found: a
  mounted component holds its own, and settled lookups stay cached for 5
  seconds. A failed lookup is tried again after that.
- Documented the `SedimentreeBackend.store()` contract: it resolves once the
  records are stored and rejects if they can't be.

### Added

- Added `WebSocketListenerAdapter` to accept incoming connections on a
  caller-owned WebSocket server. Both backends can remove network adapters
  at runtime with `removeNetworkAdapter()`.

### Changed

- Moved WebSocket dialing and retries into the Subduction node. Startup and
  recovery windows bound how long document lookups wait for a connection.
- Updated `@automerge/subduction` to `0.29.0-automerge-repo-niceties.1`.

## [3.0.0-beta.1] - 2026-12-07

### Changed

- Updated the Subduction backend to `@automerge/subduction` `0.29.0-automerge-repo-niceties.0`.
- Updated the Sedimentree backend contract so Repo can load metadata before
  fetching document blobs.

## [3.0.0-beta.0] - 2026-11-27

First beta of Automerge Repo v3, built around a unified Sedimentree backend
interface and the Subduction backend. See
[Changes from v2](https://github.com/automerge/automerge-repo/blob/v3.0.0-beta.0/packages/automerge-repo/README.md#changes-from-v2)
for the v2-to-v3 reference table.

### Breaking

- Replaced `Repo` options `network`, `storage`, `sharePolicy`, `shareConfig`,
  and `denylist` with a single `backend` option implementing the Sedimentree
  backend contract (defaults to `MemoryBackend`).
- Made `repo.create()`, `repo.import()`, `repo.clone()`, `repo.delete()`,
  `handle.change()`, and `handle.changeAt()` asynchronous. `handle.change()`
  resolves once the edit is stored locally; write failures reject rather than
  retrying, block further local edits on that document, and cause
  `repo.flush()` to reject.
- Split `RepoConfig.peerId` / `repo.peerId` into `RepoConfig.id` / `repo.id`
  (a `RepoId`) and the backend's authenticated `backend.peerId`. Removed
  `repo.peers`, `StorageId`, `doc-metrics`, `ephemeral-message-outbound`,
  `handle.whenReady()`, and `handle.inState()`.
- Moved ephemeral messaging (`handle.broadcast()`, `ephemeral-message` event)
  from core `DocHandle` into a backend handle extension provided by
  `@automerge/automerge-repo-subduction`. `ephemeral-message` payloads now
  carry both authenticated `senderId` and `originId` (`EphemeralMessagePayload`
  from `@automerge/automerge-repo-subduction`).
- Updated `Presence` to key peers by `originId` and accept any
  `PresenceHandle` (`Presence<State>` instead of `Presence<State, DocType>`).
- Widened document IDs to 32 bytes. Existing 16-byte IDs and URLs remain
  accepted and keep their URLs.
- Renamed `remote-heads` payload `storageId` to `peerId` and replaced
  `getRemoteHeads(storageId)` / `getSyncInfo(storageId)` with
  `getSyncInfo(peerId)`.
- Reported the underlying Automerge operation in `change` events'
  `patchInfo.source` (`"change"`, `"changeAt"`, `"merge"`, or
  `"loadIncremental"`) instead of always `"change"`.
- `react-hooks` / `@automerge/react`: removed `useLocalAwareness` and
  `useRemoteAwareness` (use `usePresence`); `useDocument`'s change function now
  returns `Promise<void>`.
- `svelte-store`: `store.change()` now returns `Promise<void>`.

### Added

- `repo.query(id)` returning an observable `DocumentQuery` (`state()` and
  `subscribe()`) for tracking document loading states (`loading`, `ready`,
  `unavailable`, `deleted`, `failed`), and `AbortSignal` support on
  `repo.find(id, { signal })`.
- `handle.hasHeads(heads)` to check whether a document contains given heads.
- Pluggable document types (`DocType`) via `repo.create(init, { docType })`,
  `repo.find(id, { docType })`, and `repo.query(id, { docType })`.
- Typed backend handle extensions (`HandleExtensionSpec`, `HandleOf<Repo, T>`)
  so handles returned by `Repo` expose backend-specific methods and events.
- Subduction backend packages: `@automerge/automerge-repo-subduction` (with
  signal-based `syncPolicy` and configurable `mintDocumentId`),
  `@automerge/automerge-repo-subduction-storage-indexeddb`, and
  `@automerge/automerge-repo-subduction-network-websocket`.
- `react-hooks` / `@automerge/react`: `createRepoHooks(repo)` factory returning
  a repo-scoped `RepoProvider` and hooks typed with the backend's handle
  extensions.
- `solid-primitives`: `createRepoPrimitives(repo)` factory returning a
  repo-scoped `RepoProvider` and primitives typed with the backend's handle
  extensions.

### Deprecated

- `repo.findWithProgress()` in favour of `repo.query()`.

### Removed

- Legacy v2 network and storage adapter packages:
  `@automerge/automerge-repo-network-websocket`,
  `@automerge/automerge-repo-network-broadcastchannel`,
  `@automerge/automerge-repo-network-messagechannel`,
  `@automerge/automerge-repo-storage-indexeddb`, and
  `@automerge/automerge-repo-storage-nodefs`.
- Legacy wrappers and starter templates: `@automerge/automerge-vanillajs`,
  `create-repo-node-app`, and `create-vite-app`.

[Unreleased]: https://github.com/automerge/automerge-repo/compare/v3.0.0-rc.1...HEAD
[3.0.0-rc.1]: https://github.com/automerge/automerge-repo/compare/v3.0.0-beta.1...v3.0.0-rc.1
[3.0.0-beta.1]: https://github.com/automerge/automerge-repo/compare/v3.0.0-beta.0...v3.0.0-beta.1
[3.0.0-beta.0]: https://github.com/automerge/automerge-repo/releases/tag/v3.0.0-beta.0
