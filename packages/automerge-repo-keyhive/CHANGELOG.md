# Keyhive Changelog

Changes to `@automerge/automerge-repo-keyhive`. For Automerge Repo releases,
see the [Repo changelog](../../CHANGELOG.md).

## [Unreleased]

## [0.9.0-alpha.3] - 2026-12-18

### Breaking

- Changed `KeyhiveBackend.signer(id?)` to return `Signer | undefined`: the
  keyhive key, or `undefined` for a zero-suffixed ID. It no longer comes from
  the inner Subduction backend, which signs no documents.
- Repo now signs Keyhive documents. Previously unsigned history cannot be
  loaded into a signed document. Zero-suffixed IDs remain unsigned.

### Changed

- Updated dependencies to `@automerge/automerge-repo@3.0.0`,
  `@automerge/automerge-repo-subduction@3.0.0`,
  `@automerge/subduction@0.29.0-automerge-repo-niceties.3`, and
  `@keyhive/keyhive@0.11.0`.
- Delegated `eventsForAgent` to Keyhive's `cachedEventsForAgent`.
- Made `KeyhiveBackend.load()` options and `storage` optional (defaulting to
  `MemoryStorageAdapter`).

## [0.9.0-alpha.2] - 2026-12-14

### Added

- Added `LocalKeyhive.onChange()`, which calls a listener after each batch of
  keyhive changes, local or from a peer, is stored.
- Added `LocalKeyhive.importPrekeySecrets()` to import prekey secrets
  exported from another keyhive with the same signing key.
- Added `hasAgent()`, `getPrincipal()`, `members()` and `transitiveMembers()`
  to `LocalKeyhive`.

## [0.9.0-alpha.1] - 2026-12-12

### Breaking

- `KeyhiveBackend` now uses `NetworkAdapter` instances in `network` or via
  `addNetworkAdapter()` and `removeNetworkAdapter()`. Removed `addConnection()`
  and `acceptConnection()`; adapters now dial and accept through their host.
- Custom storage adapters now import `StorageAdapter` from
  `@automerge/automerge-repo-subduction` instead of `SubductionStorageAdapterInterface`.

### Changed

- Updated the dependencies on Repo and its Subduction backend to `3.0.0-rc.1`
  and `@keyhive/keyhive` to `0.10.1`.
- Start a Keyhive sync round as soon as local changes are stored by default.
  Set `syncOnLocalChange: false` to disable this behavior.

### Fixed

- Retry decryption using the key rotation operation carried in the content
  header, and resync open documents when they become readable.

## [0.9.0-alpha.0] - 2026-12-07

First independent release of `@automerge/automerge-repo-keyhive` for Repo v3.
It provides a `KeyhiveBackend` for access control and end-to-end encryption
and depends on Automerge Repo and its Subduction backend at `3.0.0-beta.1`.

[Unreleased]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.0-alpha.3...HEAD
[0.9.0-alpha.3]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.0-alpha.2...keyhive-v0.9.0-alpha.3
[0.9.0-alpha.2]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.0-alpha.1...keyhive-v0.9.0-alpha.2
[0.9.0-alpha.1]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.0-alpha.0...keyhive-v0.9.0-alpha.1
[0.9.0-alpha.0]: https://github.com/automerge/automerge-repo/releases/tag/keyhive-v0.9.0-alpha.0
