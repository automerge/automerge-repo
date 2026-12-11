import "@automerge/subduction"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { DummySubductionStorageAdapter } from "@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js"
import { once } from "node:events"
import { WebSocket, WebSocketServer } from "ws"
import { expect, it } from "vitest"
import { WebSocketListenerAdapter } from "../src/index.js"

it("stops a stalled handshake on backend close without closing the host's server or sockets", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 })
  await once(server, "listening")
  const { port } = server.address() as { port: number }
  const url = `ws://127.0.0.1:${port}`
  const hostSocket = new WebSocket(url)
  let backend: SubductionBackend | undefined
  try {
    // This connection predates the adapter and belongs to the host.
    await once(hostSocket, "open")
    const listener = new WebSocketListenerAdapter(server, {
      audience: { serviceName: "test" },
      handshakeTimeoutMilliseconds: 30_000,
    })
    backend = new SubductionBackend({
      storage: new DummySubductionStorageAdapter(),
      network: [listener],
    })
    const stalled = new WebSocket(url)
    const closed = once(stalled, "close")
    await once(stalled, "open")
    await backend.close()
    await closed
    await listener.stop()
    expect(server.listenerCount("connection")).toBe(0)
    expect(hostSocket.readyState).toBe(WebSocket.OPEN)
    const later = new WebSocket(url)
    await once(later, "open")
  } finally {
    await backend?.close()
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
