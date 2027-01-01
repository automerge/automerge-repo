import * as A from "@automerge/automerge"
import {
  Repo,
  decodeHeads,
  encodeHeads,
  parseAutomergeUrl,
  type AutomergeUrl,
  type DocHandle,
  type UrlHeads,
} from "@automerge/automerge-repo"
import {
  ChangeId,
  DocumentId,
  Identifier,
  type Keyhive,
  MemberedId,
  Power,
} from "@keyhive/keyhive/slim"
import {
  commitId,
  idBytes,
  isBoundary,
  sedimentreeId,
} from "@automerge/automerge-repo/sedimentree"
import type { DocKeyhive } from "../src/index.js"
import { log } from "../src/logging.js"
import { uint8ArrayToHex } from "../src/utilities.js"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  connect,
  createPeer,
  groupWith,
  readerWithoutKeys,
  unseenCommit,
  whenReady,
  type TestPeer,
} from "./helpers.js"

interface Note {
  text: string
}

const options = { timeout: 10000, interval: 100 }

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

/**
 * The heads of `url`'s document that later revocations by `keyhive` record,
 * read before the backend frees them.
 */
function retainedHeads(keyhive: Keyhive, url: AutomergeUrl): string[] {
  const doc = new DocumentId(parseAutomergeUrl(url).binaryDocumentId)
  const heads: string[] = []
  const revoke = keyhive.revokeMember.bind(keyhive)
  vi.spyOn(keyhive, "revokeMember").mockImplementation(async (...args) => {
    const revocations = await revoke(...args)
    for (const signed of revocations) {
      for (const head of signed.revocation?.retained(doc) ?? []) {
        heads.push(uint8ArrayToHex(head.toBytes()))
      }
    }
    return revocations
  })
  return heads
}

/**
 * `handle.changeAt` but avoiding a fragment boundary to work around this
 * Automerge issue: https://github.com/automerge/automerge/issues/1862
 */
async function nonBoundaryChangeAt<T>(
  handle: DocHandle<T>,
  heads: UrlHeads,
  edit: A.ChangeFn<T>
) {
  const doc = handle.fullDoc() as A.Doc<T>
  const same = { actor: A.getActorId(doc), author: A.getAuthor(doc)! }
  let time = 0
  let head
  do {
    time++
    // The same actor and time give the clone's change the same hash.
    const clone = A.clone(doc, same)
    const { newHeads } = A.changeAt(clone, decodeHeads(heads), { time }, edit)
    if (!newHeads) throw new Error("The edit must change the document")
    head = newHeads[0]
  } while (isBoundary(commitId(head)))
  expect(await handle.changeAt(heads, edit, { time })).toEqual(
    encodeHeads([head])
  )
}

/**
 * Expect `retained` to record the latest `heads` of `doc`. Stored heads may
 * also list ancestors of them, which add no history.
 */
function expectRetains(
  retained: string[],
  doc: A.Doc<unknown>,
  heads: string[]
): void {
  expect(retained).toEqual(expect.arrayContaining(heads))
  expect(A.hasHeads(A.view(doc, heads), retained)).toBe(true)
}

