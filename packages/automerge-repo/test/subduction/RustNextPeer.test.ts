import { describe, it, expect, afterEach } from "vitest"
import { once } from "events"
import { execFile } from "child_process"
import { promisify } from "util"
import path from "path"
import { WebSocketServer } from "ws"

import {
  Subduction,
  MemorySigner,
  MemoryStorage,
} from "@automerge/automerge-subduction"
import { Repo } from "../../src/Repo.js"
import { DummyStorageAdapter } from "../../src/helpers/DummyStorageAdapter.js"
import { type PeerId } from "../../src/types.js"
import { toSedimentreeId } from "../../src/subduction/helpers.js"
import { WebSocketTransport } from "../../src/subduction/websocket-transport.js"
import { awaitDoc } from "../helpers/awaitDoc.js"
import { waitFor } from "../helpers/waitFor.js"

// A Rust peer (subduction's `next_peer` example, built on automerge::next)
// pulls a document a JS Repo created, checks it, edits it, and pushes back.
const SUBDUCTION_DIR =
  process.env.SUBDUCTION_DIR ??
  path.resolve(__dirname, "../../../../../subduction")

const run = promisify(execFile)

async function runRustPeer(args: string[]) {
  // Async on purpose: the server lives in this process's event loop.
  return run(
    "cargo",
    [
      "run",
      "-q",
      "-p",
      "automerge_subduction_ingest",
      "--example",
      "next_peer",
      "--",
      ...args,
    ],
    { cwd: SUBDUCTION_DIR, timeout: 120_000 }
  )
}

async function startSubductionServer() {
  const subduction = new Subduction({
    signer: new MemorySigner(),
    storage: new MemoryStorage(),
  })
  const wss = new WebSocketServer({ port: 0 })
  await once(wss, "listening")
  const address = wss.address()
  if (typeof address === "string") throw new Error("unexpected address type")
  const serviceName = `localhost:${address.port}`

  wss.on("connection", ws => {
    subduction
      .acceptTransport(new WebSocketTransport(ws as any), serviceName)
      .catch(e => console.error("acceptTransport failed:", e))
  })

  return {
    url: `ws://localhost:${address.port}`,
    serviceName,
    subduction,
    async close() {
      await subduction.disconnectAll()
      await new Promise<void>((resolve, reject) =>
        wss.close(err => (err ? reject(err) : resolve()))
      )
    },
  }
}

describe("JS Repo ↔ Rust automerge::next peer via Subduction", () => {
  const cleanups: (() => Promise<void> | void)[] = []
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c()
  })

  it("Rust pulls the JS edit, and JS receives the Rust edit", async () => {
    const server = await startSubductionServer()
    cleanups.push(() => server.close())

    const repo = new Repo({
      peerId: "js-client" as PeerId,
      storage: new DummyStorageAdapter(),
      subductionWebsocketEndpoints: [server.url],
    })
    cleanups.push(() => repo.shutdown())

    const handle = repo.create<{ fromJs?: string; fromRust?: string }>()
    handle.change(d => {
      d.fromJs = "hello from js"
    })

    const sid = toSedimentreeId(handle.documentId)
    await waitFor(async () => {
      const blobs = await server.subduction.getBlobs(sid)
      expect(blobs?.length ?? 0).toBeGreaterThan(0)
    }, 10_000)

    const { stderr } = await runRustPeer([
      "--server",
      server.url,
      "--service-name",
      server.serviceName,
      "--doc-id",
      handle.url,
      "--expect",
      "fromJs=hello from js",
      "--put",
      "fromRust=hello from rust",
    ])
    expect(stderr).toContain("saw fromJs=hello from js")

    await awaitDoc(handle, h => h.doc()?.fromRust === "hello from rust", {
      timeout: 10_000,
    })
    expect(handle.doc()).toEqual({
      fromJs: "hello from js",
      fromRust: "hello from rust",
    })
  }, 180_000)
})
