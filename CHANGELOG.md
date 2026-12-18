# Changelog

This changelog covers the default release group. See the
[Keyhive changelog](packages/automerge-repo-keyhive/CHANGELOG.md) for Keyhive releases.
This changelog follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) from v3 onward.
For v2 and earlier releases, see [GitHub Releases](https://github.com/automerge/automerge-repo/releases).

## [Unreleased]

## [3.0.0] - 2026-12-18

Automerge Repo v3, built around a unified Sedimentree backend interface and the
Subduction backend.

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
  `@automerge/automerge-repo-subduction`. `ephemeral-message` payloads carry
  both authenticated `senderId` and `originId` (`EphemeralMessagePayload` from
  `@automerge/automerge-repo-subduction`), encoded on the wire as a CBOR map
  `{ origin, message }` (not wire-compatible with v2).
- Updated `Presence` to key peers by `senderId` and `originId` together (opaque
  keys built with `peerStateKey`; `pruning` lists `{ senderId, originId }`) and
  accept any `PresenceHandle` (`Presence<State>` instead of
  `Presence<State, DocType>`).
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
  `unavailable`, `deleted`, `unloaded`, `failed`), and `AbortSignal` support on
  `repo.find(id, { signal })`.
- `handle.hasHeads(heads)` to check whether a document contains given heads.
- Pluggable document types (`DocType`) via `repo.create(init, { docType })`,
  `repo.find(id, { docType })`, and `repo.query(id, { docType })`.
- Signed document histories when the backend supplies a document signer
  (requiring a signing-capable document type; signed and unsigned histories
  cannot be mixed).
- Typed backend handle extensions (`HandleExtensionSpec`, `HandleOf<Repo, T>`)
  so handles returned by `Repo` expose backend-specific methods and events,
  with each `Repo` subclassing its doc type's handle class as `DocHandle`.
- Subduction backend packages:
  - `@automerge/automerge-repo-subduction` (`SubductionBackend`,
    `MemoryStorageAdapter`, static/signal/dynamic `syncPolicy`, configurable
    `mintDocumentId`, runtime `addNetworkAdapter()` / `removeNetworkAdapter()`,
    plus `/base64` and `/slim` entrypoints).
  - `@automerge/automerge-repo-subduction-storage-indexeddb`
    (`IndexedDBStorageAdapter`).
  - `@automerge/automerge-repo-subduction-storage-sqlite`
    (`SQLiteStorageAdapter` for Node.js backed by `node:sqlite` in a worker
    thread).
  - `@automerge/automerge-repo-subduction-network-websocket`
    (`WebSocketNetworkAdapter` and `WebSocketListenerAdapter`).
  - `@automerge/automerge-repo-subduction-network-messagechannel`
    (`MessageChannelNetworkAdapter` for browser windows and workers).
- `isZeroSuffixed(id)` in `@automerge/automerge-repo/sedimentree`.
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

[Unreleased]: https://github.com/automerge/automerge-repo/compare/v3.0.0...HEAD
[3.0.0]: https://github.com/automerge/automerge-repo/releases/tag/v3.0.0
