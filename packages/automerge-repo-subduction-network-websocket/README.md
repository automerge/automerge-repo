# Automerge Repo Subduction WebSocket network adapter

WebSocket adapters for `@automerge/automerge-repo-subduction`. Use
`WebSocketNetworkAdapter` to dial a server and `WebSocketListenerAdapter` to
accept incoming connections.

## Dial a server

```ts
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { WebSocketNetworkAdapter } from "@automerge/automerge-repo-subduction-network-websocket"

const server = new WebSocketNetworkAdapter("wss://example.com", {
  retry: { initialMs: 500, maxMs: 30_000 },
  connectTimeoutMilliseconds: 10_000,
  settleAfterMilliseconds: 10_000,
})
const backend = new SubductionBackend({ storage, network: [server] })
await server.connected()
```

The server is a WebSocket URL string, a `URL`, or `{ url, serviceName? }`; the
service name used for discovery defaults to the URL's host. The handshake is
signed with the backend's signer. You can also call
`backend.addNetworkAdapter(server)` after construction. To disconnect and cancel
retries while keeping the backend running, `await backend.removeNetworkAdapter(server)`.
To dial again, add a fresh adapter instance.

Connection attempts retry with jittered exponential backoff by default;
configure `retry: { initialMs, maxMs, stableMs }` or disable it with `retry: false`.
Backoff resets only after a connection has stayed up for `stableMs`.
`connectTimeoutMilliseconds` (default 10 seconds) bounds socket opening,
authentication and registration for one native dial attempt. Separately,
`settleAfterMilliseconds` (default 10 seconds, zero to opt out) bounds how long
this endpoint counts as pending in a document lookup at startup or after loss.
Backoff counts toward that budget; expiry does not stop retries.

`status` is `idle` before startup, then reflects the native dial: `connecting`,
`connected`, `backoff`, or `closed`. `error` records the last failure.
`subscribe(callback)` reports status immediately and on change. `connected()`
waits for authenticated registration across retries and rejects on close.
`retryNow()` shortens a current backoff without interrupting an opening socket
or a healthy link.

After the first successful handshake, the client expects the same peer ID on
reconnect. To let clients reconnect after a server restart, persist the server's
signing key and supply the same signer to its backend. The default in-memory
signer gives the server a new identity on each restart.
See [Persistent identity](../automerge-repo-subduction/README.md#persistent-identity).

## Accept connections

Pass a host-owned WebSocket server, including a Node `ws.WebSocketServer` in
`noServer` mode. Configure the audience to match the client; do not derive it
from an incoming upgrade request.

```ts
import { WebSocketServer } from "ws"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { WebSocketListenerAdapter } from "@automerge/automerge-repo-subduction-network-websocket"

const server = new WebSocketServer({ port: 8080 })
const listener = new WebSocketListenerAdapter(server, {
  audience: { serviceName: "localhost:8080" },
  handshakeTimeoutMilliseconds: 10_000, // default
})
const backend = new SubductionBackend({ storage, network: [listener] })
```

The listener hands each open socket to the node for responder authentication
and registration. Listening alone does not delay document lookups.
`await backend.removeNetworkAdapter(listener)` detaches the listener while
keeping the backend running. Like backend shutdown, this disconnects the
listener's accepted sockets, even during a handshake. The host still owns upgrade routing, TLS,
frame limits, and closing the server itself.
