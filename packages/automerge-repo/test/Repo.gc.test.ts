import { afterEach, describe, expect, it } from "vitest"
import { Repo } from "../src/Repo.js"
import { MemoryBackend } from "../src/sedimentree/memory/MemoryBackend.js"
import { BackendError } from "../src/sedimentree/backend.js"
import {
  generateAutomergeUrl,
  parseAutomergeUrl,
} from "../src/automerge/url.js"
import { handleState } from "../src/Handle.js"
import type { DocHandle } from "../src/types/DocHandle.js"
import type { AutomergeUrl } from "../src/automerge/url.js"
import type { DocumentId } from "../src/types.js"
import { flushGC, gcAvailable, waitForGC } from "./helpers/flushGC.js"
import { trackSessions } from "./helpers/sessionCounts.js"

const describeGC = gcAvailable ? describe : describe.skip

type TestDoc = { foo: string }

const repos: Repo[] = []
afterEach(async () => {
  await Promise.allSettled(repos.splice(0).map(r => r.shutdown()))
})

function setup(backend = new MemoryBackend()) {
  const sessions = trackSessions(backend)
  const repo = new Repo({ backend })
  repos.push(repo)
  return { backend, sessions, repo }
}

/** A missing document's URL and ID. */
function missing() {
  const url = generateAutomergeUrl()
  return { url, documentId: parseAutomergeUrl(url).documentId }
}

/**
 * End-to-end tests for the consumer-driven memory model: holding a handle
 * (or keeping a listener attached) keeps a document loaded; dropping every
 * reference lets the Repo release all of its per-document state.
 */
