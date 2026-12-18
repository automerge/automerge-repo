# Automerge Repo

Automerge Repo manages many [Automerge](https://github.com/automerge/automerge)
documents at once, with pluggable persistence and synchronization.

```sh
npm install @automerge/automerge-repo @automerge/automerge-repo-subduction
```

If you're upgrading from v2, see [what changed from
v2](./packages/automerge-repo/README.md#changes-from-v2) and the
[changelog](./CHANGELOG.md). Storage and networking are now managed by
[Subduction](./packages/automerge-repo-subduction/).

## Packages

- [automerge-repo](./packages/automerge-repo/): The core `Repo` and `DocHandle`. Start here.

#### Subduction backend

- [automerge-repo-subduction](./packages/automerge-repo-subduction/): The backend.
- [automerge-repo-subduction-storage-indexeddb](./packages/automerge-repo-subduction-storage-indexeddb/):
  Browser storage.
- [automerge-repo-subduction-storage-sqlite](./packages/automerge-repo-subduction-storage-sqlite/):
  SQLite storage for Node.js.
- [automerge-repo-subduction-network-messagechannel](./packages/automerge-repo-subduction-network-messagechannel/):
  MessageChannel connections between browser windows and workers.
- [automerge-repo-subduction-network-websocket](./packages/automerge-repo-subduction-network-websocket/):
  WebSocket client.

#### Front-end bindings

- [automerge-repo-react-hooks](./packages/automerge-repo-react-hooks/): React hooks.
- [automerge-repo-svelte-store](./packages/automerge-repo-svelte-store/): Svelte stores.
- [automerge-repo-solid-primitives](./packages/automerge-repo-solid-primitives/): Solid primitives.
- [automerge-react](./packages/automerge-react/): Repo and React hooks in one package.

#### Examples

- [react-todo](./examples/react-todo/): A React to-do list synced through Subduction.

## Development

```sh
pnpm install
pnpm build
pnpm test
pnpm --filter @automerge/automerge-repo-demo-todo dev # react-todo against the hosted Subduction server
```
