import { describe, expect, it } from "vitest"
import { Repo } from "@automerge/automerge-repo"
import type { AnyDocumentId, DocHandle } from "@automerge/automerge-repo"
import { wrapperCache } from "../src/useDocHandle"
import { wrapPromise } from "../src/wrapPromise"
import {
  flushGC,
  gcAvailable,
  waitForGC,
} from "../../automerge-repo/src/helpers/tests/flushGC.js"

const itGC = gcAvailable ? it : it.skip

describe("wrapperCache lifetime", () => {
  const cache = wrapperCache(new Repo())
  const id = (s: string) => s as AnyDocumentId
  const fakeHandle = () => ({ isDeleted: () => false }) as DocHandle<unknown>

  it("shares one wrapper per id while the find is in flight", () => {
    const wrapper = wrapPromise(
      new Promise<DocHandle<unknown>>(() => {}) // never settles
    )
    cache.set(id("pending-doc"), wrapper)
    expect(cache.get(id("pending-doc"))).toBe(wrapper)
    cache.delete(id("pending-doc"))
  })

  itGC(
    "holds an in-flight wrapper strongly even with no other references",
    async () => {
      let probe!: WeakRef<object>
      ;(() => {
        const wrapper = wrapPromise(new Promise<DocHandle<unknown>>(() => {}))
        probe = new WeakRef(wrapper)
        cache.set(id("inflight-doc"), wrapper)
      })()

      await flushGC()
      expect(probe.deref()).toBeDefined()
      expect(cache.has(id("inflight-doc"))).toBe(true)
      cache.delete(id("inflight-doc"))
    }
  )

  // A named helper so no test-frame register can keep the wrapper alive.
  async function makeSettledWrapper(
    docId: AnyDocumentId
  ): Promise<WeakRef<object>> {
    const wrapper = wrapPromise(Promise.resolve(fakeHandle()))
    cache.set(docId, wrapper)
    await wrapper.promise
    return new WeakRef(wrapper)
  }

  itGC("releases a settled wrapper once nothing references it", async () => {
    const probe = await makeSettledWrapper(id("settled-doc"))

    expect(await waitForGC(probe)).toBe(true)
    expect(cache.has(id("settled-doc"))).toBe(false)
  })

  itGC(
    "keeps serving a settled wrapper while something references it",
    async () => {
      const wrapper = wrapPromise(Promise.resolve(fakeHandle()))
      cache.set(id("held-doc"), wrapper)
      await wrapper.promise

      await flushGC()
      expect(cache.get(id("held-doc"))).toBe(wrapper)
      cache.delete(id("held-doc"))
    }
  )

  it("stops serving a wrapper whose document was deleted", async () => {
    const repo = new Repo()
    const handle = repo.create()
    const wrapper = wrapPromise(Promise.resolve(handle))
    wrapperCache(repo).set(handle.url, wrapper)
    await wrapper.promise
    expect(wrapperCache(repo).get(handle.url)).toBe(wrapper)

    repo.delete(handle.url)
    expect(wrapperCache(repo).get(handle.url)).toBeUndefined()
  })

  it("keeps a separate cache per repo", () => {
    const wrapper = wrapPromise(new Promise<DocHandle<unknown>>(() => {}))
    const repo = new Repo()
    wrapperCache(repo).set(id("shared-doc"), wrapper)
    expect(wrapperCache(repo).get(id("shared-doc"))).toBe(wrapper)
    expect(wrapperCache(new Repo()).get(id("shared-doc"))).toBeUndefined()
  })
})
