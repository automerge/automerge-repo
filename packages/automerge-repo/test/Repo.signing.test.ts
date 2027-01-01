import { generateKeyPairSync, sign } from "node:crypto"
import { next as A } from "@automerge/automerge"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Repo } from "../src/Repo.js"
import { defineDocType } from "../src/DocType.js"
import {
  MemoryBackend,
  commitId,
  isBoundary,
  type SedimentreeId,
} from "../src/sedimentree/index.js"
import { decodeHeads } from "../src/index.js"
import { gcounter } from "./doctypes/gcounter/gcounter.js"

function signingBackend() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32)
  const signBytes = (message: Uint8Array) =>
    new Uint8Array(sign(null, message, privateKey))
  const signer = {
    verifyingKey: () => new Uint8Array(key),
    sign: vi.fn<(message: Uint8Array) => Uint8Array | Promise<Uint8Array>>(
      signBytes
    ),
  }
  const backend = Object.assign(new MemoryBackend(), {
    signer: (_id?: SedimentreeId) => signer,
  })
  return { backend, signer, signBytes, author: key.toString("hex") }
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}

describe("document signing", () => {
  const repos: Repo[] = []
  function peer() {
    const keys = signingBackend()
    const repo = new Repo({ backend: keys.backend })
    repos.push(repo)
    return { ...keys, repo }
  }
  afterEach(async () => {
    await Promise.all(repos.splice(0).map(repo => repo.shutdown()))
  })

  it("signs the initial empty change before allocating an ID", async () => {
    const { repo, signer, backend, author } = peer()
    const create = vi.spyOn(backend, "create")
    signer.sign.mockRejectedValueOnce(new Error("key unavailable"))
    await expect(repo.create()).rejects.toThrow("key unavailable")
    expect(create).not.toHaveBeenCalled()
    const handle = await repo.create()
    const [[records]] = create.mock.calls
    const doc = A.load(records[0].blob, { attested: true, author })
    expect(A.getHeads(doc)).toEqual(A.getHeads(handle.fullDoc()))
    expect(A.getAuthor(handle.fullDoc())).toBe(author)
    expect(A.hasUnpublishedChanges(handle.fullDoc())).toBe(false)
  })

  it("inserts late signatures into the latest state, storing only published history", async () => {
    const { repo, signer, signBytes, backend, author } = peer()
    const handle = await repo.create({ n: 0 })
    let remote = A.load<{ n: number }>(A.save(handle.fullDoc()), {
      attested: true,
      author,
    })
    const store = vi.spyOn(backend, "store")
    const listener = vi.fn()
    handle.on("change", listener)
    const a = gate(),
      b = gate()
    signer.sign
      .mockClear()
      .mockImplementationOnce(async message => {
        await a.promise
        return signBytes(message)
      })
      .mockImplementationOnce(async message => {
        await b.promise
        return signBytes(message)
      })
    try {
      const first = handle.change(d => void d.n++)
      expect(handle.fullDoc().n).toBe(1)
      expect(listener).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(signer.sign).toHaveBeenCalledOnce())
      const flushed = repo.flush()
      const second = handle.change(d => void d.n++)
      expect(handle.fullDoc().n).toBe(2)
      expect(A.hasUnpublishedChanges(handle.fullDoc())).toBe(true)
      expect(store).not.toHaveBeenCalled()
      a.release()
      await Promise.all([first, flushed])
      expect(store).toHaveBeenCalledOnce()
      for (const record of store.mock.calls[0][1])
        remote = A.loadIncremental(remote, record.blob)
      expect(remote.n).toBe(1)
      expect(handle.fullDoc().n).toBe(2)
      b.release()
      await second
      expect(A.hasUnpublishedChanges(handle.fullDoc())).toBe(false)
      expect(signer.sign).toHaveBeenCalledTimes(2)
      expect(listener).toHaveBeenCalledTimes(2)
      await repo.removeFromCache(handle.documentId)
      const reopened = await repo.find<{ n: number }>(handle.url)
      expect(reopened.doc()).toEqual({ n: 2 })
      expect(A.getAuthor(reopened.fullDoc())).toBe(author)
      await reopened.change(d => void d.n++)
      expect(signer.sign).toHaveBeenCalledTimes(3)
    } finally {
      a.release()
      b.release()
    }
  })

  it.each(["flush", "removeFromCache", "shutdown"] as const)(
    "drains signing before %s",
    async action => {
      const { repo, signer, signBytes, backend } = peer()
      const handle = await repo.create({ n: 0 })
      const store = vi.spyOn(backend, "store")
      const barrier = vi.spyOn(backend, "flush")
      const wait = gate()
      signer.sign.mockImplementationOnce(async message => {
        await wait.promise
        return signBytes(message)
      })
      const edit = handle.change(d => void d.n++)
      const done =
        action === "removeFromCache"
          ? repo.removeFromCache(handle.documentId)
          : repo[action]()
      await Promise.resolve()
      wait.release()
      await Promise.all([edit, done])
      expect(store).toHaveBeenCalledOnce()
      expect(store.mock.invocationCallOrder[0]).toBeLessThan(
        barrier.mock.invocationCallOrder[0]
      )
    }
  )

  it("batches synchronous edits and waits for storage after signing", async () => {
    const { repo, backend, signer } = peer()
    const handle = await repo.create({ n: 0 })
    const store = backend.store.bind(backend)
    const wait = gate()
    const submitted = gate()
    // A backend may rely on flush to settle its outstanding stores.
    vi.spyOn(backend, "flush").mockImplementationOnce(async () =>
      wait.release()
    )
    const writes = vi
      .spyOn(backend, "store")
      .mockImplementation(async (id, batch) => {
        submitted.release()
        await wait.promise
        return store(id, batch)
      })
    const done = vi.fn()
    const edits = Promise.all([
      handle.change(d => void d.n++),
      handle.change(d => void d.n++),
    ]).then(done)
    await submitted.promise
    expect(done).not.toHaveBeenCalled()
    await repo.flush()
    await edits
    expect(writes).toHaveBeenCalledOnce()
    expect(signer.sign).toHaveBeenCalledTimes(3)
    expect(done).toHaveBeenCalledOnce()
  })

  it("does not store a late response after deletion", async () => {
    const { repo, backend, signer, signBytes } = peer()
    const handle = await repo.create({ n: 0 })
    const store = vi.spyOn(backend, "store")
    const wait = gate()
    signer.sign.mockImplementationOnce(async message => {
      await wait.promise
      return signBytes(message)
    })
    const edit = handle.change(d => void d.n++)
    await Promise.resolve()
    await repo.delete(handle.documentId)
    wait.release()
    await expect(edit).rejects.toThrow(/deleted/)
    expect(store).not.toHaveBeenCalled()
  })

  it.each(["reject", "malformed", "invalid"])(
    "fail-stops on signing errors: %s",
    async failure => {
      const { repo, backend, signer } = peer()
      const handle = await repo.create({ n: 0 })
      const store = vi.spyOn(backend, "store")
      if (failure === "reject")
        signer.sign.mockRejectedValueOnce(new Error("locked"))
      else
        signer.sign.mockReturnValueOnce(
          new Uint8Array(failure === "invalid" ? 64 : 3)
        )
      await expect(handle.change(d => void d.n++)).rejects.toThrow()
      await expect(handle.change(d => void d.n++)).rejects.toThrow()
      expect(handle.doc()).toEqual({ n: 1 })
      expect(store).not.toHaveBeenCalled()
      await expect(repo.flush()).rejects.toThrow("Repo flush failed")
      await expect(repo.export(handle.documentId)).rejects.toThrow()
    }
  )

  it("adopts the result of partial signature insertion but rejects the batch", async () => {
    const { repo, signer, signBytes } = peer()
    const handle = await repo.create({ n: 0 })
    const edits = [handle.change(d => void d.n++)]
    // Sign the earlier edit: a signed boundary descendant publishes its ancestors.
    const [earlier] = A.signingRequests(handle.fullDoc())
    signer.sign.mockImplementation(message =>
      Buffer.from(message).equals(earlier.message)
        ? signBytes(message)
        : new Uint8Array(64)
    )
    edits.push(handle.change(d => void d.n++))
    for (const edit of edits) await expect(edit).rejects.toThrow(/signature/)
    expect(handle.doc()).toEqual({ n: 2 })
    expect(A.signingRequests(handle.fullDoc())).toHaveLength(1)
    await expect(repo.flush()).rejects.toThrow("Repo flush failed")
  })

  // Fails until Automerge publishes a boundary draft whose parent a fragment covers:
  // https://github.com/automerge/automerge/issues/1862. Once this passes, make it a
  // plain `it` and remove `nonBoundaryChangeAt` from the keyhive membership tests.
  it.fails("publishes a boundary change made at a head inside a fragment", async () => {
    const { repo } = peer()
    const handle = await repo.create({ text: "", n: 0 })
    handle.change(d => void d.n++)
    const early = handle.heads()
    const head = () => commitId(decodeHeads(handle.heads())[0])
    while (!isBoundary(head())) handle.change(d => void d.n++)
    handle.change(d => void d.n++)
    await repo.flush()
    for (let i = 0; ; i++) {
      const heads = await handle.changeAt(early, d => {
        d.text = `edit ${i}`
      })
      if (isBoundary(commitId(decodeHeads(heads!)[0]))) break
    }
    expect(A.hasUnpublishedChanges(handle.fullDoc())).toBe(false)
  }, 30000)

  it("exports pending edits and uses the destination key for import and clone", async () => {
    const alice = peer(),
      bob = peer()
    const handle = await alice.repo.create({ n: 0 })
    const edit = handle.change(d => void d.n++)
    const bytes = await alice.repo.export(handle.documentId)
    await edit
    const imported = await bob.repo.import<{ n: number }>(bytes!)
    const cloned = await bob.repo.clone(handle)
    for (const copy of [imported, cloned]) {
      expect(copy.doc()).toEqual({ n: 1 })
      expect(A.getAuthor(copy.fullDoc())).toBe(bob.author)
      expect(copy.heads()).toEqual(handle.heads())
    }
    expect(bob.signer.sign).not.toHaveBeenCalled()
    await cloned.change(d => void d.n++)
    await handle.merge(cloned)
    expect(handle.doc()).toEqual({ n: 2 })
    expect(alice.signer.sign).toHaveBeenCalledTimes(2)
    await alice.repo.removeFromCache(handle.documentId)
    expect((await alice.repo.find(handle.url)).doc()).toEqual({ n: 2 })
  })

  it("does not silently convert unsigned history", async () => {
    const { repo } = peer()
    const plain = new Repo()
    repos.push(plain)
    const handle = await plain.create({ n: 1 })
    await expect(repo.import(A.save(handle.fullDoc()))).rejects.toThrow()
    await expect(repo.clone(handle)).rejects.toThrow(/signed and unsigned/)
    await expect(plain.clone(await repo.create())).rejects.toThrow(
      /signed and unsigned/
    )
  })

  it("requires signing support only for IDs with a document signer", async () => {
    const { backend, signer, repo } = peer()
    await expect(repo.create(1, { docType: gcounter })).rejects.toThrow(
      /does not support signing/
    )
    const unsigned = new Repo()
    repos.push(unsigned)
    const handle = await unsigned.create(1, { docType: gcounter })
    expect(() => repo.query(handle.url, { docType: gcounter })).toThrow(
      /does not support signing/
    )
    Object.assign(backend, {
      signer: (id?: SedimentreeId) => (id ? undefined : signer),
    })
    const imported = await repo.import(A.save(A.from({ n: 1 })), {
      docId: handle.documentId,
    })
    expect(A.getAuthor(imported.fullDoc())).toBeFalsy()
    expect(signer.sign).not.toHaveBeenCalled()
  })

  it("passes the public key and exact messages through a custom document type", async () => {
    const { repo, signer, signBytes } = peer()
    const signed = new Set<string>()
    const type = defineDocType({
      ...gcounter,
      scheme: "signed-counter",
      create(start: number, context) {
        expect(context.verifyingKey).toEqual(signer.verifyingKey())
        return gcounter.create(start, context)
      },
      apply(state, records, context) {
        expect(context?.verifyingKey).toEqual(signer.verifyingKey())
        return gcounter.apply(state, records)
      },
      prepareRecordsSince(before) {
        const known = new Set(signed)
        return after =>
          gcounter
            .prepareRecordsSince()(after)
            .filter(
              record =>
                record.kind === "commit" &&
                signed.has(record.id) &&
                (!before || !known.has(record.id))
            )
      },
      signing: {
        requests: state =>
          gcounter
            .heads(state)
            .filter(h => !signed.has(h))
            .map(h => ({ message: new TextEncoder().encode(h) })),
        insert(state, signatures) {
          for (const { message, signature } of signatures) {
            expect(signature).toEqual(signBytes(message))
            signed.add(new TextDecoder().decode(message))
          }
          return { state }
        },
        hasUnpublishedChanges: state =>
          gcounter.heads(state).some(h => !signed.has(h)),
      },
    })
    const handle = await repo.create(2, { docType: type })
    await handle.change(3)
    expect(signed.size).toBe(2)
    await repo.removeFromCache(handle.documentId)
    expect((await repo.find(handle.url, { docType: type })).doc()).toBe(5)
  })
})
