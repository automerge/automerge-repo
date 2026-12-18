# Automerge Repo Subduction MessageChannel network adapter

Connect two browser Repos over a dedicated pair of `MessagePort`s. Both
adapters initiate the Subduction handshake, so you can use the same setup
on either end.

## Connect a page and a web worker

Start with a `SubductionBackend` named `backend` in each context. Initialize
Subduction's WASM in both contexts as in the [backend setup](../automerge-repo-subduction/README.md).

On the page, wait until the worker can receive messages, then transfer one port:

```ts
import { MessageChannelNetworkAdapter } from "@automerge/automerge-repo-subduction-network-messagechannel"

const worker = new Worker(new URL("./worker.js", import.meta.url), {
  type: "module",
})
await new Promise<void>(resolve => {
  worker.addEventListener("message", () => resolve(), { once: true })
})

const { port1, port2 } = new MessageChannel()
const adapter = new MessageChannelNetworkAdapter(port1)
backend.addNetworkAdapter(adapter)
worker.postMessage("connect", [port2])
await adapter.connected()
```

In the worker, install the listener before announcing readiness:

```ts
import { MessageChannelNetworkAdapter } from "@automerge/automerge-repo-subduction-network-messagechannel"

self.onmessage = event => {
  if (event.data !== "connect") return
  const adapter = new MessageChannelNetworkAdapter(event.ports[0])
  backend.addNetworkAdapter(adapter)
}
self.postMessage("ready")
```

You can also pass the adapter in the backend's initial `network` array.
On both sides, initial document lookups wait up to 10 seconds for the
handshake. Use `await adapter.connected()` to wait explicitly for authentication,
`await adapter.disconnected()` to wait for disconnection, or inspect
`adapter.status`, `adapter.error`, and `adapter.subscribe(cb)` to observe
connection state (`"idle" | "connecting" | "connected" | "closed"`).

Only transfer ports to trusted contexts. By default the handshake discovers
the other peer using the service name `automerge-repo-messagechannel`. To
require known identities, pass `{ expectedPeerId: remotePeerId }` as the second
argument on each side.

The adapter owns its `MessagePort` exclusively: do not send application messages
over the same port, as any non-`ArrayBuffer` frame immediately disconnects the
adapter (if you need a separate control channel, e.g. with a `SharedWorker`,
keep `worker.port` for control messages and transfer a dedicated
`MessageChannel` port for Subduction).

To disconnect explicitly, call `await backend.removeNetworkAdapter(adapter)` or
shut down the Repo. When a port closes or disconnects permanently from either
side, the adapter automatically removes its registration from the backend so
long-lived hubs do not leak closed adapters. To reconnect, create a new channel
and new adapters.

## Connect tabs through a SharedWorker

A `SharedWorker` can run a single `SubductionBackend` (with `IndexedDBStorageAdapter`
and an optional `WebSocketNetworkAdapter`) without loading `Repo` or
`@automerge/automerge` WASM inside the worker.

**Important:** `@automerge/automerge-repo-subduction`'s default entrypoint uses
top-level `await` to fetch Subduction's `.wasm` binary in browsers. In Chromium,
if a module `SharedWorker`'s static import graph suspends on top-level `await`,
the initial `connect` event fires before `self.addEventListener("connect", ...)`
runs and the first tab hangs.

Use `@automerge/automerge-repo-subduction/base64` inside the `SharedWorker` to
initialize WASM synchronously with no top-level `await`:

```ts
// shared-worker.ts
import { SubductionBackend } from "@automerge/automerge-repo-subduction/base64"
import { IndexedDBStorageAdapter } from "@automerge/automerge-repo-subduction-storage-indexeddb"
import { MessageChannelNetworkAdapter } from "@automerge/automerge-repo-subduction-network-messagechannel"

const backend = new SubductionBackend({
  storage: new IndexedDBStorageAdapter(),
})

self.addEventListener("connect", event => {
  for (const port of (event as MessageEvent).ports) {
    backend.addNetworkAdapter(new MessageChannelNetworkAdapter(port))
  }
})
```

(If you prefer to keep the `.wasm` binary external rather than inlining base64
in the worker bundle, register `self.addEventListener("connect", ...)`
synchronously at top level with no static top-level-`await` imports, queue
incoming ports, and dynamically `import("@automerge/automerge-repo-subduction")`
or use `@automerge/automerge-repo-subduction/slim` with `initializeWasm()`.)

On each tab, connect directly to `worker.port` (or keep `worker.port` for
application control messages and transfer a dedicated `MessageChannel` port for
Subduction):

```ts
import { Repo } from "@automerge/automerge-repo"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { MessageChannelNetworkAdapter } from "@automerge/automerge-repo-subduction-network-messagechannel"

const worker = new SharedWorker(
  new URL("./shared-worker.ts", import.meta.url),
  { type: "module" }
)
const adapter = new MessageChannelNetworkAdapter(worker.port)
const backend = new SubductionBackend({ network: [adapter] })
const repo = new Repo({ backend })
await adapter.connected()
```
