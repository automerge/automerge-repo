// Node fullfat initializes the SAME runtime used by implementation's slim import.
import * as N from "@automerge/subduction"
import { expect, it, vi } from "vitest"
import {
  commitId,
  sedimentreeId,
  type LooseCommitRecord,
} from "@automerge/automerge-repo/sedimentree"
import { SubductionBackend } from "../src/index.js"
import { TestStore } from "./storage.js"
import { PairedTransport, connectBackends } from "./transport.js"

/** Not a fragment boundary: no leading zero byte. */
const cid = (n: number) => commitId("f" + n.toString(16).padStart(63, "0"))
const record = (n: number, parents: number[] = []): LooseCommitRecord => ({
  kind: "commit",
  id: cid(n),
  parents: parents.map(cid),
  blob: new Uint8Array([n, 42]),
})

it("heads of a closed document include a commit once its saveBatch resolves", async () => {
  const peers = [1, 2].map(n => {
    const signer = N.createMemorySigner(new Uint8Array(32).fill(n))
    const storage = new TestStore()
    return {
      signer,
      storage,
      backend: new SubductionBackend({ storage, signer }),
    }
  })
  const [a, b] = peers

  // B never opens the document, so the only thing a host sees is the storage
  // write. Read heads right after each commit write resolves; reading inside
  // saveBatch would deadlock, because the engine waits for that write.
  const observed: { stored: string; heads: string[] }[] = []
  const reads: Promise<void>[] = []
  const saveBatch = b.storage.saveBatch.bind(b.storage)
  b.storage.saveBatch = entries => {
    const written = saveBatch(entries)
    for (const [key] of entries) {
      // subduction/trees/<tree>/commits/signed/<head>
      const [, , tree, kind, form, head] = key.split("/")
      if (kind !== "commits" || form !== "signed") continue
      reads.push(
        written.then(async () => {
          const heads = await b.backend.subduction.getHeads(sedimentreeId(tree))
          observed.push({ stored: head, heads: [...(heads ?? [])] })
        })
      )
    }
    return written
  }

  const pair = PairedTransport.pair()
  try {
    await connectBackends(a, b, pair)
    const id = await a.backend.create([record(1)])
    for (let n = 2; n <= 6; n++) await a.backend.store(id, [record(n, [n - 1])])
    await vi.waitFor(() => expect(observed).toHaveLength(6), {
      timeout: 3000,
      interval: 20,
    })
    await Promise.all(reads)
    // The records do arrive: B's heads catch up later.
    await vi.waitFor(
      async () =>
        expect(await b.backend.subduction.getHeads(id)).toEqual([cid(6)]),
      { timeout: 3000, interval: 20 }
    )

    // Each commit here extends a linear chain, so once its write is durable
    // and the record applied, it is the only head.
    expect(observed).toEqual(
      observed.map(({ stored }) => ({ stored, heads: [stored] }))
    )
  } finally {
    await pair[0].disconnect()
    for (const p of peers) await p.backend.close()
  }
})