describeGC("Repo GC of dropped documents", () => {
  it.fails("collects a document once the consumer drops its handle", async () => {
    const { repo, sessions } = setup()
    let documentId!: DocumentId
    let probe!: WeakRef<object>
    let stateProbe!: WeakRef<object>

    // Scope the handle so the test frame doesn't pin it.
    await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "dropped" })
      documentId = handle.documentId
      probe = new WeakRef(handle)
      stateProbe = new WeakRef(handleState(handle))
    })()

    expect(await waitForGC(probe)).toBe(true)
    expect(await sessions.released(documentId)).toBe(true)
    expect(await waitForGC(stateProbe)).toBe(true)
  })

  it.fails("releases every one of many dropped documents", async () => {
    const { repo, sessions } = setup()
    const documentIds: DocumentId[] = []

    await (async () => {
      for (let i = 0; i < 200; i++) {
        const handle = await repo.create<{ count: number }>({ count: i })
        await handle.change(d => {
          d.count++
        })
        documentIds.push(handle.documentId)
      }
    })()

    expect(
      await waitForGC(
        () => documentIds.every(id => sessions.open(id) === 0),
        5000
      )
    ).toBe(true)
  }, 10_000)

  it.fails("collects a document once root and sub-handles are all dropped", async () => {
    const { repo, sessions } = setup()
    let documentId!: DocumentId
    let rootProbe!: WeakRef<object>
    let subProbe!: WeakRef<object>

    // Scope root and sub together, with listener churn on the sub, so the
    // whole cluster (root, subs, listener wiring) must collapse as a unit.
    await (async () => {
      const root = await repo.create<any>({ nested: { value: "dropped" } })
      documentId = root.documentId
      const sub = root.sub("nested", "value")
      const listener = () => {}
      sub.on("change", listener)
      sub.off("change", listener)
      rootProbe = new WeakRef(root)
      subProbe = new WeakRef(sub)
    })()

    expect(await waitForGC(rootProbe)).toBe(true)
    expect(await waitForGC(subProbe)).toBe(true)
    expect(await sessions.released(documentId)).toBe(true)
  })

  it("keeps a held document loaded after the consumer's removeAllListeners", async () => {
    const { repo, sessions } = setup()
    const handle = await repo.create<TestDoc>({ foo: "held" })
    handle.on("change", () => {})
    handle.removeAllListeners()

    await flushGC()

    expect(sessions.closed(handle.documentId)).toBe(0)
    expect(await repo.find<TestDoc>(handle.url)).toBe(handle)
  })

  it("keeps the whole document alive while only a sub-handle is held", async () => {
    const { repo, sessions } = setup()
    let sub!: DocHandle<any>
    let rootProbe!: WeakRef<object>

    await (async () => {
      const root = await repo.create<any>({ nested: { value: "kept" } })
      rootProbe = new WeakRef(root)
      sub = root.sub("nested", "value")
    })()

    await flushGC()

    // The sub-handle holds its root.
    expect(rootProbe.deref()).toBeDefined()
    expect(sessions.open(sub.documentId)).toBe(1)
    expect(sub.doc()).toBe("kept")
  })

  it.fails("re-loads a collected document from the backend on the next find()", async () => {
    const { backend, repo, sessions } = setup()
    let url!: AutomergeUrl
    let documentId!: DocumentId

    await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "persisted" })
      url = handle.url
      documentId = handle.documentId
    })()
    await repo.flush()

    expect(await sessions.released(documentId)).toBe(true)

    const fresh = await repo.find<TestDoc>(url)
    expect(fresh.doc()).toEqual({ foo: "persisted" })

    // The re-loaded document gets fresh storage wiring: a new change
    // persists and is seen by another repo on the same backend.
    await fresh.change(d => {
      d.foo = "persisted-again"
    })
    await repo.flush()
    const other = new Repo({ backend })
    repos.push(other)
    const reloaded = await other.find<TestDoc>(url)
    expect(reloaded.doc()).toEqual({ foo: "persisted-again" })
  })

  it.fails("a listener keeps the document rooted after the handle is dropped", async () => {
    const { repo, sessions } = setup()
    let url!: AutomergeUrl
    let documentId!: DocumentId
    const events: string[] = []

    await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "start" })
      url = handle.url
      documentId = handle.documentId
      handle.on("change", ({ doc }) => {
        if (doc) events.push(doc.foo)
      })
    })()

    // Negative assertion: the external listener roots the document even
    // though no handle is held anywhere.
    await flushGC()
    expect(sessions.closed(documentId)).toBe(0)

    // A re-find returns the same instance the listener was attached to, and
    // changes still reach it.
    let probe!: WeakRef<object>
    await (async () => {
      const again = await repo.find<TestDoc>(url)
      probe = new WeakRef(again)
      await again.change(d => {
        d.foo = "updated"
      })
      expect(events).toEqual(["updated"])

      // Removing the listener releases the root; dropping the handle then
      // lets the whole document go.
      again.removeAllListeners()
    })()

    expect(await waitForGC(probe)).toBe(true)
    expect(await sessions.released(documentId)).toBe(true)
  })

  it.fails("a once() listener keeps the document rooted until it fires", async () => {
    const { repo, sessions } = setup()
    let url!: AutomergeUrl
    let documentId!: DocumentId
    let fired = 0

    await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "start" })
      url = handle.url
      documentId = handle.documentId
      handle.once("change", () => void fired++)
    })()

    await flushGC()
    expect(sessions.closed(documentId)).toBe(0)

    await (async () => {
      await (
        await repo.find<TestDoc>(url)
      ).change(d => {
        d.foo = "fired"
      })
    })()
    expect(fired).toBe(1)
    expect(await sessions.released(documentId)).toBe(true)
  })

  it("delete releases a document a listener keeps", async () => {
    const { repo, sessions } = setup()
    let documentId!: DocumentId
    let probe!: WeakRef<object>

    await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "kept" })
      documentId = handle.documentId
      probe = new WeakRef(handle)
      handle.on("change", () => {})
    })()

    await flushGC()
    expect(probe.deref()).toBeDefined()

    await repo.delete(documentId)
    expect(await waitForGC(probe)).toBe(true)
    expect(sessions.closed(documentId)).toBe(1)
  })
})

