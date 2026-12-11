import "@automerge/subduction"
import { generateAutomergeUrl, Repo } from "@automerge/automerge-repo"
import { sedimentreeId } from "@automerge/automerge-repo/sedimentree"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { DummySubductionStorageAdapter } from "@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js"
import { WebSocketServer } from "ws"
import { expect, it, vi } from "vitest"
import {
  WebSocketListenerAdapter,
  WebSocketNetworkAdapter,
} from "../src/index.js"

/** Observe progress through Repo's backend, not the adapter's view of the socket. */
function observeLookup(backend: SubductionBackend) {
  const session = backend.open(sedimentreeId("00".repeat(32)))
  const events = session.events[Symbol.asyncIterator]()
  return {
    async untilIdle() {
      const progress: ("searching" | "idle")[] = []
      for (;;) {
        const { value, done } = await events.next()
        if (done) throw new Error("lookup closed before settlement")
        if (value.type !== "lookup-progress") continue
        if (progress.at(-1) !== value.state) progress.push(value.state)
        if (value.state === "idle") return progress
      }
    },
    close: () => session.close(),
  }
}

it("expires offline and recovery windows without losing the dial", async () => {
  let online = false
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: () => online,
  })
  await new Promise<void>(resolve => server.once("listening", resolve))
  const { port } = server.address() as { port: number }
  const serviceName = `127.0.0.1:${port}`
  const listener = new WebSocketListenerAdapter(server, {
    audience: { serviceName },
  })
  const remote = new SubductionBackend({
    network: [listener],
    storage: new DummySubductionStorageAdapter(),
  })
  const remoteRepo = new Repo({ backend: remote })
  const adapter = new WebSocketNetworkAdapter(`ws://${serviceName}`, {
    retry: { initialMs: 30_000, stableMs: 0 },
    settleAfterMilliseconds: 800,
  })
  const local = new SubductionBackend({
    storage: new DummySubductionStorageAdapter(),
    network: [adapter],
  })
  const localRepo = new Repo({ backend: local })
  const lookup = observeLookup(local)
  try {
    const startup = lookup.untilIdle()
    await vi.waitFor(() => expect(adapter.status).toBe("backoff"))
    expect(await startup).toEqual(["searching", "idle"])
    expect(adapter.status).toBe("backoff")
    // Listening for future peers is not a pending outbound attempt.
    await expect(remoteRepo.find(generateAutomergeUrl())).rejects.toThrow(
      "unavailable"
    )
    const source = await remoteRepo.create({ title: "reachable after expiry" })
    online = true
    adapter.retryNow()
    await adapter.connected()
    expect((await localRepo.find(source.url)).doc()).toEqual(source.doc())
    // Let this same empty lookup finish its round with the new peer. Loss
    // must wake the settled watch without a new find or any JS status hint.
    await lookup.untilIdle()
    online = false
    await remote.removeNetworkAdapter(listener)
    await vi.waitFor(() => expect(adapter.status).toBe("backoff"))
    expect(await lookup.untilIdle()).toEqual(["searching", "idle"])
    expect(adapter.status).toBe("backoff")
  } finally {
    await lookup.close()
    await Promise.all([localRepo.shutdown(), remoteRepo.shutdown()])
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}, 20_000)
