import { next as A } from "@automerge/automerge"
import { describe, expect, it, vi } from "vitest"
import {
  queryAtHeads,
  queryMapped,
  stateError,
  waitUntilReady,
  type QueryState,
} from "../src/DocumentQuery.js"
import { toProgress } from "../src/DocumentProgress.js"
import { encodeHeads } from "../src/DocumentId.js"
import type { DocumentId, UrlHeads } from "../src/types.js"
import type { DocHandle } from "../src/types/DocHandle.js"
import { applyInbound, createTestQuery } from "./helpers/testHandle.js"

const docId = "test-doc-id" as DocumentId

async function readyQuery<T>(value: T) {
  const test = createTestQuery<T>(docId)
  await applyInbound(test.handle, () => A.from(value as any) as A.Doc<T>)
  test.query.ready()
  return test
}

describe("RootQuery", () => {
  it("starts loading and exposes only the observable surface", () => {
    const { query } = createTestQuery(docId)
    expect(query.state()).toEqual({ status: "loading" })
    expect(query.documentId).toBe(docId)
    expect("whenReady" in query).toBe(false)
  })

  it("moves from loading through unavailable to ready", () => {
    const { query, handle } = createTestQuery(docId)
    const states: string[] = []
    query.subscribe(state => states.push(state.status))
    query.unavailable()
    query.ready()
    expect(states).toEqual(["loading", "unavailable", "ready"])
    expect(query.state()).toEqual({ status: "ready", handle })
  })

  it("does not leave ready for unavailable", async () => {
    const { query } = await readyQuery({ count: 1 })
    query.unavailable()
    expect(query.state().status).toBe("ready")
  })

  it.each([
    [
      "deleted",
      (q: ReturnType<typeof createTestQuery>["query"]) => q.deleted(),
    ],
    [
      "failed",
      (q: ReturnType<typeof createTestQuery>["query"]) => q.fail(new Error()),
    ],
  ] as const)("%s is terminal", (expected, settle) => {
    const { query } = createTestQuery(docId)
    settle(query)
    query.ready()
    query.unavailable()
    query.deleted()
    query.fail(new Error("later"))
    expect(query.state().status).toBe(expected)
    expect(query.terminal).toBe(true)
  })

  it("does not notify for repeated states", () => {
    const { query } = createTestQuery(docId)
    const callback = vi.fn()
    query.subscribe(callback)
    query.unavailable()
    query.unavailable()
    expect(callback).toHaveBeenCalledTimes(2)
  })

  it("isolates throwing and rejecting subscribers", async () => {
    const { query, handle } = createTestQuery(docId)
    const later = vi.fn()
    query.subscribe(() => {
      throw new Error("sync")
    })
    query.subscribe(async () => {
      throw new Error("async")
    })
    query.subscribe(later)
    const waiting = waitUntilReady(query)
    query.ready()
    expect(later).toHaveBeenCalledTimes(2)
    await expect(waiting).resolves.toBe(handle)
  })

  it("delivers the current state synchronously on subscribe", async () => {
    const { query, handle } = await readyQuery({ count: 1 })
    const callback = vi.fn()
    query.subscribe(callback)
    expect(callback).toHaveBeenCalledExactlyOnceWith({
      status: "ready",
      handle,
    })
  })

  it("derived queries deliver their current state on subscribe", async () => {
    const test = await readyQuery({ items: ["a"] })
    const { query, handle } = test
    const future = A.change(A.clone(handle.fullDoc()), d => {
      d.items.push("b")
    })
    const atHeads = vi.fn()
    atHeadsOf(
      test,
      encodeHeads(A.getHeads(future)) as UrlHeads
    ).query.subscribe(atHeads)
    expect(atHeads).toHaveBeenCalledExactlyOnceWith({ status: "loading" })
    const atPath = vi.fn()
    queryMapped(query, h => h.sub("items") as any).subscribe(atPath)
    expect(atPath).toHaveBeenCalledOnce()
    expect(atPath.mock.calls[0][0].handle.doc()).toEqual(["a"])
  })

  it("unsubscribes", () => {
    const { query } = createTestQuery(docId)
    const callback = vi.fn()
    query.subscribe(callback)()
    query.ready()
    expect(callback).toHaveBeenCalledExactlyOnceWith({ status: "loading" })
  })
})

