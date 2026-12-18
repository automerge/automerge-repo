# Changelog

This changelog covers the default release group. See the
[Keyhive changelog](packages/automerge-repo-keyhive/CHANGELOG.md) for Keyhive releases.
This changelog follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) from v3 onward.
For v2 and earlier releases, see [GitHub Releases](https://github.com/automerge/automerge-repo/releases).

## [Unreleased]

### Added

- Exported `RepoFlushError` and `RepoShutdownError`. `RepoFlushError` is still
  an `AggregateError` with the same `errors` as before, and adds `documents`
  (each failed document's first failure to sign or store) and `backend` (the
  backend's flush rejection, unaltered).

### Changed

- `Repo.shutdown()` now rejects with a `RepoShutdownError` when storing or
  closing fails, instead of only logging. It still runs every step, including
  closing the backend, then reports the final flush's failure (`flush`) and
  the backend's close failure (`close`), including a failed compaction that
  never reached the backend. Failures of calls still in progress go only to
  their own callers.

### Fixed

- Fixed `Repo.flush()` and `Repo.shutdown()` hanging when a backend holds a
  compaction store unsettled, as `KeyhiveBackend` does with a write it cannot
  encrypt yet. They now wait for the backend's flush instead of the store,
  and a failed compaction is still reported as the document's write failure.

## [3.0.0-rc.3] - 2026-12-18

### Breaking

- Custom document types now implement `prepareRecordsSince(before?)` instead of
  `recordsSince(state, heads)`. It captures what the type needs before a local
  mutation and returns a function that extracts new records afterwards.
  Without `before`, the function extracts the whole published history.
- Repo now requires a signing-capable document type when the backend supplies
  a document signer. Automerge uses the attestation APIs in `@automerge/automerge`
  `^3.6.0`. Signed and unsigned histories cannot be mixed.

### Added

- Exported `MemoryStorageAdapter` from `@automerge/automerge-repo-subduction`
  (and `/slim`) and made `SubductionBackendOptions.storage` optional (defaulting
  to `new MemoryStorageAdapter()`).
- Added `@automerge/automerge-repo-subduction/base64` entrypoint, which
  initializes Subduction's WASM synchronously without top-level `await` (for
  module `SharedWorker` and `Worker` environments).
- Added `.status`, `.error`, `.subscribe()`, and `.disconnected()` to
  `MessageChannelNetworkAdapter`, plus `NetworkAdapterHost.close` so one-shot
  adapters are removed from `SubductionBackend` automatically when closed.
- Allowed passing a static `SyncRule` (such as `syncAll`) or shared
  `SyncRuleSignal` directly to `SubductionBackendOptions.syncPolicy`.

### Changed

- `SubductionBackend.close()` now closes its storage adapter (if it defines
  `close()`).
- Updated `@automerge/automerge` to `^3.6.0` and `@automerge/subduction` to
  `0.29.0-automerge-repo-niceties.3`.
- Improved error reporting when constructing `SubductionBackend` before
  Subduction WASM is initialized.

### Fixed

- Fixed `SQLiteStorageAdapter` worker request types for optional
  `StorageAdapter.close()`.

## [3.0.0-rc.2] - 2026-12-16

### Breaking

- Added a required `compareAndSwap(key, expected, replacement)` method to
  `StorageAdapter` in `@automerge/automerge-repo-subduction` (implemented in
  `IndexedDBStorageAdapter`, `SQLiteStorageAdapter`, and
  `DummySubductionStorageAdapter`, and covered by
  `runSubductionStorageAdapterTests`). Custom storage adapters must now
  implement atomic single-key compare-and-swap.
- Changed `SedimentreeBackend.create()` (`MemoryBackend` and
  `SubductionBackend`) so creating a document with an existing ID merges
  histories instead of rejecting with a `conflict` `BackendError`.
- Removed `SubductionBackend.signer()`: a backend's `signer(id)` is the signer
  for document `id` (`undefined` = unsigned), not its peer identity, and
  Subduction signs no documents. The `signer` option is still its identity;
  use `peerId` for its verifying key.

### Added

- Added `@automerge/automerge-repo-subduction-storage-sqlite`
  (`SQLiteStorageAdapter`), a SQLite storage adapter for Subduction on Node.js
  backed by `node:sqlite` in a worker thread.
- Added `@automerge/automerge-repo-subduction-network-messagechannel`
  (`MessageChannelNetworkAdapter`) for connecting browser Repos over a
  `MessageChannel` (for example, between a page and a web worker).
- Added `@automerge/automerge-repo-subduction/slim` entrypoint (exporting
  `initializeWasm`, `initializeBase64Wasm`, and `Subduction`) for callers that
  initialize Subduction's WASM manually.
- `isZeroSuffixed(id)` in `@automerge/automerge-repo/sedimentree`: whether a
  document ID's second half is zero, as the default minter makes them.

### Changed

- Changed the default `@automerge/automerge-repo-subduction` entrypoint to
  initialize Subduction's WASM automatically; use
  `@automerge/automerge-repo-subduction/slim` to opt out.
- Migrated `@automerge/automerge-repo-subduction` storage to a versioned layout
  with per-document incarnations. Existing unversioned stores migrate
  automatically on first use; stop older writers before opening a shared store
  with this version, as older versions cannot read the migrated layout.
- Each Repo now always subclasses the doc type's handle class, as a class named
  `DocHandle`.

### Fixed

- Fenced document reads, writes, and deletions in
  `@automerge/automerge-repo-subduction` by tree incarnation using
  compare-and-swap, preventing torn writes, stale reads, partial-delete
  damage, and accidental deletion of recreated documents when operations race
  across shared storage, and merging histories when concurrent creations target
  the same document ID.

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

[Unreleased]: https://github.com/automerge/automerge-repo/compare/v3.0.0-rc.3...HEAD
[3.0.0-rc.3]: https://github.com/automerge/automerge-repo/compare/v3.0.0-rc.2...v3.0.0-rc.3
[3.0.0-rc.2]: https://github.com/automerge/automerge-repo/compare/v3.0.0-rc.1...v3.0.0-rc.2
[3.0.0-rc.1]: https://github.com/automerge/automerge-repo/compare/v3.0.0-beta.1...v3.0.0-rc.1
[3.0.0-beta.1]: https://github.com/automerge/automerge-repo/compare/v3.0.0-beta.0...v3.0.0-beta.1
[3.0.0-beta.0]: https://github.com/automerge/automerge-repo/releases/tag/v3.0.0-beta.0
