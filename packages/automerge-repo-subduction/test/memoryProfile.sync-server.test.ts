/**
 * Sync-server memory profile with a synthetic workload.
 *
 * Not a pass/fail test: it measures how a relay-shaped Repo's memory evolves
 * as ephemeral clients come and go, and writes per-round samples as JSON for
 * charting. Run it unchanged on two refs to compare their memory behavior:
 *
 *   MEMORY_PROFILE=/tmp/samples.json npx vitest run \
 *     packages/automerge-repo-subduction/test/memoryProfile.sync-server.test.ts
 *
 * Workload, modeled on a sync server: the server is a Repo over a
 * SubductionBackend with storage. Each round, a fresh client connects,
 * creates documents, makes changes, revisits documents from earlier rounds,
 * waits until the server has acknowledged every change, then disconnects and
 * is shut down and dropped. The server then looks up each new document once
 * and drops it, as a server that inspects documents would. After every round
 * the server is flushed, GC is forced, and memory plus live-document counts
 * are sampled.
 *
 * A document counts as held while the server backend has a session open for
 * it, so the count means the same on every ref however the Repo tracks its
 * documents.
 *
 * Optional knob, recorded in the output meta when set:
 *
 *   MEMORY_PROFILE_RELAY_ONLY=1  the server never looks documents up, so it
 *                                only relays them. Its growth is what the
 *                                backend and storage keep, a baseline for the
 *                                default run.
 *
 * Only APIs common to the compared refs are used.
 */
import * as fs from "node:fs"
// Fullfat initializes the native runtime borrowed by the backend's slim import.
import * as N from "@automerge/subduction"
import {
  Repo,
  type AutomergeUrl,
  type DocHandle,
  type PeerId,
} from "@automerge/automerge-repo"
import { describe, it } from "vitest"
import { SubductionBackend } from "../src/index.js"
import { TestStore } from "./storage.js"
import { RepoTransport } from "./repoTransport.js"
import { nodes } from "./native.js"

type SyncDoc = { log: string[] }

const OUT = process.env.MEMORY_PROFILE
const RELAY_ONLY = process.env.MEMORY_PROFILE_RELAY_ONLY === "1"

const ROUNDS = 24
const NEW_DOCS_PER_ROUND = 15
const CHANGES_PER_DOC = 15
const REVISITS_PER_ROUND = 10
const PAYLOAD = "x".repeat(120)

const yieldMacrotask = () => new Promise<void>(resolve => setImmediate(resolve))

/**
 * GC passes per sample. A pass is `gc()` plus a macrotask yield, so a
 * finalizer scheduled by one collection can run before the next: the Repo
 * releases a document from the FinalizationRegistry callback that follows its
 * root handle being collected, so observing the released state can take more
 * than one pass.
 */
const GC_PASSES_PER_SAMPLE = 6

async function forceGC() {
  for (let i = 0; i < GC_PASSES_PER_SAMPLE; i++) {
    globalThis.gc!()
    await yieldMacrotask()
  }
}

const toMB = (bytes: number) => Math.round((bytes / 1048576) * 100) / 100

/** Resolves once `peer` reports `handle`'s current heads. */
function acknowledged(handle: DocHandle<unknown>, peer: PeerId) {
  const sorted = (heads: readonly string[]) => [...heads].sort().join(",")
  const done = () =>
    sorted(handle.getSyncInfo(peer)?.lastHeads ?? []) === sorted(handle.heads())
  return new Promise<void>(resolve => {
    if (done()) return resolve()
    const check = () => {
      if (!done()) return
      handle.off("remote-heads", check)
      resolve()
    }
    handle.on("remote-heads", check)
  })
}

/** Count the sessions `backend` has open. */
function countOpenSessions(backend: SubductionBackend) {
  let open = 0
  const openSession = backend.open.bind(backend)
  backend.open = id => {
    const session = openSession(id)
    open++
    const close = session.close.bind(session)
    let closed = false
    session.close = async () => {
      await close()
      if (!closed) open--
      closed = true
    }
    return session
  }
  return () => open
}