describeGC("Repo GC of lookups for missing documents", () => {
  it.fails("releases a document find() did not find once the lookup settles", async () => {
    const { repo, sessions } = setup()
    const { url, documentId } = missing()

    expect(
      await repo.find(url).then(
        () => false,
        () => true
      )
    ).toBe(true)

    expect(await sessions.released(documentId)).toBe(true)
  })

  it.fails("releases a document a never-subscribed query() looked up once the query is dropped", async () => {
    const { repo, sessions } = setup()
    const { url, documentId } = missing()

    ;(() => {
      repo.query(url)
    })()

    expect(await sessions.released(documentId)).toBe(true)
  })

  it.fails("releases a document a query() did not find once it is unsubscribed", async () => {
    const { repo, sessions } = setup()
    const { url, documentId } = missing()

    await (async () => {
      const query = repo.query(url)
      await new Promise<void>(resolve => {
        const unsubscribe = query.subscribe(state => {
          if (state.status !== "unavailable") return
          queueMicrotask(unsubscribe)
          resolve()
        })
      })
    })()

    expect(await sessions.released(documentId)).toBe(true)
  })

  it.fails("a kept find() rejection does not keep the document loaded", async () => {
    const { repo, sessions } = setup()
    const { url, documentId } = missing()

    const error = await repo.find(url).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(error).toBeInstanceOf(Error)

    expect(await sessions.released(documentId)).toBe(true)
    void error
  })
})

describeGC("Repo GC cross-cutting pins", () => {
  it.fails("a repo.handles snapshot pins; dropping it releases the document", async () => {
    const { repo, sessions } = setup()
    let probe!: WeakRef<object>
    let documentId!: DocumentId
    let snapshot: Record<DocumentId, unknown> | undefined

    await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "bar" })
      documentId = handle.documentId
      probe = new WeakRef(handle)
    })()
    await repo.flush()
    // The snapshot Record strongly references the handle.
    snapshot = repo.handles

    await flushGC()
    expect(probe.deref()).toBeDefined()
    expect(snapshot[documentId]).toBeDefined()

    snapshot = undefined
    expect(await waitForGC(probe)).toBe(true)
    expect(await sessions.released(documentId)).toBe(true)
  })

  it("a dropped repo is collectable", async () => {
    const probe = await (async () => {
      const repo = new Repo({ backend: new MemoryBackend() })
      const handle = await repo.create<TestDoc>({ foo: "only copy" })
      await handle.change(d => {
        d.foo = "changed"
      })
      return new WeakRef(repo)
    })()
    expect(await waitForGC(probe, 2000)).toBe(true)
  })

  it("a dropped repo holding a document is collectable once shut down", async () => {
    const probe = await (async () => {
      const repo = new Repo({ backend: new MemoryBackend() })
      const handle = await repo.create<TestDoc>({ foo: "held" })
      handle.on("change", () => {})
      await repo.shutdown()
      return new WeakRef(repo)
    })()
    expect(await waitForGC(probe, 2000)).toBe(true)
  })
})

describeGC("Repo retention after a failed save", () => {
  /** A document whose second store failed, with every handle dropped. */
  async function failedSave() {
    let fail = false
    const backend = new MemoryBackend({
      beforeStore: () => {
        if (fail) throw new Error("storage unavailable")
      },
    })
    const { repo, sessions } = setup(backend)
    const { documentId, stateProbe } = await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "v1" })
      fail = true
      // Discard the rejection: a kept Error would hold the document.
      await handle
        .change(d => {
          d.foo = "v2"
        })
        .catch(() => {})
      return {
        documentId: handle.documentId,
        stateProbe: new WeakRef(handleState(handle)),
      }
    })()
    fail = false
    await flushGC()
    expect(stateProbe.deref()).toBeDefined()
    expect(sessions.closed(documentId)).toBe(0)
    return { repo, sessions, documentId, stateProbe }
  }

  it("delete releases a document kept after a failed save", async () => {
    const { repo, sessions, documentId, stateProbe } = await failedSave()
    await repo.delete(documentId)
    expect(await waitForGC(stateProbe, 2000)).toBe(true)
    expect(sessions.closed(documentId)).toBe(1)
  })

  it("shutdown releases a document kept after a failed save", async () => {
    const { repo, stateProbe } = await failedSave()
    await repo.shutdown()
    expect(await waitForGC(stateProbe, 2000)).toBe(true)
  })

  it.fails("saves later changes once a retryable store failure clears", async () => {
    let fail = false
    const backend = new MemoryBackend({
      beforeStore: () => {
        if (fail) throw new BackendError("store", "io", "storage busy", true)
      },
    })
    const { repo } = setup(backend)
    const handle = await repo.create<TestDoc>({ foo: "v1" })
    fail = true
    await expect(
      handle.change(d => {
        d.foo = "v2"
      })
    ).rejects.toThrow("storage busy")
    fail = false

    await handle.change(d => {
      d.foo = "v3"
    })
    await repo.flush()

    const other = new Repo({ backend })
    repos.push(other)
    expect((await other.find<TestDoc>(handle.url)).doc()).toEqual({
      foo: "v3",
    })
  })
})

