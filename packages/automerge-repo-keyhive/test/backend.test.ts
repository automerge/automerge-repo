import { Repo } from "@automerge/automerge-repo"
import {
  mintDocumentId,
  sedimentreeId,
} from "@automerge/automerge-repo/sedimentree"
import { createMemorySigner } from "@automerge/subduction/slim"
import { expect, it, vi } from "vitest"
import { innerBackend } from "../src/KeyhiveBackend.js"
import { createPeer } from "./helpers.js"

it("rejects a signing key that is not the stored keyhive's", async () => {
  const { backend, storage } = await createPeer()
  await backend.close()
  const signingKey = crypto.getRandomValues(new Uint8Array(32))
  await expect(createPeer(storage, { signingKey })).rejects.toThrow(
    /cannot be loaded with the signer/
  )
})

it("signs with its keyhive key, except zero-suffixed documents", async () => {
  const signingKey = crypto.getRandomValues(new Uint8Array(32))
  const { backend } = await createPeer(undefined, { signingKey })
  const key = createMemorySigner(signingKey).verifyingKey()
  expect(backend.signer()?.verifyingKey()).toEqual(key)
  const full = sedimentreeId("ab".repeat(32))
  expect(backend.signer(full)?.verifyingKey()).toEqual(key)
  expect(backend.signer(mintDocumentId())).toBeUndefined()
})

it("judges current only the archive format its keyhive writes", async () => {
  const { backend } = await createPeer()
  const access = backend.keyhive().access()
  const archive = await access.toArchive()
  expect(access.isCurrentArchive(archive)).toBe(true)
  archive[3] ^= 1
  expect(access.isCurrentArchive(archive)).toBe(false)
})

it("rejects a sync interval that is not positive", async () => {
  await expect(createPeer(undefined, { syncIntervalMs: 0 })).rejects.toThrow(
    RangeError
  )
})

it("rejects a relay key that is not 32 bytes", async () => {
  const { backend } = await createPeer()
  expect(() => backend.addRelay(new Uint8Array(31))).toThrow(/32 bytes/)
})

it("registers and removes network adapters without exposing the inner backend", async () => {
  const { backend } = await createPeer()
  const adapter = { start: vi.fn(), stop: vi.fn(async () => {}) }
  backend.addNetworkAdapter(adapter)
  expect(adapter.start).toHaveBeenCalledOnce()
  await backend.removeNetworkAdapter(adapter)
  await backend.close()
  expect(adapter.stop).toHaveBeenCalledOnce()
  expect(() => backend.addNetworkAdapter(adapter)).toThrow("closed")
})

it("passes a burst of stores to Subduction in a few batches", async () => {
  const peer = await createPeer()
  const repo = new Repo({ backend: peer.backend })
  const handle = await repo.create<{ n: number }>({ n: 0 })
  await repo.flush()
  const store = vi.spyOn(innerBackend(peer.backend), "store")
  const edits = 100
  for (let i = 0; i < edits; i++) handle.change(doc => void (doc.n = i))
  await repo.flush()
  const stored = store.mock.calls.flatMap(([, records]) => [...records])
  expect(stored.length).toBeGreaterThanOrEqual(edits)
  expect(store.mock.calls.length).toBeLessThan(edits / 10)
  await repo.shutdown()
})
