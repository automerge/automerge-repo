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
