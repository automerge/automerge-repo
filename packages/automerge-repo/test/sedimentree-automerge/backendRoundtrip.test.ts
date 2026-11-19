// @vitest-environment node
import "@automerge/automerge"
import * as A from "@automerge/automerge/slim"
import { afterEach, describe, expect, it } from "vitest"
import {
  commitId,
  sedimentreeId,
  type SedimentreeEvent,
  type SedimentreeSession,
} from "../../src/sedimentree/index.js"
import { MemoryBackend } from "../../src/sedimentree/memory/MemoryBackend.js"
import {
  applyRecords,
  extractRecords,
  satisfiesMarker,
} from "../../src/sedimentree/automerge/index.js"
import { expectPending } from "../sedimentree/helpers.js"

const id = sedimentreeId("42".repeat(16) + "00".repeat(16))
type State = { count: number; local?: boolean }
const backends: MemoryBackend[] = []
afterEach(async () => {
  await Promise.all(backends.splice(0).map(backend => backend.close()))
})

function backend(options: ConstructorParameters<typeof MemoryBackend>[0] = {}) {
  const result = new MemoryBackend(options)
  backends.push(result)
  return result
}

function fixture() {
  let doc = A.init<State>({ actor: "aabbcc" })
  for (let i = 0; i < 8; i++)
    doc = A.change(doc, { time: 0 }, draft => {
      draft.count = i
    })
  return doc
}

async function next(iterator: AsyncIterator<SedimentreeEvent>) {
  const result = await iterator.next()
  expect(result.done).toBe(false)
  return result.value as SedimentreeEvent
}

async function load(session: SedimentreeSession, doc = A.init<State>()) {
  const iterator = session.events[Symbol.asyncIterator]()
  while (true) {
    const event = await next(iterator)
    if (event.type === "records") doc = applyRecords(doc, event.records)
    else if (event.type === "local-load-complete")
      return { doc, event, iterator }
    else throw new Error(`Unexpected initial event ${event.type}`)
  }
}

describe("Automerge through the plain backend boundary", () => {
  it("persists the complete creation history without a later edit, and reopens without write-back", async () => {
    const memory = backend({ batchRecords: 1 })
    const original = fixture()
    await memory.store(id, extractRecords(original))
    await memory.flush([id])
    const a = memory.open(id)
    const first = await load(a)
    expect(first.doc).toEqual(original)
    expect(first.event.found).toBe(true)
    await a.close()
    const b = memory.open(id)
    const second = await load(b)
    expect(A.getHeads(second.doc)).toEqual(A.getHeads(original))
    // Loading didn't emit extra writes.
    await expectPending(second.iterator.next())
  })

  it("does not expose an arbitrary first blob as a complete initial snapshot", async () => {
    const memory = backend({ batchRecords: 1 })
    const original = fixture()
    await memory.store(id, extractRecords(original))
    const session = memory.open(id)
    const iterator = session.events[Symbol.asyncIterator]()
    let doc = A.init<State>()
    let applied = 0
    while (true) {
      const event = await next(iterator)
      if (event.type === "local-load-complete") {
        expect(applied).toBeGreaterThan(1)
        expect(event.found).toBe(true)
        expect(doc).toEqual(original)
        break
      }
      if (event.type !== "records") throw new Error("Expected records")
      doc = applyRecords(doc, event.records)
      applied++
      if (applied === 1) {
        expect(A.getHeads(doc).length).toBeGreaterThan(0)
        expect(satisfiesMarker(doc, A.getHeads(original).map(commitId))).toBe(
          false
        )
      }
    }
  })

  it("applies history delivered after an empty local load", async () => {
    const memory = backend({ batchRecords: 1 })
    const session = memory.open(id)
    const empty = await load(session)
    expect(empty.event.found).toBe(false)
    expect(A.getHeads(empty.doc)).toEqual([])
    expect(await next(empty.iterator)).toEqual({
      type: "lookup-progress",
      state: "idle",
    })
    const original = fixture()
    const records = extractRecords(original)
    await memory.store(id, records)
    let doc = empty.doc
    for (const _ of records) {
      const event = await next(empty.iterator)
      if (event.type !== "records") throw new Error("Expected live records")
      expect(event.phase).toBe("live")
      doc = applyRecords(doc, event.records)
    }
    expect(doc).toEqual(original)
  })
})
