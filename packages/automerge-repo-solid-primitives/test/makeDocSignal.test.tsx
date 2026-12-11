import { Repo } from "@automerge/automerge-repo"
import { createRoot } from "solid-js"
import { describe, expect, it } from "vitest"
import makeDocSignal from "../src/makeDocSignal.js"

describe("makeDocSignal", () => {
  it("follows the document's changes, and gives undefined once it is unloaded", async () => {
    const repo = new Repo()
    try {
      const handle = await repo.create<{ count: number }>({ count: 0 })
      await createRoot(async dispose => {
        const doc = makeDocSignal(handle)
        expect(doc()).toEqual({ count: 0 })
        await handle.change(d => {
          d.count = 1
        })
        expect(doc()).toEqual({ count: 1 })
        await repo.unload(handle.url)
        expect(doc()).toBeUndefined()
        dispose()
      })
    } finally {
      await repo.shutdown()
    }
  })
})
