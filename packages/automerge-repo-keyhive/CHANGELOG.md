# Keyhive Changelog

Changes to `@automerge/automerge-repo-keyhive`. For Automerge Repo releases,
see the [Repo changelog](../../CHANGELOG.md).

## [Unreleased]

## [0.9.1-keyhive.1] - 2026-12-15

### Fixed

- Decrypt documents readable through an imported published key. A replica
  decided it was relay-only from its own identity's access, which is only
  `Relay` for a holder of a key from `publish()`, so it never tried to
  decrypt. It now asks keyhive's `canRead`, which counts readers of imported
  keys.

## [0.9.1-keyhive.0] - 2026-12-15

### Breaking

- Keyhive archives now use the `@keyhive/keyhive` 0.11 format (`KHA` header).
  Archives written by earlier versions are no longer judged current.

### Changed

- Updated the dependency on `@keyhive/keyhive` to `0.11.0`.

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

[Unreleased]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.1-keyhive.1...HEAD
[0.9.1-keyhive.1]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.1-keyhive.0...keyhive-v0.9.1-keyhive.1
[0.9.1-keyhive.0]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.0-alpha.2...keyhive-v0.9.1-keyhive.0
[0.9.0-alpha.2]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.0-alpha.1...keyhive-v0.9.0-alpha.2
[0.9.0-alpha.1]: https://github.com/automerge/automerge-repo/compare/keyhive-v0.9.0-alpha.0...keyhive-v0.9.0-alpha.1
[0.9.0-alpha.0]: https://github.com/automerge/automerge-repo/releases/tag/keyhive-v0.9.0-alpha.0
