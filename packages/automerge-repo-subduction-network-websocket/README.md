# Automerge Repo Subduction WebSocket network adapter

A WebSocket client for `@automerge/automerge-repo-subduction`: a
`WebSocketNetworkAdapter` implementing
`SubductionNetworkAdapterInterface`.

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
`retryNow()` shortens a current backoff; unlike the former `reconnect()`, it
never interrupts an opening socket or a healthy link.