/** Authenticate both ends of `pair`, `a` dialing `b`. */
async function connect(
  a: SubductionBackend,
  b: SubductionBackend,
  pair: readonly [N.Transport, N.Transport]
) {
  await Promise.all([
    a.subduction.connectTransport(pair[0], { expectedPeerId: b.peerId }),
    b.subduction.acceptTransport(pair[1], { expectedPeerId: a.peerId }),
  ])
}

let signers = 0
const nextSigner = () =>
  N.createMemorySigner(new Uint8Array(32).fill((++signers % 250) + 1))

describe.runIf(OUT)("sync-server memory profile", () => {
  it("samples server memory across ephemeral client sessions", async () => {
    if (!globalThis.gc) throw new Error("Run with node --expose-gc.")

    const storage = new TestStore()
    const serverBackend = new SubductionBackend({
      storage,
      signer: nextSigner(),
    })
    const openSessions = countOpenSessions(serverBackend)
    const server = new Repo({ backend: serverBackend })

    const knownUrls: AutomergeUrl[] = []
    const clientProbes: WeakRef<Repo>[] = []
    const samples: Array<Record<string, number>> = []

    async function clientSession(round: number) {
      const backend = new SubductionBackend({
        storage: new TestStore(),
        signer: nextSigner(),
      })
      const client = new Repo({ backend })
      const pair = RepoTransport.pair()
      await connect(backend, serverBackend, pair)

      // New documents, each with a burst of changes.
      const touched: DocHandle<SyncDoc>[] = []
      const created: AutomergeUrl[] = []
      for (let d = 0; d < NEW_DOCS_PER_ROUND; d++) {
        const handle = await client.create<SyncDoc>({ log: [] })
        for (let c = 0; c < CHANGES_PER_DOC; c++) {
          await handle.change(doc => {
            doc.log.push(`round ${round} doc ${d} change ${c} ${PAYLOAD}`)
          })
        }
        touched.push(handle)
        created.push(handle.url)
      }

      // Revisit recent documents from earlier rounds and edit them.
      for (const url of knownUrls.slice(-REVISITS_PER_ROUND)) {
        const handle = await client.find<SyncDoc>(url)
        await handle.change(doc => {
          doc.log.push(`revisit in round ${round} ${PAYLOAD}`)
        })
        touched.push(handle)
      }
      knownUrls.push(...created)

      await Promise.all(
        touched.map(handle => acknowledged(handle, serverBackend.peerId))
      )

      if (!RELAY_ONLY) {
        for (const url of created) await server.find(url)
      }

      await client.flush()
      await Promise.all(pair.map(wire => wire.disconnect()))
      await client.shutdown()
      // The test setup records every native node; forget the client's so
      // the sample measures what the Repo and backend keep.
      nodes.delete(backend.peerId)
      clientProbes.push(new WeakRef(client))
    }

    for (let round = 0; round < ROUNDS; round++) {
      await clientSession(round)
      await server.flush()
      // Measured before GC so the loaded copies are collected before sampling.
      const storedBytes = (await storage.loadPrefix("")).reduce(
        (sum, [key, value]) => sum + key.length + value.byteLength,
        0
      )
      await forceGC()

      const memory = process.memoryUsage()
      samples.push({
        round,
        totalDocsCreated: knownUrls.length,
        heapUsedMB: toMB(memory.heapUsed),
        rssMB: toMB(memory.rss),
        externalMB: toMB(memory.external),
        arrayBuffersMB: toMB(memory.arrayBuffers),
        // The test storage lives in the heap; subtract it to see what the
        // Repo and backend keep.
        serverStoredMB: toMB(storedBytes),
        serverDocsInMemory: openSessions(),
        clientReposRetained: clientProbes.filter(p => p.deref()).length,
      })
    }

    fs.writeFileSync(
      OUT!,
      JSON.stringify(
        {
          meta: {
            rounds: ROUNDS,
            newDocsPerRound: NEW_DOCS_PER_ROUND,
            changesPerDoc: CHANGES_PER_DOC,
            revisitsPerRound: REVISITS_PER_ROUND,
            ...(RELAY_ONLY ? { relayOnly: 1 } : {}),
          },
          samples,
        },
        null,
        2
      )
    )
    await server.shutdown()
  }, 600_000)
})