describe("document membership through DocKeyhive", () => {
  const cleanup: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step()
  })

  async function repoOf(peer: TestPeer) {
    const repo = new Repo({ backend: peer.backend })
    cleanup.push(() => repo.shutdown())
    return repo
  }

  async function link(a: TestPeer, b: TestPeer) {
    const { disconnect } = await connect(a, b)
    cleanup.push(disconnect)
  }

  it("lets an earlier member read writes made after a later member is added", async () => {
    const [alice, bob, carol] = [
      await createPeer(),
      await createPeer(),
      await createPeer(),
    ]
    await link(alice, bob)
    await link(alice, carol)
    const [aliceRepo, bobRepo, carolRepo] = [
      await repoOf(alice),
      await repoOf(bob),
      await repoOf(carol),
    ]
    const handle = await aliceRepo.create<Note>({ text: "for bob" })
    await handle
      .keyhive()
      .addMemberFromContactCard(
        await bob.backend.keyhive().getExistingContactCard(),
        Power.read()
      )
    const atBob = await bobRepo.find<Note>(handle.url)
    await handle
      .keyhive()
      .addMemberFromContactCard(
        await carol.backend.keyhive().getExistingContactCard(),
        Power.read()
      )
    await handle.change(note => {
      note.text = "after carol"
    })

    const atCarol = await carolRepo.find<Note>(handle.url)
    await vi.waitFor(() => {
      expect(atBob.doc()).toEqual({ text: "after carol" })
      expect(atCarol.doc()).toEqual({ text: "after carol" })
    }, options)
  }, 20000)

  it("shares a document with the members of a group", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    await link(alice, bob)
    const [aliceRepo, bobRepo] = [await repoOf(alice), await repoOf(bob)]
    const group = await groupWith(
      alice.backend.keyhive(),
      await bob.backend.keyhive().getExistingContactCard(),
      Power.read()
    )
    const handle = await aliceRepo.create<Note>({ text: "for the group" })
    await handle.keyhive().addMember(group.toIdentifier(), Power.read())

    const atBob = await bobRepo.find<Note>(handle.url)
    expect(atBob.doc()).toEqual({ text: "for the group" })
  }, 20000)

  it("tells change listeners about keyhive state received from a peer", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    const handle = await (await repoOf(alice)).create<Note>({ text: "" })
    const doc = handle.keyhive().documentId
    const bobId = new Identifier(bob.backend.keyhive().id.toBytes())
    const received = new Promise<void>(resolve => {
      const stop = bob.backend.keyhive().onChange(async () => {
        if (await bob.backend.keyhive().accessForDoc(bobId, doc)) resolve()
      })
      cleanup.push(async () => void stop())
    })

    await handle
      .keyhive()
      .addMemberFromContactCard(
        await bob.backend.keyhive().getExistingContactCard(),
        Power.read()
      )
    await link(alice, bob)
    await received
  }, 20000)

  it("lists the members of a group and of a document granted to it", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    const local = alice.backend.keyhive()
    const card = await bob.backend.keyhive().getExistingContactCard()
    const group = await groupWith(local, card, Power.read())
    const handle = await (await repoOf(alice)).create<Note>({ text: "" })
    await handle.keyhive().addMember(group.toIdentifier(), Power.edit())
    const bobId = card.id.toBytes()

    const inGroup = await local.members(MemberedId.group(group))
    const bobInGroup = inGroup?.find(m => equalBytes(m.who.toBytes(), bobId))
    expect(bobInGroup?.can.toString()).toBe(Power.read().toString())
    const doc = MemberedId.document(handle.keyhive().documentId)
    const direct = (await local.members(doc)) ?? []
    const principals = await Promise.all(
      direct.map(m => local.getPrincipal(m.who))
    )
    expect(principals.filter(p => p.isGroup)).toHaveLength(1)
    const transitive = (await local.transitiveMembers(doc)) ?? []
    expect(transitive.some(m => equalBytes(m.who.id.toBytes(), bobId))).toBe(
      true
    )
  })

  it("keeps imported prekey secrets across a reload", async () => {
    const key = crypto.getRandomValues(new Uint8Array(32))
    const issuer = await createPeer(undefined, { signingKey: key })
    const card = await issuer.backend.keyhive().getExistingContactCard()
    const secrets = await issuer.keyhive.exportPrekeySecrets()
    await issuer.backend.close()
    const alice = await createPeer()
    const handle = await (await repoOf(alice)).create<Note>({ text: "shared" })
    await handle.keyhive().addMemberFromContactCard(card, Power.read())
    const holder = await createPeer(undefined, { signingKey: key })

    await holder.backend.keyhive().importPrekeySecrets(secrets)
    await holder.backend.flush()
    const reloaded = await createPeer(holder.storage, { signingKey: key })
    await link(alice, reloaded)
    const atHolder = await whenReady<Note>(await repoOf(reloaded), handle.url)
    expect(atHolder.doc()).toEqual({ text: "shared" })
  }, 30000)

  it("resolves a revoked member's edits once access returns", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    await link(alice, bob)
    const [aliceRepo, bobRepo] = [await repoOf(alice), await repoOf(bob)]
    const handle = await aliceRepo.create<Note>({ text: "first" })
    const card = await bob.backend.keyhive().getExistingContactCard()
    await handle.keyhive().addMemberFromContactCard(card, Power.edit())
    const atBob = await bobRepo.find<Note>(handle.url)
    await handle
      .keyhive()
      .revokeMember(new Identifier(bob.keyhive.id.toBytes()))
    await vi.waitFor(
      async () => expect(await atBob.keyhive().myAccess()).toBeUndefined(),
      { timeout: 8000 }
    )
    let durable = false
    const writes = Promise.all(
      ["waiting one", "waiting two"].map(text =>
        atBob.change(note => {
          note.text = text
        })
      )
    ).then(() => (durable = true))
    await expect(bobRepo.flush()).rejects.toMatchObject({
      errors: [expect.objectContaining({ retryable: true })],
    })

    expect(durable).toBe(false)
    expect(handle.doc()).toEqual({ text: "first" })
    await handle.keyhive().addMemberFromContactCard(card, Power.edit())
    await writes
    await vi.waitFor(
      () => expect(handle.doc()).toEqual({ text: "waiting two" }),
      options
    )
  }, 40000)

  it("reads a commit whose ref a forged commit claimed first", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    await link(alice, bob)
    const [aliceRepo, bobRepo] = [await repoOf(alice), await repoOf(bob)]
    const handle = await aliceRepo.create<Note>({ text: "first" })
    await handle
      .keyhive()
      .addMemberFromContactCard(
        await bob.backend.keyhive().getExistingContactCard(),
        Power.edit()
      )
    const atBob = await bobRepo.find<Note>(handle.url)
    const id = sedimentreeId(parseAutomergeUrl(handle.url).binaryDocumentId)
    const genuine = await unseenCommit(bob, atBob.doc()!, "genuine")
    const forged = await unseenCommit(bob, atBob.doc()!, "forged")
    const encrypt = bob.keyhive.tryEncrypt.bind(bob.keyhive)
    vi.spyOn(bob.keyhive, "tryEncrypt").mockImplementation(
      (doc, ref, preds, content) =>
        uint8ArrayToHex(ref.toBytes()) === forged.id
          ? encrypt(doc, new ChangeId(idBytes(genuine.id)), preds, content)
          : encrypt(doc, ref, preds, content)
    )

    await bob.backend.store(id, [forged])
    await bob.backend.store(id, [genuine])

    await vi.waitFor(
      () => expect(handle.doc()).toEqual({ text: "genuine" }),
      options
    )
  }, 20000)

  it("lets a member added after compaction read the document", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    await link(alice, bob)
    const [aliceRepo, bobRepo] = [await repoOf(alice), await repoOf(bob)]
    const handle = await aliceRepo.create<{ n: number }>({ n: 0 })
    // Publish a covering fragment before granting Bob access.
    while (!isBoundary(commitId(decodeHeads(handle.heads())[0]))) {
      await handle.change(doc => void doc.n++)
    }
    await aliceRepo.flush()
    await handle.change(doc => void doc.n++)
    await handle
      .keyhive()
      .addMemberFromContactCard(
        await bob.backend.keyhive().getExistingContactCard(),
        Power.read()
      )
    await handle.change(doc => void doc.n++)

    const atBob = await bobRepo.find<{ n: number }>(handle.url)
    await vi.waitFor(() => expect(atBob.doc()).toEqual(handle.doc()), options)
    const id = sedimentreeId(parseAutomergeUrl(handle.url).binaryDocumentId)
    await vi.waitFor(
      () => expect(bob.backend.pendingCount(id)).toBe(0),
      options
    )
  }, 30000)

  it("sends a change at an old head by a member who joined after compaction", async () => {
    const [alice, carol] = [await createPeer(), await createPeer()]
    const aliceRepo = await repoOf(alice)
    const handle = await aliceRepo.create<Note & { n: number }>({
      text: "",
      n: 0,
    })
    await handle.change(doc => void doc.n++)
    const early = handle.heads()
    while (!isBoundary(commitId(decodeHeads(handle.heads())[0]))) {
      await handle.change(doc => void doc.n++)
    }
    await aliceRepo.flush()
    await handle
      .keyhive()
      .addMemberFromContactCard(
        await carol.backend.keyhive().getExistingContactCard(),
        Power.edit()
      )
    await handle.change(doc => void doc.n++)
    await aliceRepo.flush()

    await link(alice, carol)
    const atCarol = await (
      await repoOf(carol)
    ).find<Note & { n: number }>(handle.url)
    await vi.waitFor(
      () => expect(atCarol.doc().n).toBe(handle.doc().n),
      options
    )
    await nonBoundaryChangeAt(atCarol, early, doc => {
      doc.text = "at an early head"
    })
    await vi.waitFor(
      () => expect(handle.doc().text).toBe("at an early head"),
      options
    )
  }, 30000)

  it("hides edits made after a member is revoked", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    await link(alice, bob)
    const [aliceRepo, bobRepo] = [await repoOf(alice), await repoOf(bob)]
    const handle = await aliceRepo.create<Note>({ text: "before" })
    const doc = handle.keyhive()
    const card = await bob.backend.keyhive().getExistingContactCard()
    await doc.addMemberFromContactCard(card, Power.read())
    const atBob = await bobRepo.find<Note>(handle.url)
    expect(atBob.doc()).toEqual({ text: "before" })
    readerWithoutKeys(bob.keyhive)

    await doc.revokeMember(new Identifier(card.id.toBytes()))
    await handle.change(d => {
      d.text = "after"
    })
    await aliceRepo.flush()

    const bobDoc = atBob.keyhive()
    await vi.waitFor(
      () => expect(bobDoc.pendingCount).toBeGreaterThan(0),
      options
    )
    // Long enough for several keyhive sync rounds to have run.
    await new Promise(resolve => setTimeout(resolve, 5000))
    expect(atBob.doc()).toEqual({ text: "before" })
  }, 20000)

  it("hides edits made after a member is revoked from a group", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    await link(alice, bob)
    const [aliceRepo, bobRepo] = [await repoOf(alice), await repoOf(bob)]
    const group = await groupWith(
      alice.backend.keyhive(),
      await bob.backend.keyhive().getExistingContactCard(),
      Power.read()
    )
    const handle = await aliceRepo.create<Note>({ text: "before" })
    await handle.keyhive().addMember(group.toIdentifier(), Power.read())
    const atBob = await bobRepo.find<Note>(handle.url)
    readerWithoutKeys(bob.keyhive)

    await alice.backend
      .keyhive()
      .revokeMember(
        new Identifier(bob.signer.verifyingKey()),
        true,
        MemberedId.group(group)
      )
    await handle.change(note => {
      note.text = "after"
    })
    await aliceRepo.flush()

    await vi.waitFor(
      () => expect(atBob.keyhive().pendingCount).toBeGreaterThan(0),
      options
    )
    // Long enough for several keyhive sync rounds to have run.
    await new Promise(resolve => setTimeout(resolve, 5000))
    expect(atBob.doc()).toEqual({ text: "before" })
  }, 20000)

  it("records the document's latest heads when revoking through a view handle", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    const handle = await (await repoOf(alice)).create<Note>({ text: "first" })
    await handle
      .keyhive()
      .addMemberFromContactCard(
        await bob.backend.keyhive().getExistingContactCard(),
        Power.read()
      )
    const view = handle.view(handle.heads())
    // Revocation records stored heads, not a draft still awaiting its signature.
    await handle.change(doc => {
      doc.text = "second"
    })
    const retained = retainedHeads(alice.keyhive, handle.url)

    await view.keyhive().revokeMember(new Identifier(bob.signer.verifyingKey()))
    expectRetains(retained, handle.doc(), decodeHeads(handle.heads()))
  })

  it("records the document's latest heads when the latest change is a fragment boundary", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    const handle = await (await repoOf(alice)).create<{ n: number }>({ n: 0 })
    await handle
      .keyhive()
      .addMemberFromContactCard(
        await bob.backend.keyhive().getExistingContactCard(),
        Power.read()
      )
    do {
      await handle.change(doc => void doc.n++)
    } while (!isBoundary(commitId(decodeHeads(handle.heads())[0])))
    const retained = retainedHeads(alice.keyhive, handle.url)

    await handle
      .keyhive()
      .revokeMember(new Identifier(bob.signer.verifyingKey()))
    expectRetains(retained, handle.doc(), decodeHeads(handle.heads()))
  }, 30000)

  it("records the document's latest heads when revoking a member of a group", async () => {
    const [alice, bob] = [await createPeer(), await createPeer()]
    const group = await groupWith(
      alice.backend.keyhive(),
      await bob.backend.keyhive().getExistingContactCard(),
      Power.read()
    )
    const repo = await repoOf(alice)
    const handle = await repo.create<Note>({ text: "shared" })
    await handle.keyhive().addMember(group.toIdentifier(), Power.read())
    await handle.change(doc => {
      doc.text = "changed"
    })
    await repo.flush()
    const retained = retainedHeads(alice.keyhive, handle.url)

    await alice.backend
      .keyhive()
      .revokeMember(
        new Identifier(bob.signer.verifyingKey()),
        true,
        MemberedId.group(group)
      )
    expectRetains(retained, handle.doc(), decodeHeads(handle.heads()))
  })

  async function expectRelayAccess(document: DocKeyhive, key: Uint8Array) {
    await vi.waitFor(
      async () =>
        expect(
          (await document.accessFor(new Identifier(key)))?.toString()
        ).toBe(Power.relay().toString()),
      options
    )
  }

  it("grants Relay on a document created before keyhive knew the relay", async () => {
    const relay = await createPeer()
    const key = relay.signer.verifyingKey()
    const alice = await createPeer(undefined, { relays: [key] })
    const handle = await (await repoOf(alice)).create<Note>({ text: "kept" })

    await link(alice, relay)
    await expectRelayAccess(handle.keyhive(), key)
  }, 20000)

  it("grants Relay on existing documents to a relay added later", async () => {
    const [alice, relay] = [await createPeer(), await createPeer()]
    const handle = await (await repoOf(alice)).create<Note>({ text: "kept" })
    await link(alice, relay)

    alice.backend.addRelay(relay.signer.verifyingKey())
    await expectRelayAccess(handle.keyhive(), relay.signer.verifyingKey())
  }, 20000)

  /**
   * A relay that has Relay access to a document of alice's, knows it, and
   * keeps the document open as a server does.
   */
  async function relayWithDocument() {
    const relay = await createPeer()
    const key = relay.signer.verifyingKey()
    const alice = await createPeer(undefined, { relays: [key] })
    await link(alice, relay)
    const aliceRepo = await repoOf(alice)
    const handle = await aliceRepo.create<Note>({ text: "kept" })
    const doc = new DocumentId(parseAutomergeUrl(handle.url).binaryDocumentId)
    const access = vi.spyOn(relay.keyhive, "accessForDoc")
    await vi.waitFor(
      async () =>
        expect(
          (
            await relay.keyhive.accessForDoc(new Identifier(key), doc)
          )?.toString()
        ).toBe(Power.relay().toString()),
      options
    )
    const relayRepo = await repoOf(relay)
    const unsubscribe = relayRepo.query(handle.url).subscribe(() => {})
    cleanup.push(async () => unsubscribe())
    const id = sedimentreeId(parseAutomergeUrl(handle.url).binaryDocumentId)
    return { alice, aliceRepo, relay, relayRepo, handle, doc, key, id, access }
  }

  it("makes no decryption attempts at a replica with Relay access only", async () => {
    const { alice, aliceRepo, relay, handle, doc, id, access } =
      await relayWithDocument()
    const decrypt = vi.spyOn(relay.keyhive, "tryCausalDecrypt")
    await handle.change(note => {
      note.text = "changed"
    })
    await aliceRepo.flush()
    await vi.waitFor(
      () => expect(relay.backend.pendingCount(id)).toBeGreaterThanOrEqual(2),
      options
    )

    // A key rotation reaches the relay, which then either checks its access
    // or tries its pending records.
    const before = access.mock.calls.length
    await alice.backend
      .keyhive()
      .queue.run(() => alice.keyhive.forcePcsUpdate(doc))
    alice.backend.syncKeyhive()
    await vi.waitFor(
      () =>
        expect(
          access.mock.calls.length - before + decrypt.mock.calls.length
        ).toBeGreaterThan(0),
      options
    )
    expect(decrypt).not.toHaveBeenCalled()
  }, 20000)

  it("opens the records a relay holds once it is given Read", async () => {
    const { relayRepo, handle, key } = await relayWithDocument()

    await handle.keyhive().addMember(new Identifier(key), Power.read())

    const read = await relayRepo.find<Note>(handle.url)
    expect(read.doc()).toEqual({ text: "kept" })
  }, 20000)

  it("grants Relay again after a grant fails", async () => {
    const [alice, relay] = [await createPeer(), await createPeer()]
    const handle = await (await repoOf(alice)).create<Note>({ text: "kept" })
    await link(alice, relay)
    const error = new Error("storage failed")
    vi.spyOn(alice.keyhive, "addMemberToEach")
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
    const failure = vi.spyOn(log, "error").mockImplementation(() => {})
    cleanup.push(async () => failure.mockRestore())

    alice.backend.addRelay(relay.signer.verifyingKey())
    await expectRelayAccess(handle.keyhive(), relay.signer.verifyingKey())
    expect(failure).toHaveBeenCalledOnce()
  }, 20000)

  it("grants each document of a failed batch on its own", async () => {
    const [alice, relay] = [await createPeer(), await createPeer()]
    const repo = await repoOf(alice)
    const handles = [
      await repo.create<Note>({ text: "one" }),
      await repo.create<Note>({ text: "two" }),
    ]
    await link(alice, relay)
    vi.spyOn(alice.keyhive, "addMemberToEach").mockRejectedValueOnce(
      new Error("one document cannot be granted")
    )
    const failure = vi.spyOn(log, "error").mockImplementation(() => {})
    cleanup.push(async () => failure.mockRestore())

    alice.backend.addRelay(relay.signer.verifyingKey())
    for (const handle of handles) {
      await expectRelayAccess(handle.keyhive(), relay.signer.verifyingKey())
    }
    expect(failure).not.toHaveBeenCalled()
  }, 20000)
})