describe("waitUntilReady", () => {
  it("resolves immediately when ready", async () => {
    const { query, handle } = await readyQuery({ count: 1 })
    await expect(waitUntilReady(query)).resolves.toBe(handle)
  })

  it("waits through unavailable-free loading", async () => {
    const { query, handle } = createTestQuery(docId)
    const waiting = waitUntilReady(query)
    query.ready()
    await expect(waiting).resolves.toBe(handle)
  })

  it.each([
    ["unavailable", "unavailable"],
    ["deleted", "deleted"],
  ] as const)("rejects on %s", async (state, message) => {
    const { query } = createTestQuery(docId)
    const waiting = waitUntilReady(query)
    query[state]()
    await expect(waiting).rejects.toThrow(message)
  })

  it("rejects with the failure error", async () => {
    const { query } = createTestQuery(docId)
    const error = new Error("boom")
    const waiting = waitUntilReady(query)
    query.fail(error)
    await expect(waiting).rejects.toBe(error)
  })

  it("rejects when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort("stop")
    await expect(
      waitUntilReady(createTestQuery(docId).query, controller.signal)
    ).rejects.toBe("stop")
  })

  it("rejects on abort and releases its subscription and listener", async () => {
    const { query } = createTestQuery(docId)
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, "removeEventListener")
    const subscribe = query.subscribe.bind(query)
    const unsubscribed = vi.fn()
    vi.spyOn(query, "subscribe").mockImplementation(callback => {
      const unsubscribe = subscribe(callback)
      return () => {
        unsubscribed()
        unsubscribe()
      }
    })
    const waiting = waitUntilReady(query, controller.signal)
    controller.abort("stop")
    await expect(waiting).rejects.toBe("stop")
    expect(unsubscribed).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function))
  })
})

/** `queryAtHeads` over the test document, counting live heads subscriptions. */
function atHeadsOf<T>(
  test: ReturnType<typeof createTestQuery<T>>,
  heads: UrlHeads
) {
  let watching = 0
  const query = queryAtHeads(test.query, heads, fn => {
    watching++
    const off = test.state.onHeadsChanged(fn)
    return () => {
      watching--
      off()
    }
  })
  return { query, watching: () => watching }
}

describe("stateError", () => {
  it.each([
    [{ status: "deleted" }, `Document ${docId} was deleted`],
    [{ status: "unloaded" }, `Document ${docId} was unloaded`],
    [{ status: "unavailable" }, `Document ${docId} is unavailable`],
  ] as const)("describes %o", (state, message) => {
    expect(stateError(docId, state).message).toBe(message)
  })
})

describe("queryAtHeads", () => {
  function future(handle: DocHandle<{ value: string }>) {
    const v2 = A.change(A.clone(handle.fullDoc()), d => {
      d.value = "v2"
    })
    return { v2, heads: encodeHeads(A.getHeads(v2)) as UrlHeads }
  }

  it("passes through non-ready states", () => {
    const test = createTestQuery<{ value: string }>(docId)
    const { query } = test
    const atHeads = atHeadsOf(test, [] as unknown as UrlHeads).query
    expect(atHeads.state().status).toBe("loading")
    query.unavailable()
    expect(atHeads.state().status).toBe("unavailable")
  })

  it("stays loading until the requested heads arrive, then yields a view", async () => {
    const test = await readyQuery({ value: "v1" })
    const { handle } = test
    const { v2, heads } = future(handle)
    const atHeads = atHeadsOf(test, heads).query
    expect(atHeads.state().status).toBe("loading")
    const states: string[] = []
    atHeads.subscribe(state => states.push(state.status))
    const waiting = waitUntilReady(atHeads)
    await applyInbound(handle, () => v2)
    const view = await waiting
    expect(view.doc()?.value).toBe("v2")
    expect(view.isReadOnly()).toBe(true)
    expect(states).toEqual(["loading", "ready"])
  })

  it.each(["fail", "deleted"] as const)(
    "rejects a waiting caller and detaches on %s",
    async settle => {
      const test = await readyQuery({ value: "v1" })
      const { query, handle } = test
      const { heads } = future(handle)
      const atHeads = atHeadsOf(test, heads)
      const waiting = waitUntilReady(atHeads.query)
      expect(atHeads.watching()).toBe(1)
      if (settle === "fail") query.fail(new Error("gone"))
      else query.deleted()
      await expect(waiting).rejects.toThrow()
      expect(atHeads.watching()).toBe(0)
    }
  )

  it("detaches its heads subscription on abort", async () => {
    const test = await readyQuery({ value: "v1" })
    const { heads } = future(test.handle)
    const atHeads = atHeadsOf(test, heads)
    const controller = new AbortController()
    const waiting = waitUntilReady(atHeads.query, controller.signal)
    controller.abort("stop")
    await expect(waiting).rejects.toBe("stop")
    expect(atHeads.watching()).toBe(0)
  })

  it("adds no handle listener, so removeAllListeners can't stall it", async () => {
    const test = await readyQuery({ value: "v1" })
    const { handle } = test
    const { v2, heads } = future(handle)
    const waiting = waitUntilReady(atHeadsOf(test, heads).query)
    expect(handle.listenerCount("heads-changed")).toBe(0)
    handle.removeAllListeners()
    await applyInbound(handle, () => v2)
    expect((await waiting).doc()?.value).toBe("v2")
  })
})

