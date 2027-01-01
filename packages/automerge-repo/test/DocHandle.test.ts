import { next as A } from "@automerge/automerge"
import assert from "assert"
import { describe, expect, it, vi } from "vitest"
import { encodeHeads } from "../src/DocumentId.js"
import {
  generateAutomergeUrl,
  parseAutomergeUrl,
} from "../src/automerge/url.js"
import { eventPromise } from "./helpers/eventPromise.js"
import { DocHandle, DocHandleChangePayload } from "../src/index.js"
import type { DocumentState } from "../src/DocumentState.js"
import { createTestDocument } from "./helpers/testHandle.js"
import type { PeerId } from "../src/types.js"
import { TestDoc } from "./types.js"

describe("DocHandle", () => {
  const TEST_ID = parseAutomergeUrl(generateAutomergeUrl()).documentId

  const states = new WeakMap<DocHandle<any>, DocumentState>()
  const setup = (options?: any) => {
    const { quick: _quick, documentId, doc, ...rest } = options ?? {}
    const { state, handle: root } = createTestDocument<TestDoc>(
      documentId ?? TEST_ID,
      doc
    )
    const handle = Object.keys(rest).length
      ? (new state.Handle(state, rest) as DocHandle<TestDoc>)
      : root
    states.set(handle, state)
    return handle
  }
  /** Inbound (storage/peer) data path: mutate the DocumentState directly. */
  const update = (
    handle: DocHandle<TestDoc>,
    fn: (doc: A.Doc<TestDoc>) => A.Doc<TestDoc>
  ) => states.get(handle)!.applyMutation(fn, { incoming: true })

  it("should take the UUID passed into it", () => {
    const handle = setup({ quick: true })
    assert.equal(handle.documentId, TEST_ID)
  })

  it("shares document-owned remote sync info across root and sub-handles", () => {
    const { state, handle } = createTestDocument<TestDoc>(TEST_ID)
    const peer = "peer" as PeerId
    const heads = A.getHeads(A.from({ count: 1 }))
    state.recordRemoteHeads(peer, heads)
    expect(handle.getSyncInfo(peer)?.lastHeads).toEqual(encodeHeads(heads))
    expect(handle.sub("foo").getSyncInfo(peer)).toEqual(
      handle.getSyncInfo(peer)
    )
  })

  /** HISTORY TRAVERSAL
   * This API is relatively alpha-ish but we're already
   * doing things in our own apps that are fairly ambitious
   * by routing around to a lower-level API.
   * This is an attempt to wrap up the existing practice
   * in a slightly more supportable set of APIs but should be
   * considered provisional: expect further improvements.
   */

  it("survives a no-op change followed by a real change", async () => {
    // Regression: `applyMutation` previously skipped adopting the
    // post-mutator snapshot when heads were unchanged, leaving the
    // next mutation to run against a now-outdated reference (Automerge
    // throws "Attempting to change an outdated document").
    const handle = setup()
    await handle.change(() => {
      /* no-op */
    })
    await handle.change(d => (d.foo = "bar"))
    assert.equal(handle.doc().foo, "bar")
  })

  it("should return an empty doc initially", () => {
    const handle = setup()
    const doc = handle.doc()
    assert.deepEqual(doc, {})
  })

  it("should return data after inbound data arrives", async () => {
    const handle = setup()
    await update(handle, doc => A.change(doc, d => (d.foo = "bar")))
    assert.equal(handle.doc().foo, "bar")
  })

  it("should return the heads when requested", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "bar"))

    const heads = encodeHeads(A.getHeads(handle.doc()))
    assert.notDeepEqual(handle.heads(), [])
    assert.deepEqual(heads, handle.heads())
  })

  it("should return the history when requested", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "bar"))
    await handle.change(d => (d.foo = "baz"))
    assert.equal(handle.isReady(), true)

    assert.deepEqual(handle.history().length, 2)
  })

  it("should return a commit from the history", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "zero"))
    await handle.change(d => (d.foo = "one"))
    await handle.change(d => (d.foo = "two"))
    await handle.change(d => (d.foo = "three"))
    assert.equal(handle.isReady(), true)

    const history = handle.history()
    const viewHandle = handle.view(history[1])
    assert.deepEqual(viewHandle.doc(), { foo: "one" })
  })

  it("should support fixed heads from construction", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "zero"))
    await handle.change(d => (d.foo = "one"))

    const history = handle.history()
    const viewHandle = setup({
      quick: true,
      doc: A.clone(handle.doc()!),
      heads: history[0],
    })

    assert.deepEqual(viewHandle.doc(), { foo: "zero" })
  })

  it("should prevent changes on fixed-heads handles", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "zero"))
    const viewHandle = handle.view(handle.heads()!)

    assert.throws(() => viewHandle.change(d => (d.foo = "one")))
    assert.throws(() =>
      viewHandle.changeAt(handle.heads()!, d => (d.foo = "one"))
    )
    assert.throws(() => viewHandle.merge(handle))
  })

  it("should return fixed heads from heads()", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "zero"))
    const originalHeads = handle.heads()!

    await handle.change(d => (d.foo = "one"))
    const viewHandle = handle.view(originalHeads)

    assert.deepEqual(viewHandle.heads(), originalHeads)
    assert.notDeepEqual(viewHandle.heads(), handle.heads())
  })

  it("should return diffs", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "zero"))
    await handle.change(d => (d.foo = "one"))
    await handle.change(d => (d.foo = "two"))
    await handle.change(d => (d.foo = "three"))
    assert.equal(handle.isReady(), true)

    const history = handle.history()
    const patches = handle.diff(history[1])
    assert.deepEqual(patches, [
      { action: "put", path: ["foo"], value: "" },
      { action: "splice", path: ["foo", 0], value: "one" },
    ])
  })

  it("should support arbitrary diffs too", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "zero"))
    await handle.change(d => (d.foo = "one"))
    await handle.change(d => (d.foo = "two"))
    await handle.change(d => (d.foo = "three"))
    assert.equal(handle.isReady(), true)

    const history = handle.history()
    const patches = handle.diff(history[1], history[3])
    assert.deepEqual(patches, [
      { action: "put", path: ["foo"], value: "" },
      { action: "splice", path: ["foo", 0], value: "three" },
    ])
    const backPatches = handle.diff(history[3], history[1])
    assert.deepEqual(backPatches, [
      { action: "put", path: ["foo"], value: "" },
      { action: "splice", path: ["foo", 0], value: "one" },
    ])
  })

  it("should support diffing against another handle", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "zero"))
    const viewHandle = handle.view(handle.heads()!)

    await handle.change(d => (d.foo = "one"))

    const patches = viewHandle.diff(handle)
    assert.deepEqual(patches, [
      { action: "put", path: ["foo"], value: "" },
      { action: "splice", path: ["foo", 0], value: "one" },
    ])
  })

  it("should return diff paths relative to a sub-handle's scope", async () => {
    const handle = setup()
    await handle.change(d => (d.nested = { items: ["a"] }))
    const before = handle.heads()!
    await handle.change(d => d.nested.items.push("b"))

    // A sub-handle scoped at `nested` reports the change to `items` with a
    // path relative to itself (`["items", 1]`, not `["nested", "items", 1]`).
    const sub = handle.sub("nested") as unknown as DocHandle<{
      items: string[]
    }>
    const patches = sub.diff(before, handle.heads()!)
    assert.ok(patches.length > 0)
    // Every path is re-rooted at the sub-handle: it starts at `items`, not
    // the absolute `nested.items`.
    for (const p of patches) assert.equal(p.path[0], "items")
    assert.ok(
      patches.some(p => p.path.length === 2 && p.path[1] === 1),
      "expected an insert at the relative path ['items', 1]"
    )
  })

  describe("diffing against a handle of a forked document", () => {
    const fork = async () => {
      const original = setup()
      await original.change(d => (d.foo = "zero"))
      const forked = setup({
        documentId: parseAutomergeUrl(generateAutomergeUrl()).documentId,
        doc: A.clone(original.fullDoc()),
      })
      await forked.change(d => (d.foo = "one"))
      return { original, forked }
    }
    const expected = [
      { action: "put", path: ["foo"], value: "" },
      { action: "splice", path: ["foo", 0], value: "one" },
    ]

    it("diffs against the fork's root handle", async () => {
      const { original, forked } = await fork()
      assert.deepEqual(original.diff(forked), expected)
    })

    it("diffs against a sub-handle of the fork using its whole document", async () => {
      const { original, forked } = await fork()
      const sub = forked.sub("foo") as unknown as DocHandle<TestDoc>
      assert.deepEqual(original.diff(sub), expected)
    })
  })

  // TODO: alexg -- should i remove this test? should this fail or no?
  it.skip("should fail diffing against unrelated handles", async () => {
    const handle1 = setup()
    const handle2 = setup()

    await handle1.change(d => (d.foo = "zero"))
    await handle2.change(d => (d.foo = "one"))

    assert.throws(() => handle1.diff(handle2))
  })

  it("should return empty heads for a fresh handle", () => {
    const handle = setup()
    assert.deepEqual(handle.heads(), [])
  })

  it("should emit a change message when changes happen", async () => {
    const handle = setup()

    const p = new Promise<DocHandleChangePayload<TestDoc>>(resolve =>
      handle.once("change", d => resolve(d))
    )

    await handle.change(doc => {
      doc.foo = "bar"
    })

    const doc = handle.doc()
    assert.equal(doc?.foo, "bar")

    const changePayload = await p
    assert.deepStrictEqual(changePayload.doc, doc)
    assert.deepStrictEqual(changePayload.handle, handle)
  })

  it("should not emit a change message if inbound data changes nothing", () =>
    new Promise<void>((done, reject) => {
      const handle = setup()
      handle.once("change", () => {
        reject(new Error("shouldn't have changed"))
      })
      update(handle, d => {
        queueMicrotask(done)
        return d
      }).catch(reject)
    }))

  it("off(event, fn) removes a once() listener by the original function", async () => {
    const handle = setup()
    const listener = vi.fn()

    handle.once("change", listener)
    expect(handle.listenerCount("change")).toBe(1)

    handle.off("change", listener)
    expect(handle.listenerCount("change")).toBe(0)

    await handle.change(doc => {
      doc.foo = "bar"
    })
    expect(listener).not.toHaveBeenCalled()
  })

  it("should update the internal doc prior to emitting the change message", async () => {
    const handle = setup()

    const p = new Promise<void>(resolve =>
      handle.once("change", ({ handle, doc }) => {
        assert.equal(handle.doc()?.foo, doc.foo)
        resolve()
      })
    )

    await handle.change(doc => {
      doc.foo = "baz"
    })

    return p
  })

  it("should emit distinct change messages when consecutive changes happen", async () => {
    const handle = setup()

    let calls = 0
    const p = new Promise(resolve =>
      handle.on("change", async ({ doc: d }) => {
        if (calls === 0) {
          assert.equal(d.foo, "bar")
          calls++
          return
        }
        assert.equal(d.foo, "baz")
        resolve(d)
      })
    )

    await handle.change(doc => {
      doc.foo = "bar"
    })

    await handle.change(doc => {
      doc.foo = "baz"
    })

    const doc = handle.doc()
    assert.equal(doc?.foo, "baz")

    return p
  })

  it("should not emit a patch message if no change happens", () =>
    new Promise<void>((done, reject) => {
      const handle = setup()
      handle.on("change", () => {
        reject(new Error("shouldn't have changed"))
      })
      handle
        .change(_doc => {
          // do nothing
          queueMicrotask(done)
        })
        .catch(reject)
    }))

  it("should emit a heads-changed event when inbound data arrives", async () => {
    const handle = setup()
    const p = eventPromise(handle, "heads-changed")
    await update(handle, doc => A.change(doc, d => (d.foo = "bar")))
    await p
    assert.equal(handle.doc().foo, "bar")
  })

  it("should allow changing at old heads", async () => {
    const handle = setup()

    await handle.change(doc => {
      doc.foo = "bar"
    })

    const headsBefore = handle.heads()!

    await handle.change(doc => {
      doc.foo = "rab"
    })

    let wasBar = false
    let newHeads = await handle.changeAt(headsBefore, doc => {
      wasBar = doc.foo === "bar"
      doc.foo = "baz"
    })
    assert(newHeads && newHeads.length > 0, "should have new heads")

    assert(wasBar, "foo should have been bar as we changed at the old heads")
  })

  it("should merge another handle", async () => {
    const handle1 = setup()
    await update(handle1, () => A.from<TestDoc>({ foo: "one" }))

    const OTHER_ID = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const handle2 = setup({ documentId: OTHER_ID })
    await update(handle2, () => A.from<TestDoc>({ foo: "two" }))

    await handle1.merge(handle2)
    // After merge, handle1 should have data from both
    assert.ok(handle1.doc())
  })

  it("should cache view handles based on heads", async () => {
    // Create and setup a document with some data
    const handle = setup()
    await handle.change(doc => {
      doc.foo = "Hello"
    })
    const heads1 = handle.heads()

    // Make another change to get a different set of heads
    await handle.change(doc => {
      doc.foo = "Hello, World!"
    })

    // Create a view at the first set of heads
    const view1 = handle.view(heads1)

    // Request the same view again
    const view2 = handle.view(heads1)

    // Verify we got the same handle instance back (cached version)
    expect(view1).toBe(view2)

    // Verify the contents are correct
    expect(view1.doc().foo).toBe("Hello")

    // Test with a different set of heads
    const view3 = handle.view(handle.heads())
    expect(view3).not.toBe(view1)
    expect(view3.doc().foo).toBe("Hello, World!")
  })

  it.skip("should improve performance when requesting the same view multiple times", async () => {
    // Create and setup a document with some data
    const handle = setup()
    await handle.change(doc => {
      doc.foo = "Hello"
    })
    const heads = handle.heads()

    // First, measure time without cache (first access)
    const startTimeNoCached = performance.now()
    const firstView = handle.view(heads)
    const endTimeNoCached = performance.now()

    // Now measure with cache (subsequent accesses)
    const startTimeCached = performance.now()
    for (let i = 0; i < 100; i++) {
      handle.view(heads)
    }
    const endTimeCached = performance.now()

    // Assert that all views are the same instance
    for (let i = 0; i < 10; i++) {
      expect(handle.view(heads)).toBe(firstView)
    }

    // Calculate average times
    const timeForFirstAccess = endTimeNoCached - startTimeNoCached
    const timeForCachedAccesses = (endTimeCached - startTimeCached) / 100

    console.log(`Time for first view (no cache): ${timeForFirstAccess}ms`)
    console.log(`Average time per cached view: ${timeForCachedAccesses}ms`)

    // Cached access should be significantly faster
    expect(timeForCachedAccesses).toBeLessThan(timeForFirstAccess / 10)
  })

  describe("hasHeads", () => {
    it("is true for current and past heads", async () => {
      const handle = setup()
      await handle.change(d => (d.foo = "one"))
      await handle.change(d => (d.foo = "two"))
      expect(handle.hasHeads(handle.heads())).toBe(true)
      for (const heads of handle.history()) {
        expect(handle.hasHeads(heads)).toBe(true)
      }
    })

    it("is false for unknown heads", async () => {
      const handle = setup()
      await handle.change(d => (d.foo = "one"))
      const other = encodeHeads(A.getHeads(A.from({ foo: "other" })))
      expect(handle.hasHeads(other)).toBe(false)
      expect(handle.hasHeads([...handle.heads(), ...other] as any)).toBe(false)
    })

    it("only counts history up to a view's fixed heads", async () => {
      const handle = setup()
      await handle.change(d => (d.foo = "one"))
      const pinned = handle.heads()
      await handle.change(d => (d.foo = "two"))
      const later = handle.heads()
      const view = handle.view(pinned)
      expect(view.hasHeads(pinned)).toBe(true)
      expect(view.hasHeads(later)).toBe(false)
      expect(handle.view(later).hasHeads(pinned)).toBe(true)
    })

    it("is false for heads concurrent with a view's fixed heads", async () => {
      const handle = setup()
      await handle.change(d => (d.foo = "base"))
      const fork = A.change(A.clone(handle.doc()), d => (d.bar = "fork"))
      await handle.change(d => (d.foo = "local"))
      const pinned = handle.heads()
      await update(handle, doc => A.merge(doc, fork))
      const forkHeads = encodeHeads(A.getHeads(fork))
      expect(handle.hasHeads(forkHeads)).toBe(true)
      expect(handle.view(pinned).hasHeads(forkHeads)).toBe(false)
    })

    it("ignores path scoping", async () => {
      const handle = setup()
      await handle.change(d => (d.foo = "one"))
      const heads = handle.heads()
      await handle.change(d => (d.bar = "two"))
      expect(handle.sub("foo").hasHeads(heads)).toBe(true)
      expect(handle.sub("bar").hasHeads(handle.heads())).toBe(true)
    })
  })

  describe("isReadOnly", () => {
    it("should return false for a regular document handle", () => {
      const handle = setup()
      expect(handle.isReadOnly()).toBe(false)
    })

    it("should return false for a newly created document handle", () => {
      const handle = setup({ quick: true })
      expect(handle.isReadOnly()).toBe(false)
    })

    it("should return true for a view handle with fixed heads", async () => {
      const handle = setup()
      await handle.change(doc => {
        doc.foo = "test"
      })

      const heads = handle.heads()
      const viewHandle = handle.view(heads)

      expect(viewHandle.isReadOnly()).toBe(true)
    })

    it("should return true for a handle constructed with fixed heads", async () => {
      const handle = setup()
      await handle.change(doc => {
        doc.foo = "test"
      })

      const heads = handle.heads()
      const fixedHeadsHandle = setup({
        quick: true,
        doc: A.clone(handle.doc()!),
        heads,
      })

      expect(fixedHeadsHandle.isReadOnly()).toBe(true)
    })

    it("should return false after regular changes", async () => {
      const handle = setup()

      // Initially not read-only
      expect(handle.isReadOnly()).toBe(false)

      // Make a change
      await handle.change(doc => {
        doc.foo = "changed"
      })

      // Still not read-only
      expect(handle.isReadOnly()).toBe(false)
    })
  })

  it("should continue to function after recovering from an exception in change", async () => {
    const handle = setup()

    // throw an error in the change handler, but catch it
    let expectedErr = new Error("Argh!")
    let err: Error | null = null
    try {
      await handle.change(doc => {
        doc.foo = "bar"
        throw expectedErr
      })
    } catch (e) {
      err = e
    }
    assert.equal(err, expectedErr, "should have thrown the error")

    // Future changes should still work
    await handle.change(doc => {
      doc.foo = "baz"
    })
    assert.equal(handle.doc()?.foo, "baz", "should have changed foo to baz")
  })

  describe("state observation", () => {
    it("reports ready by default", () => {
      const handle = setup()
      assert.equal(handle.isReady(), true)
      assert.equal(handle.isDeleted(), false)
    })

    it("flips to deleted when delete() is called", () => {
      const handle = setup()
      handle.delete()
      assert.equal(handle.isReady(), false)
      assert.equal(handle.isDeleted(), true)
    })

    it("user delete listener observes deleted state", async () => {
      const handle = setup()
      const seenDeleted = new Promise<boolean>(resolve => {
        handle.once("delete", ({ handle: h }) => resolve(h.isDeleted()))
      })
      handle.delete()
      assert.equal(await seenDeleted, true)
    })

    it("does not expose removed v1 or internal methods", () => {
      const handle = setup()
      for (const name of [
        "state",
        "isUnavailable",
        "inState",
        "whenReady",
        "getRemoteHeads",
        "isUnloaded",
        "begin",
        "doneLoading",
        "unavailable",
        "request",
        "unload",
        "reload",
        "metadata",
        "update",
        "_handleRetainerSize",
        "_trieNodeCount",
        "_receiveInboundEphemeral",
        "_docAt",
      ]) {
        assert.equal(name in handle, false)
      }
    })

    it("getSyncInfo reads remote heads recorded by DocumentState", () => {
      const { state, handle } = createTestDocument<TestDoc>(TEST_ID)
      state.recordRemoteHeads("peer-1" as PeerId, ["abcd"])
      expect(handle.getSyncInfo("peer-1" as PeerId)).toMatchObject({
        lastHeads: encodeHeads(["abcd"]),
        lastSyncTimestamp: expect.any(Number),
      })
      assert.equal(handle.getSyncInfo("peer-2" as PeerId), undefined)
    })

    it("view handles share DocumentState sync info", async () => {
      const { state, handle } = createTestDocument<TestDoc>(TEST_ID)
      state.recordRemoteHeads("peer-1" as PeerId, ["abcd"])
      await state.applyMutation((d: A.Doc<TestDoc>) =>
        A.change(d, x => (x.foo = "bar"))
      )
      const view = handle.view(handle.heads())
      assert.deepEqual(
        view.getSyncInfo("peer-1" as PeerId),
        handle.getSyncInfo("peer-1" as PeerId)
      )
    })
  })

  it("should continue to function after recovering from an exception in changeAt", async () => {
    const handle = setup()
    await handle.change(d => (d.foo = "bar"))

    const heads = handle.heads()!
    await handle.change(d => (d.foo = "qux"))

    // throw an error in the change handler, but catch it
    let expectedErr = new Error("Argh!")
    let err: Error | null = null
    try {
      await handle.changeAt(heads, doc => {
        doc.foo = "bar"
        throw expectedErr
      })
    } catch (e) {
      err = e
    }
    assert.equal(err, expectedErr, "should have thrown the error")

    // Future changes should still work
    const newHeads = await handle.changeAt(heads, doc => {
      doc.foo = "baz"
    })
    assert.ok(newHeads, "should have new heads")
    const viewDoc = A.view(handle.doc(), A.getHeads(handle.doc()))
    assert.ok(viewDoc)
  })

  describe("patchInfo.source", () => {
    it("reports the Automerge operation for change, changeAt, remove and merge", async () => {
      const handle = setup()
      const sources: A.PatchSource[] = []
      const subSources: A.PatchSource[] = []

      handle.on("change", ({ patchInfo }) => sources.push(patchInfo.source))
      handle
        .sub("foo")
        .on("change", ({ patchInfo }) => subSources.push(patchInfo.source))

      await handle.change(d => {
        d.foo = "one"
      })
      const heads = handle.heads()
      await handle.change(d => {
        d.foo = "two"
      })
      await handle.changeAt(heads, d => {
        d.foo = "branch"
      })
      await handle.sub("foo").remove()

      const other = setup({
        documentId: parseAutomergeUrl(generateAutomergeUrl()).documentId,
      })
      await other.change(d => {
        d.foo = "merged"
      })
      await handle.merge(other)

      expect(sources).toEqual([
        "change",
        "change",
        "changeAt",
        "change",
        "merge",
      ])
      expect(subSources).toEqual([
        "change",
        "change",
        "changeAt",
        "change",
        "merge",
      ])
    })
  })
})