describeGC("Repo release when closing a session fails", () => {
  it.fails("find() after a failed close does not open a second session", async () => {
    const backend = new MemoryBackend()
    const open = backend.open.bind(backend)
    let failNextClose = true
    backend.open = id => {
      const session = open(id)
      const close = session.close.bind(session)
      session.close = async () => {
        if (!failNextClose) return close()
        failNextClose = false
        throw new Error("close failed")
      }
      return session
    }
    const { repo, sessions } = setup(backend)
    let url!: AutomergeUrl
    let documentId!: DocumentId

    await (async () => {
      const handle = await repo.create<TestDoc>({ foo: "v1" })
      url = handle.url
      documentId = handle.documentId
    })()
    await repo.flush()

    expect(await waitForGC(() => sessions.closing(documentId) > 0)).toBe(true)

    const again = await repo.find<TestDoc>(url)
    expect(again.doc()).toEqual({ foo: "v1" })
    expect(sessions.open(documentId)).toBe(1)
  })
})

describeGC("Repo retention under churn", () => {
  it.fails("listener churn across many documents leaves nothing rooted", async () => {
    const { repo, sessions } = setup()
    const probes: WeakRef<object>[] = []
    const documentIds: DocumentId[] = []

    await (async () => {
      for (let i = 0; i < 200; i++) {
        const handle = await repo.create<{ count: number }>({ count: i })
        probes.push(new WeakRef(handle))
        documentIds.push(handle.documentId)
        const listener = () => {}
        handle.on("change", listener)
        handle.on("heads-changed", listener)
        handle.off("change", listener)
        handle.removeAllListeners()
      }
    })()

    expect(
      await waitForGC(() => probes.every(p => p.deref() === undefined), 5000)
    ).toBe(true)
    expect(
      await waitForGC(() => documentIds.every(id => sessions.open(id) === 0))
    ).toBe(true)
  }, 10_000)

  it.fails("held listeners root all documents until removed", async () => {
    const { repo, sessions } = setup()
    const probes: WeakRef<object>[] = []
    const documentIds: DocumentId[] = []

    await (async () => {
      for (let i = 0; i < 50; i++) {
        const handle = await repo.create<{ count: number }>({ count: i })
        probes.push(new WeakRef(handle))
        documentIds.push(handle.documentId)
        handle.on("change", () => {})
      }
    })()

    // Rooted: a best-effort GC collects none of them.
    await flushGC()
    expect(probes.filter(p => p.deref() !== undefined)).toHaveLength(50)

    // Release the roots through the repo's own snapshot, scoped so the
    // snapshot itself doesn't pin anything afterwards.
    ;(() => {
      for (const handle of Object.values(repo.handles)) {
        handle.removeAllListeners()
      }
    })()

    expect(
      await waitForGC(() => probes.every(p => p.deref() === undefined), 5000)
    ).toBe(true)
    expect(
      await waitForGC(() => documentIds.every(id => sessions.open(id) === 0))
    ).toBe(true)
  }, 10_000)

  it.fails("a re-rooted document survives dropping the handle again", async () => {
    const { repo, sessions } = setup()
    let url!: AutomergeUrl
    let documentId!: DocumentId

    await (async () => {
      const handle = await repo.create<{ count: number }>({ count: 1 })
      url = handle.url
      documentId = handle.documentId
      const listener = () => {}
      handle.on("change", listener)
      handle.off("change", listener)
      // Re-acquire after a full release, then drop the handle.
      handle.on("change", listener)
    })()

    // Still rooted by the re-acquired listener.
    await flushGC()
    expect(sessions.closed(documentId)).toBe(0)

    // Releasing through a re-found handle un-roots it for good.
    let probe!: WeakRef<object>
    await (async () => {
      const again = await repo.find<{ count: number }>(url)
      probe = new WeakRef(again)
      again.removeAllListeners()
    })()

    expect(await waitForGC(probe)).toBe(true)
    expect(await sessions.released(documentId)).toBe(true)
  })
})