describe("queryMapped", () => {
  it("yields the mapped handle once ready", async () => {
    const { query } = await readyQuery({ items: ["a"] })
    const state = queryMapped(query, h => h.sub("items") as any).state()
    expect(state.status === "ready" && state.handle.doc()).toEqual(["a"])
  })

  it("maps subscribed states", async () => {
    const { query, handle } = createTestQuery<{ items: string[] }>(docId)
    await applyInbound(handle, () => A.from({ items: ["a"] }))
    const states: QueryState<unknown>[] = []
    queryMapped(query, h => h.sub("items") as any).subscribe(s =>
      states.push(s)
    )
    query.ready()
    expect(states).toHaveLength(2)
    expect(states[0]).toEqual({ status: "loading" })
    expect(states[1].status === "ready" && states[1].handle.doc()).toEqual([
      "a",
    ])
  })

  it("turns a throwing mapper into a failed state without affecting the root query", async () => {
    const { query, handle } = createTestQuery<{ items: string[] }>(docId)
    await applyInbound(handle, () => A.from({ items: ["a"] }))
    const mapped = queryMapped(query, () => {
      throw new Error("bad path")
    })
    const waiting = waitUntilReady(mapped)
    query.ready()
    await expect(waiting).rejects.toThrow("bad path")
    expect(mapped.state()).toEqual({
      status: "failed",
      error: expect.objectContaining({ message: "bad path" }),
    })
    expect(query.state()).toEqual({ status: "ready", handle })
  })

  it("keeps a failed mapping terminal when the upstream query later changes", async () => {
    const { query, handle } = createTestQuery<{ items: string[] }>(docId)
    await applyInbound(handle, () => A.from({ items: ["a"] }))
    const mapped = queryMapped(query, () => {
      throw new Error("bad path")
    })
    const seen: QueryState<unknown>[] = []
    mapped.subscribe(s => seen.push(s))
    query.ready()
    const failed = mapped.state()
    expect(failed).toMatchObject({ status: "failed" })
    query.deleted()
    expect(query.state()).toEqual({ status: "deleted" })
    expect(mapped.state()).toBe(failed)
    expect(seen.map(s => s.status)).toEqual(["loading", "failed"])
  })

  it("caches the mapped state so open runs once and state() agrees with subscribers", async () => {
    const { query, handle } = createTestQuery<{ items: string[] }>(docId)
    await applyInbound(handle, () => A.from({ items: ["a"] }))
    let calls = 0
    const open = vi.fn((h: DocHandle<{ items: string[] }>) => {
      calls++
      if (calls === 1) throw new Error("failed once")
      return h.sub("items") as any
    })
    const mapped = queryMapped(query, open)
    const seen: QueryState<unknown>[] = []
    mapped.subscribe(s => seen.push(s))
    query.ready()
    expect(open).toHaveBeenCalledTimes(1)
    expect(seen.at(-1)?.status).toBe("failed")
    // Subsequent state() and subscriber reads see the same failed result without rerunning open.
    expect(mapped.state()).toBe(seen.at(-1))
    const late = vi.fn()
    mapped.subscribe(late)
    expect(late).toHaveBeenCalledExactlyOnceWith(seen.at(-1))
    expect(open).toHaveBeenCalledTimes(1)
  })
})

describe("toProgress", () => {
  it("synthesises the single backend source", () => {
    const { query } = createTestQuery(docId)
    const progress = toProgress(query)
    expect(progress.peek()).toEqual({
      state: "loading",
      sources: { backend: "pending" },
    })
    query.unavailable()
    expect(progress.peek().sources).toEqual({ backend: "unavailable" })
    query.ready()
    expect(progress.peek()).toMatchObject({
      state: "ready",
      sources: { backend: "ready" },
    })
  })

  it("reports deletion as failure and keeps whenReady", async () => {
    const { query } = createTestQuery(docId)
    const progress = toProgress(query)
    const waiting = progress.whenReady()
    query.deleted()
    expect(progress.peek()).toMatchObject({
      state: "failed",
      error: { message: expect.stringContaining("deleted") },
    })
    await expect(waiting).rejects.toThrow("deleted")
  })
})
