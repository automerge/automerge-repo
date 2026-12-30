import "@automerge/subduction"
import { Repo } from "@automerge/automerge-repo"
import { SubductionBackend } from "@automerge/automerge-repo-subduction"
import { DummySubductionStorageAdapter } from "@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js"
import { WebSocketServer } from "ws"
import { expect, it, vi } from "vitest"
import {
  WebSocketListenerAdapter,
  WebSocketNetworkAdapter,
} from "../src/index.js"

it("redials after the server drops the socket and resyncs edits from both sides", async () => {
  let accepting = true
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: () => accepting,
  })
  await new Promise<void>(resolve => server.once("listening", resolve))
  const { port } = server.address() as { port: number }
  const serviceName = `127.0.0.1:${port}`
  const remoteRepo = new Repo({
    backend: new SubductionBackend({
      network: [
        new WebSocketListenerAdapter(server, { audience: { serviceName } }),
      ],
      storage: new DummySubductionStorageAdapter(),
    }),
  })
  const adapter = new WebSocketNetworkAdapter(`ws://${serviceName}`, {
    retry: { initialMs: 10, maxMs: 50 },
  })
  const localRepo = new Repo({
    backend: new SubductionBackend({
      network: [adapter],
      storage: new DummySubductionStorageAdapter(),
    }),
  })
  const states: string[] = []
  adapter.subscribe(state => states.push(state))
  try {
    await adapter.connected()
    const source = await remoteRepo.create({ a: 0, b: 0 })
    const mirror = await localRepo.find<{ a: number; b: number }>(source.url)
    const dropped = new Promise<void>(resolve =>
      adapter.subscribe(state => state !== "connected" && resolve())
    )
    accepting = false
    for (const socket of server.clients) socket.terminate()
    await dropped
    await source.change(d => {
      d.a = 1
    })
    await mirror.change(d => {
      d.b = 1
    })
    accepting = true
    await adapter.connected()
    await vi.waitFor(
      () => {
        expect(mirror.doc()).toEqual({ a: 1, b: 1 })
        expect(source.doc()).toEqual({ a: 1, b: 1 })
      },
      { timeout: 10_000 }
    )
    expect(states.slice(0, 3)).toEqual(["connecting", "connected", "backoff"])
    expect(states.filter(state => state === "connected")).toHaveLength(2)
    expect(states.at(-1)).toBe("connected")
  } finally {
    await Promise.all([localRepo.shutdown(), remoteRepo.shutdown()])
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}, 20_000)
